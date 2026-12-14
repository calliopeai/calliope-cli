import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FinishReason } from '@google/genai';

vi.mock('../src/config.js', () => ({
  getApiKey: vi.fn((provider: string) => `${provider}-test-key`),
  getBaseUrl: vi.fn(() => undefined),
  getProviderCred: vi.fn(() => undefined),
}));

const generateContent = vi.fn();
const generateContentStream = vi.fn();
vi.mock('@google/genai', async (importOriginal) => ({
  ...await importOriginal<typeof import('@google/genai')>(),
  GoogleGenAI: class {
    models = { generateContent, generateContentStream };
    constructor(_opts: unknown) {}
  },
}));

const openAICreate = vi.fn();
vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create: openAICreate } };
    constructor(_opts: unknown) {}
  },
}));

import { chatGoogle } from '../src/providers/google.js';
import { chatOpenAICompatible } from '../src/providers/compat.js';
import { assertGoogleChunk } from '../src/providers/stream-validation.js';
import { calculateCost } from '../src/types.js';
import { getModelContextLimit, getModelMaxOutput } from '../src/model-detection.js';
import { classifyError } from '../src/errors.js';
import type { Message, Tool } from '../src/types.js';

describe('Phase 1.5 provider parity (#617)', () => {
  beforeEach(() => {
    generateContent.mockReset();
    generateContentStream.mockReset();
    openAICreate.mockReset();
    delete process.env.CALLIOPE_STREAM_IDLE_TIMEOUT_MS;
  });

  afterEach(() => {
    delete process.env.CALLIOPE_STREAM_IDLE_TIMEOUT_MS;
  });

  it('preserves multimodal tool-result images via functionResponse.parts on Gemini 3+ and sibling inlineData on Gemini 2.x', async () => {
    generateContent.mockResolvedValue({
      candidates: [{ content: { parts: [{ text: 'Red' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, cachedContentTokenCount: 40 },
    });
    const messages: Message[] = [
      { role: 'user', content: 'Inspect chess_board.png' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc1', name: 'read_file', arguments: { path: 'chess_board.png' } }],
        providerMetadata: { google: { thoughtSignatures: { tc1: 'sig-1' } } },
      },
      {
        role: 'tool',
        toolCallId: 'tc1',
        content: [
          { type: 'text', text: '[Image file: chess_board.png]' },
          { type: 'image', mediaType: 'image/png', data: 'QUJD' },
        ],
      },
    ];

    const res3 = await chatGoogle(messages, [], 'gemini-3.1-pro-preview');
    expect(res3.usage).toEqual({ inputTokens: 100, outputTokens: 5, cacheReadInputTokens: 40 });
    const req3 = generateContent.mock.calls[0][0];
    // Assistant turn should omit spurious empty { text: '' } part before functionCall
    expect(req3.contents[1].parts).toEqual([
      { functionCall: { name: 'read_file', args: { path: 'chess_board.png' } }, thoughtSignature: 'sig-1' },
    ]);
    // Gemini 3+ puts image inlineData inside functionResponse.parts
    expect(req3.contents[2].parts).toEqual([
      {
        functionResponse: {
          name: 'read_file',
          response: { result: '[Image file: chess_board.png]' },
          parts: [{ inlineData: { mimeType: 'image/png', data: 'QUJD' } }],
        },
      },
    ]);

    await chatGoogle(messages, [], 'gemini-2.5-flash');
    const req25 = generateContent.mock.calls[1][0];
    // Gemini 2.x puts image inlineData as a sibling part in the same user turn
    expect(req25.contents[2].parts).toEqual([
      { functionResponse: { name: 'read_file', response: { result: '[Image file: chess_board.png]' } } },
      { inlineData: { mimeType: 'image/png', data: 'QUJD' } },
    ]);
  });

  it('recursively uppercases nested array/object tool parameter schemas for Google GenAI', async () => {
    generateContent.mockResolvedValue({
      candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
    });
    const tools: Tool[] = [{
      name: 'edit_file',
      description: 'Edit file',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path' },
          edits: {
            type: 'array',
            description: 'Edits list',
            items: {
              type: 'object',
              properties: {
                target: { type: 'string', description: 'Old text' },
                replacement: { type: 'string', description: 'New text' },
              },
              required: ['target', 'replacement'],
            } as unknown as { type: string },
          },
        },
        required: ['path', 'edits'],
      },
    }];

    await chatGoogle([{ role: 'user', content: 'edit' }], tools, 'gemini-3.1-pro-preview');
    const decl = generateContent.mock.calls[0][0].config.tools[0].functionDeclarations[0];
    expect(decl.parameters.properties.edits).toEqual({
      type: 'ARRAY',
      description: 'Edits list',
      items: {
        type: 'OBJECT',
        properties: {
          target: { type: 'STRING', description: 'Old text' },
          replacement: { type: 'STRING', description: 'New text' },
        },
        required: ['target', 'replacement'],
      },
    });
  });

  it('maps reasoningEffort and disableThinking to thinkingLevel on Gemini 3+ and thinkingBudget on Gemini 2.5', async () => {
    generateContent.mockResolvedValue({
      candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
    });

    await chatGoogle([{ role: 'user', content: 'hi' }], [], 'gemini-3.1-pro-preview', undefined, undefined, {
      reasoningEffort: 'high',
      onThinking: () => {},
    });
    expect(generateContent.mock.calls[0][0].config.thinkingConfig).toEqual({
      thinkingLevel: 'HIGH',
      includeThoughts: true,
    });

    await chatGoogle([{ role: 'user', content: 'hi' }], [], 'gemini-3.1-pro-preview', undefined, undefined, {
      disableThinking: true,
    });
    expect(generateContent.mock.calls[1][0].config.thinkingConfig).toEqual({ thinkingLevel: 'LOW' });

    await chatGoogle([{ role: 'user', content: 'hi' }], [], 'gemini-2.5-flash', undefined, undefined, {
      disableThinking: true,
    });
    expect(generateContent.mock.calls[2][0].config.thinkingConfig).toEqual({ thinkingBudget: 0 });

    await chatGoogle([{ role: 'user', content: 'hi' }], [], 'gemini-2.5-pro', undefined, undefined, {
      disableThinking: true,
    });
    expect(generateContent.mock.calls[3][0].config.thinkingConfig).toEqual({ thinkingBudget: 128 });
  });

  it('accepts pure-thinking MAX_TOKENS Google chunks with omitted parts and candidatesTokenCount', async () => {
    const reasons = new Set<string>(Object.values(FinishReason));
    expect(() => assertGoogleChunk({
      candidates: [{ index: 0, content: { role: 'model' }, finishReason: 'MAX_TOKENS' }],
      usageMetadata: { promptTokenCount: 200, thoughtsTokenCount: 4096 },
    }, reasons, undefined, true)).not.toThrow();

    generateContent.mockResolvedValue({
      candidates: [{ index: 0, content: { role: 'model' }, finishReason: 'MAX_TOKENS' }],
      usageMetadata: { promptTokenCount: 200, thoughtsTokenCount: 4096 },
    });
    const res = await chatGoogle([{ role: 'user', content: 'think' }], [], 'gemini-3.1-pro-preview', undefined, undefined, {
      bounded: true,
      maxOutputTokens: 4096,
    });
    expect(res.finishReason).toBe('length');
    expect(res.usage).toEqual({ inputTokens: 200, outputTokens: 4096 });
  });

  it('aborts a stalled Google stream when CALLIOPE_STREAM_IDLE_TIMEOUT_MS elapses', async () => {
    process.env.CALLIOPE_STREAM_IDLE_TIMEOUT_MS = '40';
    generateContentStream.mockImplementation((req: { config?: { abortSignal?: AbortSignal } }) =>
      Promise.resolve({
        [Symbol.asyncIterator]() {
          return {
            next: () => new Promise((_, reject) => {
              req.config?.abortSignal?.addEventListener('abort', () => {
                reject(req.config?.abortSignal?.reason ?? new Error('aborted'));
              });
            }),
          };
        },
      }),
    );

    await expect(
      chatGoogle([{ role: 'user', content: 'hi' }], [], 'gemini-3.1-pro-preview', () => {}),
    ).rejects.toThrow(/Google stream stalled/);
  });

  it('enables streaming usage, extracts cached_tokens, and forwards reasoning effort on OpenRouter', async () => {
    openAICreate.mockResolvedValue((async function* () {
      yield { choices: [{ delta: { content: 'ok' }, finish_reason: null }] };
      yield {
        choices: [{ delta: {}, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 50,
          prompt_tokens_details: { cached_tokens: 800 },
        },
      };
    })());

    const res = await chatOpenAICompatible(
      'openrouter',
      [{ role: 'user', content: 'hi' }],
      [],
      'google/gemini-3.1-pro-preview',
      () => {},
      undefined,
      { reasoningEffort: 'high' },
    );

    const params = openAICreate.mock.calls[0][0];
    expect(params.stream_options).toEqual({ include_usage: true });
    expect(params.reasoning).toEqual({ effort: 'high' });
    expect(res.usage).toEqual({ inputTokens: 1000, outputTokens: 50, cacheReadInputTokens: 800 });
  });

  it('prices Gemini 2.5/3.x and OpenRouter vendor-prefixed models accurately with cache discount', () => {
    // gemini-3.1-pro-preview: $2/1M input, $12/1M output
    const direct = calculateCost('gemini-3.1-pro-preview', 1_000_000, 100_000, {
      cacheReadInputTokens: 800_000,
    });
    // uncached = 200k ($0.40) + cached 800k * 0.1 ($0.16) + output 100k ($1.20) = $1.76
    expect(direct).toBeCloseTo(1.76, 6);

    const viaOpenRouter = calculateCost('google/gemini-3.1-pro-preview', 1_000_000, 100_000, {
      cacheReadInputTokens: 800_000,
    });
    expect(viaOpenRouter).toBeCloseTo(1.76, 6);

    const claudeViaOpenRouter = calculateCost('anthropic/claude-sonnet-4-6', 1_000_000, 100_000);
    expect(claudeViaOpenRouter).toBeCloseTo(4.5, 6);
  });

  it('provides full fallback context/output limits for Gemini 3.x and 2.5 models', () => {
    expect(getModelContextLimit('google', 'gemini-3.1-pro-preview')).toBe(1048576);
    expect(getModelMaxOutput('google', 'gemini-3.1-pro-preview')).toBe(65536);
    expect(getModelMaxOutput('google', 'gemini-2.5-pro')).toBe(65536);
  });

  it('classifies Google gRPC RESOURCE_EXHAUSTED and high-demand overload errors as retryable', () => {
    expect(classifyError(new Error('RESOURCE_EXHAUSTED: quota exceeded'))).toMatchObject({
      category: 'rate_limit',
      retryable: true,
    });
    expect(classifyError(new Error('The model is overloaded. Please try again later.'))).toMatchObject({
      category: 'server',
      retryable: true,
    });
    expect(classifyError(new Error('Experiencing high demand right now'))).toMatchObject({
      category: 'server',
      retryable: true,
    });
  });
});
