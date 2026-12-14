/**
 * Persistent Shell & Background Process Session Manager (#615)
 *
 * Zero-dependency stateful shell/process sessions for interactive tools
 * (REPLs, debuggers), long-running builds polled without blocking, and
 * background services with clean process-group teardown on exit or kill.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as os from 'node:os';

export type ShellSessionAction = 'start' | 'write' | 'read' | 'kill' | 'list';

export interface ShellSessionArgs {
  action: ShellSessionAction;
  session_id?: string;
  command?: string;
  input?: string;
  append_newline?: boolean;
  cwd?: string;
  wait_ms?: number;
}

interface ManagedSession {
  id: string;
  commandLabel: string;
  cwd: string;
  proc: ChildProcess;
  pid: number | undefined;
  startedAt: number;
  lastActivityAt: number;
  running: boolean;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  buffer: string;
  readOffset: number;
  droppedChars: number;
  listeners: Set<() => void>;
}

const MAX_SESSIONS = 8;
const MAX_BUFFER_CHARS = 256 * 1024;
const MAX_RESPONSE_CHARS = 24 * 1024;
const IDLE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_WAIT_MS = 500;
const MAX_WAIT_MS = 30_000;
const SETTLE_QUIET_MS = 120;

const sessions = new Map<string, ManagedSession>();
let exitHookRegistered = false;

function ensureExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once('exit', () => {
    cleanupAllShellSessions();
  });
}

function killProcessTree(proc: ChildProcess, force = false): void {
  const pid = proc.pid;
  if (!pid) return;
  const sig: NodeJS.Signals = force ? 'SIGKILL' : 'SIGTERM';
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.unref();
    } catch {
      try { proc.kill(sig); } catch { /* ignore */ }
    }
    return;
  }
  try {
    process.kill(-pid, sig);
  } catch {
    try { proc.kill(sig); } catch { /* ignore */ }
  }
}

export function cleanupAllShellSessions(): void {
  for (const session of sessions.values()) {
    if (session.running) {
      killProcessTree(session.proc, false);
      killProcessTree(session.proc, true);
    }
  }
  sessions.clear();
}

function pruneIdleSessions(): void {
  const now = Date.now();
  for (const [id, s] of sessions.entries()) {
    if (now - s.lastActivityAt > IDLE_TTL_MS) {
      if (s.running) {
        killProcessTree(s.proc, false);
        killProcessTree(s.proc, true);
      }
      sessions.delete(id);
    }
  }
}

function truncateOutput(text: string): string {
  if (text.length <= MAX_RESPONSE_CHARS) return text;
  const headSize = Math.floor(MAX_RESPONSE_CHARS * 0.4);
  const tailSize = Math.floor(MAX_RESPONSE_CHARS * 0.55);
  const omitted = text.length - headSize - tailSize;
  return `${text.slice(0, headSize)}\n... [${omitted} chars truncated] ...\n${text.slice(-tailSize)}`;
}

function appendOutput(session: ManagedSession, chunk: string): void {
  if (!chunk) return;
  session.lastActivityAt = Date.now();
  session.buffer += chunk;
  if (session.buffer.length > MAX_BUFFER_CHARS) {
    const excess = session.buffer.length - MAX_BUFFER_CHARS;
    session.buffer = session.buffer.slice(excess);
    session.droppedChars += excess;
    session.readOffset = Math.max(0, session.readOffset - excess);
  }
  for (const fn of session.listeners) fn();
}

function drainUnread(session: ManagedSession): string {
  const chunk = session.buffer.slice(session.readOffset);
  session.readOffset = session.buffer.length;
  return chunk;
}

function waitForOutput(
  session: ManagedSession,
  waitMs: number,
  signal?: AbortSignal,
  returnImmediatelyIfBuffered = false,
): Promise<void> {
  if (!session.running || waitMs <= 0) return Promise.resolve();
  if (returnImmediatelyIfBuffered && session.buffer.length > session.readOffset) {
    return Promise.resolve();
  }
  if (signal?.aborted) return Promise.resolve();

  return new Promise<void>((resolve) => {
    let settled = false;
    let maxTimer: ReturnType<typeof setTimeout> | undefined;
    let quietTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (maxTimer) clearTimeout(maxTimer);
      if (quietTimer) clearTimeout(quietTimer);
      session.listeners.delete(onActivity);
      signal?.removeEventListener('abort', finish);
      resolve();
    };

    const onActivity = () => {
      if (!session.running) {
        finish();
        return;
      }
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = setTimeout(finish, SETTLE_QUIET_MS);
      quietTimer.unref?.();
    };

    session.listeners.add(onActivity);
    signal?.addEventListener('abort', finish, { once: true });
    maxTimer = setTimeout(finish, waitMs);
    maxTimer.unref?.();
  });
}

function clampWaitMs(raw: unknown, fallback = DEFAULT_WAIT_MS): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.min(Math.max(Math.round(raw), 0), MAX_WAIT_MS);
}

function formatSessionResponse(session: ManagedSession, output: string): string {
  const status = session.running
    ? `running (pid=${session.pid ?? 'unknown'})`
    : `exited (code=${session.exitCode ?? 'null'}${session.exitSignal ? `, signal=${session.exitSignal}` : ''})`;
  const body = output ? truncateOutput(output) : '(no new output)';
  return `[session ${session.id} | ${status}]\n${body}`;
}

