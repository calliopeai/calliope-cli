import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calliope-resume-runs-'));

vi.mock('../src/config.js', async original => ({
  ...await original<typeof import('../src/config.js')>(),
  default: {},
  get: vi.fn((key: string) => {
    if (key === 'maxIterations') return 10;
    if (key === 'audit') return { enabled: true, dir: runsDir };
    return undefined;
  }),
  getConfig: vi.fn(() => ({})),
  getApiKey: vi.fn(),
  getBaseUrl: vi.fn(),
  getConfiguredProviders: vi.fn(() => []),
}));

const mockChat = vi.fn();
const mockExecuteTool = vi.fn();

vi.mock('../src/providers/index.js', () => ({
  chat: (...args: unknown[]) => mockChat(...args),
  selectProvider: (p: string) => p || 'anthropic',
}));

const mockGetTools = vi.fn(() => [
  { name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } },
  { name: 'shell', description: 'shell', parameters: { type: 'object', properties: {} } },
  { name: 'create_plan', description: 'plan', parameters: { type: 'object', properties: {} } },
  { name: 'ask_question', description: 'ask', parameters: { type: 'object', properties: {} } },
]);

vi.mock('../src/tools.js', () => ({
  checkToolBoundary: vi.fn(() => undefined),
  TOOLS: [],
  executeTool: (...args: unknown[]) => mockExecuteTool(...args),
  getTools: () => mockGetTools(),
}));

vi.mock('../src/types.js', () => ({
  getSystemPrompt: vi.fn(() => 'You are a helpful assistant.'),
  DEFAULT_MODELS: { anthropic: 'claude-sonnet-4-6' },
  calculateCost: vi.fn((_model: string, input: number, output: number) => (input + output) * 0.0001),
}));

vi.mock('../src/memory.js', () => ({
  buildMemoryContext: vi.fn(() => ''),
}));

vi.mock('../src/routing/index.js', async importActual => ({
  ...await importActual<typeof import('../src/routing/index.js')>(),
  selectRoute: (await import('./helpers/route-fixture.js')).fixtureRoute,
}));

import { runHeadless } from '../src/headless.js';
import { readSessionConversation } from '../src/storage.js';
import type { Message } from '../src/types.js';

