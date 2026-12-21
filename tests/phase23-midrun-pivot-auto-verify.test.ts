import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Message, ToolResult } from '../src/types.js';

const mockChat = vi.fn();
const mockExecuteTool = vi.fn();

vi.mock('../src/providers/index.js', () => ({
  chat: (...args: unknown[]) => mockChat(...args),
  selectProvider: (p: string) => (p === 'auto' ? 'anthropic' : p),
  ProviderUnavailableError: class extends Error {},
}));

vi.mock('../src/tools.js', () => ({
  checkToolBoundary: vi.fn(() => undefined),
  TOOLS: [],
  getTools: () => [
    { name: 'edit_file', description: 'Edit file', parameters: { type: 'object', properties: { path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } }, required: ['path', 'old_string', 'new_string'] } },
    { name: 'write_file', description: 'Write file', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
    { name: 'shell', description: 'Run shell', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
  ],
  executeTool: (...args: unknown[]) => mockExecuteTool(...args),
}));

vi.mock('../src/model-detection.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/model-detection.js')>(),
  getDiscoveredModels: () => [{ id: 'claude-sonnet-4-6', reasoningEfforts: ['low', 'medium', 'high'] }],
}));

vi.mock('../src/ide-mcp-bridge.js', () => ({
  initHeadlessMcpBridge: vi.fn(async () => {}),
}));

import { runHeadless } from '../src/headless.js';

const T0 = new Date('2026-01-01T00:00:00Z').getTime();
const PIVOT = '[MID-RUN CHECKPOINT';
const VERIFY = '[Verification Check]';

function captureStdout(): { events: Array<{ type: string; data: Record<string, unknown> }>; restore: () => void } {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    chunks.push(typeof chunk === 'string' ? chunk : String(chunk));
    return true;
  }) as typeof process.stdout.write);
  return {
    get events() {
      return chunks
        .join('')
        .split('\n')
        .filter(l => l.trim().startsWith('{'))
        .map(l => JSON.parse(l) as { type: string; data: Record<string, unknown> });
    },
    restore: () => spy.mockRestore(),
  };
}

type Step =
  | { tool: 'write_file' | 'edit_file' }
  | { tool: 'shell'; command: string }
  | { stop: true };

/**
 * Script the provider. Each tool step is followed by a tool result; `elapsedAfterTool`
 * (seconds since T0) moves the fake clock once that step's tool has executed, so the
 * next chat call sees the new time.
 */
function script(steps: Step[], elapsedAfterTool: number[] = []): Message[][] {
  const seen: Message[][] = [];
  let toolIdx = 0;
  for (const [i, step] of steps.entries()) {
    mockChat.mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
      seen.push(structuredClone(msgs));
      if ('stop' in step) {
        return { content: 'Done.', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 5 } };
      }
      const args = step.tool === 'shell'
        ? { command: step.command }
        : step.tool === 'edit_file'
          ? { path: 'app.py', old_string: 'a', new_string: 'b' }
          : { path: 'app.py', content: 'print(1)\n' };
      return {
        content: '',
        toolCalls: [{ id: `t${i}`, name: step.tool, arguments: args }],
        finishReason: 'tool_use',
        usage: { inputTokens: 10, outputTokens: 5 },
      };
    });
    if (!('stop' in step)) {
      const idx = toolIdx++;
      mockExecuteTool.mockImplementationOnce(async () => {
        const at = elapsedAfterTool[idx];
        if (at !== undefined) vi.setSystemTime(T0 + at * 1000);
        return { toolCallId: `t${i}`, result: step.tool === 'shell' ? 'All tests passed' : 'ok', isError: false } satisfies ToolResult;
      });
    }
  }
  return seen;
}

async function run(): Promise<{ code: number; events: Array<{ type: string; data: Record<string, unknown> }> }> {
  const cap = captureStdout();
  const code = await runHeadless({ provider: 'anthropic', model: 'claude-sonnet-4-6', prompt: 'build app.py', outputMode: 'json' });
  const events = cap.events;
  cap.restore();
  return { code, events };
}

const hasContent = (msgs: Message[], needle: string, role?: Message['role']): number =>
  msgs.filter(m => (role === undefined || m.role === role) && String(m.content).includes(needle)).length;

