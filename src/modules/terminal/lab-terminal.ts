import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { existsSync } from 'fs';
import type { Server as HttpServer } from 'http';
import { join } from 'path';
import { WebSocketServer, WebSocket } from 'ws';
import { AgentsService } from '../agents/agents.service';

type TerminalMode = 'cluster' | 'pod' | 'container';

type SessionQuery = {
  agentId: string;
  mode: TerminalMode;
  namespace?: string;
  name?: string;
};

function kubeContext(): string {
  return (
    process.env.KUBE_CONTEXT ||
    process.env.OPSPILOT_KUBE_CONTEXT ||
    'kind-opspilot-lab'
  );
}

function dockerBin(): string {
  return process.env.DOCKER_BIN || 'docker';
}

function bridgePath(): string {
  const candidates = [
    join(__dirname, '..', '..', '..', 'scripts', 'lab-pty-bridge.py'),
    join(process.cwd(), 'scripts', 'lab-pty-bridge.py'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return candidates[0];
}

function parseQuery(url: URL): SessionQuery | { error: string } {
  const agentId = (url.searchParams.get('agentId') || '').trim();
  const mode = (url.searchParams.get('mode') || 'cluster').trim() as TerminalMode;
  const namespace = (url.searchParams.get('namespace') || '').trim();
  const name = (url.searchParams.get('name') || '').trim();

  if (!agentId) return { error: 'agentId required' };
  if (mode !== 'cluster' && mode !== 'pod' && mode !== 'container') {
    return { error: 'mode must be cluster|pod|container' };
  }
  if (mode === 'pod' && (!namespace || !name)) {
    return { error: 'pod mode requires namespace and name' };
  }
  if (mode === 'container' && !name) {
    return { error: 'container mode requires name' };
  }
  return { agentId, mode, namespace, name };
}

function agentMode(agent: { labels?: unknown }): 'kubernetes' | 'docker-host' {
  const labels =
    agent.labels && typeof agent.labels === 'object'
      ? (agent.labels as Record<string, string>)
      : {};
  return labels.agentType === 'docker-host' ? 'docker-host' : 'kubernetes';
}

function sessionCommand(
  q: SessionQuery,
  mode: 'kubernetes' | 'docker-host',
): { cmd: string[]; banner: string[] } {
  if (q.mode === 'cluster') {
    if (mode === 'docker-host') {
      const shell = process.env.SHELL || '/bin/zsh';
      return {
        cmd: [shell, '-l'],
        banner: [
          'OpsPilot lab terminal · docker host shell',
          'Full mutate access: docker ps/logs/restart/rm/exec allowed on this Mac.',
          'Examples: docker ps -a · docker restart <name> · docker logs -f <name>',
        ],
      };
    }
    const ctx = kubeContext();
    const shell = process.env.SHELL || '/bin/zsh';
    return {
      cmd: [shell, '-l'],
      banner: [
        `OpsPilot lab terminal · cluster shell (${ctx})`,
        'Full mutate access via local kubectl on this API host.',
        `Examples:`,
        `  kubectl --context ${ctx} get pods -A`,
        `  kubectl --context ${ctx} -n opspilot-demo rollout restart deploy/demo-healthy-a`,
        `  kubectl --context ${ctx} -n opspilot-demo scale deploy/demo-healthy-a --replicas=2`,
      ],
    };
  }

  if (q.mode === 'pod') {
    const ctx = kubeContext();
    return {
      cmd: [
        'kubectl',
        '--context',
        ctx,
        '-n',
        q.namespace!,
        'exec',
        '-it',
        q.name!,
        '--',
        'sh',
        '-c',
        'command -v bash >/dev/null && exec bash || exec sh',
      ],
      banner: [
        `OpsPilot lab terminal · pod exec ${q.namespace}/${q.name}`,
        'Shell inside the container — inspect and change as the image allows.',
      ],
    };
  }

  return {
    cmd: [dockerBin(), 'exec', '-it', q.name!, 'sh'],
    banner: [
      `OpsPilot lab terminal · docker exec ${q.name}`,
      'Shell inside the container — mutate from here or use host terminal.',
    ],
  };
}

function spawnBridge(
  cmd: string[],
  cols: number,
  rows: number,
): ChildProcessWithoutNullStreams {
  const bridge = bridgePath();
  const env = {
    ...process.env,
    OPSPILOT_COLS: String(cols),
    OPSPILOT_ROWS: String(rows),
    PYTHONUNBUFFERED: '1',
  };
  return spawn('python3', [bridge, ...cmd], {
    cwd: process.env.HOME || process.cwd(),
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/**
 * Attach lab terminal WebSocket upgrade handler.
 * Uses local kubectl/docker via a Python PTY bridge (lab full-mutate).
 */
export function attachLabTerminal(
  server: HttpServer,
  agents: AgentsService,
): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    try {
      const host = req.headers.host || 'localhost';
      const url = new URL(req.url || '/', `http://${host}`);
      if (url.pathname !== '/dashboard/terminal/ws') {
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req, url);
      });
    } catch {
      socket.destroy();
    }
  });

  wss.on(
    'connection',
    async (ws: WebSocket, _req: unknown, url: URL) => {
      const parsed = parseQuery(url);
      if ('error' in parsed) {
        ws.send(`\r\n[opspilot] ${parsed.error}\r\n`);
        ws.close();
        return;
      }

      let agent;
      try {
        agent = await agents.getAgent(parsed.agentId);
      } catch {
        ws.send('\r\n[opspilot] agent not found\r\n');
        ws.close();
        return;
      }

      const mode = agentMode(agent);
      if (parsed.mode === 'pod' && mode !== 'kubernetes') {
        ws.send('\r\n[opspilot] pod exec requires a kubernetes agent\r\n');
        ws.close();
        return;
      }
      if (parsed.mode === 'container' && mode !== 'docker-host') {
        ws.send(
          '\r\n[opspilot] container exec requires a docker-host agent\r\n',
        );
        ws.close();
        return;
      }

      let cols = Math.max(40, Number(url.searchParams.get('cols') || 100) || 100);
      let rows = Math.max(10, Number(url.searchParams.get('rows') || 30) || 30);
      const { cmd, banner } = sessionCommand(parsed, mode);

      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawnBridge(cmd, cols, rows);
      } catch (err: any) {
        ws.send(
          `\r\n[opspilot] failed to start session: ${err?.message || err}\r\n`,
        );
        ws.close();
        return;
      }

      ws.send(
        `\r\n┌─ OpsPilot lab terminal (full mutate) ─────────────────────\r\n` +
          banner.map((l) => `│ ${l}`).join('\r\n') +
          `\r\n└────────────────────────────────────────────────────────────\r\n\r\n`,
      );

      child.stdout.on('data', (buf: Buffer) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(buf.toString('utf8'));
      });
      child.stderr.on('data', (buf: Buffer) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(buf.toString('utf8'));
      });
      child.on('exit', (code) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(`\r\n[opspilot] session exited (${code ?? '?'})\r\n`);
          ws.close();
        }
      });
      child.on('error', (err) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(`\r\n[opspilot] session error: ${err.message}\r\n`);
          ws.close();
        }
      });

      ws.on('message', (raw) => {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        if (text.startsWith('{')) {
          try {
            const msg = JSON.parse(text) as {
              type?: string;
              cols?: number;
              rows?: number;
            };
            if (msg.type === 'resize' && msg.cols && msg.rows) {
              cols = Math.max(20, msg.cols);
              rows = Math.max(5, msg.rows);
              const ctrl =
                `\x00CTRL:${JSON.stringify({ type: 'resize', cols, rows })}\n`;
              child.stdin.write(ctrl);
              return;
            }
          } catch {
            /* stdin */
          }
        }
        child.stdin.write(text);
      });

      const kill = () => {
        try {
          child.kill('SIGTERM');
        } catch {
          /* ignore */
        }
      };
      ws.on('close', kill);
      ws.on('error', kill);
    },
  );

  return wss;
}
