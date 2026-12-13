import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Message, Tool } from '../src/types.js';
import { calculateCost } from '../src/types.js';

vi.mock('../src/config.js', () => ({
  getApiKey: vi.fn((provider: string) =>
    provider === 'openai' ? 'test-openai-key' : provider === 'anthropic' ? 'test-anthropic-key' : undefined
  ),
  getBaseUrl: vi.fn(() => undefined),
  get: vi.fn(() => undefined),
  getDefaultProvider: vi.fn(() => 'openai'),
  getProviderConfig: vi.fn(() => ({})),
}));

vi.mock('../src/model-detection.js', () => ({
  getModelContextLimit: vi.fn(() => 400_000),
  getModelMaxOutput: vi.fn(() => 32_768),
  getModelInfo: vi.fn(() => null),
  getDiscoveredModels: vi.fn(() => undefined),
  getOllamaFallbackModel: vi.fn(() => null),
}));

let lastOpenAICreateParams: Record<string, unknown> | null = null;
let lastOpenAIStreamParams: Record<string, unknown> | null = null;
let mockOpenAICreateResponse: Record<string, unknown> = {};
let mockOpenAIStreamEvents: Array<Record<string, unknown>> = [];
let lastAnthropicCreateParams: Record<string, unknown> | null = null;

vi.mock('openai', () => ({
  default: class MockOpenAI {
    responses = {
      create: vi.fn(async (params: Record<string, unknown>) => {
        lastOpenAICreateParams = params;
        return mockOpenAICreateResponse;
      }),
      stream: vi.fn((params: Record<string, unknown>) => {
        lastOpenAIStreamParams = params;
        return {
          [Symbol.asyncIterator]() {
            let index = 0;
            return {
              async next() {
                if (index < mockOpenAIStreamEvents.length) {
                  return { value: mockOpenAIStreamEvents[index++], done: false };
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

vi.mock('@anthropic-ai/sdk', () => ({
  default: class MockAnthropic {
    messages = {
      create: vi.fn(async (params: Record<string, unknown>) => {
        lastAnthropicCreateParams = params;
        return {
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 100, output_tokens: 20 },
        };
      }),
    };
    constructor(_opts: Record<string, unknown>) {}
  },
}));

import { chat } from '../src/providers/index.js';
import { chatOpenAI, responsesOutputText } from '../src/providers/openai.js';

const sampleTools: Tool[] = [
  {
    name: 'shell',
    description: 'Run shell command',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  },
];

describe('OpenAI Responses defaults, cached tokens, text joining, pricing, and disableThinking plumbing', () => {
  const savedEffortEnv = process.env.CALLIOPE_OPENAI_DEFAULT_EFFORT;

  beforeEach(() => {
    lastOpenAICreateParams = null;
    lastOpenAIStreamParams = null;
    lastAnthropicCreateParams = null;
    mockOpenAICreateResponse = {
      status: 'completed',
      output_text: 'Done',
      output: [
        { type: 'message', content: [{ type: 'output_text', text: 'Done' }] },
      ],
      usage: {
        input_tokens: 1000,
        output_tokens: 100,
        input_tokens_details: { cached_tokens: 600 },
      },
    };
    mockOpenAIStreamEvents = [];
    delete process.env.CALLIOPE_OPENAI_DEFAULT_EFFORT;
  });

  afterEach(() => {
    if (savedEffortEnv === undefined) delete process.env.CALLIOPE_OPENAI_DEFAULT_EFFORT;
    else process.env.CALLIOPE_OPENAI_DEFAULT_EFFORT = savedEffortEnv;
  });

  it('forwards disableThinking through providers/index.ts chat() to suppress Anthropic adaptive thinking', async () => {
    const messages: Message[] = [{ role: 'user', content: 'Run ls' }];
    await chat('anthropic', messages, sampleTools, 'claude-sonnet-4-6', undefined, undefined, { disableThinking: true });
    expect(lastAnthropicCreateParams).toBeTruthy();
    expect(lastAnthropicCreateParams!.thinking).toBeUndefined();
    expect(lastAnthropicCreateParams!.output_config).toBeUndefined();
  });

  it('defaults OpenAI Responses models like gpt-5.4 to medium reasoning effort unless suppressed or bounded', async () => {
    const messages: Message[] = [{ role: 'user', content: 'Solve this' }];

    const res = await chatOpenAI(messages, sampleTools, 'gpt-5.4');
    expect(lastOpenAICreateParams!.reasoning).toEqual({ effort: 'medium' });
    expect(res.usage).toEqual({ inputTokens: 1000, outputTokens: 100, cacheReadInputTokens: 600 });

    await chatOpenAI(messages, sampleTools, 'gpt-5.4', undefined, undefined, { disableThinking: true });
    expect(lastOpenAICreateParams!.reasoning).toBeUndefined();

    await chatOpenAI(messages, sampleTools, 'gpt-5.4', undefined, undefined, { bounded: true, maxOutputTokens: 1024 });
    expect(lastOpenAICreateParams!.reasoning).toBeUndefined();

    process.env.CALLIOPE_OPENAI_DEFAULT_EFFORT = 'off';
    await chatOpenAI(messages, sampleTools, 'gpt-5.4');
    expect(lastOpenAICreateParams!.reasoning).toBeUndefined();
  });

  it('separates multiple OpenAI Responses message items with blank lines in both non-streaming and streaming modes', async () => {
    expect(responsesOutputText([
      { type: 'message', content: [{ type: 'output_text', text: 'First paragraph.' }] } as never,
      { type: 'message', content: [{ type: 'output_text', text: 'Second paragraph.' }] } as never,
    ])).toBe('First paragraph.\n\nSecond paragraph.');

    mockOpenAIStreamEvents = [
      { type: 'response.output_text.delta', delta: 'Part one.' },
      { type: 'response.output_item.done', item: { type: 'message', content: [{ type: 'output_text', text: 'Part one.' }] } },
      { type: 'response.output_text.delta', delta: 'Part two.' },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          output: [
            { type: 'message', content: [{ type: 'output_text', text: 'Part one.' }] },
            { type: 'message', content: [{ type: 'output_text', text: 'Part two.' }] },
          ],
          usage: { input_tokens: 500, output_tokens: 50, input_tokens_details: { cached_tokens: 200 } },
        },
      },
    ];
    let streamed = '';
    const res = await chatOpenAI([{ role: 'user', content: 'hi' }], sampleTools, 'gpt-5.4', t => { streamed += t; });
    expect(lastOpenAIStreamParams!.reasoning).toEqual({ effort: 'medium' });
    expect(streamed).toBe('Part one.\n\nPart two.');
    expect(res.content).toBe('Part one.\n\nPart two.');
    expect(res.usage).toEqual({ inputTokens: 500, outputTokens: 50, cacheReadInputTokens: 200 });
  });

  it('prices gpt-5.4, dated snapshots, o3, and o4-mini accurately with cache-read discounts', () => {
    const gpt54 = calculateCost('gpt-5.4', 1_000_000, 1_000_000);
    expect(gpt54).toBeCloseTo(17.5, 5);
    const snapshot = calculateCost('gpt-5.4-2026-03-05', 1_000_000, 0, { cacheReadInputTokens: 500_000 });
    // 500k uncached * $2.5 + 500k cached * $0.25 = $1.25 + $0.125 = $1.375
    expect(snapshot).toBeCloseTo(1.375, 5);
    expect(calculateCost('o3', 1_000_000, 1_000_000)).toBeCloseTo(10, 5);
    expect(calculateCost('o4-mini', 1_000_000, 1_000_000)).toBeCloseTo(5.5, 5);
  });
});