describe('Phase 2.3: mid-run pivot checkpoint and spec-checklist auto-verify', () => {
  const saved = {
    verify: process.env.CALLIOPE_AUTO_VERIFY,
    soft: process.env.CALLIOPE_SOFT_DEADLINE_SEC,
    pruning: process.env.CALLIOPE_TOOL_PRUNING,
  };

  beforeEach(() => {
    mockChat.mockReset();
    mockExecuteTool.mockReset();
    delete process.env.CALLIOPE_AUTO_VERIFY;
    delete process.env.CALLIOPE_SOFT_DEADLINE_SEC;
    delete process.env.CALLIOPE_TOOL_PRUNING;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const [key, val] of [
      ['CALLIOPE_AUTO_VERIFY', saved.verify],
      ['CALLIOPE_SOFT_DEADLINE_SEC', saved.soft],
      ['CALLIOPE_TOOL_PRUNING', saved.pruning],
    ] as const) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });

  describe('[MID-RUN CHECKPOINT]', () => {
    it('fires exactly once on a 600s run once 50% has elapsed, even while later turns stay in the window', async () => {
      process.env.CALLIOPE_SOFT_DEADLINE_SEC = '600';
      // Reads (shell, passing) avoid the auto-verify path; clock: 300s, 360s, 420s, 430s.
      const seen = script(
        [
          { tool: 'shell', command: 'ls' },
          { tool: 'shell', command: 'ls' },
          { tool: 'shell', command: 'ls' },
          { tool: 'shell', command: 'ls' },
          { stop: true },
        ],
        [300, 360, 420, 430],
      );

      const { code, events } = await run();

      expect(code).toBe(0);
      expect(seen).toHaveLength(5);
      const firing = seen.map((m, i) => (hasContent(m, PIVOT, 'system') > 0 ? i : -1)).filter(i => i >= 0);
      expect(firing).toEqual([1]); // the call made at 300s elapsed
      expect(events.some(e => e.type === 'status' && String(e.data.message).includes(PIVOT))).toBe(true);
    });

    it('fires on a run of exactly 120s once 60s have elapsed (threshold is inclusive)', async () => {
      process.env.CALLIOPE_SOFT_DEADLINE_SEC = '120';
      const seen = script([{ tool: 'shell', command: 'ls' }, { stop: true }], [60]);

      await run();

      expect(hasContent(seen[0]!, PIVOT)).toBe(0);
      expect(hasContent(seen[1]!, PIVOT, 'system')).toBe(1);
    });

    it('does not fire on a run shorter than 120s even past 50% elapsed', async () => {
      process.env.CALLIOPE_SOFT_DEADLINE_SEC = '119';
      const seen = script([{ tool: 'shell', command: 'ls' }, { stop: true }], [60]);

      const { events } = await run();

      expect(seen).toHaveLength(2);
      expect(seen.every(m => hasContent(m, PIVOT) === 0)).toBe(true);
      expect(events.some(e => e.type === 'status' && String(e.data.message).includes(PIVOT))).toBe(false);
    });

    it('does not fire on a long run before 50% has elapsed', async () => {
      process.env.CALLIOPE_SOFT_DEADLINE_SEC = '600';
      const seen = script([{ tool: 'shell', command: 'ls' }, { stop: true }], [240]);

      await run();

      expect(seen).toHaveLength(2);
      expect(seen.every(m => hasContent(m, PIVOT) === 0)).toBe(true);
    });
  });

  describe('[Verification Check] auto-verify nudge', () => {
    it('injects the spec-checklist instructions as a user message after an unverified code edit', async () => {
      const seen = script([{ tool: 'write_file' }, { stop: true }, { stop: true }]);

      const { code } = await run();

      expect(code).toBe(0);
      expect(seen).toHaveLength(3);
      const nudge = seen[2]!.at(-1);
      expect(nudge?.role).toBe('user');
      const text = String(nudge?.content);
      expect(text).toContain(VERIFY);
      expect(text).toContain('app.py');
      expect(text).toContain('Re-read the original task requirements line-by-line');
      expect(text).toContain('end-to-end and edge-case verification');
    });

    it('fires at most once per run, even after a second unverified edit', async () => {
      const seen = script([{ tool: 'write_file' }, { stop: true }, { tool: 'edit_file' }, { stop: true }]);

      const { code, events } = await run();

      expect(code).toBe(0);
      expect(mockChat).toHaveBeenCalledTimes(4);
      expect(hasContent(seen[3]!, VERIFY, 'user')).toBe(1);
      expect(events.filter(e => e.type === 'status' && String(e.data.message).includes('[AUTO-VERIFY]'))).toHaveLength(1);
    });

    it('does not fire when the model answers without any mutating tool call', async () => {
      const seen = script([{ stop: true }]);

      await run();

      expect(seen).toHaveLength(1);
      expect(mockChat).toHaveBeenCalledTimes(1);
    });

    it.each(['0', 'off', 'false'])('does not fire when CALLIOPE_AUTO_VERIFY=%s', async (value) => {
      process.env.CALLIOPE_AUTO_VERIFY = value;
      const seen = script([{ tool: 'write_file' }, { stop: true }]);

      const { events } = await run();

      expect(mockChat).toHaveBeenCalledTimes(2);
      expect(seen.every(m => hasContent(m, VERIFY) === 0)).toBe(true);
      expect(events.some(e => e.type === 'status' && String(e.data.message).includes('[AUTO-VERIFY]'))).toBe(false);
    });
  });
});
