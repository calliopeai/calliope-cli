/**
 * Provider Shared Types & Utilities
 *
 * Constants, token estimation, context health, validation, and shared helpers.
 */

import { getModelContextLimit, getModelMaxOutput } from '../model-detection.js';
import { estimateInputTokens } from '../context-tokens.js';
import { ExecutionLimitError } from '../execution/types.js';
export { estimateInputTokens } from '../context-tokens.js';
import type { Message, Tool, LLMResponse, LLMProvider, TextContent } from '../types.js';

// Constants
export const MAX_TOKENS = 8192;
export const ANTHROPIC_NON_STREAM_OUTPUT_LIMIT = 8192;
export const MIN_OUTPUT_TOKENS = 1024; // Minimum output tokens to request
export const CONTEXT_BUFFER_PERCENT = 0.08; // 8% of context as safety buffer
export const CONTEXT_BUFFER_MIN = 1024; // Minimum buffer (scales with context size)

/** Maximum allowed content length (1MB) to prevent memory issues */
export const MAX_CONTENT_LENGTH = 1024 * 1024;

// Debug logging helper. Writes to /tmp/calliope-debug.log (file, not stdout)
// so it doesn't corrupt the Ink TUI. Enable via --debug CLI flag or
// CALLIOPE_DEBUG=1 env var.
const DEBUG_FILE = '/tmp/calliope-debug.log';
export function debugLog(message: string, ...args: unknown[]): void {
  if (process.env.CALLIOPE_DEBUG !== '1') return;
  const line = args.length
    ? `${new Date().toISOString()} ${message} ${args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')}\n`
    : `${new Date().toISOString()} ${message}\n`;
  // Async best-effort append; swallow errors.
  import('fs').then(fs => fs.appendFile(DEBUG_FILE, line, () => {})).catch(() => {});
}

/**
 * Streaming callback type
 */
export type StreamCallback = (token: string) => void;

/**
 * Retry callback type for UI updates
 */
export type RetryCallback = (attempt: number, error: Error, delayMs: number) => void;

export type ProviderPriceCeiling = Readonly<{ input: number; output: number }>;
export interface AdapterLimits { reasoningEffort?: import('../models/index.js').ReasoningEffort; maxOutputTokens?: number; bounded?: boolean; inputCount?:import('../execution/billing.js').InputCount; priceCeiling?: ProviderPriceCeiling; maxProviderRetries?: number;
  /** Shared dispatcher sets this only when an accounted response checkpoint is installed. */
  retainCompletedResponse?: boolean;
  /** Optional live reasoning/thinking chunk callback for reasoning models before visible text arrives. */
  onThinking?: (thought: string) => void;
  /** One-shot recovery flag: suppress native thinking on the next request after a pure-thinking length exhaustion. */
  disableThinking?: boolean;
}
export interface ProviderAttemptBudget {
  /** Conservative rates used by this native reservation, in USD per million tokens. */
  readonly billingRates?: Readonly<{ input: number; output: number }>;
  readonly priceCeiling?: ProviderPriceCeiling;
  inputCounting?:'anthropic-count-tokens';
  reserve(attempt: {provider: LLMProvider; model: string; target: string; maxOutputTokens: number; inputCount?:import('../execution/billing.js').InputCount; priceCeiling?:ProviderPriceCeiling}): Promise<string>;
  settle(id: string, outcome: 'success' | 'error' | 'cancelled', usage?: LLMResponse['usage']): Promise<void>;
}
/** An explicit caller limit never expands the adapter's own context/output bound. */
export function limitOutputTokens(dynamic: number, maximum?: number): number {
  if (maximum === undefined) return dynamic;
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 100000000) throw new Error('maxOutputTokens must be an integer between 1 and 100000000');
  return Math.min(dynamic, maximum);
}

/**
 * Per-call options: cancellation across all providers, plus Ollama's optional
 * grammar-constrained `format` schema for tool-call repair (ignored elsewhere).
 */
/** Provider facts only; this checkpoint never grants replacement execution. */
export interface ProviderRequestCheckpoint {
  readonly version: 1;
  readonly reservationId: string;
  readonly provider: LLMProvider;
  readonly model: string;
  readonly target: string;
  readonly attempt: number;
}

export interface ProviderResponseCheckpoint extends ProviderRequestCheckpoint {
  readonly usageReported: boolean;
  readonly response: Readonly<LLMResponse>;
}

