#!/usr/bin/env python3
"""PTY bridge for OpsPilot lab terminal.

Spawns argv as a PTY session.
- stdin bytes → pty
- pty bytes → stdout
- Control: frames starting with NUL+CTRL: then JSON then newline
  e.g. b'\\x00CTRL:{"type":"resize","cols":120,"rows":40}\\n'
"""

from __future__ import annotations

import fcntl
import json
import os
import pty
import select
import struct
import sys
import termios

CTRL_PREFIX = b"\x00CTRL:"


def set_winsize(fd: int, rows: int, cols: int) -> None:
    rows = max(5, int(rows))
    cols = max(20, int(cols))
    packed = struct.pack("HHHH", rows, cols, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, packed)


def main() -> int:
    if len(sys.argv) < 2:
        sys.stderr.write("usage: lab-pty-bridge.py <cmd> [args...]\n")
        return 2

    cols = int(os.environ.get("OPSPILOT_COLS") or "100")
    rows = int(os.environ.get("OPSPILOT_ROWS") or "30")
    cmd = sys.argv[1:]

    pid, master = pty.fork()
    if pid == 0:
        try:
            set_winsize(sys.stdin.fileno(), rows, cols)
        except Exception:
            pass
        os.execvp(cmd[0], cmd)

    try:
        set_winsize(master, rows, cols)
    except Exception:
        pass

    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer
    pending = bytearray()

    try:
        while True:
            r, _, _ = select.select([master, stdin], [], [], 0.5)
            if master in r:
                try:
                    data = os.read(master, 8192)
                except OSError:
                    break
                if not data:
                    break
                stdout.write(data)
                stdout.flush()

            if stdin in r:
                try:
                    data = (
                        stdin.read1(8192)
                        if hasattr(stdin, "read1")
                        else stdin.read(8192)
                    )
                except Exception:
                    break
                if not data:
                    break
                pending.extend(data)
                while True:
                    if pending.startswith(CTRL_PREFIX) or CTRL_PREFIX in pending:
                        # Prefer start-of-buffer control frame
                        if not pending.startswith(CTRL_PREFIX):
                            idx = pending.find(CTRL_PREFIX)
                            if idx > 0:
                                os.write(master, bytes(pending[:idx]))
                                del pending[:idx]
                        if not pending.startswith(CTRL_PREFIX):
                            break
                        nl = pending.find(b"\n", len(CTRL_PREFIX))
                        if nl < 0:
                            break
                        raw = bytes(pending[len(CTRL_PREFIX) : nl])
                        del pending[: nl + 1]
                        try:
                            msg = json.loads(raw.decode("utf-8", "replace"))
                            if msg.get("type") == "resize":
                                set_winsize(
                                    master,
                                    int(msg.get("rows") or rows),
                                    int(msg.get("cols") or cols),
                                )
                        except Exception:
                            pass
                        continue

                    # No control frame — write everything except a trailing partial NUL
                    if pending.endswith(b"\x00") or pending.endswith(b"\x00C"):
                        # keep possible partial prefix
                        keep = 1 if pending.endswith(b"\x00") else len(pending) - pending.rfind(b"\x00")
                        if keep < len(CTRL_PREFIX) and pending.rfind(b"\x00") >= 0:
                            cut = pending.rfind(b"\x00")
                            if cut > 0:
                                os.write(master, bytes(pending[:cut]))
                                del pending[:cut]
                            break
                    if pending:
                        os.write(master, bytes(pending))
                        pending.clear()
                    break
    finally:
        try:
            os.close(master)
        except Exception:
            pass
        try:
            os.waitpid(pid, 0)
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
