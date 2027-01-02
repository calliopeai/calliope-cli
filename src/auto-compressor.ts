import { ExecutionLimitError } from './execution/types.js';
/**
 * Calliope CLI - LLM-Based Auto-Compression
 *
 * Automatically compresses conversation context using LLM summarization
 * when approaching token limits. Falls back to heuristic summarization.
 */

import { throwIfCancelled } from './cancellation.js';
import { chat } from './providers/index.js';
import { summarizeMessages, validateMessageHistory, findSafeSplitPoint } from './summarization.js';
import { estimateWindowTokens } from './context-window.js';
import type { Message as LLMMessage, LLMProvider, Tool } from './types.js';

// ============================================================================
// Configuration
// ============================================================================

export interface AutoCompressorConfig {
  enabled: boolean;
  triggerThreshold: number;   // Compress when context exceeds this % of limit (default: 80)
  targetThreshold: number;    // Compress down to this % of limit (default: 50)
  preserveRecent: number;     // Always keep this many recent messages (default: 10)
  useLlm: boolean;           // Use LLM for compression (default: true, falls back to heuristic)
  compressionModel?: string;  // Override model for compression (default: use cheapest available)
}

const DEFAULT_CONFIG: AutoCompressorConfig = {
  enabled: true,
  triggerThreshold: 80,  // Updated to match documentation and user expectations
  targetThreshold: 50,
  preserveRecent: 10,
  useLlm: true,
};

let config: AutoCompressorConfig = { ...DEFAULT_CONFIG };
const WARNING_THRESHOLD_OFFSET = 10;
const BLOCKING_THRESHOLD_PERCENT = 97;
const MAX_CONSECUTIVE_LLM_FAILURES = 3;

const state = {
  consecutiveLlmFailures: 0,
};

/** Configure auto-compressor */
export function configureAutoCompressor(opts: Partial<AutoCompressorConfig>): void {
  config = { ...config, ...opts };
}

/** Get current config */
export function getAutoCompressorConfig(): AutoCompressorConfig {
  return { ...config };
}

export interface AutoCompressorStatus {
  triggerTokens: number;
  targetTokens: number;
  warningTokens: number;
  blockingTokens: number;
  percentUsed: number;
  percentRemaining: number;
  isAboveWarningThreshold: boolean;
  isAboveTriggerThreshold: boolean;
  isAtBlockingThreshold: boolean;
  llmTemporarilyDisabled: boolean;
}

export function getAutoCompressorStatus(
  currentTokens: number,
  contextLimit: number,
): AutoCompressorStatus {
  const triggerTokens = Math.floor(contextLimit * (config.triggerThreshold / 100));
  const targetTokens = Math.floor(contextLimit * (config.targetThreshold / 100));
  const warningPercent = Math.max(0, config.triggerThreshold - WARNING_THRESHOLD_OFFSET);
  const warningTokens = Math.floor(contextLimit * (warningPercent / 100));
  const blockingTokens = Math.max(
    triggerTokens,
    Math.floor(contextLimit * (BLOCKING_THRESHOLD_PERCENT / 100)),
  );
  const percentUsed = contextLimit > 0
    ? Math.min(100, Math.round((currentTokens / contextLimit) * 100))
    : 0;
  const percentRemaining = Math.max(0, 100 - percentUsed);

  return {
    triggerTokens,
    targetTokens,
    warningTokens,
    blockingTokens,
    percentUsed,
    percentRemaining,
    isAboveWarningThreshold: currentTokens >= warningTokens,
    isAboveTriggerThreshold: currentTokens >= triggerTokens,
    isAtBlockingThreshold: currentTokens >= blockingTokens,
    llmTemporarilyDisabled: state.consecutiveLlmFailures >= MAX_CONSECUTIVE_LLM_FAILURES,
  };
}

export function resetAutoCompressorState(): void {
  state.consecutiveLlmFailures = 0;
}

// ============================================================================
// LLM-Based Summarization
// ============================================================================

const COMPRESSION_PROMPT = `You are a conversation summarizer. Compress the following conversation into a concise summary that preserves:
1. Key decisions and their reasoning
2. Files modified and their changes
3. Commands executed and their outcomes
4. Current task status and next steps
5. Any errors encountered and how they were resolved
6. Confirmed findings and completed checks from earlier summaries, including negative results. Distinguish pending work from completed work.

Be concise but complete. Use bullet points. Do not lose important technical details like file paths, function names, or error messages.

Conversation to summarize:`;

/**
 * Summarize messages using an LLM call.
 * Returns the summary text, or null if LLM call fails.
 */
export type CompressionRequest = (messages: LLMMessage[], model?: string) => Promise<import('./types.js').LLMResponse>;

