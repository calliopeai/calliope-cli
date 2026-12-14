import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Message, ToolResult } from '../src/types.js';
import { ProviderRefusalError } from '../src/errors.js';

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
    { name: 'write_file', description: 'Write file', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
    { name: 'shell', description: 'Run shell', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
  ],
  executeTool: (...args: unknown[]) => mockExecuteTool(...args),
}));

vi.mock('../src/model-detection.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/model-detection.js')>(),
  getDiscoveredModels: () => [
    { id: 'claude-sonnet-4-6', reasoningEfforts: ['low', 'medium', 'high'] },
    { id: 'gpt-5.4', reasoningEfforts: ['low', 'medium', 'high'] },
  ],
}));

vi.mock('../src/ide-mcp-bridge.js', () => ({
  initHeadlessMcpBridge: vi.fn(async () => {}),
}));

import { runHeadless, parseHeadlessCouncil } from '../src/headless.js';

function captureStdout(): { events: Array<{ type: string; data: Record<string, unknown> }>; restore: () => void } {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    chunks.push(typeof chunk === 'string' ? chunk : String(chunk));
    return true;
  }) as typeof process.stdout.write);
  return {
    get events() {
      return chunks.join('').split('\n').filter(l => l.trim().startsWith('{')).map(l => JSON.parse(l) as { type: string; data: Record<string, unknown> });
    },
    restore: () => spy.mockRestore(),
  };
}

