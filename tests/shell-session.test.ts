import { describe, it, expect, afterEach } from 'vitest';
import * as os from 'node:os';
import { executeShellSession, cleanupAllShellSessions } from '../src/tools/shell-session.js';
import { assessToolRisk } from '../src/risk.js';
import { executeTool, TOOLS } from '../src/tools.js';

describe('shell_session persistent shell & background process tool (#615)', () => {
  afterEach(() => {
    cleanupAllShellSessions();
  });

  it('registers shell_session in TOOLS and classifies risk accurately', () => {
    expect(TOOLS.some(t => t.name === 'shell_session')).toBe(true);
    expect(assessToolRisk({ id: '1', name: 'shell_session', arguments: { action: 'read', session_id: 'sh_1' } }).level).toBe('low');
    expect(assessToolRisk({ id: '2', name: 'shell_session', arguments: { action: 'list' } }).level).toBe('low');
    expect(assessToolRisk({ id: '3', name: 'shell_session', arguments: { action: 'start', command: 'rm -rf /' } }).level).toBe('critical');
    expect(assessToolRisk({ id: '4', name: 'shell_session', arguments: { action: 'write', session_id: 'sh_1', input: 'rm -rf /' } }).level).toBe('critical');
  });

  it('supports interactive stateful stdin/stdout round-trips, list, and clean kill', async () => {
    const cwd = os.tmpdir();
    const startRes = await executeShellSession({ action: 'start', wait_ms: 300 }, cwd);
    expect(startRes.isError).toBeUndefined();
    const idMatch = /\[session (sh_[a-f0-9]+)/.exec(startRes.result);
    expect(idMatch).toBeTruthy();
    const sessionId = idMatch![1]!;

    const w1 = await executeShellSession({ action: 'write', session_id: sessionId, input: 'MY_STATE=calliope_42', wait_ms: 400 }, cwd);
    expect(w1.isError).toBeUndefined();

    const w2 = await executeShellSession({ action: 'write', session_id: sessionId, input: 'echo "VAL=$MY_STATE"', wait_ms: 600 }, cwd);
    expect(w2.result).toContain('VAL=calliope_42');

    const listed = await executeShellSession({ action: 'list' }, cwd);
    expect(listed.result).toContain(sessionId);
    expect(listed.result).toContain('running');

    const killed = await executeShellSession({ action: 'kill', session_id: sessionId }, cwd);
    expect(killed.isError).toBeUndefined();
    expect(killed.result).toContain('terminated');

    const afterKill = await executeShellSession({ action: 'list' }, cwd);
    expect(afterKill.result).toContain('No active shell sessions');
  });

  it('polls background command output asynchronously via action=read and executes through executeTool', async () => {
    const cwd = process.cwd();
    const start = await executeTool(
      {
        id: 'tc-start',
        name: 'shell_session',
        arguments: { action: 'start', command: 'echo step1; sleep 0.3; echo step2', wait_ms: 150 },
      },
      cwd,
    );
    expect(start.isError).toBeFalsy();
    const sessionId = /\[session (sh_[a-f0-9]+)/.exec(start.result)![1]!;

    const read = await executeTool(
      {
        id: 'tc-read',
        name: 'shell_session',
        arguments: { action: 'read', session_id: sessionId, wait_ms: 2000 },
      },
      cwd,
    );
    const combined = `${start.result}\n${read.result}`;
    expect(combined).toContain('step1');
    expect(combined).toContain('step2');

    const kill = await executeTool(
      { id: 'tc-kill', name: 'shell_session', arguments: { action: 'kill', session_id: sessionId } },
      cwd,
    );
    expect(kill.isError).toBeFalsy();
  });

  it('returns clear errors on missing or unknown session_id', async () => {
    const missing = await executeShellSession({ action: 'read' }, os.tmpdir());
    expect(missing.isError).toBe(true);
    const unknown = await executeShellSession({ action: 'write', session_id: 'sh_missing', input: 'hi' }, os.tmpdir());
    expect(unknown.isError).toBe(true);
    expect(unknown.result).toContain('not found');
  });
});