export interface ChatOptions extends AdapterLimits {
  attemptBudget?: ProviderAttemptBudget;
  /** Acknowledge the original reservation before inference. Rejection prohibits retry. */
  onRequestReserved?: (checkpoint: ProviderRequestCheckpoint) => Promise<void>;
  /** Persist the adapter-normalized response before shared sanitization,
   * cancellation, settlement or dependent effects.
   * Requires native attempt accounting. A rejected acknowledgment prohibits retry.
   * The detached response may arrive after cancellation; it grants no further execution.
   */
  onResponseReceived?: (checkpoint: ProviderResponseCheckpoint) => Promise<void>;
  /** Required to retry after visible partial output; append-only clients omit it. */
  onStreamReset?: () => void;
  onStreamEvent?: (event: import('./stream-attempt.js').StreamAttemptEvent) => void;
  signal?: AbortSignal;
  format?: unknown;
  onHealthWarning?: (message: string, denied?: boolean) => void;
  /** Runtime route origin; automatic continuations cannot force a quarantined target. */
  selectionMode?: 'auto' | 'explicit';
}

/**
 * Extract text from MessageContent
 */
export function getTextContent(content: Message['content']): string {
  if (typeof content === 'string') {
    return content;
  }
  return content
    .filter(block => block.type === 'text')
    .map(block => (block as TextContent).text)
    .join('\n');
}

/**
 * Calculate dynamic max_tokens based on available context space
 */
export function calculateMaxTokens(
  provider: LLMProvider,
  model: string,
  messages: Message[],
  tools: Tool[],
  maximum?: number,
  streaming = true
): number {
  const contextLimit = getModelContextLimit(provider, model);
  const estimatedInput = estimateInputTokens(messages, tools);
  // Use percentage-based buffer with minimum floor
  // A fixed floor must not consume an entire small, positively discovered window.
  const buffer = Math.min(Math.floor(contextLimit * 0.2), Math.max(CONTEXT_BUFFER_MIN, Math.ceil(contextLimit * CONTEXT_BUFFER_PERCENT)));
  const available = contextLimit - estimatedInput - buffer;

  debugLog(`Context calculation: limit=${contextLimit}, input≈${estimatedInput}, buffer=${buffer}, available=${available}`);

  const transportMaximum = provider === 'anthropic' && !streaming
    ? Math.min(maximum ?? ANTHROPIC_NON_STREAM_OUTPUT_LIMIT, ANTHROPIC_NON_STREAM_OUTPUT_LIMIT) : maximum;
  const maxOutput = limitOutputTokens(getModelMaxOutput(provider, model), transportMaximum);
  const minimum = Math.min(MIN_OUTPUT_TOKENS, maxOutput);
  if (available < minimum) {
    throw new ExecutionLimitError('budget', `Request context leaves ${available} estimated output tokens; at least ${minimum} are required. Configure reviewed provider limits or reduce the input/tool context before retrying.`);
  }
  return Math.min(maxOutput, available);
}

/**
 * Check if context needs summarization based on actual token usage
 * Call this with the input_tokens from the last API response
 */
export function needsSummarization(
  provider: LLMProvider,
  model: string,
  actualInputTokens: number
): boolean {
  const contextLimit = getModelContextLimit(provider, model);
  const threshold = contextLimit * 0.80; // Trigger summarization at 80% full
  return actualInputTokens >= threshold;
}

/**
 * Get context health info
 */
export function getContextHealth(
  provider: LLMProvider,
  model: string,
  actualInputTokens: number
): { limit: number; used: number; percent: number; needsSummarization: boolean } {
  const limit = getModelContextLimit(provider, model);
  const percent = Math.round((actualInputTokens / limit) * 100);
  return {
    limit,
    used: actualInputTokens,
    percent,
    needsSummarization: actualInputTokens >= limit * 0.80,
  };
}

/**
 * Estimate context usage before making a request (for pre-request summarization)
 * Uses conservative estimation since we don't have actual token counts yet
 */
export function estimateContextUsage(
  provider: LLMProvider,
  model: string,
  messages: Message[],
  tools: Tool[]
): { estimated: number; limit: number; percent: number; needsSummarization: boolean } {
  const estimated = estimateInputTokens(messages, tools);
  const limit = getModelContextLimit(provider, model);
  const percent = Math.round((estimated / limit) * 100);
  return {
    estimated,
    limit,
    percent,
    needsSummarization: estimated >= limit * 0.80, // Trigger auto-compact at 80%
  };
}

