import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { autoCompress, configureAutoCompressor, getAutoCompressorConfig } from '../src/auto-compressor.js';
import * as config from '../src/config.js';
import { calculateMaxTokens, estimateContextUsage, estimateInputTokens } from '../src/providers/types.js';
import type { Message, Tool } from '../src/types.js';

const defaults = getAutoCompressorConfig();
const model = 'review-fixture';
const task: Message[] = [{ role: 'user', content: 'Review the complete change and verify all acceptance criteria. '.repeat(900) }];
const tools: Tool[] = [{ name: 'read', description: 'Read the selected file. '.repeat(800), parameters: { type: 'object', properties: {} } }];
beforeEach(() => {
  vi.stubEnv('OPENAI_BASE_URL', '');
  config.resetConfig();
  config.setProviderCred('openai', { apiKey: 'fixture', baseUrl: 'https://api.openai.com/v1' });
});
afterEach(() => { configureAutoCompressor(defaults); config.resetConfig(); vi.unstubAllEnvs(); });

it('keeps a large single review request intact and includes tool schemas without lowering spend estimates', async () => {
  const before = estimateInputTokens(task, tools);
  expect(before).toBeGreaterThan(40000);
  const result = await autoCompress(task, 32000, 'openai', model, undefined, undefined, tools);
  expect(result.messages).toEqual(task);
  expect(result.originalTokens).toBe(estimateContextUsage('openai', model, task, tools).estimated);
  expect(result.originalTokens).toBeGreaterThan(estimateContextUsage('openai', model, task, []).estimated);
  expect(calculateMaxTokens('openai', model, task, tools, 1500)).toBe(1500);
  expect(estimateInputTokens(task, tools)).toBe(before);
});

it('still refuses genuinely oversized text, custom targets and multimodal requests', () => {
  const large: Message[] = [{ role: 'user', content: ' 012 345 678 901'.repeat(15000) }];
  expect(() => calculateMaxTokens('openai', model, large, [])).toThrow(/Request context/);
  const image: Message = { role: 'user', content: [{ type: 'image', data: 'a', mediaType: 'image/png' }] };
  expect(() => calculateMaxTokens('openai', model, [...task, image], tools)).toThrow(/Request context/);
  config.setProviderCred('openai', { apiKey: 'fixture', baseUrl: 'https://custom.invalid/v1' });
  expect(() => calculateMaxTokens('openai', model, task, tools)).toThrow(/Request context/);
});

it('prunes a stale read before summarizing the original task and preserves the newest parallel results', async () => {
  const call = (id: string) => ({ id, name: 'read', arguments: {} });
  const messages: Message[] = [
    { role: 'user', content: 'Keep the issue open.' },
    { role: 'assistant', content: '', toolCalls: [call('a')] },
    { role: 'tool', toolCallId: 'a', content: 'verbose read '.repeat(1100) },
    { role: 'assistant', content: '', toolCalls: [call('b'), call('c')] },
    { role: 'tool', toolCallId: 'b', content: 'b'.repeat(2200) },
    { role: 'tool', toolCallId: 'c', content: 'latest' },
  ];
  const summarize = vi.fn();
  const result = await autoCompress(messages, 8000, 'anthropic', model, undefined, summarize);
  expect(result.method).toBe('heuristic');
  expect(result.messages[2]?.content).toContain('Pruned prior tool');
  expect(result.messages.slice(0, 2)).toEqual(messages.slice(0, 2));
  expect(result.messages.slice(3)).toEqual(messages.slice(3));
  expect(summarize).not.toHaveBeenCalled();
  configureAutoCompressor({ enabled: false });
  expect((await autoCompress(messages, 8000, 'anthropic', model)).messages).toEqual(messages);
});

it('counts tool arguments, text blocks and retained provider state under pressure', () => {
  const base: Message[] = [...task, { role: 'assistant', content: [{ type: 'text', text: '<|endoftext|>' }] }];
  const withCall: Message[] = [...base, {
    role: 'assistant', content: '', providerMetadata: { reasoning: 'stored'.repeat(800) },
    toolCalls: [{ id: 'read-1', name: 'read', arguments: { path: 'example'.repeat(800) } }],
  }, { role: 'tool', toolCallId: 'read-1', content: 'read result' }];
  const estimate = (messages: Message[]) => estimateContextUsage('openai', model, messages, []).estimated;
  expect(estimate(base)).toBeLessThan(estimateInputTokens(base, []));
  expect(estimate(withCall)).toBeGreaterThan(estimate(base));
  expect(estimateContextUsage('anthropic', model, withCall, []).estimated).toBe(estimateInputTokens(withCall, []));
});