function captureStdout(): { events: Array<Record<string, unknown>>; restore: () => void } {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  return {
    get events() {
      return chunks
        .join('')
        .split('\n')
        .filter(line => line.trim().startsWith('{'))
        .map(line => JSON.parse(line) as Record<string, unknown>);
    },
    restore() {
      spy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

describe('headless --resume, retry visibility, and soft budget wrap-up', () => {
  beforeEach(() => {
    mockChat.mockReset();
    mockExecuteTool.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resumes a prior headless session preserving conversation history', async () => {
    mockChat.mockResolvedValueOnce({
      content: 'Turn 1 discovered file src/foo.ts',
      finishReason: 'stop',
      usage: { inputTokens: 100, outputTokens: 20 },
    });

    const turn1 = captureStdout();
    const code1 = await runHeadless({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      prompt: 'Inspect src/foo.ts',
      outputMode: 'json',
    });
    const turn1Events = turn1.events;
    turn1.restore();
    expect(code1).toBe(0);

    const sessionEvent = turn1Events.find(e => e.type === 'status' && typeof (e.data as { sessionId?: unknown })?.sessionId === 'string');
    const sessionId = (sessionEvent?.data as { sessionId: string }).sessionId;
    expect(sessionId).toBeTruthy();

    let seenMessages: Message[] = [];
    mockChat.mockImplementationOnce(async (_provider: unknown, messages: Message[]) => {
      seenMessages = messages.slice();
      return {
        content: 'Turn 2 edited src/foo.ts',
        finishReason: 'stop',
        usage: { inputTokens: 150, outputTokens: 25 },
      };
    });

    const turn2 = captureStdout();
    const code2 = await runHeadless({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      prompt: 'Now apply the fix',
      resumeSessionId: sessionId,
      outputMode: 'json',
    });
    const turn2Events = turn2.events;
    turn2.restore();
    expect(code2).toBe(0);

    // Turn 2 received Turn 1's user + assistant messages plus the new follow-up.
    const roles = seenMessages.map(m => m.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'user']);
    expect(seenMessages[1]?.content).toBe('Inspect src/foo.ts');
    expect(seenMessages[2]?.content).toBe('Turn 1 discovered file src/foo.ts');
    expect(seenMessages[3]?.content).toBe('Now apply the fix');

    // Status event reports resume and saved conversation contains both turns.
    expect(turn2Events.some(e => e.type === 'status' && (e.data as { resumedSessionId?: string }).resumedSessionId === sessionId)).toBe(true);
    const saved = readSessionConversation(sessionId);
    expect(saved.messages.filter(m => m.role === 'assistant')).toHaveLength(2);
  });

  it('exits 2 cleanly when --resume points to a missing session', async () => {
    const cap = captureStdout();
    const code = await runHeadless({
      provider: 'anthropic',
      prompt: 'continue',
      resumeSessionId: 'session_does_not_exist_99999',
      outputMode: 'json',
    });
    const events = cap.events;
    cap.restore();
    expect(code).toBe(2);
    expect(events.some(e => e.type === 'error')).toBe(true);
  });

  it('emits structured status JSON events when provider retries occur', async () => {
    mockChat.mockImplementationOnce(async (_provider: unknown, _messages: unknown, _tools: unknown, _model: unknown, _onToken: unknown, onRetry?: (attempt: number, error: Error, delayMs: number) => void) => {
      onRetry?.(1, Object.assign(new Error('429 rate limit exceeded'), { status: 429 }), 4000);
      return {
        content: 'Recovered after retry',
        finishReason: 'stop',
        usage: { inputTokens: 50, outputTokens: 10 },
      };
    });

    const cap = captureStdout();
    const code = await runHeadless({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      prompt: 'hi',
      outputMode: 'json',
    });
    const events = cap.events;
    cap.restore();
    expect(code).toBe(0);
    const retryEvent = events.find(e => e.type === 'status' && (e.data as { retrying?: boolean }).retrying === true);
    expect(retryEvent).toBeDefined();
    expect(retryEvent?.data).toMatchObject({ retrying: true, attempt: 1, delayMs: 4000, category: 'rate_limit' });
  });

  it('injects an ephemeral soft budget wrap-up reminder without mutating saved history', async () => {
    const seenPerCall: Message[][] = [];
    // Call 1 spends $0.85 of a $1.00 budget (85% -> triggers <=20% remaining wrap-up on Call 2).
    mockChat
      .mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
        seenPerCall.push(msgs.slice());
        return {
          content: '',
          toolCalls: [{ id: 'tc1', name: 'read_file', arguments: { path: 'a.ts' } }],
          finishReason: 'tool_use',
          usage: { inputTokens: 8000, outputTokens: 500 }, // 8500 * 0.0001 = $0.85
        };
      })
      .mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
        seenPerCall.push(msgs.slice());
        return {
          content: 'Wrapped up cleanly before hitting cap.',
          finishReason: 'stop',
          usage: { inputTokens: 500, outputTokens: 100 }, // +$0.06 = $0.91 <= $1.00
        };
      });

    mockExecuteTool.mockResolvedValueOnce({ toolCallId: 'tc1', result: 'file contents' });

    const cap = captureStdout();
    const code = await runHeadless({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      prompt: 'check a.ts',
      maxCost: 1.0,
      outputMode: 'json',
    });
    const events = cap.events;
    cap.restore();
    expect(code).toBe(0);

    // Call 1 had no wrap-up notice; Call 2 received the ephemeral trailing user wrap-up notice (cache-safe).
    expect(seenPerCall[0]?.some(m => typeof m.content === 'string' && m.content.includes('BUDGET WRAP-UP'))).toBe(false);
    expect(seenPerCall[1]?.some(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes('BUDGET WRAP-UP'))).toBe(true);

    // Status warning was emitted, and persisted conversation does NOT contain the ephemeral system reminder.
    expect(events.some(e => e.type === 'status' && String((e.data as { message?: string }).message).includes('BUDGET WRAP-UP'))).toBe(true);
    const sessionId = (events.find(e => e.type === 'status' && typeof (e.data as { sessionId?: unknown }).sessionId === 'string')?.data as { sessionId: string }).sessionId;
    const saved = readSessionConversation(sessionId);
    expect(saved.messages.some(m => typeof m.content === 'string' && m.content.includes('BUDGET WRAP-UP'))).toBe(false);
  });

  it('hides create_plan and ask_question in non-interactive headless mode, keeping ask_question only with answerQuestion', async () => {
    let toolsWithoutHost: string[] = [];
    mockChat.mockImplementationOnce(async (_p: unknown, _m: unknown, tools: Array<{ name: string }>) => {
      toolsWithoutHost = tools.map(t => t.name);
      return { content: 'done', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 5 } };
    });

    const cap1 = captureStdout();
    expect(await runHeadless({ provider: 'anthropic', model: 'claude-sonnet-4-6', prompt: 'work', outputMode: 'json' })).toBe(0);
    cap1.restore();
    expect(toolsWithoutHost).toContain('read_file');
    expect(toolsWithoutHost).toContain('shell');
    expect(toolsWithoutHost).not.toContain('create_plan');
    expect(toolsWithoutHost).not.toContain('ask_question');

    let toolsWithHost: string[] = [];
    mockChat.mockImplementationOnce(async (_p: unknown, _m: unknown, tools: Array<{ name: string }>) => {
      toolsWithHost = tools.map(t => t.name);
      return { content: 'done', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 5 } };
    });

    const cap2 = captureStdout();
    expect(await runHeadless({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      prompt: 'work',
      outputMode: 'json',
      answerQuestion: async () => 'yes',
    })).toBe(0);
    cap2.restore();
    expect(toolsWithHost).not.toContain('create_plan');
    expect(toolsWithHost).toContain('ask_question');
  });

  it('injects an ephemeral LOOP GUARD nudge after 3 consecutive failing tool calls', async () => {
    const seenPerCall: Message[][] = [];
    for (let i = 1; i <= 3; i++) {
      mockChat.mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
        seenPerCall.push(msgs.slice());
        return {
          content: '',
          toolCalls: [{ id: `tc${i}`, name: 'shell', arguments: { command: `fail_${i}` } }],
          finishReason: 'tool_use',
          usage: { inputTokens: 20, outputTokens: 10 },
        };
      });
      mockExecuteTool.mockResolvedValueOnce({ toolCallId: `tc${i}`, result: 'Exit code 1\nError: listen EPERM', isError: false });
    }
    mockChat.mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
      seenPerCall.push(msgs.slice());
      return { content: 'Switched strategy and succeeded.', finishReason: 'stop', usage: { inputTokens: 20, outputTokens: 10 } };
    });

    const cap = captureStdout();
    const code = await runHeadless({ provider: 'anthropic', model: 'claude-sonnet-4-6', prompt: 'test server', outputMode: 'json' });
    const events = cap.events;
    cap.restore();

    expect(code).toBe(0);
    expect(seenPerCall[2]?.some(m => typeof m.content === 'string' && m.content.includes('LOOP GUARD'))).toBe(false);
    expect(seenPerCall[3]?.some(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes('LOOP GUARD'))).toBe(true);
    expect(events.some(e => e.type === 'status' && String((e.data as { message?: string }).message).includes('LOOP GUARD'))).toBe(true);
  });

  it('does not trigger LOOP GUARD during normal edit -> test cycles', async () => {
    const seenPerCall: Message[][] = [];
    for (let i = 1; i <= 3; i++) {
      mockChat.mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
        seenPerCall.push(msgs.slice());
        return {
          content: '',
          toolCalls: [{ id: `ed${i}`, name: 'edit_file', arguments: { path: 'a.py', old_string: `v${i - 1}`, new_string: `v${i}` } }],
          finishReason: 'tool_use',
          usage: { inputTokens: 20, outputTokens: 10 },
        };
      });
      mockExecuteTool.mockResolvedValueOnce({ toolCallId: `ed${i}`, result: 'Edited a.py', isError: false });

      mockChat.mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
        seenPerCall.push(msgs.slice());
        return {
          content: '',
          toolCalls: [{ id: `sh${i}`, name: 'shell', arguments: { command: 'pytest' } }],
          finishReason: 'tool_use',
          usage: { inputTokens: 20, outputTokens: 10 },
        };
      });
      mockExecuteTool.mockResolvedValueOnce({ toolCallId: `sh${i}`, result: i < 3 ? `Exit code 1\nfailed ${i}` : '3 passed', isError: false });
    }
    mockChat.mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
      seenPerCall.push(msgs.slice());
      return { content: 'All tests pass.', finishReason: 'stop', usage: { inputTokens: 20, outputTokens: 10 } };
    });

    const cap = captureStdout();
    const code = await runHeadless({ provider: 'anthropic', model: 'claude-sonnet-4-6', prompt: 'fix tests', outputMode: 'json' });
    const events = cap.events;
    cap.restore();

    expect(code).toBe(0);
    expect(seenPerCall.some(msgs => msgs.some(m => typeof m.content === 'string' && m.content.includes('LOOP GUARD')))).toBe(false);
    expect(events.some(e => e.type === 'status' && String((e.data as { message?: string }).message).includes('LOOP GUARD'))).toBe(false);
  });

  it('recovers from HTTP 400 image-policy rejection by stripping image blocks and retrying once', async () => {
    const seenMessages: Message[][] = [];
    mockChat
      .mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
        seenMessages.push(structuredClone(msgs));
        return {
          content: '',
          toolCalls: [{ id: 'img1', name: 'read_file', arguments: { path: 'board.png' } }],
          finishReason: 'tool_use',
          usage: { inputTokens: 50, outputTokens: 15 },
        };
      })
      .mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
        seenMessages.push(structuredClone(msgs));
        const err = Object.assign(new Error('400 Invalid prompt: your prompt was flagged as potentially violating our usage policy.'), { status: 400 });
        throw err;
      })
      .mockImplementationOnce(async (_p: unknown, msgs: Message[]) => {
        seenMessages.push(structuredClone(msgs));
        return { content: 'Recovered by inspecting programmatically.', finishReason: 'stop', usage: { inputTokens: 60, outputTokens: 20 } };
      });
    mockExecuteTool.mockResolvedValueOnce({
      toolCallId: 'img1',
      result: '[image: board.png]',
      content: [
        { type: 'text', text: '[image: board.png]' },
        { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' },
      ],
      isError: false,
    });

    const cap = captureStdout();
    const code = await runHeadless({ provider: 'openai', model: 'gpt-5.4', prompt: 'inspect board.png', outputMode: 'json' });
    const events = cap.events;
    cap.restore();

    expect(code).toBe(0);
    expect(seenMessages).toHaveLength(3);
    const retryToolMsg = seenMessages[2]!.find(m => m.role === 'tool');
    expect(Array.isArray(retryToolMsg?.content)).toBe(true);
    expect((retryToolMsg!.content as Array<{ type: string }>).some(b => b.type === 'image')).toBe(false);
    expect(JSON.stringify(retryToolMsg!.content)).toContain('Image omitted: provider rejected image attachment');
    expect(events.some(e => e.type === 'status' && typeof (e.data as { usage?: unknown }).usage === 'object')).toBe(true);
    const sysMsg = seenMessages[0]!.find(m => m.role === 'system');
    expect(String(sysMsg?.content)).toContain('[Autonomous Headless Mode]');
    const firstChatOpts = mockChat.mock.calls[0]?.[6] as { onStreamReset?: unknown } | undefined;
    expect(typeof firstChatOpts?.onStreamReset).toBe('function');
  });

  it('executes independent read_file tool calls concurrently in headless mode', async () => {
    mockChat
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          { id: 'r1', name: 'read_file', arguments: { path: 'a.ts' } },
          { id: 'r2', name: 'read_file', arguments: { path: 'b.ts' } },
          { id: 'r3', name: 'read_file', arguments: { path: 'c.ts' } },
        ],
        finishReason: 'tool_use',
        usage: { inputTokens: 20, outputTokens: 10 },
      })
      .mockResolvedValueOnce({
        content: 'All 3 read in parallel.',
        finishReason: 'stop',
        usage: { inputTokens: 20, outputTokens: 10 },
      });

    let active = 0;
    let peak = 0;
    mockExecuteTool.mockImplementation(async (call: { id: string }) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(r => setTimeout(r, 40));
      active--;
      return { toolCallId: call.id, result: 'ok' };
    });

    const cap = captureStdout();
    const code = await runHeadless({ provider: 'anthropic', model: 'claude-sonnet-4-6', prompt: 'read 3 files', outputMode: 'json' });
    cap.restore();
    expect(code).toBe(0);
    expect(peak).toBeGreaterThanOrEqual(2);
  });
});