describe('Phase 1.6: opt-in multi-model escalation and council verification (#618)', () => {
  beforeEach(() => {
    mockChat.mockReset();
    mockExecuteTool.mockReset();
  });

  it('parses --escalate-model and --verify-model cleanly and rejects invalid specs', () => {
    expect(parseHeadlessCouncil([], {})).toEqual({});
    expect(parseHeadlessCouncil(['--escalate-model', 'openai/gpt-5.4', '--verify-model=anthropic/claude-opus-4-6'], {})).toEqual({
      escalateModel: { provider: 'openai', model: 'gpt-5.4' },
      verifyModel: { provider: 'anthropic', model: 'claude-opus-4-6' },
    });
    expect(parseHeadlessCouncil([], { CALLIOPE_ESCALATE_MODEL: 'google/gemini-2.5-pro' })).toEqual({
      escalateModel: { provider: 'google', model: 'gemini-2.5-pro' },
    });
    expect(() => parseHeadlessCouncil(['--escalate-model', 'badformat'], {})).toThrow('<provider>/<model>');
    expect(() => parseHeadlessCouncil(['--verify-model', 'bogus/foo'], {})).toThrow('unsupported provider');
  });

  it('escalates stuck LOOP GUARD recovery turn and ProviderRefusalError to escalateModel and accounts combined cost', async () => {
    for (let i = 1; i <= 3; i++) {
      mockChat.mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: `f${i}`, name: 'shell', arguments: { command: `fail_${i}` } }],
        finishReason: 'tool_use',
        usage: { inputTokens: 100, outputTokens: 20 },
      });
      mockExecuteTool.mockResolvedValueOnce({ toolCallId: `f${i}`, result: 'Exit code 1\nerr', isError: false });
    }
    // 4th call should escalate to openai/gpt-5.4
    mockChat.mockResolvedValueOnce({
      content: 'Resolved via escalated model.',
      finishReason: 'stop',
      usage: { inputTokens: 200, outputTokens: 40 },
    });

    const cap = captureStdout();
    const code = await runHeadless({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      prompt: 'fix build',
      outputMode: 'json',
      escalateModel: { provider: 'openai', model: 'gpt-5.4' },
    });
    const events = cap.events;
    cap.restore();

    expect(events.filter(e => e.type === "error" || String(e.data?.message).includes("COUNCIL"))).toEqual([]); expect(code).toBe(0);
    expect(mockChat.mock.calls[3]?.[0]).toBe('openai');
    expect(mockChat.mock.calls[3]?.[3]).toBe('gpt-5.4');
    expect(events.some(e => e.type === 'status' && String(e.data.message).includes('[MODEL ESCALATION]'))).toBe(true);
    const done = events.find(e => e.type === 'done')?.data;
    expect(done?.inputTokens).toBe(500);
    expect(done?.outputTokens).toBe(100);

    // Also verify refusal escalation
    mockChat.mockReset();
    mockChat
      .mockRejectedValueOnce(new ProviderRefusalError())
      .mockResolvedValueOnce({ content: 'Handled cleanly on fallback.', finishReason: 'stop', usage: { inputTokens: 50, outputTokens: 20 } });
    const cap2 = captureStdout();
    const code2 = await runHeadless({
      provider: 'openai',
      model: 'gpt-5.4',
      prompt: 'security filter test',
      outputMode: 'json',
      escalateModel: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
    });
    cap2.restore();
    expect(code2).toBe(0);
    expect(mockChat.mock.calls[1]?.[0]).toBe('anthropic');
    expect(mockChat.mock.calls[1]?.[3]).toBe('claude-sonnet-4-6');
  });

  it('runs independent verifyModel review on mutated work and injects defect feedback once on FAIL', async () => {
    const seenMsgs: Message[][] = [];
    mockChat
      .mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
        seenMsgs.push(structuredClone(msgs));
        return {
          content: '',
          toolCalls: [{ id: 'w1', name: 'write_file', arguments: { path: 'solver.py', content: 'x=1\n' } }],
          finishReason: 'tool_use',
          usage: { inputTokens: 50, outputTokens: 10 },
        };
      })
      .mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
        seenMsgs.push(structuredClone(msgs));
        return {
          content: '',
          toolCalls: [{ id: 's1', name: 'shell', arguments: { command: 'python3 solver.py' } }],
          finishReason: 'tool_use',
          usage: { inputTokens: 50, outputTokens: 10 },
        };
      })
      .mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
        seenMsgs.push(structuredClone(msgs));
        return { content: 'Done!', finishReason: 'stop', usage: { inputTokens: 50, outputTokens: 10 } };
      })
      // 4th call: independent verifier model flags a defect
      .mockImplementationOnce(async (provider: unknown, msgs: Message[], _t: unknown, model: unknown) => {
        seenMsgs.push(structuredClone(msgs));
        expect(provider).toBe('openai');
        expect(model).toBe('gpt-5.4');
        return { content: 'FAIL: solver.py prints nothing and misses CLI arg parsing.', finishReason: 'stop', usage: { inputTokens: 80, outputTokens: 20 } };
      })
      // 5th call: primary model fixes and completes
      .mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
        seenMsgs.push(structuredClone(msgs));
        return { content: 'Fixed CLI parsing and verified output.', finishReason: 'stop', usage: { inputTokens: 90, outputTokens: 25 } };
      });

    mockExecuteTool
      .mockResolvedValueOnce({ toolCallId: 'w1', result: 'Wrote solver.py', isError: false } satisfies ToolResult)
      .mockResolvedValueOnce({ toolCallId: 's1', result: '(no output)', isError: false } satisfies ToolResult);

    const cap = captureStdout();
    const code = await runHeadless({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      prompt: 'write solver.py',
      outputMode: 'json',
      verifyModel: { provider: 'openai', model: 'gpt-5.4' },
    });
    const events = cap.events;
    cap.restore();

    expect(code).toBe(0);
    expect(mockChat).toHaveBeenCalledTimes(5);
    expect(String(seenMsgs[4]!.at(-1)?.content)).toContain('Independent Verifier Feedback (openai/gpt-5.4)');
    expect(String(seenMsgs[4]!.at(-1)?.content)).toContain('misses CLI arg parsing');
    expect(events.some(e => e.type === 'status' && String(e.data.message).includes('[COUNCIL VERIFY]'))).toBe(true);
  });
});
