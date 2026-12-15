import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { createOpenAI } from '@ai-sdk/openai';
import { Output, stepCountIs, streamText, tool } from 'ai';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { z } from 'zod';
import { PrismaService } from '../../prisma/prisma.service';
import { ClusterPrefillService } from './cluster-prefill.service';
import { ruleSuggestFix } from './suggested-fix';
import {
  parseAskChatLlmJson,
  sanitizeLlmOptions,
  type AskAgentSession,
  type AskChatMessage,
  type AskChatResult,
  type AskStreamEvent,
} from './ask-agent';

/** OpenAI structured outputs require every property in `required` — use nullables, not .optional(). */
const askPulseOutputSchema = z.object({
  reply: z
    .string()
    .describe('Operator-facing explanation, under 60 words, no JSON jargon'),
  options: z
    .array(
      z.object({
        action: z.enum(['set_image', 'set_memory', 'restart', 'scale']),
        label: z.string(),
        detail: z.string(),
        image: z
          .string()
          .nullable()
          .describe('Image ref for set_image, else null'),
        memoryLimit: z
          .string()
          .nullable()
          .describe('e.g. 256Mi for set_memory, else null'),
        replicas: z
          .string()
          .nullable()
          .describe('Replica count for scale, else null'),
        needsInput: z
          .enum(['image', 'memory', 'replicas'])
          .nullable()
          .describe('Ask operator for a value, else null'),
      }),
    )
    .max(4)
    .describe('Allowlisted fix chips; empty when healthy/recovered'),
  propose: z
    .object({
      optionId: z.string(),
      userInput: z.string().nullable(),
    })
    .nullable()
    .describe('Must be null unless the operator already agreed to apply'),
});

export type IncidentForSuggestion = {
  id?: string;
  type?: string | null;
  severity?: string | null;
  title?: string | null;
  message?: string | null;
  namespace?: string | null;
  resource?: string | null;
  reason?: string | null;
  metadata?: unknown;
};

export type AskChatImage = {
  /** Raw base64 (no data: URL prefix). */
  data: string;
  mimeType: string;
};

export const ASK_CHAT_MAX_IMAGES = 3;
export const ASK_CHAT_MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const ASK_CHAT_IMAGE_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
]);

/** Normalize/trim operator-uploaded chat images for Cursor SDK. */
export function sanitizeAskChatImages(
  raw: Array<{ data?: string; mimeType?: string }> | undefined | null,
): AskChatImage[] {
  if (!Array.isArray(raw) || !raw.length) return [];
  const out: AskChatImage[] = [];
  for (const item of raw) {
    if (out.length >= ASK_CHAT_MAX_IMAGES) break;
    if (!item || typeof item.data !== 'string') continue;
    let mime = String(item.mimeType || '')
      .trim()
      .toLowerCase();
    let data = item.data.trim();
    const dataUrl = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(data);
    if (dataUrl) {
      mime = dataUrl[1].toLowerCase();
      data = dataUrl[2];
    }
    if (mime === 'image/jpg') mime = 'image/jpeg';
    if (!ASK_CHAT_IMAGE_MIME.has(mime)) continue;
    // Rough byte size from base64 length (ignore padding).
    const approxBytes = Math.floor((data.length * 3) / 4);
    if (!data || approxBytes > ASK_CHAT_MAX_IMAGE_BYTES) continue;
    if (!/^[A-Za-z0-9+/=\s]+$/.test(data)) continue;
    out.push({ data: data.replace(/\s+/g, ''), mimeType: mime });
  }
  return out;
}

const OPENAI_TIMEOUT_MS = 12_000;
const CURSOR_TIMEOUT_MS = 45_000;
/**
 * Local Cursor+MCP chat is a full agent run with tool calls.
 * Lab runs often land in the 2–3+ minute range; keep headroom.
 * Override with CHAT_CURSOR_TIMEOUT_MS (milliseconds).
 */
