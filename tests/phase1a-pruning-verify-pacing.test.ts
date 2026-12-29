import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Message, ToolResult } from '../src/types.js';
import { pruneStaleToolOutputs } from '../src/runtime/tool-pruning.js';

const mockChat = vi.fn();
const mockExecuteTool = vi.fn();
const mockGetDiscoveredModels = vi.fn<() => Array<Record<string, unknown>> | undefined>(() => undefined);

vi.mock('../src/providers/index.js', () => ({
  chat: (...args: unknown[]) => mockChat(...args),
  selectProvider: (p: string) => (p === 'auto' ? 'anthropic' : p),
  ProviderUnavailableError: class extends Error {},
}));

vi.mock('../src/tools.js', () => ({
  checkToolBoundary: vi.fn(() => undefined),
  TOOLS: [],
  getTools: () => [
    { name: 'read_file', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
    { name: 'edit_file', description: 'Edit file', parameters: { type: 'object', properties: { path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } }, required: ['path', 'old_string', 'new_string'] } },
    { name: 'write_file', description: 'Write file', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
    { name: 'shell', description: 'Run shell', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
  ],
  executeTool: (...args: unknown[]) => mockExecuteTool(...args),
}));

vi.mock('../src/model-detection.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/model-detection.js')>(),
  getDiscoveredModels: () => mockGetDiscoveredModels(),
}));

vi.mock('../src/ide-mcp-bridge.js', () => ({
  initHeadlessMcpBridge: vi.fn(async () => {}),
}));

import { runHeadless } from '../src/headless.js';

function captureStdout(): { events: Array<{ type: string; data: Record<string, unknown> }>; restore: () => void } {
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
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
    restore: () => {
      spy.mockRestore();
      void origWrite;
    },
  };
}