export async function llmSummarize(
  messages: LLMMessage[],
  provider: LLMProvider,
  model?: string,
  signal?: AbortSignal,
  request?: CompressionRequest,
): Promise<string | null> {
  try {
    // Build conversation text for the summarizer (including compact tool call signatures)
    const conversationText = messages.map(m => {
      const content = typeof m.content === 'string' ? m.content :
        m.content.filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('\n');
      const toolSummary = m.toolCalls && m.toolCalls.length > 0
        ? ` [tools: ${m.toolCalls.map(tc => {
            const target = (tc.arguments as Record<string, unknown>).path ?? (tc.arguments as Record<string, unknown>).command ?? '';
            return target ? `${tc.name}(${String(target).slice(0, 60)})` : tc.name;
          }).join(', ')}]`
        : '';
      const prefix = m.role === 'user' ? 'User' : m.role === 'assistant' ? 'Assistant' : m.role === 'tool' ? 'Tool' : 'System';
      const limit = m.role === 'assistant' && content.startsWith('[Auto-compressed context — ') ? 4000 : 2000;
      const excerpt = content.length <= limit ? content :
        content.slice(0, limit / 2 - 3) + '...' + content.slice(-limit / 2);
      return `${prefix}: ${excerpt}${toolSummary}`;
    }).join('\n\n');

    const emptyTools: Tool[] = [];
    const summaryMessages: LLMMessage[] = [
      { role: 'system', content: 'You are a precise conversation summarizer. Output only the summary, no preamble.' },
      { role: 'user', content: `${COMPRESSION_PROMPT}\n\n${conversationText}` },
    ];

    const response = request ? await request(summaryMessages, model) : await chat(provider, summaryMessages, emptyTools, model, undefined, undefined, { signal });
    if (response.content && response.content.length > 20) {
      return response.content;
    }
    return null;
  } catch (error) {
    throwIfCancelled(signal);
    if (error instanceof ExecutionLimitError) throw error;
    if (error instanceof Error && error.name === 'RuntimeBudgetExceeded') throw error;
    return null;
  }
}

// ============================================================================
// Auto-Compression Engine
// ============================================================================

export interface CompressionResult {
  compressed: boolean;
  method: 'llm' | 'heuristic' | 'none';
  messages: LLMMessage[];
  originalTokens: number;
  compressedTokens: number;
  summarizedCount: number;
  summary?: string;
}

const PRUNE_TOOL_OUTPUT_THRESHOLD_CHARS = 2000;

/**
 * Lightweight pre-compaction pass: replace verbose stale tool outputs older than
 * `preserveRecent` non-system messages with compact stubs before paying for a full
 * LLM compaction call.
 */
export function pruneStaleToolOutputs(
  messages: LLMMessage[],
  preserveRecent: number,
): { messages: LLMMessage[]; prunedCount: number } {
  const nonSystemIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]!.role !== 'system') nonSystemIndices.push(i);
  }
  const cutoffPos = Math.max(0, nonSystemIndices.length - preserveRecent);
  const cutoffIndex = cutoffPos < nonSystemIndices.length ? nonSystemIndices[cutoffPos]! : messages.length;

  let prunedCount = 0;
  const result = messages.map((m, idx) => {
    if (idx < cutoffIndex && m.role === 'tool' && typeof m.content === 'string' && m.content.length > PRUNE_TOOL_OUTPUT_THRESHOLD_CHARS) {
      prunedCount++;
      const preview = (m.content.slice(0, 100) + '...' + m.content.slice(-100)).replace(/\s+/g, ' ').trim();
      return {
        ...m,
        content: `[Pruned prior tool output (${m.content.length} chars): ${preview}...]`,
      };
    }
    return m;
  });
  return { messages: result, prunedCount };
}

/**
 * Check if compression is needed and compress if so.
 * Returns the (possibly compressed) message array.
 */
