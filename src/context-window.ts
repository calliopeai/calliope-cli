import { createRequire } from 'node:module';
import { getBaseUrl } from './config.js';
import { estimateInputTokens } from './context-tokens.js';
import type { LLMProvider, Message, Tool } from './types.js';

const require = createRequire(import.meta.url);

/**
 * A single protected task can exceed the character heuristic before any history
 * exists to summarize. Refine large direct OpenAI text requests locally. Keep
 * the conservative estimate for spend reservations, images and custom targets.
 */
export function estimateWindowTokens(provider: LLMProvider, messages: Message[], tools: Tool[]): number {
  const rough = estimateInputTokens(messages, tools);
  if (provider !== 'openai' || rough < 8192 || rough > 600000) return rough;
  if (messages.some(m => typeof m.content !== 'string' && m.content.some(b => b.type !== 'text'))) return rough;

  try {
    const endpoint = getBaseUrl(provider) || process.env.OPENAI_BASE_URL;
    if (endpoint && endpoint.replace(/\/$/, '') !== 'https://api.openai.com/v1') return rough;
    // Load the vocabulary only under pressure. Keep the tokenizer's work bounded
    // even on long, unbroken runs and count special-token literals as plain text.
    const { countTokens } = require('gpt-tokenizer/encoding/o200k_base') as typeof import('gpt-tokenizer/encoding/o200k_base');
    const count = (text: string) => {
      let n = 0;
      for (let i = 0; i < text.length; i += 4096) {
        n += countTokens(text.slice(i, i + 4096), { disallowedSpecial: new Set<string>() });
      }
      return n;
    };
    let tokens = 32 * messages.length;
    for (const m of messages) {
      if (typeof m.content === 'string') tokens += count(m.content);
      else for (const block of m.content) if (block.type === 'text') tokens += count(block.text) + 8;
      if (m.toolCalls) tokens += count(JSON.stringify(m.toolCalls));
      if (m.toolCallId) tokens += count(m.toolCallId);
      if (m.providerMetadata) tokens += count(JSON.stringify(m.providerMetadata));
    }
    if (tools.length) tokens += count(JSON.stringify(tools)) + 32 * tools.length;
    // Allow for differences in model vocabulary and protocol framing. The
    // provider's context buffer and minimum output check still apply.
    return Math.ceil(tokens * 1.15);
  } catch {
    return rough;
  }
}