/**
 * Validate and sanitize LLM response
 */
export function validateLLMResponse(response: LLMResponse): LLMResponse {
  // Ensure content is a string
  if (response.content === null || response.content === undefined) {
    response.content = '';
  } else if (typeof response.content !== 'string') {
    response.content = String(response.content);
  }

  // Truncate if too long to prevent memory issues
  if (response.content.length > MAX_CONTENT_LENGTH) {
    debugLog('Response content truncated from', response.content.length, 'to', MAX_CONTENT_LENGTH);
    response.content = response.content.slice(0, MAX_CONTENT_LENGTH) + '\n... [truncated]';
  }

  // Validate tool calls if present
  if (response.toolCalls) {
    response.toolCalls = response.toolCalls.filter(call => {
      if (!call.id || typeof call.id !== 'string') {
        debugLog('Invalid tool call: missing or invalid id', call);
        return false;
      }
      if (!call.name || typeof call.name !== 'string') {
        debugLog('Invalid tool call: missing or invalid name', call);
        return false;
      }
      if (call.arguments === null || call.arguments === undefined) {
        call.arguments = {};
      }
      return true;
    });

    if (response.toolCalls.length === 0) {
      response.toolCalls = undefined;
    }
  }

  // Ensure valid finish reason
  if (!['stop', 'tool_use', 'length', 'error'].includes(response.finishReason)) {
    response.finishReason = 'stop';
  }
  if (response.finishReason !== 'error' ||
      (response.errorCode !== 'refusal' && response.errorCode !== 'invalid_tool_arguments')) delete response.errorCode;
  if (response.errorCode === 'invalid_tool_arguments') response.toolCalls = undefined;

  return response;
}

/** Normalize terminal reasons before clients decide whether a turn completed. */
export function normalizeFinishReason(reason: string | null | undefined, hasTools = false): LLMResponse['finishReason'] {
  const value = reason?.toLowerCase();
  if (value && ['error', 'failed', 'refusal', 'content_filter', 'safety', 'recitation', 'blocklist', 'prohibited_content', 'spii', 'malformed_function_call', 'unexpected_tool_call', 'guardrail_intervened', 'content_filtered', 'malformed_model_output', 'malformed_tool_use'].includes(value)) return 'error';
  if (value && ['length', 'max_tokens', 'max_output_tokens', 'incomplete', 'model_context_window_exceeded', 'pause_turn'].includes(value)) return 'length';
  return hasTools || value === 'tool_use' || value === 'tool_calls' ? 'tool_use' : 'stop';
}

export interface StreamIdleWatchdog {
  readonly signal: AbortSignal;
  readonly idleTimeoutMs: number;
  arm(): void;
  clear(): void;
  timedOut(): boolean;
  dispose(): void;
}

/**
 * Guard SSE streams against silent network stalls using CALLIOPE_STREAM_IDLE_TIMEOUT_MS
 * (default 180s; set to 0/off/none to disable). Links to the caller's AbortSignal so
 * explicit cancellation stays distinct from an idle timeout.
 */
export function createStreamIdleWatchdog(parentSignal?: AbortSignal): StreamIdleWatchdog {
  const env = process.env.CALLIOPE_STREAM_IDLE_TIMEOUT_MS?.trim().toLowerCase();
  const idleTimeoutMs = (() => {
    if (env === '0' || env === 'off' || env === 'none') return 0;
    const raw = Number(env);
    return Number.isFinite(raw) && raw > 0 ? raw : 180_000;
  })();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stalled = false;
  const onParentAbort = () => {
    if (timer) { clearTimeout(timer); timer = undefined; }
    controller.abort(parentSignal?.reason);
  };
  if (parentSignal) {
    if (parentSignal.aborted) onParentAbort();
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const clear = () => {
    if (timer) { clearTimeout(timer); timer = undefined; }
  };
  const arm = () => {
    clear();
    if (idleTimeoutMs <= 0 || controller.signal.aborted) return;
    timer = setTimeout(() => {
      stalled = true;
      controller.abort(new Error(`Provider stream stalled with no events for ${Math.round(idleTimeoutMs / 1000)}s`));
    }, idleTimeoutMs);
  };
  const dispose = () => {
    clear();
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
  };
  return {
    signal: controller.signal,
    idleTimeoutMs,
    arm,
    clear,
    timedOut: () => stalled,
    dispose,
  };
}
