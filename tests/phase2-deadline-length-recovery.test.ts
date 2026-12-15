import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Message, ToolCall, ToolResult } from '../src/types.js';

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
    {
      name: 'shell',
      description: 'Run shell',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' }, timeout_ms: { type: 'number' } },
        required: ['command'],
      },
    },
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

describe('Phase 2 harness fixes: soft-deadline shell timeout cap and truncated tool-call recovery', () => {
  const savedSoftDeadline = process.env.CALLIOPE_SOFT_DEADLINE_SEC;

  beforeEach(() => {
    mockChat.mockReset();
    mockExecuteTool.mockReset();
    delete process.env.CALLIOPE_SOFT_DEADLINE_SEC;
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (savedSoftDeadline === undefined) delete process.env.CALLIOPE_SOFT_DEADLINE_SEC;
    else process.env.CALLIOPE_SOFT_DEADLINE_SEC = savedSoftDeadline;
  });

  it('caps shell timeout_ms to remaining CALLIOPE_SOFT_DEADLINE_SEC headroom so wrap-up can still fire', async () => {
    process.env.CALLIOPE_SOFT_DEADLINE_SEC = '60';
    mockChat
      .mockResolvedValueOnce({
        content: '',
        finishReason: 'tool_use',
        toolCalls: [{ id: 'tc1', name: 'shell', arguments: { command: 'python3 train.py', timeout_ms: 600000 } }],
        usage: { inputTokens: 100, outputTokens: 20 },
      })
      .mockResolvedValueOnce({
        content: 'Wrapped up cleanly.',
        finishReason: 'stop',
        usage: { inputTokens: 150, outputTokens: 20 },
      });
    mockExecuteTool.mockResolvedValueOnce({
      toolCallId: 'tc1',
      result: 'done',
      isError: false,
    } satisfies ToolResult);

    const code = await runHeadless({ prompt: 'Train model', outputMode: 'json', provider: 'anthropic', model: 'claude-sonnet-4-6' });
    expect(code).toBe(0);
    expect(mockExecuteTool).toHaveBeenCalledOnce();
    const calledTool = mockExecuteTool.mock.calls[0]![0] as ToolCall;
    const passedDefaultTimeout = mockExecuteTool.mock.calls[0]![2] as number;
    expect(typeof calledTool.arguments.timeout_ms).toBe('number');
    expect(calledTool.arguments.timeout_ms as number).toBeLessThanOrEqual(46_000);
    expect(calledTool.arguments.timeout_ms as number).toBeGreaterThanOrEqual(15_000);
    expect(passedDefaultTimeout).toBeLessThanOrEqual(46_000);
  });

  it('gives explicit chunking feedback on truncatedToolCalls and disables thinking on repeated length continuations even with preamble text', async () => {
    mockChat
      .mockResolvedValueOnce({
        content: '',
        finishReason: 'length',
        truncatedToolCalls: true,
        usage: { inputTokens: 100, outputTokens: 16384 },
      })
      .mockResolvedValueOnce({
        content: 'Let me analyze the cipher carefully.',
        finishReason: 'length',
        truncatedToolCalls: true,
        usage: { inputTokens: 150, outputTokens: 16384 },
      })
      .mockResolvedValueOnce({
        content: 'Solved incrementally.',
        finishReason: 'stop',
        usage: { inputTokens: 200, outputTokens: 50 },
      });

    const code = await runHeadless({ prompt: 'Solve cipher', outputMode: 'json', provider: 'anthropic', model: 'claude-sonnet-4-6' });
    expect(code).toBe(0);
    expect(mockChat).toHaveBeenCalledTimes(3);

    // Call 2 should receive explicit truncated-tool-call chunking guidance
    const call2Messages = mockChat.mock.calls[1]![1] as Message[];
    const lastUser2 = [...call2Messages].reverse().find(m => m.role === 'user');
    expect(String(lastUser2?.content)).toContain('truncated tool call was discarded');
    expect(String(lastUser2?.content)).toContain('smaller incremental');

    // Call 3 (after 2nd length continuation with non-empty preamble) should pass disableThinking: true
    const call3Opts = mockChat.mock.calls[2]![6] as { disableThinking?: boolean } | undefined;
    expect(call3Opts?.disableThinking).toBe(true);
  });
});