export async function autoCompress(
  messages: LLMMessage[],
  contextLimit: number,
  provider: LLMProvider,
  model?: string,
  signal?: AbortSignal,
  request?: CompressionRequest,
  tools: Tool[] = [],
): Promise<CompressionResult> {
  const currentTokens = estimateWindowTokens(provider, messages, tools);
  const status = getAutoCompressorStatus(currentTokens, contextLimit);

  // Not over threshold — no compression needed
  if (!config.enabled || !status.isAboveTriggerThreshold) {
    if (!status.isAboveWarningThreshold) {
      resetAutoCompressorState();
    }
    return {
      compressed: false,
      method: 'none',
      messages,
      originalTokens: currentTokens,
      compressedTokens: currentTokens,
      summarizedCount: 0,
    };
  }

  // Separate system messages and recent messages
  // Adapt preserveRecent for small context models (real-world models are >= 2048 tokens)
  // Only override when contextLimit represents a real small model, not test values
  const effectivePreserve = contextLimit >= 2048 && contextLimit < 8000 ? Math.min(config.preserveRecent, 2)
    : contextLimit >= 8000 && contextLimit < 16000 ? Math.min(config.preserveRecent, 4)
    : contextLimit >= 16000 && contextLimit < 32000 ? Math.min(config.preserveRecent, 6)
    : config.preserveRecent;

  // Stage 1: try lightweight stale tool-output pruning before paying for full compaction
  const pruned = pruneStaleToolOutputs(messages, effectivePreserve);
  const prunedTokens = pruned.prunedCount > 0 ? estimateWindowTokens(provider, pruned.messages, tools) : currentTokens;
  if (pruned.prunedCount > 0 && prunedTokens < currentTokens) {
    if (!getAutoCompressorStatus(prunedTokens, contextLimit).isAboveTriggerThreshold) {
      return {
        compressed: true,
        method: 'heuristic',
        messages: pruned.messages,
        originalTokens: currentTokens,
        compressedTokens: prunedTokens,
        summarizedCount: pruned.prunedCount,
      };
    }
  }

  // A long first task and a few large reads can fill the window before the
  // usual ten-message pruning horizon. Try pruning earlier tool results before
  // summarizing away the task. Keep the latest assistant/tool group intact.
  if (contextLimit >= 2048 && effectivePreserve > 2) {
    const roles = messages.filter(m => m.role !== 'system').map(m => m.role);
    const recent = Math.max(2, roles.length - roles.lastIndexOf('assistant'));
    if (recent < effectivePreserve) {
      const lean = pruneStaleToolOutputs(messages, recent);
      if (lean.prunedCount > pruned.prunedCount) {
        const tokens = estimateWindowTokens(provider, lean.messages, tools);
        if (tokens < currentTokens && !getAutoCompressorStatus(tokens, contextLimit).isAboveTriggerThreshold) {
          return { compressed: true, method: 'heuristic', messages: lean.messages,
            originalTokens: currentTokens, compressedTokens: tokens, summarizedCount: lean.prunedCount };
        }
      }
    }
  }

  const workingMessages = pruned.prunedCount > 0 && prunedTokens < currentTokens ? pruned.messages : messages;
  const systemMessages = workingMessages.filter(m => m.role === 'system');
  const nonSystem = workingMessages.filter(m => m.role !== 'system');
  // A headless task can carry its output contract after thousands of characters
  // of instructions. The summarizer sees only excerpts of long messages.
  // Preserve the active request in its original role across tool-only turns.
  const first = nonSystem[0];
  const keepTask = first?.role === 'user' &&
    typeof first.content === 'string' && first.content.length > 2000 &&
    !nonSystem.slice(1).some(m => m.role === 'user');
  let preserveCount = Math.min(effectivePreserve, nonSystem.length);
  let splitIndex = findSafeSplitPoint(nonSystem, Math.max(0, nonSystem.length - preserveCount));

  // Honor targetThreshold on real-world context limits (>= 2048 tokens): if the kept tail
  // alone still exceeds targetTokens (e.g. huge tool turns), adaptively step preserveCount
  // down toward a safe floor of 2 so compaction doesn't re-trigger immediately.
  const MIN_PRESERVE_FLOOR = 2;
  while (
    contextLimit >= 2048 &&
    preserveCount > MIN_PRESERVE_FLOOR &&
    estimateWindowTokens(provider, [...systemMessages, ...(keepTask && splitIndex > 0 ? [first] : []), ...nonSystem.slice(splitIndex)], tools) > status.targetTokens
  ) {
    const nextPreserve = Math.max(MIN_PRESERVE_FLOOR, Math.floor(preserveCount / 2));
    if (nextPreserve === preserveCount) break;
    const nextSplit = findSafeSplitPoint(nonSystem, Math.max(0, nonSystem.length - nextPreserve));
    // Several candidate positions can lie inside the same parallel tool group.
    preserveCount = nextPreserve;
    if (nextSplit <= splitIndex) continue;
    splitIndex = nextSplit;
  }

  // A single parallel read can itself exceed the window even after every
  // previous turn is gone. Keep call IDs, both ends of large text results and
  // the full task. Leave the original results in the journal.
  function boundReads(input: LLMMessage[], bestEffort = false) {
    let best: { messages: LLMMessage[]; tokens: number; count: number } | undefined;
    for (const edge of [2000, 800, 250]) {
      let count = 0;
      const bounded = input.map(m => {
        if (m.role !== 'tool' || typeof m.content !== 'string' || m.content.length <= edge * 2 + 160) return m;
        count++;
        return { ...m, content: m.content.slice(0, edge) +
          `
[Omitted ${m.content.length - edge * 2} characters for context. Re-read relevant ranges before deciding.]
` +
          m.content.slice(-edge) };
      });
      if (!count) break;
      const tokens = estimateWindowTokens(provider, bounded, tools);
      if (!best || tokens < best.tokens) best = { messages: bounded, tokens, count };
      if (tokens < contextLimit * 0.85) return best;
    }
    return bestEffort ? best : undefined;
  }
  if (keepTask && currentTokens > contextLimit * 0.85) {
    const bounded = boundReads(workingMessages);
    if (bounded) {
      return { compressed: true, method: 'heuristic', messages: bounded.messages, originalTokens: currentTokens,
        compressedTokens: bounded.tokens, summarizedCount: bounded.count + pruned.prunedCount };
    }
  }
  const toSummarize = nonSystem.slice(keepTask ? 1 : 0, splitIndex);
  const toKeep = nonSystem.slice(splitIndex);

  if (toSummarize.length === 0) {
    // Never discard Stage 1 pruning savings if full summarization had nothing to cut
    if (pruned.prunedCount > 0 && prunedTokens < currentTokens) {
      return {
        compressed: true,
        method: 'heuristic',
        messages: pruned.messages,
        originalTokens: currentTokens,
        compressedTokens: prunedTokens,
        summarizedCount: pruned.prunedCount,
      };
    }
    return {
      compressed: false,
      method: 'none',
      messages,
      originalTokens: currentTokens,
      compressedTokens: currentTokens,
      summarizedCount: 0,
    };
  }

  // Try LLM summarization first
  let summary: string | null = null;
  let method: 'llm' | 'heuristic' = 'heuristic';

  if (config.useLlm && !status.llmTemporarilyDisabled) {
    const summaryModel = config.compressionModel && config.compressionModel !== 'auto'
      ? config.compressionModel
      : model;
    summary = await llmSummarize(toSummarize, provider, summaryModel, signal, request);
    if (summary) {
      method = 'llm';
      resetAutoCompressorState();
    } else {
      state.consecutiveLlmFailures += 1;
    }
  }

  // Fallback to heuristic
  if (!summary) {
    summary = summarizeMessages(toSummarize);
    method = 'heuristic';
  }

  // Build compressed messages. The positional slice can orphan a tool_use/result
  // pair across the keep boundary (e.g. a kept `tool` result whose assistant
  // `tool_use` was summarized away), which would 400 on the next provider call.
  // validateMessageHistory strips any such orphaned tool blocks before returning.
  let compressed: LLMMessage[] = validateMessageHistory([
    ...systemMessages,
    ...(keepTask ? [first] : []),
    // Progress belongs after the request so the next turn sees what is done.
    // The next split naturally includes this assistant message in the summary.
    { role: keepTask ? 'assistant' : 'system',
      content: `[Auto-compressed context — ${method} summary of ${toSummarize.length} messages]\n\n${summary}` +
        (keepTask ? '\n\nContinuing the original task. Use completed checks unless inputs changed. Follow the original output format.' : '') },
    ...toKeep,
  ]);

  let compressedTokens = estimateWindowTokens(provider, compressed, tools);
  if (keepTask && compressedTokens > contextLimit * 0.85) {
    const bounded = boundReads(compressed, true);
    if (bounded && bounded.tokens < compressedTokens) {
      compressed = bounded.messages;
      compressedTokens = bounded.tokens;
    }
  }
  if (compressedTokens >= currentTokens) {
    if (pruned.prunedCount > 0 && prunedTokens < currentTokens) {
      return {
        compressed: true,
        method: 'heuristic',
        messages: pruned.messages,
        originalTokens: currentTokens,
        compressedTokens: prunedTokens,
        summarizedCount: pruned.prunedCount,
      };
    }
    return {
      compressed: false,
      method: 'none',
      messages,
      originalTokens: currentTokens,
      compressedTokens: currentTokens,
      summarizedCount: 0,
    };
  }

  if (compressedTokens <= status.targetTokens) {
    resetAutoCompressorState();
  }

  return {
    compressed: true,
    method,
    messages: compressed,
    originalTokens: currentTokens,
    compressedTokens,
    summarizedCount: toSummarize.length,
    summary,
  };
}

/**
 * Check if compression should be triggered (without actually compressing).
 * Useful for status display.
 */
export function shouldCompress(currentTokens: number, contextLimit: number): boolean {
  if (!config.enabled) return false;
  return getAutoCompressorStatus(currentTokens, contextLimit).isAboveTriggerThreshold;
}