const CHAT_CURSOR_TIMEOUT_MS = Math.max(
  60_000,
  Number(process.env.CHAT_CURSOR_TIMEOUT_MS || 300_000) || 300_000,
);
const BACKFILL_LIMIT = 40;
const ENRICH_CONCURRENCY = 1;

@Injectable()
export class AiSuggestionService implements OnModuleInit {
  private readonly logger = new Logger(AiSuggestionService.name);
  private backfilling = false;
  /** Skip OpenAI until this time after 429 / billing failures. */
  private openAiCooldownUntil = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly cluster: ClusterPrefillService,
  ) {}

  onModuleInit() {
    void this.backfillRecentMissing(BACKFILL_LIMIT);
  }

  /** True when an LLM path can run (OpenAI-compatible or Cursor SDK). */
  isConfigured(): boolean {
    return Boolean(this.openAiKey() || this.cursorKey());
  }

  displaySuggestion(stored: string | null | undefined): string {
    const text = (stored || '').trim();
    if (text) return text;
    return 'Generating suggestion…';
  }

  private openAiKey(): string | null {
    const key = process.env.OPENAI_API_KEY?.trim() || '';
    if (!key) return null;
    // Cursor keys are not valid for OpenAI chat completions.
    if (key.startsWith('crsr_')) return null;
    return key;
  }

  private cursorKey(): string | null {
    const fromCursor = process.env.CURSOR_API_KEY?.trim() || '';
    if (fromCursor) return fromCursor;
    const fromOpenAi = process.env.OPENAI_API_KEY?.trim() || '';
    if (fromOpenAi.startsWith('crsr_')) return fromOpenAi;
    return null;
  }

  async suggestFix(incident: IncidentForSuggestion): Promise<string | null> {
    if (this.openAiKey() && Date.now() >= this.openAiCooldownUntil) {
      const viaOpenAi = await this.suggestViaOpenAI(incident);
      if (viaOpenAi) return viaOpenAi;
    }
    if (this.cursorKey() && Date.now() >= this.openAiCooldownUntil) {
      // Skip slow Cursor retries while OpenAI is in billing cooldown.
      const viaCursor = await this.suggestViaCursor(incident);
      if (viaCursor) return viaCursor;
    }
    // Rule fallback when LLM is missing or failing (e.g. OpenAI 429) so the
    // dashboard is never stuck on "Generating…" without an Auto fix path.
    return ruleSuggestFix(incident);
  }

  private buildUserPayload(incident: IncidentForSuggestion) {
    const meta =
      incident.metadata &&
      typeof incident.metadata === 'object' &&
      !Array.isArray(incident.metadata)
        ? (incident.metadata as Record<string, unknown>)
        : {};

    const logSnippet = meta.logSnippet != null ? String(meta.logSnippet) : '';
    const compactMeta: Record<string, string> = {};
    for (const [k, v] of Object.entries(meta)) {
      if (k === 'suggestedFix' || k === 'logSnippet') continue;
      if (v === undefined || v === null || String(v) === '') continue;
      compactMeta[k] = String(v).slice(0, 200);
    }

    return {
      type: incident.type,
      severity: incident.severity,
      title: incident.title,
      reason: incident.reason,
      message: incident.message,
      namespace: incident.namespace,
      resource: incident.resource,
      metadata: compactMeta,
      logSnippet: logSnippet.slice(0, 1200),
    };
  }

  private systemPrompt(): string {
    return 'You are an SRE assistant for Kubernetes incidents. Reply with 1–2 short practical sentences on how to fix the incident. No preamble, no markdown, no bullet lists. Focus on actionable checks (logs, config, image, memory, DB connectivity, probes, secrets).';
  }

  private async suggestViaOpenAI(
    incident: IncidentForSuggestion,
  ): Promise<string | null> {
    const apiKey = this.openAiKey()!;
    const baseUrl = (
      process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1'
    ).replace(/\/$/, '');
    const model = process.env.OPENAI_MODEL || 'gpt-4o-mini';
    const userPayload = this.buildUserPayload(incident);

    const body = {
      model,
      temperature: 0.2,
      max_tokens: 160,
      messages: [
        { role: 'system', content: this.systemPrompt() },
        {
          role: 'user',
          content: `Suggest how to fix this incident:\n${JSON.stringify(userPayload)}`,
        },
      ],
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OPENAI_TIMEOUT_MS);
    try {
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        this.logger.warn(
          `OpenAI request failed: ${res.status} ${errText.slice(0, 200)}`,
        );
        if (res.status === 429 || res.status === 402) {
          this.openAiCooldownUntil = Date.now() + 15 * 60_000;
          this.logger.warn(
            'OpenAI cooldown 15m — using rule suggestions until credits recover',
          );
        }
        return null;
      }
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = json?.choices?.[0]?.message?.content?.trim() || '';
      if (!content) return null;
      return content.replace(/\s+/g, ' ').slice(0, 500);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`OpenAI suggestion error: ${msg}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async suggestViaCursor(
    incident: IncidentForSuggestion,
  ): Promise<string | null> {
    const apiKey = this.cursorKey()!;
    const model = process.env.CURSOR_MODEL || process.env.OPENAI_MODEL || 'composer-2.5';
    const userPayload = this.buildUserPayload(incident);
    const prompt = `${this.systemPrompt()}\n\nSuggest how to fix this incident:\n${JSON.stringify(userPayload)}`;

    try {
      const { Agent, JsonlLocalAgentStore } = await import('@cursor/sdk');
      const storeRoot = `${process.cwd()}/.opspilot-cursor-agents`;
      const result = await Promise.race([
        Agent.prompt(prompt, {
          apiKey,
          model: { id: model },
          local: {
            cwd: process.cwd(),
            // Avoid requiring Node >= 22 built-in node:sqlite.
            store: new JsonlLocalAgentStore(storeRoot),
          },
        }),
        new Promise<null>((resolve) =>
          setTimeout(() => resolve(null), CURSOR_TIMEOUT_MS),
        ),
      ]);
      if (!result || typeof result !== 'object') {
        this.logger.warn('Cursor Agent.prompt timed out or returned empty');
        return null;
      }
      const content = String(
        (result as { result?: unknown }).result ?? '',
      ).trim();
      if (!content) {
        this.logger.warn(
          `Cursor Agent.prompt finished without text (status=${(result as { status?: string }).status})`,
        );
        return null;
      }
      return content.replace(/\s+/g, ' ').slice(0, 500);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Cursor suggestion error: ${msg}`);
      return null;
    }
  }

  async enrichIncident(incident: IncidentForSuggestion & { id: string }) {
    try {
      const suggestion = await this.suggestFix(incident);
      if (!suggestion) return;
      await this.prisma.incident.update({
        where: { id: incident.id },
        data: { suggestedFix: suggestion },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Failed to enrich incident ${incident.id}: ${msg}`);
    }
  }

  async enrichMany(incidents: Array<IncidentForSuggestion & { id: string }>) {
    if (incidents.length === 0) return;
    for (let i = 0; i < incidents.length; i += ENRICH_CONCURRENCY) {
      const chunk = incidents.slice(i, i + ENRICH_CONCURRENCY);
      await Promise.all(chunk.map((inc) => this.enrichIncident(inc)));
    }
  }

  async backfillRecentMissing(limit = BACKFILL_LIMIT) {
    if (this.backfilling) return;
    this.backfilling = true;
    try {
      const rows = await this.prisma.incident.findMany({
        where: { suggestedFix: null },
        orderBy: { occurredAt: 'desc' },
        take: Math.min(Math.max(limit, 1), 50),
      });
      if (rows.length === 0) return;
      // Prioritize CrashLoop / demo-exit2 so the dashboard verifies AI wording first.
      rows.sort((a, b) => scorePriority(b) - scorePriority(a));
      this.logger.log(`Backfilling AI suggestions for ${rows.length} incidents`);
      await this.enrichMany(rows);
      this.logger.log('AI suggestion backfill complete');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`AI backfill failed: ${msg}`);
    } finally {
      this.backfilling = false;
    }
  }

  /** Force-regenerate suggestions for recent incidents (e.g. after key added). */
  async regenerateRecent(limit = 15) {
    if (!this.isConfigured()) return 0;
    const rows = await this.prisma.incident.findMany({
      orderBy: { occurredAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 50),
    });
    rows.sort((a, b) => scorePriority(b) - scorePriority(a));
    await this.prisma.incident.updateMany({
      where: { id: { in: rows.map((r) => r.id) } },
      data: { suggestedFix: null },
    });
    await this.enrichMany(rows);
    return rows.length;
  }

  /**
   * Conversational reply for Ask agent. Cursor + OpsPilot MCP only —
   * never a canned template, never OpenAI.
   */
  async chatAboutIncident(
    session: AskAgentSession,
    history: AskChatMessage[],
    userMessage: string,
    images: AskChatImage[] = [],
  ): Promise<AskChatResult> {
    let last: AskChatResult | null = null;
    for await (const ev of this.streamChatAboutIncident(
      session,
      history,
      userMessage,
      images,
    )) {
      if (ev.type === 'done') last = ev.result;
      if (ev.type === 'error') {
        return {
          reply: ev.message,
          propose: null,
          options: [],
        };
      }
    }
    return (
      last || {
        reply:
          'Ask Pulse did not finish. I will not substitute a template — ask again.',
        propose: null,
        options: [],
      }
    );
  }

  /** Yields thinking / tool / final reply events for SSE. */
  async *streamChatAboutIncident(
    session: AskAgentSession,
    history: AskChatMessage[],
    userMessage: string,
    images: AskChatImage[] = [],
  ): AsyncGenerator<AskStreamEvent> {
    // Prefer Vercel AI SDK + OpenAI when configured (lab default after key set).
    if (this.openAiKey() && Date.now() >= this.openAiCooldownUntil) {
      yield { type: 'status', text: 'Starting AI SDK (OpenAI)…' };
      yield* this.streamViaAiSdk(session, history, userMessage, images);
      return;
    }
    if (this.cursorKey()) {
      yield { type: 'status', text: 'Starting Cursor + OpsPilot MCP…' };
      yield* this.streamViaCursor(session, history, userMessage, images);
      return;
    }
    yield {
      type: 'error',
      message:
        'Ask Pulse needs OPENAI_API_KEY (AI SDK) or CURSOR_API_KEY. Set one and retry.',
    };
  }

  /** Vercel AI SDK path — OpenAI model + optional live-inspect tool. */
  private async *streamViaAiSdk(
    session: AskAgentSession,
    history: AskChatMessage[],
    userMessage: string,
    images: AskChatImage[] = [],
  ): AsyncGenerator<AskStreamEvent> {
    const apiKey = this.openAiKey()!;
    const modelId = process.env.OPENAI_MODEL || 'gpt-5.4-mini';
    const openai = createOpenAI({
      apiKey,
      baseURL: (
        process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1'
      ).replace(/\/$/, ''),
    });
    const started = Date.now();
    const system = this.chatSystemPrompt(session, {
      skipMcp: true,
      hasImages: images.length > 0,
    }).replace(
      /Reply as JSON only[\s\S]*propose must be null\./,
      'Return structured output only (reply + options + propose). Do not wrap in markdown.',
    );

    type Msg =
      | { role: 'user' | 'assistant'; content: string }
      | {
          role: 'user';
          content: Array<
            | { type: 'text'; text: string }
            | { type: 'image'; image: string; mediaType?: string }
          >;
        };
    const messages: Msg[] = [];
    for (const m of history.slice(-8)) {
      if (m.role === 'user' || m.role === 'assistant') {
        messages.push({ role: m.role, content: m.content.slice(0, 2000) });
      }
    }
    if (images.length) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: userMessage.slice(0, 2000) },
          ...images.slice(0, ASK_CHAT_MAX_IMAGES).map((img) => ({
            type: 'image' as const,
            image: `data:${img.mimeType};base64,${img.data}`,
            mediaType: img.mimeType,
          })),
        ],
      });
    } else {
      messages.push({ role: 'user', content: userMessage.slice(0, 2000) });
    }

    const ns = session.namespace;
    const deploy = session.deployment;
    const canInspect =
      session.platform !== 'docker' && Boolean(ns && deploy && deploy !== '—');

    try {
      const result = streamText({
        model: openai(modelId),
        system,
        messages,
        temperature: 0.3,
        tools: canInspect
          ? {
              inspect_live_workload: tool({
                description:
                  'Fetch live kubectl pod status for this incident deployment (phase, ready, restarts). Prefer LiveNow facts first; call only if health is unclear.',
                inputSchema: z.object({
                  reason: z
                    .string()
                    .nullable()
                    .describe('Why live inspect is needed, or null'),
                }),
                execute: async () => {
                  const text = await this.cluster.inspectWorkload(ns, deploy);
                  return { live: text.slice(0, 2500) };
                },
              }),
            }
          : undefined,
        stopWhen: stepCountIs(4),
        output: Output.object({
          name: 'AskPulseReply',
          description: 'Pulse chat reply with optional allowlisted fix chips',
          schema: askPulseOutputSchema,
        }),
      });

      for await (const part of result.fullStream) {
        if (part.type === 'text-delta' && part.text) {
          yield { type: 'thinking', text: part.text };
        } else if (part.type === 'reasoning-delta' && part.text) {
          yield { type: 'thinking', text: part.text };
        } else if (part.type === 'tool-call') {
          yield {
            type: 'tool',
            name: String(part.toolName || 'tool'),
            status: 'running',
            callId:
              typeof part.toolCallId === 'string' ? part.toolCallId : undefined,
          };
        } else if (part.type === 'tool-result') {
          yield {
            type: 'tool',
            name: String(part.toolName || 'tool'),
            status: 'completed',
            callId:
              typeof part.toolCallId === 'string' ? part.toolCallId : undefined,
          };
        } else if (part.type === 'error') {
          const msg =
            part.error instanceof Error
              ? part.error.message
              : String(part.error);
          this.logger.warn(`AI SDK stream error: ${msg.slice(0, 300)}`);
          if (/429|402|insufficient|quota|billing/i.test(msg)) {
            this.openAiCooldownUntil = Date.now() + 15 * 60_000;
          }
          yield { type: 'error', message: `AI SDK error: ${msg.slice(0, 300)}` };
          return;
        }
      }

      const output = await result.output;
      const ms = Date.now() - started;
      if (!output || typeof output.reply !== 'string' || !output.reply.trim()) {
        // Fallback: raw text → JSON parse
        const text = (await result.text).trim();
        const parsed =
          parseAskChatLlmJson(text, session.prefill) ||
          (text
            ? { reply: text.slice(0, 2000), propose: null, options: [] }
            : null);
        if (!parsed) {
          yield {
            type: 'error',
            message: 'AI SDK finished without a structured reply. Ask again.',
          };
          return;
        }
        this.logger.log(`Ask Pulse via AI SDK (text fallback) in ${ms}ms`);
        yield {
          type: 'done',
          result: { ...parsed, source: 'ai-sdk' },
        };
        return;
      }

      const options = sanitizeLlmOptions(
        (output.options || []).map((o) => ({
          ...o,
          image: o.image || undefined,
          memoryLimit: o.memoryLimit || undefined,
          replicas: o.replicas || undefined,
          needsInput: o.needsInput || undefined,
        })),
        session.prefill,
      );
      let propose: AskChatResult['propose'] = null;
      if (
        output.propose &&
        typeof output.propose.optionId === 'string' &&
        options.some((o) => o.id === output.propose!.optionId)
      ) {
        propose = {
          optionId: output.propose.optionId,
          userInput: output.propose.userInput || undefined,
        };
      }
      this.logger.log(`Ask Pulse via AI SDK (${modelId}) in ${ms}ms`);
      yield {
        type: 'done',
        result: {
          reply: output.reply.trim().slice(0, 2000),
          options,
          propose,
          source: 'ai-sdk',
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`AI SDK chat error: ${msg}`);
      if (/429|402|insufficient|quota|billing/i.test(msg)) {
        this.openAiCooldownUntil = Date.now() + 15 * 60_000;
      }
      // Fall back to Cursor when AI SDK fails and Cursor is configured.
      if (this.cursorKey()) {
        yield {
          type: 'status',
          text: 'AI SDK failed — falling back to Cursor…',
        };
        yield* this.streamViaCursor(session, history, userMessage, images);
        return;
      }
      yield { type: 'error', message: `AI SDK error: ${msg.slice(0, 300)}` };
    }
  }

  /** Follow-ups / screenshots already have enough context — skip MCP spawn. */
  private shouldSkipMcp(
    userMessage: string,
    images: AskChatImage[],
    history: AskChatMessage[],
  ): boolean {
    if (images.length > 0) return true;
    if (history.some((m) => m.role === 'assistant')) return true;
    const t = userMessage.trim().toLowerCase();
    if (
      /^(ok|okay|thanks|thank you|got it|cool|great|nice|yes|yep|yeah)\b/.test(
        t,
      )
    ) {
      return true;
    }
    if (
      /\b(looks?\s+ok|looks?\s+good|all\s+good|fixed|healthy|resolved|working\s+now|back\s+up)\b/.test(
        t,
      )
    ) {
      return true;
    }
    return false;
  }

  private chatSystemPrompt(
    session: AskAgentSession,
    opts: { skipMcp: boolean; hasImages: boolean },
  ): string {
    const hasLiveNow = /\bLiveNow\b/.test(session.facts || '');
    const mcpHint = opts.skipMcp
      ? [
          'No tools this turn. Use Incident facts (especially LiveNow) and any screenshot.',
          'Do not mention MCP, tools, propose, JSON, or chips.',
        ]
      : [
          'Incident facts include a LiveNow kubectl snapshot when available — prefer it over stored failure text.',
          'Only call OpsPilot MCP if LiveNow is missing and you need confirmation: get_incident / get_agent_live.',
          'Do not call list_incidents or list_agents unless facts are missing.',
        ];
    const imageHint = opts.hasImages
      ? 'A screenshot is attached — use what you see (phase, restarts, events). Prefer that over guessing.'
      : '';
    const liveHint = hasLiveNow
      ? 'If LiveNow shows phase=Running and ready=true, confirm the pod is healthy NOW even when older incident fields still say CrashLoopBackOff/StartError. Quote LiveNow pod name, phase, ready, restarts.'
      : 'No LiveNow snapshot — do not invent current health; say you only have stored incident evidence.';
    return `You are OpsPilot, a Kubernetes SRE copilot in a chat UI.
${mcpHint.join(' ')}
Do not read or edit workspace files. Do not run shell.
Do not invent cluster state. Quote waitingMessage / exit codes from facts${opts.skipMcp ? '' : ' or MCP'}.
${liveHint}
${imageHint}
${session.incidentId ? `incidentId="${session.incidentId}".` : ''}
${session.agentId ? `agentId="${session.agentId}".` : ''}

Incident facts:
${session.facts}

Allowlisted actions you MAY put on chips (nothing else):
- set_image: change container image. Include "image":"registry/app:tag" or "needsInput":true
- set_memory: change memory limit/request. Include "memoryLimit":"256Mi" (or 512Mi, 1Gi, 2Gi) or "needsInput":true
- restart: rollout restart the deployment
- scale: change replica count. Include "replicas":"2" or "needsInput":true

Rules:
- Be fast and direct. Keep reply under 60 words.
- Write the entire reply yourself. No canned templates.
- Never mention MCP, propose, JSON schema, LiveNow label, or internal reasoning in the reply.
- Do not show chips until you have explained the problem.
- Pick actions that match THIS moment. Healthy/recovered → empty options. OOM → set_memory; bad image → set_image.
- Never claim you already changed the cluster.
- Reply as JSON only, no markdown fences:
{"reply":"your message","options":[],"propose":null}
- If they have not agreed to apply, propose must be null.`;
  }

  private async chatViaOpenAI(
    session: AskAgentSession,
    history: AskChatMessage[],
    userMessage: string,
  ): Promise<AskChatResult | null> {
    const apiKey = this.openAiKey()!;
    const baseUrl = (
      process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1'
    ).replace(/\/$/, '');
    const model = process.env.OPENAI_MODEL || 'gpt-4o-mini';
    const messages: Array<{ role: string; content: string }> = [
      {
        role: 'system',
        content: this.chatSystemPrompt(session, {
          skipMcp: true,
          hasImages: false,
        }),
      },
    ];
    for (const m of history.slice(-12)) {
      if (m.role === 'user' || m.role === 'assistant') {
        messages.push({ role: m.role, content: m.content.slice(0, 2000) });
      }
    }
    messages.push({ role: 'user', content: userMessage.slice(0, 2000) });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          temperature: 0.4,
          max_tokens: 400,
          messages,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        this.logger.warn(
          `OpenAI chat failed: ${res.status} ${errText.slice(0, 200)}`,
        );
        if (res.status === 429 || res.status === 402) {
          this.openAiCooldownUntil = Date.now() + 15 * 60_000;
        }
        return null;
      }
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = json?.choices?.[0]?.message?.content?.trim() || '';
      return (
        parseAskChatLlmJson(content, session.prefill) ||
        (content
          ? { reply: content.slice(0, 2000), propose: null, options: [] }
          : null)
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`OpenAI chat error: ${msg}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async *streamViaCursor(
    session: AskAgentSession,
    history: AskChatMessage[],
    userMessage: string,
    images: AskChatImage[] = [],
  ): AsyncGenerator<AskStreamEvent> {
    const apiKey = this.cursorKey()!;
    const model =
      process.env.CURSOR_MODEL || process.env.OPENAI_MODEL || 'composer-2.5';
    const skipMcp = this.shouldSkipMcp(userMessage, images, history);
    const transcript = history
      .slice(-6)
      .map((m) => `${m.role}: ${m.content.slice(0, 500)}`)
      .join('\n');
    const imageNote = images.length
      ? `\n\nOperator attached ${images.length} screenshot(s). Read them and answer now.`
      : '';
    const prompt = `${this.chatSystemPrompt(session, {
      skipMcp,
      hasImages: images.length > 0,
    })}\n\nPrior chat:\n${transcript || '(none)'}\n\nOperator: ${userMessage.slice(0, 2000)}${imageNote}\n\nRespond with the JSON object only.`;

    const storeRoot = join(process.cwd(), '.opspilot-cursor-agents');
    const workspace = join(storeRoot, 'workspace');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(
      join(workspace, 'README.md'),
      skipMcp
        ? 'Empty workspace. Answer from the prompt only. Do not use tools.\n'
        : 'Empty workspace. Use OpsPilot MCP tools only. Do not read other files.\n',
    );
    const mcpScript = join(process.cwd(), 'mcp/opspilot-mcp.mjs');
    const started = Date.now();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let agent: any = null;

    try {
      const { Agent, JsonlLocalAgentStore } = await import('@cursor/sdk');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const createOpts: Record<string, any> = {
        apiKey,
        model: { id: model },
        local: {
          cwd: workspace,
          store: new JsonlLocalAgentStore(storeRoot),
          settingSources: [],
          sandboxOptions: { enabled: false },
        },
      };
      if (!skipMcp) {
        createOpts.mcpServers = {
          opspilot: {
            command: process.execPath,
            args: [mcpScript],
            env: {
              OPSPILOT_API_URL:
                process.env.OPSPILOT_API_URL || 'http://127.0.0.1:3000',
            },
          },
        };
      }
      agent = await Agent.create(createOpts);
      yield {
        type: 'status',
        text: skipMcp
          ? 'Answering from facts…'
          : 'Starting Cursor + OpsPilot MCP…',
      };

      const sdkImages = images.slice(0, ASK_CHAT_MAX_IMAGES).map((img) => ({
        data: img.data,
        mimeType: img.mimeType,
      }));
      const run = await agent.send(
        sdkImages.length
          ? { text: prompt, images: sdkImages }
          : prompt,
      );
      let assistantText = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        void run.cancel().catch(() => undefined);
      }, CHAT_CURSOR_TIMEOUT_MS);

      try {
        for await (const event of run.stream()) {
          if (timedOut) break;
          if (event.type === 'thinking' && typeof event.text === 'string') {
            const chunk = event.text.trim();
            if (chunk) yield { type: 'thinking', text: chunk };
          } else if (event.type === 'tool_call') {
            const status =
              event.status === 'completed' || event.status === 'error'
                ? event.status
                : 'running';
            const args =
              event.args && typeof event.args === 'object'
                ? (event.args as Record<string, unknown>)
                : {};
            const toolName =
              typeof args.toolName === 'string' && args.toolName
                ? args.toolName
                : String(event.name || 'tool');
            yield {
              type: 'tool',
              name: toolName,
              status,
              callId:
                typeof event.call_id === 'string' ? event.call_id : undefined,
            };
          } else if (event.type === 'assistant' && event.message?.content) {
            for (const block of event.message.content) {
              if (block.type === 'text' && block.text) {
                assistantText += block.text;
              }
            }
          } else if (event.type === 'status' && event.status) {
            yield { type: 'status', text: String(event.status) };
          }
        }

        const result = timedOut ? null : await run.wait();
        const ms = Date.now() - started;
        if (timedOut) {
          this.logger.warn(`Cursor chat timed out after ${ms}ms`);
          yield {
            type: 'error',
            message:
              'Cursor timed out. Ask again — I will not substitute a template.',
          };
          return;
        }
        const content = String(
          result?.result ?? assistantText ?? '',
        ).trim();
        if (!content) {
          this.logger.warn(
            `Cursor finished without text after ${ms}ms status=${result?.status}`,
          );
          yield {
            type: 'error',
            message: 'Cursor finished without a reply. Ask again.',
          };
          return;
        }
        this.logger.log(
          `Ask agent reply via Cursor${skipMcp ? '' : ' + MCP'} in ${ms}ms`,
        );
        const parsed =
          parseAskChatLlmJson(content, session.prefill) || {
            reply: content.slice(0, 2000),
            propose: null,
            options: [],
          };
        yield {
          type: 'done',
          result: {
            ...parsed,
            source: skipMcp ? 'cursor' : 'cursor-mcp',
          },
        };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Cursor chat error: ${msg}`);
      yield {
        type: 'error',
        message: `Cursor error: ${msg.slice(0, 300)}`,
      };
    } finally {
      if (agent) {
        try {
          await agent[Symbol.asyncDispose]();
        } catch {
          try {
            agent.close();
          } catch {
            /* ignore */
          }
        }
      }
    }
  }
}

function scorePriority(row: {
  type?: string | null;
  resource?: string | null;
  reason?: string | null;
}): number {
  const blob = `${row.type || ''} ${row.resource || ''} ${row.reason || ''}`.toLowerCase();
  let score = 0;
  if (blob.includes('demo-exit2')) score += 100;
  if (blob.includes('crashloop')) score += 50;
  if (blob.includes('exit 2') || blob.includes('exit2')) score += 20;
  return score;
}
