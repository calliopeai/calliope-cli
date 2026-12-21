import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Message, Tool } from '../src/types.js';
import { calculateCost } from '../src/types.js';

vi.mock('../src/config.js', () => ({
  getApiKey: vi.fn((provider: string) => (provider === 'anthropic' ? 'test-anthropic-key' : undefined)),
  getBaseUrl: vi.fn(() => undefined),
}));

const mockGetDiscoveredModels = vi.fn<() => Array<Record<string, unknown>> | undefined>(() => undefined);
const mockGetModelMaxOutput = vi.fn(() => 128000);

vi.mock('../src/model-detection.js', () => ({
  getModelContextLimit: vi.fn(() => 1_000_000),
  getModelMaxOutput: () => mockGetModelMaxOutput(),
  getModelInfo: vi.fn(() => null),
  getDiscoveredModels: () => mockGetDiscoveredModels(),
  getOllamaFallbackModel: vi.fn(() => null),
}));

let lastCreateParams: Record<string, unknown> | null = null;
let lastStreamParams: Record<string, unknown> | null = null;
let mockCreateResponse: Record<string, unknown> = {};
let mockStreamEvents: Array<Record<string, unknown>> = [];
let mockHangAfterEvents = false;

vi.mock('@anthropic-ai/sdk', () => ({
  default: class MockAnthropic {
    messages = {
      create: vi.fn(async (params: Record<string, unknown>) => {
        lastCreateParams = params;
        return mockCreateResponse;
      }),
      stream: vi.fn(async (params: Record<string, unknown>) => {
        lastStreamParams = params;
        let rejectPending: ((err: Error) => void) | undefined;
        let aborted = false;
        return {
          abort() {
            aborted = true;
            rejectPending?.(new Error('Request was aborted.'));
          },
          [Symbol.asyncIterator]() {
            let index = 0;
            return {
              async next() {
                if (aborted) throw new Error('Request was aborted.');
                if (index < mockStreamEvents.length) {
                  return { value: mockStreamEvents[index++], done: false };
                }
                if (mockHangAfterEvents) {
                  return await new Promise<IteratorResult<Record<string, unknown>>>((_, reject) => {
                    rejectPending = reject;
                  });
                }
                return { value: undefined, done: true };
              },
            };
          },
        };
      }),
    };
    constructor(_opts: Record<string, unknown>) {}
  },
}));

import { chatAnthropic } from '../src/providers/anthropic.js';

const sampleTools: Tool[] = [
  {
    name: 'shell',
    description: 'Run shell command',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  },
];

