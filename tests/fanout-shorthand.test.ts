/**
 * Regression tests for the ergonomic REPL subagent fan-out shorthand (#575).
 *
 * Covers:
 * - `expandFanoutArgs`: default parallel worker bounds (3 workers), custom `--workers 1..8`,
 *   explicit limit preservation, `--workers=N` form, `--` literal goal delimiter, invalid
 *   worker counts, and missing goal errors
 * - `runGoalCommand(['fanout', ...])`: invalid args (exit 2), cancelled signal (exit 130),
 *   and policy denial (exit 3)
 * - REPL integration via `handleCommand('/agents fanout ...')` and `handleCommand('/orchestrate fanout ...')`
 *   verifying HUD auto-activation and cancellation handling
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as config from '../src/config.js';
import { expandFanoutArgs, runGoalCommand, GoalStore } from '../src/goals/index.js';
import { handleCommand, type CommandContext } from '../src/ui/commands.js';

describe('expandFanoutArgs (#575)', () => {
  it('passes through non-fanout args unchanged', () => {
    expect(expandFanoutArgs(['status', 'goal-1'])).toEqual(['status', 'goal-1']);
    expect(expandFanoutArgs(['Inspect the repo'])).toEqual(['Inspect the repo']);
  });

  it('expands default fanout shorthand with 3 parallel workers', () => {
    expect(expandFanoutArgs(['fanout', 'Audit', 'src/ui', 'and', 'src/runtime'])).toEqual([
      '--max-concurrent', '3',
      '--max-agents', '4',
      '--max-tasks', '9',
      'Audit', 'src/ui', 'and', 'src/runtime',
    ]);
  });

  it('respects custom --workers N and --workers=N while preserving explicit limit flags', () => {
    expect(expandFanoutArgs(['fanout', '--workers', '5', '--write-path', 'src', 'Fix lint'])).toEqual([
      '--max-concurrent', '5',
      '--max-agents', '6',
      '--max-tasks', '15',
      '--write-path', 'src', 'Fix lint',
    ]);

    expect(expandFanoutArgs(['fanout', '--workers=2', '--max-tasks', '20', 'Review modules'])).toEqual([
      '--max-concurrent', '2',
      '--max-agents', '3',
      '--max-tasks', '20', 'Review modules',
    ]);

    expect(expandFanoutArgs(['fanout', '--workers', '1', '--', '--literal-goal'])).toEqual([
      '--max-concurrent', '1',
      '--max-agents', '2',
      '--max-tasks', '6',
      '--', '--literal-goal',
    ]);
  });

  it('rejects invalid --workers values and missing goals', () => {
    expect(() => expandFanoutArgs(['fanout'])).toThrow(/Usage: orchestrate fanout/);
    expect(() => expandFanoutArgs(['fanout', '--workers', '3'])).toThrow(/Usage: orchestrate fanout/);
    expect(() => expandFanoutArgs(['fanout', '--workers', '0', 'Goal'])).toThrow(/between 1 and 32/);
    expect(() => expandFanoutArgs(['fanout', '--workers', '33', 'Goal'])).toThrow(/between 1 and 32/);
    expect(() => expandFanoutArgs(['fanout', '--workers', 'abc', 'Goal'])).toThrow(/between 1 and 32/);
    expect(() => expandFanoutArgs(['fanout', '--workers'])).toThrow(/between 1 and 32/);
    expect(expandFanoutArgs(['fanout', '--workers', '24', 'Large audit'])).toEqual([
      '--max-concurrent', '24',
      '--max-agents', '25',
      '--max-tasks', '72',
      'Large audit',
    ]);
  });
});

describe('fanout integration with runGoalCommand and REPL handleCommand (#575)', () => {
  let root: string;

  beforeEach(() => {
    config.resetConfig();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'calliope-fanout-')));
  });

  afterEach(() => {
    config.resetConfig();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('returns exit 2 for invalid fanout args and exit 130 when cancelled', async () => {
    const out: string[] = [];
    const goals = new GoalStore(join(root, 'goals'));
    expect(await runGoalCommand(['fanout', '--workers', '99', 'Goal', '--json'], { cwd: root, goals, write: l => out.push(l) })).toBe(2);
    expect(JSON.parse(out.at(-1)!).error.code).toBe('invalid');

    out.length = 0;
    expect(await runGoalCommand(['fanout', '--workers', '3', 'Audit repo', '--json'], { cwd: root, goals, signal: AbortSignal.abort(), write: l => out.push(l) })).toBe(130);
    expect(JSON.parse(out.at(-1)!).error.code).toBe('cancelled');
  });

  it('enforces pre-tool policy denial on fanout goals (exit 3)', async () => {
    const out: string[] = [];
    const goals = new GoalStore(join(root, 'goals'));
    config.set('policy', { command: 'exit 17' });
    expect(await runGoalCommand(['fanout', '--workers', '2', 'Audit repo', '--json'], { cwd: root, goals, write: l => out.push(l) })).toBe(3);
    expect(JSON.parse(out.at(-1)!).error.code).toBe('policy-denied');
  });

  it('activates the agents HUD and delegates /agents fanout and /orchestrate fanout cleanly', async () => {
    const messages: string[] = [];
    const setWorkflowHudMode = vi.fn();
    const ctx = {
      sessionRef: { current: { projectPath: root } },
      signal: AbortSignal.abort(),
      mode: 'work',
      confirmMode: false,
      confirmCritical: false,
      setWorkflowHudMode,
      addMessage: (_kind: string, text: string) => messages.push(text),
    } as unknown as CommandContext;

    await handleCommand('/agents fanout --workers 4 Audit modules', ctx);
    expect(setWorkflowHudMode).toHaveBeenCalledWith('agents');
    expect(messages.some(m => m.includes('cancelled'))).toBe(true);

    setWorkflowHudMode.mockClear();
    messages.length = 0;
    await handleCommand('/orchestrate fanout --workers 2 Audit modules', ctx);
    expect(setWorkflowHudMode).toHaveBeenCalledWith('agents');
    expect(messages.some(m => m.includes('cancelled'))).toBe(true);
  });
});
