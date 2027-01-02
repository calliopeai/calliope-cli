import { describe, it, expect, vi, beforeEach } from 'vitest';

const generateContentStreamMock = vi.fn();

vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContentStream: generateContentStreamMock,
      generateContent: vi.fn(),
    };
  },
  FinishReason: {
    STOP: 'STOP',
    MAX_TOKENS: 'MAX_TOKENS',
    SAFETY: 'SAFETY',
    RECITATION: 'RECITATION',
    MALFORMED_FUNCTION_CALL: 'MALFORMED_FUNCTION_CALL',
    UNEXPECTED_TOOL_CALL: 'UNEXPECTED_TOOL_CALL',
    OTHER: 'OTHER',
  },
}));

vi.mock('../src/config.js', () => ({
  getApiKey: vi.fn((p: string) => (p === 'google' ? 'test-google-key' : undefined)),
  getBaseUrl: vi.fn(() => undefined),
  getProviderCred: vi.fn(() => undefined),
  get: vi.fn(() => undefined),
}));

vi.mock('../src/auth/google.js', () => ({
  googleAdcSelected: vi.fn(() => false),
}));

import { chatGoogle } from '../src/providers/google.js';

function streamOf(chunks: unknown[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c;
    },
  };
}

describe('chatGoogleGenAI stream error recovery and message normalization', () => {
  beforeEach(() => {
    generateContentStreamMock.mockReset();
  });

  it('maps MALFORMED_FUNCTION_CALL to errorCode invalid_tool_arguments with diagnostic warning', async () => {
    generateContentStreamMock.mockResolvedValueOnce(streamOf([
      {
        candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL', content: { parts: [] } }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 12 },
      },
    ]));

    const res = await chatGoogle(
      [{ role: 'user', content: 'run configure' }],
      [],
      'gemini-2.5-flash',
      () => {},
      undefined,
      { maxOutputTokens: 1024 },
    );

    expect(res.finishReason).toBe('error');
    expect(res.errorCode).toBe('invalid_tool_arguments');
    expect(res.toolCalls).toBeUndefined();
    expect(res.warnings?.[0]).toContain('MALFORMED_FUNCTION_CALL');
  });

  it('preserves raw terminal finishReason in warnings for non-recoverable errors like SAFETY', async () => {
    generateContentStreamMock.mockResolvedValueOnce(streamOf([
      {
        candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }],
        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 0 },
      },
    ]));

    const res = await chatGoogle(
      [{ role: 'user', content: 'test' }],
      [],
      'gemini-2.5-flash',
      () => {},
      undefined,
      { maxOutputTokens: 1024 },
    );

    expect(res.finishReason).toBe('error');
    expect(res.errorCode).toBeUndefined();
    expect(res.warnings?.[0]).toContain('Google Gemini finishReason=SAFETY');
  });

  it('merges trailing user message after tool functionResponse to preserve role alternation', async () => {
    generateContentStreamMock.mockResolvedValueOnce(streamOf([
      {
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'done' }] } }],
        usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 5 },
      },
    ]));

    const res = await chatGoogle(
      [
        { role: 'user', content: 'set auto' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'c1', name: 'configure', arguments: { key: 'sandboxMode', value: 'auto' } }],
        },
        { role: 'tool', toolCallId: 'c1', content: 'sandboxMode = "auto"' },
        { role: 'user', content: 'ok' },
      ],
      [],
      'gemini-2.5-flash',
      () => {},
      undefined,
      { maxOutputTokens: 1024 },
    );

    expect(res.finishReason).toBe('stop');
    expect(res.content).toBe('done');
    const req = generateContentStreamMock.mock.calls[0]![0];
    expect(req.contents).toHaveLength(3);
    expect(req.contents[0].role).toBe('user');
    expect(req.contents[1].role).toBe('model');
    expect(req.contents[1].parts).toEqual([
      { text: '' },
      { functionCall: { name: 'configure', args: { key: 'sandboxMode', value: 'auto' } } },
    ]);
    expect(req.contents[2].role).toBe('user');
    expect(req.contents[2].parts).toEqual([
      { functionResponse: { name: 'configure', response: { result: 'sandboxMode = "auto"' } } },
      { text: 'ok' },
    ]);
  });
});
