import { crc32 } from 'node:zlib';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../src/config.js', () => ({
  default: {},
  get: vi.fn(),
  set: vi.fn(),
  getApiKey: vi.fn(),
  getBaseUrl: vi.fn(),
  getProviderCred: vi.fn((provider: string) => provider === 'bedrock' ? {
    apiKey: process.env.BEDROCK_API_KEY,
    baseUrl: process.env.BEDROCK_BASE_URL,
    region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION,
    profile: process.env.AWS_PROFILE,
  } : {}),
}));

import { chatBedrock } from '../src/providers/bedrock.js';
import { getModelContextLimit, getModelMaxOutput } from '../src/model-detection.js';
import { calculateCost, MODEL_PRICING, supportsVision, type Message, type Tool } from '../src/types.js';

const mockFetch = vi.fn();

beforeEach(() => {
  vi.restoreAllMocks();
  vi.stubGlobal('fetch', mockFetch);
  mockFetch.mockReset();
  process.env.AWS_ACCESS_KEY_ID = 'AKIAIOSFODNN7EXAMPLE';
  process.env.AWS_SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
  process.env.AWS_REGION = 'us-west-2';
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.AWS_ACCESS_KEY_ID;
  delete process.env.AWS_SECRET_ACCESS_KEY;
  delete process.env.AWS_REGION;
});

function buildEventFrame(eventType: string, payload: unknown): Buffer {
  const nameBuf = Buffer.from(':event-type', 'utf-8');
  const valBuf = Buffer.from(eventType, 'utf-8');
  const headerBuf = Buffer.alloc(1 + nameBuf.length + 1 + 2 + valBuf.length);
  let off = 0;
  headerBuf.writeUInt8(nameBuf.length, off++);
  nameBuf.copy(headerBuf, off); off += nameBuf.length;
  headerBuf.writeUInt8(7, off++);
  headerBuf.writeUInt16BE(valBuf.length, off); off += 2;
  valBuf.copy(headerBuf, off);

  const payloadBuf = Buffer.from(JSON.stringify(payload), 'utf-8');
  const totalLength = 12 + headerBuf.length + payloadBuf.length + 4;
  const frame = Buffer.alloc(totalLength);
  frame.writeUInt32BE(totalLength, 0);
  frame.writeUInt32BE(headerBuf.length, 4);
  frame.writeUInt32BE(crc32(frame.subarray(0, 8)), 8);
  headerBuf.copy(frame, 12);
  payloadBuf.copy(frame, 12 + headerBuf.length);
  frame.writeUInt32BE(crc32(frame.subarray(0, totalLength - 4)), totalLength - 4);
  return frame;
}

function makeStreamResponse(frames: Buffer[]) {
  const buf = Buffer.concat(frames);
  let sent = false;
  return {
    ok: true,
    status: 200,
    text: async () => '',
    body: {
      getReader: () => ({
        read: vi.fn(async () => {
          if (sent) return { done: true, value: undefined };
          sent = true;
          return { done: false, value: new Uint8Array(buf) };
        }),
        releaseLock: vi.fn(),
      }),
    },
  };
}