describe('Anthropic thinking preservation, defaults, and cache-discounted cost', () => {
  const savedEffortEnv = process.env.CALLIOPE_ANTHROPIC_DEFAULT_EFFORT;
  const savedMaxEnv = process.env.CALLIOPE_ANTHROPIC_MAX_OUTPUT_TOKENS;

  beforeEach(() => {
    lastCreateParams = null;
    lastStreamParams = null;
    mockCreateResponse = {
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 100, output_tokens: 20 },
    };
    mockStreamEvents = [];
    mockHangAfterEvents = false;
    mockGetDiscoveredModels.mockReturnValue(undefined);
    mockGetModelMaxOutput.mockReturnValue(128000);
    delete process.env.CALLIOPE_ANTHROPIC_DEFAULT_EFFORT;
    delete process.env.CALLIOPE_ANTHROPIC_MAX_OUTPUT_TOKENS;
  });

  afterEach(() => {
    if (savedEffortEnv === undefined) delete process.env.CALLIOPE_ANTHROPIC_DEFAULT_EFFORT;
    else process.env.CALLIOPE_ANTHROPIC_DEFAULT_EFFORT = savedEffortEnv;
    if (savedMaxEnv === undefined) delete process.env.CALLIOPE_ANTHROPIC_MAX_OUTPUT_TOKENS;
    else process.env.CALLIOPE_ANTHROPIC_MAX_OUTPUT_TOKENS = savedMaxEnv;
  });

  it('captures signed thinking and redacted_thinking blocks during streaming and replays them on tool turns', async () => {
    mockStreamEvents = [
      {
        type: 'message_start',
        message: {
          usage: {
            input_tokens: 100,
            cache_creation_input_tokens: 500,
            cache_read_input_tokens: 2000,
          },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Step 1: inspect workspace.' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_abc123' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'opaque_blob' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tu_1', name: 'shell', input: {} } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"command":"ls"}' } },
      { type: 'content_block_stop', index: 2 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 45 } },
      { type: 'message_stop' },
    ];

    const first = await chatAnthropic(
      [{ role: 'user', content: 'List files' }],
      sampleTools,
      'claude-sonnet-4-6',
      () => {},
    );

    expect(first.providerMetadata).toEqual({
      anthropic: {
        thinkingBlocks: [
          { type: 'thinking', thinking: 'Step 1: inspect workspace.', signature: 'sig_abc123' },
          { type: 'redacted_thinking', data: 'opaque_blob' },
        ],
      },
    });
    expect(first.usage).toEqual({
      inputTokens: 2600,
      outputTokens: 45,
      cacheReadInputTokens: 2000,
      cacheCreationInputTokens: 500,
    });

    // Replay on turn 2
    mockStreamEvents = [
      { type: 'message_start', message: { usage: { input_tokens: 50 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done.' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ];

    const history: Message[] = [
      { role: 'user', content: 'List files' },
      {
        role: 'assistant',
        content: first.content,
        toolCalls: first.toolCalls,
        providerMetadata: { ...first.providerMetadata, calliopeRouting: { provider: 'anthropic', model: 'claude-sonnet-4-6' } },
      },
      { role: 'tool', toolCallId: 'tu_1', content: 'README.md' },
    ];

    await chatAnthropic(history, sampleTools, 'claude-sonnet-4-6', () => {});
    const sentMessages = lastStreamParams?.messages as Array<{ role: string; content: unknown }>;
    expect(sentMessages[1]?.role).toBe('assistant');
    expect(sentMessages[1]?.content).toEqual([
      { type: 'thinking', thinking: 'Step 1: inspect workspace.', signature: 'sig_abc123' },
      { type: 'redacted_thinking', data: 'opaque_blob' },
      { type: 'tool_use', id: 'tu_1', name: 'shell', input: { command: 'ls' } },
    ]);
  });

  it('caps default streaming max_tokens to 32768 for adaptive-thinking models and defaults adaptive effort when discovered', async () => {
    mockGetDiscoveredModels.mockReturnValue([
      {
        id: 'claude-sonnet-4-6',
        capabilities: { adaptiveThinking: true },
        reasoningEfforts: ['low', 'medium', 'high', 'max'],
      },
    ]);
    mockStreamEvents = [
      { type: 'message_start', message: { usage: { input_tokens: 10 } } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ];

    await chatAnthropic([{ role: 'user', content: 'hi' }], sampleTools, 'claude-sonnet-4-6', () => {});
    expect(lastStreamParams?.max_tokens).toBe(32768);
    expect(lastStreamParams?.output_config).toEqual({ effort: 'low' });

    // Respects env override to disable default effort and adjust max_tokens
    process.env.CALLIOPE_ANTHROPIC_DEFAULT_EFFORT = 'off';
    process.env.CALLIOPE_ANTHROPIC_MAX_OUTPUT_TOKENS = '65536';
    await chatAnthropic([{ role: 'user', content: 'hi' }], sampleTools, 'claude-sonnet-4-6', () => {});
    expect(lastStreamParams?.max_tokens).toBe(65536);
    expect(lastStreamParams?.output_config).toBeUndefined();
  });

  it('discounts cacheReadInputTokens (0.1x) and prices cacheCreationInputTokens (1.25x) in calculateCost', () => {
    // claude-sonnet-4-6: $3 / 1M input, $15 / 1M output
    // Anthropic: inputTokens=1_000_000 includes 800_000 cache read + 100_000 cache write + 100_000 uncached
    const anthropicCost = calculateCost('claude-sonnet-4-6', 1_000_000, 100_000, {
      cacheReadInputTokens: 800_000,
      cacheCreationInputTokens: 100_000,
      cacheIncludedInInput: true,
    });
    // Effective input = 100k + 800k*0.1 (80k) + 100k*1.25 (125k) = 305k -> 0.305 * $3 = $0.915
    // Output = 100k -> 0.1 * $15 = $1.50; Total = $2.415
    expect(anthropicCost).toBeCloseTo(2.415, 6);

    // Bedrock: inputTokens=100_000 is uncached only; cache tokens are additive
    const bedrockCost = calculateCost('claude-sonnet-4-6', 100_000, 100_000, {
      cacheReadInputTokens: 800_000,
      cacheCreationInputTokens: 100_000,
      cacheIncludedInInput: false,
    });
    expect(bedrockCost).toBeCloseTo(2.415, 6);
  });

  it('suppresses thinking and default effort on one-shot disableThinking recovery turns (non-bounded only)', async () => {
    mockGetDiscoveredModels.mockReturnValue([
      {
        id: 'claude-sonnet-4-6',
        capabilities: { adaptiveThinking: true },
        reasoningEfforts: ['low', 'medium', 'high', 'max'],
      },
    ]);
    mockStreamEvents = [
      { type: 'message_start', message: { usage: { input_tokens: 10 } } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ];

    await chatAnthropic(
      [{ role: 'user', content: 'continue' }],
      sampleTools,
      'claude-sonnet-4-6',
      () => {},
      undefined,
      { disableThinking: true },
    );
    expect(lastStreamParams?.thinking).toBeUndefined();
    expect(lastStreamParams?.output_config).toBeUndefined();
  });

  it('aborts runaway pure-thinking streams after CALLIOPE_THINKING_TIMEOUT_MS and returns finishReason length for recovery', async () => {
    const prevThinkingTimeout = process.env.CALLIOPE_THINKING_TIMEOUT_MS;
    process.env.CALLIOPE_THINKING_TIMEOUT_MS = '50';
    try {
      mockStreamEvents = [
        { type: 'message_start', message: { usage: { input_tokens: 120, cache_read_input_tokens: 80 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'looping...' } },
      ];
      mockHangAfterEvents = true;

      const res = await chatAnthropic(
        [{ role: 'user', content: 'solve hard math' }],
        sampleTools,
        'claude-sonnet-4-6',
        () => {},
      );
      expect(res.finishReason).toBe('length');
      expect(res.content).toBe('');
      expect(res.toolCalls).toBeUndefined();
      expect(res.usage).toEqual({
        inputTokens: 200,
        outputTokens: 0,
        cacheReadInputTokens: 80,
      });
    } finally {
      mockHangAfterEvents = false;
      if (prevThinkingTimeout === undefined) delete process.env.CALLIOPE_THINKING_TIMEOUT_MS;
      else process.env.CALLIOPE_THINKING_TIMEOUT_MS = prevThinkingTimeout;
    }
  });

  it('enables eager_input_streaming on non-bounded adaptive-thinking streams and omits it when bounded or non-streaming', async () => {
    mockStreamEvents = [
      { type: 'message_start', message: { usage: { input_tokens: 50 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ];
    await chatAnthropic([{ role: 'user', content: 'hi' }], sampleTools, 'claude-sonnet-4-6', () => {});
    const streamTools = lastStreamParams?.tools as Array<Record<string, unknown>>;
    expect(streamTools[0]?.eager_input_streaming).toBe(true);

    await chatAnthropic([{ role: 'user', content: 'hi' }], sampleTools, 'claude-sonnet-4-6', () => {}, undefined, { bounded: true, maxOutputTokens: 1024 });
    const boundedTools = lastStreamParams?.tools as Array<Record<string, unknown>>;
    expect(boundedTools[0]?.eager_input_streaming).toBeUndefined();

    await chatAnthropic([{ role: 'user', content: 'hi' }], sampleTools, 'claude-sonnet-4-6');
    const nonStreamTools = lastCreateParams?.tools as Array<Record<string, unknown>>;
    expect(nonStreamTools[0]?.eager_input_streaming).toBeUndefined();
  });
});
