import { describe, it, expect, afterEach } from 'vitest';
import {
  validateAssistantSlashCommand,
  registerCliCommandRunner,
  runAssistantSlashCommand,
} from '../src/cli-command-bridge.js';

describe('run_cli_command bridge', () => {
  afterEach(() => {
    registerCliCommandRunner(null);
  });

  it('allows safe REPL slash commands', () => {
    expect(validateAssistantSlashCommand('/goal --last "skip step 4"')).toEqual({
      ok: true,
      command: '/goal --last "skip step 4"',
      name: '/goal',
    });
    expect(validateAssistantSlashCommand('/bug --crash --telemetry standard').ok).toBe(true);
    expect(validateAssistantSlashCommand('/provider openai').ok).toBe(true);
    expect(validateAssistantSlashCommand('/skills list').ok).toBe(true);
    expect(validateAssistantSlashCommand('/mcp list').ok).toBe(true);
  });

  it('blocks destructive, exit, security-boundary, and non-slash commands', () => {
    for (const bad of ['/exit', '/quit', '/clear', '/reset', '/trust', '/restore', 'rm -rf /', '/goal foo\n/exit']) {
      expect(validateAssistantSlashCommand(bad).ok).toBe(false);
    }
  });

  it('returns helpful guidance when no interactive REPL runner is registered', async () => {
    const res = await runAssistantSlashCommand('/cost');
    expect(res.ok).toBe(false);
    expect(res.output).toContain('/cost');
  });

  it('dispatches through the registered REPL runner', async () => {
    const received: string[] = [];
    const unregister = registerCliCommandRunner(async cmd => {
      received.push(cmd);
      return { ok: true, output: `ran ${cmd}` };
    });

    const res = await runAssistantSlashCommand('/goal --last "skip step 4"');
    expect(res).toEqual({ ok: true, output: 'ran /goal --last "skip step 4"' });
    expect(received).toEqual(['/goal --last "skip step 4"']);

    unregister();
    const after = await runAssistantSlashCommand('/cost');
    expect(after.ok).toBe(false);
  });
});