describe('Amazon Ergo support', () => {
  it('resolves 1M context and 128K output limits for Bedrock and OpenRouter IDs', () => {
    for (const [provider, model] of [
      ['bedrock', 'global.amazon.ergo-1.0'],
      ['bedrock', 'us.amazon.ergo-1.0'],
      ['bedrock', 'amazon.ergo-1.0'],
      ['openrouter', 'amazon/ergo-1.0'],
    ] as const) {
      expect(getModelContextLimit(provider, model)).toBe(1048576);
      expect(getModelMaxOutput(provider, model)).toBe(131072);
    }
  });

  it('prices global, US, base, and OpenRouter Ergo model IDs accurately', () => {
    expect(MODEL_PRICING['global.amazon.ergo-1.0']).toEqual({ input: 1.0, output: 3.0 });
    expect(MODEL_PRICING['us.amazon.ergo-1.0']).toEqual({ input: 1.1, output: 3.3 });
    expect(calculateCost('global.amazon.ergo-1.0', 1_000_000, 1_000_000)).toBeCloseTo(4.0, 6);
    expect(calculateCost('us.amazon.ergo-1.0', 1_000_000, 1_000_000)).toBeCloseTo(4.4, 6);
    expect(calculateCost('amazon/ergo-1.0', 500_000, 250_000)).toBeCloseTo(1.25, 6);
  });

  it('marks Amazon Ergo as text-only for vision checks', () => {
    expect(supportsVision('bedrock', 'global.amazon.ergo-1.0')).toBe(false);
    expect(supportsVision('bedrock', 'us.amazon.ergo-1.0')).toBe(false);
    expect(supportsVision('bedrock', 'us.anthropic.claude-sonnet-4-20250514-v1:0')).toBe(true);
  });

  it('enables Bedrock prompt caching and surfaces cache token usage for Ergo', async () => {
    const longSystem = 'S'.repeat(2500);
    const tools: Tool[] = [
      { name: 'read_file', description: 'Read file', parameters: { type: 'object', properties: {} } },
    ];
    mockFetch.mockResolvedValueOnce({
      ok: true,
      text: async () => '',
      json: async () => ({
        output: {
          message: {
            role: 'assistant',
            content: [
              { reasoningContent: { reasoningText: { text: 'plan step' } } },
              { text: 'Done.' },
            ],
          },
        },
        stopReason: 'end_turn',
        usage: {
          inputTokens: 500,
          outputTokens: 120,
          cacheReadInputTokens: 4000,
          cacheWriteInputTokens: 1000,
        },
      }),
    });

    const messages: Message[] = [
      { role: 'system', content: longSystem },
      { role: 'user', content: 'turn 1' },
      { role: 'assistant', content: 'reply 1' },
      { role: 'user', content: 'turn 2' },
    ];
    const result = await chatBedrock(messages, tools, 'global.amazon.ergo-1.0');
    const body = JSON.parse(String(mockFetch.mock.calls[0][1].body));

    expect(body.system).toEqual([{ text: longSystem }, { cachePoint: { type: 'default' } }]);
    expect(body.toolConfig.tools.at(-1)).toEqual({ cachePoint: { type: 'default' } });
    expect(body.messages.at(-1).content.at(-1)).toEqual({ cachePoint: { type: 'default' } });
    expect(result.usage).toEqual({
      inputTokens: 500,
      outputTokens: 120,
      cacheReadInputTokens: 4000,
      cacheCreationInputTokens: 1000,
    });
  });

  it('assembles streamed reasoning deltas into valid Converse blocks for multi-turn replay and fires onThinking', async () => {
    const thoughts: string[] = [];
    const tokens: string[] = [];

    mockFetch.mockResolvedValueOnce(makeStreamResponse([
      buildEventFrame('messageStart', { role: 'assistant' }),
      buildEventFrame('contentBlockDelta', { contentBlockIndex: 0, delta: { reasoningContent: { text: 'step 1 ' } } }),
      buildEventFrame('contentBlockDelta', { contentBlockIndex: 0, delta: { reasoningContent: { text: 'step 2' } } }),
      buildEventFrame('contentBlockDelta', { contentBlockIndex: 0, delta: { reasoningContent: { signature: 'sig-ergo' } } }),
      buildEventFrame('contentBlockStop', { contentBlockIndex: 0 }),
      buildEventFrame('contentBlockStart', { contentBlockIndex: 1, start: { toolUse: { toolUseId: 'tc-1', name: 'read_file' } } }),
      buildEventFrame('contentBlockDelta', { contentBlockIndex: 1, delta: { toolUse: { input: '{"path":"README.md"}' } } }),
      buildEventFrame('contentBlockStop', { contentBlockIndex: 1 }),
      buildEventFrame('messageStop', { stopReason: 'tool_use' }),
      buildEventFrame('metadata', {
        usage: { inputTokens: 100, outputTokens: 80, cacheReadInputTokens: 900, cacheWriteInputTokens: 50 },
      }),
    ]));

    const first = await chatBedrock(
      [{ role: 'user', content: 'inspect README' }],
      [{ name: 'read_file', description: 'Read file', parameters: { type: 'object', properties: {} } }],
      'us.amazon.ergo-1.0',
      (t) => tokens.push(t),
      undefined,
      undefined,
      false,
      (thought) => thoughts.push(thought),
    );

    expect(thoughts).toEqual(['step 1 ', 'step 2']);
    expect(first.providerMetadata).toEqual({
      bedrock: {
        reasoningContent: [{ reasoningText: { text: 'step 1 step 2', signature: 'sig-ergo' } }],
      },
    });
    expect(first.usage).toEqual({
      inputTokens: 100,
      outputTokens: 80,
      cacheReadInputTokens: 900,
      cacheCreationInputTokens: 50,
    });

    // Turn 2 replay: must send valid ReasoningContentBlock union { reasoningContent: { reasoningText: ... } }
    mockFetch.mockResolvedValueOnce({
      ok: true,
      text: async () => '',
      json: async () => ({
        output: { message: { role: 'assistant', content: [{ text: 'Final answer.' }] } },
        stopReason: 'end_turn',
        usage: { inputTokens: 200, outputTokens: 20 },
      }),
    });

    await chatBedrock(
      [
        { role: 'user', content: 'inspect README' },
        { role: 'assistant', content: first.content, toolCalls: first.toolCalls, providerMetadata: first.providerMetadata },
        { role: 'tool', toolCallId: 'tc-1', content: '# README' },
      ],
      [],
      'us.amazon.ergo-1.0',
    );

    const turn2Body = JSON.parse(String(mockFetch.mock.calls[1][1].body));
    expect(turn2Body.messages[1].content[0]).toEqual({
      reasoningContent: { reasoningText: { text: 'step 1 step 2', signature: 'sig-ergo' } },
    });
    expect(turn2Body.messages[1].content[1]).toEqual({
      toolUse: { toolUseId: 'tc-1', name: 'read_file', input: { path: 'README.md' } },
    });
  });
});