function spawnShellProcess(command: string | undefined, cwd: string): { proc: ChildProcess; label: string } {
  const isWin = process.platform === 'win32';
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TERM: process.env.TERM || 'dumb',
    DEBIAN_FRONTEND: 'noninteractive',
    PAGER: 'cat',
    GIT_PAGER: 'cat',
  };

  if (command && command.trim()) {
    const shellBin = isWin ? (process.env.COMSPEC || 'cmd.exe') : '/bin/sh';
    const shellArgs = isWin ? ['/d', '/s', '/c', command] : ['-c', command];
    const proc = spawn(shellBin, shellArgs, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: !isWin,
      windowsHide: true,
    });
    return { proc, label: command.trim().slice(0, 80) };
  }

  const interactiveShell = isWin ? (process.env.COMSPEC || 'cmd.exe') : (process.env.SHELL || '/bin/sh');
  const proc = spawn(interactiveShell, [], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: !isWin,
    windowsHide: true,
  });
  return { proc, label: interactiveShell };
}

export async function executeShellSession(
  args: ShellSessionArgs,
  cwd: string,
  signal?: AbortSignal,
): Promise<{ result: string; isError?: boolean }> {
  ensureExitHook();
  pruneIdleSessions();

  const action = args.action;
  if (!action || !['start', 'write', 'read', 'kill', 'list'].includes(action)) {
    return { result: 'Error: action must be one of start, write, read, kill, list', isError: true };
  }

  if (action === 'list') {
    if (sessions.size === 0) {
      return { result: 'No active shell sessions.' };
    }
    const now = Date.now();
    const lines = [...sessions.values()].map((s) => {
      const state = s.running ? `running pid=${s.pid ?? '?'}` : `exited code=${s.exitCode ?? 'null'}`;
      const unread = s.buffer.length - s.readOffset;
      const ageSec = Math.max(0, Math.round((now - s.startedAt) / 1000));
      return `- ${s.id} | ${state} | age=${ageSec}s | unread=${unread}B | cmd=${s.commandLabel} | cwd=${s.cwd}`;
    });
    return { result: lines.join('\n') };
  }

  if (action === 'start') {
    const runningCount = [...sessions.values()].filter((s) => s.running).length;
    if (runningCount >= MAX_SESSIONS) {
      return {
        result: `Error: maximum concurrent shell sessions (${MAX_SESSIONS}) reached. Kill an existing session first.`,
        isError: true,
      };
    }
    const { proc, label } = spawnShellProcess(args.command, cwd);
    const id = `sh_${randomBytes(4).toString('hex')}`;
    const session: ManagedSession = {
      id,
      commandLabel: label,
      cwd,
      proc,
      pid: proc.pid,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      running: true,
      exitCode: null,
      exitSignal: null,
      buffer: '',
      readOffset: 0,
      droppedChars: 0,
      listeners: new Set(),
    };

    proc.stdout?.on('data', (d: Buffer | string) => appendOutput(session, d.toString()));
    proc.stderr?.on('data', (d: Buffer | string) => appendOutput(session, d.toString()));
    proc.on('error', (err) => {
      appendOutput(session, `\n[process error: ${err.message}]\n`);
      session.running = false;
      for (const fn of session.listeners) fn();
    });
    proc.on('close', (code, sig) => {
      session.running = false;
      session.exitCode = code;
      session.exitSignal = sig;
      session.lastActivityAt = Date.now();
      for (const fn of session.listeners) fn();
    });
    proc.unref?.();

    sessions.set(id, session);
    const waitMs = clampWaitMs(args.wait_ms, DEFAULT_WAIT_MS);
    await waitForOutput(session, waitMs, signal, false);
    const output = drainUnread(session);
    return { result: formatSessionResponse(session, output) };
  }

  const sessionId = typeof args.session_id === 'string' ? args.session_id.trim() : '';
  if (!sessionId) {
    return { result: `Error: session_id is required for action '${action}'`, isError: true };
  }
  const session = sessions.get(sessionId);
  if (!session) {
    return { result: `Error: shell session '${sessionId}' not found (use action='list' to inspect active sessions).`, isError: true };
  }

  if (action === 'read') {
    const waitMs = clampWaitMs(args.wait_ms, DEFAULT_WAIT_MS);
    await waitForOutput(session, waitMs, signal, true);
    const output = drainUnread(session);
    return { result: formatSessionResponse(session, output) };
  }

  if (action === 'write') {
    if (typeof args.input !== 'string') {
      return { result: 'Error: input must be a string for action="write"', isError: true };
    }
    if (!session.running || !session.proc.stdin || session.proc.stdin.destroyed) {
      const output = drainUnread(session);
      return {
        result: `Error: session '${sessionId}' is no longer running (exit=${session.exitCode}).\n${formatSessionResponse(session, output)}`,
        isError: true,
      };
    }
    const appendNewline = args.append_newline !== false;
    const payload = appendNewline && !args.input.endsWith('\n') ? `${args.input}${os.EOL}` : args.input;
    session.lastActivityAt = Date.now();
    await new Promise<void>((resolve, reject) => {
      session.proc.stdin!.write(payload, (err) => (err ? reject(err) : resolve()));
    });
    const waitMs = clampWaitMs(args.wait_ms, DEFAULT_WAIT_MS);
    await waitForOutput(session, waitMs, signal, false);
    const output = drainUnread(session);
    return { result: formatSessionResponse(session, output) };
  }

  // action === 'kill'
  const wasRunning = session.running;
  if (wasRunning) {
    killProcessTree(session.proc, false);
    await waitForOutput(session, 500, signal, false);
    if (session.running) {
      killProcessTree(session.proc, true);
      await waitForOutput(session, 300, signal, false);
    }
  }
  const output = drainUnread(session);
  sessions.delete(sessionId);
  return {
    result: `[session ${sessionId} | terminated${wasRunning ? '' : ' (already exited)'}]\n${output ? truncateOutput(output) : '(no remaining output)'}`,
  };
}