describe('Phase 1A: tool-output pruning, pre-completion verification gate, and adaptive effort / soft deadline', () => {
  const savedPruning = process.env.CALLIOPE_TOOL_PRUNING;
  const savedVerify = process.env.CALLIOPE_AUTO_VERIFY;
  const savedSoftDeadline = process.env.CALLIOPE_SOFT_DEADLINE_SEC;

  beforeEach(() => {
    mockChat.mockReset();
    mockExecuteTool.mockReset();
    mockGetDiscoveredModels.mockReturnValue([
      { id: 'claude-sonnet-4-6', reasoningEfforts: ['low', 'medium', 'high'] },
    ]);
    delete process.env.CALLIOPE_TOOL_PRUNING;
    delete process.env.CALLIOPE_AUTO_VERIFY;
    delete process.env.CALLIOPE_SOFT_DEADLINE_SEC;
  });

  afterEach(() => {
    if (savedPruning === undefined) delete process.env.CALLIOPE_TOOL_PRUNING;
    else process.env.CALLIOPE_TOOL_PRUNING = savedPruning;
    if (savedVerify === undefined) delete process.env.CALLIOPE_AUTO_VERIFY;
    else process.env.CALLIOPE_AUTO_VERIFY = savedVerify;
    if (savedSoftDeadline === undefined) delete process.env.CALLIOPE_SOFT_DEADLINE_SEC;
    else process.env.CALLIOPE_SOFT_DEADLINE_SEC = savedSoftDeadline;
  });

  it('prunes stale bulky tool outputs in batched watermarks while keeping recent tools verbatim and prefix cache-stable', () => {
    const bigBody = (n: number) =>
      Array.from({ length: 60 }, (_, idx) => `tool_${n}_line_${idx + 1}: ${'x'.repeat(40)}`).join('\n');

    const buildHistory = (toolCount: number): Message[] => {
      const msgs: Message[] = [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'task' },
      ];
      for (let i = 1; i <= toolCount; i++) {
        msgs.push({
          role: 'assistant',
          content: '',
          toolCalls: [{ id: `tc_${i}`, name: 'shell', arguments: { command: `cmd_${i}` } }],
        });
        msgs.push({ role: 'tool', toolCallId: `tc_${i}`, content: bigBody(i) });
      }
      return msgs;
    };

    const smallOpts = { batchStride: 6, minCharsToPrune: 1500, minTotalSavedChars: 0 };

    // Under keepRecent + batchStride (8 + 6 = 14): zero pruning.
    const h13 = buildHistory(13);
    const r13 = pruneStaleToolOutputs(h13, smallOpts);
    expect(r13.prunedCount).toBe(0);
    expect(r13.messages).toBe(h13);

    // At 14 tools: first batch of 6 pruned; last 8 kept verbatim; original array unmutated.
    const h14 = buildHistory(14);
    const r14 = pruneStaleToolOutputs(h14, smallOpts);
    expect(r14.prunedCount).toBe(6);
    expect(r14.savedChars).toBeGreaterThan(10_000);
    expect(String(h14[3]!.content)).not.toContain('[pruned tool output:');
    expect(String(r14.messages[3]!.content)).toContain('[pruned tool output: 60 lines');
    expect(String(r14.messages[3]!.content)).toContain('tool_1_line_1');
    expect(String(r14.messages[3]!.content)).toContain('tool_1_line_60');
    // 7th tool message (index 15) stays verbatim.
    expect(String(r14.messages[15]!.content)).not.toContain('[pruned tool output:');

    // At 18 tools: watermark still 6 (floor((18-8)/6)*6 === 6), so prefix matches r14 byte-for-byte!
    const h18 = buildHistory(18);
    const r18 = pruneStaleToolOutputs(h18, smallOpts);
    expect(r18.prunedCount).toBe(6);
    expect(r18.messages[3]!.content).toBe(r14.messages[3]!.content);

    // Image blocks in stale tool messages are pruned to text stubs.
    const hImg = buildHistory(14);
    hImg[3] = {
      role: 'tool',
      toolCallId: 'tc_1',
      content: [
        { type: 'text', text: '[image: plot.png]' },
        { type: 'image', mediaType: 'image/png', data: 'A'.repeat(4000) },
      ],
    };
    const rImg = pruneStaleToolOutputs(hImg, smallOpts);
    expect(Array.isArray(rImg.messages[3]!.content)).toBe(true);
    expect(JSON.stringify(rImg.messages[3]!.content)).toContain('pruned prior image attachment');
    expect(JSON.stringify(rImg.messages[3]!.content)).not.toContain('AAAA');
  });

  it('injects at most one pre-completion verification turn when code files are mutated without a passing check afterward', async () => {
    const seenMessages: Message[][] = [];
    mockChat
      .mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
        seenMessages.push(structuredClone(msgs));
        return {
          content: '',
          toolCalls: [{ id: 'w1', name: 'write_file', arguments: { path: 'app.py', content: 'print(1)\n' } }],
          finishReason: 'tool_use',
          usage: { inputTokens: 30, outputTokens: 15 },
        };
      })
      .mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
        seenMessages.push(structuredClone(msgs));
        return {
          content: 'Done! Wrote app.py.',
          finishReason: 'stop',
          usage: { inputTokens: 40, outputTokens: 12 },
        };
      })
      .mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
        seenMessages.push(structuredClone(msgs));
        return {
          content: '',
          toolCalls: [{ id: 's1', name: 'shell', arguments: { command: 'python3 app.py' } }],
          finishReason: 'tool_use',
          usage: { inputTokens: 50, outputTokens: 15 },
        };
      })
      .mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
        seenMessages.push(structuredClone(msgs));
        return {
          content: 'Verified: python3 app.py printed 1.',
          finishReason: 'stop',
          usage: { inputTokens: 60, outputTokens: 15 },
        };
      });

    mockExecuteTool
      .mockResolvedValueOnce({ toolCallId: 'w1', result: 'Wrote app.py', isError: false } satisfies ToolResult)
      .mockResolvedValueOnce({ toolCallId: 's1', result: '1\n', isError: false } satisfies ToolResult);

    const cap = captureStdout();
    const code = await runHeadless({ provider: 'anthropic', model: 'claude-sonnet-4-6', prompt: 'create app.py', outputMode: 'json' });
    const events = cap.events;
    cap.restore();

    expect(code).toBe(0);
    expect(seenMessages).toHaveLength(4);
    const verifyPrompt = seenMessages[2]!.at(-1);
    expect(verifyPrompt?.role).toBe('user');
    expect(String(verifyPrompt?.content)).toContain('[Verification Check]');
    expect(String(verifyPrompt?.content)).toContain('app.py');
    expect(events.some(e => e.type === 'status' && String(e.data.message).includes('[AUTO-VERIFY]'))).toBe(true);
  });

  it('does not inject an auto-verify turn if a passing non-trivial shell check ran after the last code edit', async () => {
    mockChat
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'w1', name: 'edit_file', arguments: { path: 'lib.ts', old_string: 'a', new_string: 'b' } }],
        finishReason: 'tool_use',
        usage: { inputTokens: 20, outputTokens: 10 },
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 's1', name: 'shell', arguments: { command: 'npm test' } }],
        finishReason: 'tool_use',
        usage: { inputTokens: 25, outputTokens: 10 },
      })
      .mockResolvedValueOnce({
        content: 'Tests passed.',
        finishReason: 'stop',
        usage: { inputTokens: 30, outputTokens: 10 },
      });

    mockExecuteTool
      .mockResolvedValueOnce({ toolCallId: 'w1', result: 'Edited lib.ts', isError: false })
      .mockResolvedValueOnce({ toolCallId: 's1', result: 'All 12 tests passed', isError: false });

    const cap = captureStdout();
    const code = await runHeadless({ provider: 'anthropic', model: 'claude-sonnet-4-6', prompt: 'fix lib.ts', outputMode: 'json' });
    const events = cap.events;
    cap.restore();

    expect(code).toBe(0);
    expect(mockChat).toHaveBeenCalledTimes(3);
    expect(events.some(e => e.type === 'status' && String(e.data.message).includes('[AUTO-VERIFY]'))).toBe(false);
  });

  it('escalates reasoningEffort to high for one recovery turn after LOOP GUARD when live discovery confirms support', async () => {
    mockGetDiscoveredModels.mockReturnValue([
      { id: 'claude-sonnet-4-6', reasoningEfforts: ['low', 'medium', 'high'] },
    ]);

    for (let i = 1; i <= 3; i++) {
      mockChat.mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: `f${i}`, name: 'shell', arguments: { command: `bad_${i}` } }],
        finishReason: 'tool_use',
        usage: { inputTokens: 20, outputTokens: 10 },
      });
      mockExecuteTool.mockResolvedValueOnce({ toolCallId: `f${i}`, result: 'Exit code 1\nboom', isError: false });
    }
    mockChat
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'ok1', name: 'shell', arguments: { command: 'good_cmd' } }],
        finishReason: 'tool_use',
        usage: { inputTokens: 25, outputTokens: 10 },
      })
      .mockResolvedValueOnce({
        content: 'Recovered.',
        finishReason: 'stop',
        usage: { inputTokens: 30, outputTokens: 10 },
      });
    mockExecuteTool.mockResolvedValueOnce({ toolCallId: 'ok1', result: 'ok\n', isError: false });

    const cap = captureStdout();
    const code = await runHeadless({ provider: 'anthropic', model: 'claude-sonnet-4-6', prompt: 'debug', outputMode: 'json' });
    const events = cap.events;
    cap.restore();

    expect(code).toBe(0);
    const call3Opts = mockChat.mock.calls[2]?.[6] as { reasoningEffort?: string } | undefined;
    const call4Opts = mockChat.mock.calls[3]?.[6] as { reasoningEffort?: string } | undefined;
    const call5Opts = mockChat.mock.calls[4]?.[6] as { reasoningEffort?: string } | undefined;
    expect(call3Opts?.reasoningEffort).toBeUndefined();
    expect(call4Opts?.reasoningEffort).toBe('high');
    expect(call5Opts?.reasoningEffort).toBeUndefined();
    expect(events.some(e => e.type === 'status' && String(e.data.message).includes('[ADAPTIVE EFFORT]'))).toBe(true);
  });

  it('wires CALLIOPE_SOFT_DEADLINE_SEC into soft budget wrap-up without hard-killing the run', async () => {
    process.env.CALLIOPE_SOFT_DEADLINE_SEC = '30';
    const seenMessages: Message[][] = [];
    // Wait: threshold is max(20s, 30s * 0.15) = 20s; simulate started time by advancing Date.now on turn 2.
    const realNow = Date.now;
    let offsetMs = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs);
    try {
      mockChat
        .mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
          seenMessages.push(structuredClone(msgs));
          offsetMs = 15_000; // 15s remaining <= 20s threshold
          return {
            content: '',
            toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'a.txt' } }],
            finishReason: 'tool_use',
            usage: { inputTokens: 20, outputTokens: 10 },
          };
        })
        .mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
          seenMessages.push(structuredClone(msgs));
          return { content: 'Wrapped up cleanly.', finishReason: 'stop', usage: { inputTokens: 25, outputTokens: 10 } };
        });
      mockExecuteTool.mockResolvedValueOnce({ toolCallId: 'r1', result: 'hello', isError: false });

      const cap = captureStdout();
      const code = await runHeadless({ provider: 'anthropic', model: 'claude-sonnet-4-6', prompt: 'work', outputMode: 'json' });
      const events = cap.events;
      cap.restore();

      expect(events.filter(e => e.type === 'error')).toEqual([]);
      expect(code).toBe(0);
      expect(seenMessages[1]!.some(m => m.role === 'user' && String(m.content).includes('[BUDGET WRAP-UP:'))).toBe(true);
      expect(events.some(e => e.type === 'status' && String(e.data.message).includes('[BUDGET WRAP-UP:'))).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
