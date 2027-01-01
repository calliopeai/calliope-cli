/**
 * Free-form Goal Mode (`/goal` in REPL, `calliope goal` in CLI)
 *
 * Runs a free-form objective autonomously across self-audited rounds until the
 * agent explicitly signals completion (`<!-- GOAL_COMPLETE -->`), cancellation
 * (`<!-- GOAL_CANCELLED -->`), or a configured round/cost/time guardrail stops
 * the run. An optional `--verify "<cmd>"` shell command gates completion so
 * premature claims feed real verification failures back into the next round.
 */

import { spawn } from 'node:child_process';
import { cancellableDelay } from './cancellation.js';
import { classifyError, StreamInterruptedError } from './errors.js';
import { getLiveRateLimit } from './usage/quota.js';
import { quotaCircuit } from './auth/chatgpt/fallback.js';
import { formatIterationLimit, isFiniteIterationLimit, resolveIterationLimit } from './iteration-limit.js';

export const GOAL_COMPLETE_MARKER = '<!-- GOAL_COMPLETE -->';
export const GOAL_CANCELLED_MARKER = '<!-- GOAL_CANCELLED -->';
export const DEFAULT_GOAL_MAX_ROUNDS = Infinity;
export const MAX_VERIFY_OUTPUT_BYTES = 8 * 1024;

export interface GoalRunOptions {
  /** Maximum audit rounds (Infinity when unbounded via `--max-rounds 0`). */
  maxRounds: number;
  /** Optional hard USD spend cap across all rounds. */
  maxCost?: number;
  /** Optional hard wall-clock cap in seconds across all rounds. */
  maxTime?: number;
  /** Optional shell command that must exit 0 before completion is accepted. */
  verify?: string;
}

export type ParsedGoalCommand =
  | { kind: 'stop' }
  | { kind: 'empty' }
  | { kind: 'error'; message: string }
  | { kind: 'start'; goal: string; options: GoalRunOptions; fromLast?: boolean };

export type GoalMarker = 'complete' | 'cancelled' | null;

export interface GoalVerifyResult {
  passed: boolean;
  exitCode: number | null;
  output: string;
}

export type GoalRecoveryKind = 'quota' | 'rate_limit' | 'server' | 'network';

export interface GoalRecoveryPlan {
  kind: GoalRecoveryKind;
  delayMs: number;
  reason: string;
  source: 'header' | 'circuit' | 'message' | 'backoff';
}

const QUOTA_BACKOFF_MS = [5 * 60_000, 10 * 60_000, 15 * 60_000, 30 * 60_000];
const RATE_LIMIT_BACKOFF_MS = [30_000, 60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000, 15 * 60_000];
const TRANSIENT_BACKOFF_MS = [15_000, 30_000, 60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000];
const RESET_SAFETY_BUFFER_MS = 2_000;
const MAX_WAIT_CHUNK_MS = 5 * 60_000;

/**
 * Parse compact or prose durations like `2h15m30s`, `45s`, `250ms`, `2 hours 10 minutes`.
 */
export function parseDurationMs(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.round(secs * 1000) : undefined;
  }

  const pattern = /(\d+(?:\.\d+)?)\s*(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)(?![a-z])/gi;
  let totalMs = 0;
  let matched = false;
  for (const match of trimmed.matchAll(pattern)) {
    const value = Number(match[1]);
    const unit = match[2]!.toLowerCase();
    if (!Number.isFinite(value) || value < 0) continue;
    matched = true;
    if (unit === 'ms' || unit.startsWith('millisecond') || unit.startsWith('msec')) totalMs += value;
    else if (unit === 's' || unit.startsWith('sec')) totalMs += value * 1000;
    else if (unit === 'm' || unit.startsWith('min')) totalMs += value * 60_000;
    else if (unit === 'h' || unit.startsWith('hr') || unit.startsWith('hour')) totalMs += value * 3_600_000;
    else if (unit === 'd' || unit.startsWith('day')) totalMs += value * 86_400_000;
  }
  return matched && totalMs > 0 ? Math.round(totalMs) : undefined;
}

/**
 * Parse a reset value (ISO-8601 timestamp, Unix epoch seconds, or duration string)
 * into a positive delay in milliseconds relative to `nowMs`.
 */
export function parseResetDelayMs(raw: string | undefined, nowMs: number = Date.now()): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const trimmed = raw.trim();

  // Pure numeric: either Unix epoch seconds (>= 1e9) or relative seconds.
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n < 0) return undefined;
    if (n >= 1_000_000_000) {
      const targetMs = n >= 1_000_000_000_000 ? n : n * 1000;
      const diff = targetMs - nowMs;
      return diff > 0 ? Math.round(diff) : undefined;
    }
    return n > 0 ? Math.round(n * 1000) : undefined;
  }

  // ISO-8601 / HTTP date string.
  if (trimmed.includes('T') || /\bGMT\b|\bUTC\b/i.test(trimmed) || /^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > nowMs) {
      return Math.round(parsed - nowMs);
    }
  }

  return parseDurationMs(trimmed);
}

function readErrorHeader(error: unknown, names: readonly string[]): string | undefined {
  const headers = (error as { headers?: unknown })?.headers;
  if (!headers || typeof headers !== 'object') return undefined;
  if (typeof (headers as Headers).get === 'function') {
    for (const name of names) {
      const value = (headers as Headers).get(name);
      if (value) return value;
    }
    return undefined;
  }
  const record = headers as Record<string, unknown>;
  const lowerMap = new Map<string, string>();
  for (const [k, v] of Object.entries(record)) {
    if (typeof v === 'string' && v.trim()) lowerMap.set(k.toLowerCase(), v);
  }
  for (const name of names) {
    const found = lowerMap.get(name.toLowerCase());
    if (found) return found;
  }
  return undefined;
}

/**
 * Extract an explicit wait duration from provider headers, live quota trackers,
 * ChatGPT subscription quota circuits, or error message text.
 */
export function extractResetDelayMs(
  error: unknown,
  options?: { provider?: string; nowMs?: number },
): { delayMs: number; source: 'header' | 'circuit' | 'message' } | undefined {
  const nowMs = options?.nowMs ?? Date.now();

  // 1. Direct HTTP headers attached to SDK errors.
  const retryAfterMsHeader = readErrorHeader(error, ['retry-after-ms']);
  if (retryAfterMsHeader && /^\d+(?:\.\d+)?$/.test(retryAfterMsHeader.trim())) {
    const ms = Math.round(Number(retryAfterMsHeader.trim()));
    if (ms > 0) return { delayMs: ms + RESET_SAFETY_BUFFER_MS, source: 'header' };
  }

  const headerDelay = parseResetDelayMs(
    readErrorHeader(error, [
      'retry-after',
      'anthropic-ratelimit-tokens-reset',
      'anthropic-ratelimit-requests-reset',
      'x-ratelimit-reset-tokens',
      'x-ratelimit-reset-requests',
      'x-ratelimit-reset',
    ]),
    nowMs,
  );
  if (headerDelay !== undefined && headerDelay > 0) {
    return { delayMs: headerDelay + RESET_SAFETY_BUFFER_MS, source: 'header' };
  }

  // 2. ChatGPT subscription quota circuit (`until` epoch ms).
  const isChatGptQuota = error instanceof Error && error.name === 'ChatGPTPlanQuotaError';
  if (isChatGptQuota || options?.provider === 'openai') {
    try {
      const circuit = quotaCircuit(undefined, nowMs);
      if (circuit && circuit.until > nowMs) {
        return { delayMs: (circuit.until - nowMs) + RESET_SAFETY_BUFFER_MS, source: 'circuit' };
      }
    } catch {
      // Ignore unavailable local subscription store.
    }
  }

  // 3. Passively captured provider rate-limit headers from the current process.
  if (options?.provider) {
    const live = getLiveRateLimit(options.provider);
    if (live) {
      const liveDelay =
        (live.retryAfterSeconds !== undefined && live.retryAfterSeconds > 0
          ? Math.round(live.retryAfterSeconds * 1000)
          : undefined)
        ?? parseResetDelayMs(live.resetTokensAt, nowMs)
        ?? parseResetDelayMs(live.resetRequestsAt, nowMs);
      if (liveDelay !== undefined && liveDelay > 0) {
        return { delayMs: liveDelay + RESET_SAFETY_BUFFER_MS, source: 'header' };
      }
    }
  }

  // 4. Error message text hints (ISO timestamps, retry-after, "resets in 2h 15m", "try again in 45s").
  const message = error instanceof Error ? error.message : String(error ?? '');
  const isoMatch = message.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/);
  if (isoMatch) {
    const isoDelay = parseResetDelayMs(isoMatch[1], nowMs);
    if (isoDelay !== undefined && isoDelay > 0) {
      return { delayMs: isoDelay + RESET_SAFETY_BUFFER_MS, source: 'message' };
    }
  }

  const phraseMatch = message.match(
    /(?:retry[- ]?after|try again in|resets? in|wait(?:ing)?|available in|cooldown(?: of)?|back in)\s*[:=]?\s*([0-9]+(?:\.[0-9]+)?(?:\s*(?:ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)(?![a-z])(?:\s*(?:and|,)?\s*[0-9]+(?:\.[0-9]+)?\s*(?:ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)(?![a-z]))*)?)/i,
  );
  if (phraseMatch?.[1]) {
    const msgDelay = parseDurationMs(phraseMatch[1]);
    if (msgDelay !== undefined && msgDelay > 0) {
      return { delayMs: msgDelay + RESET_SAFETY_BUFFER_MS, source: 'message' };
    }
  }

  return undefined;
}

/**
 * Decide whether a failed `/goal` round error should pause and wait (for quota
 * resets, rate limits, server overload, or transient network drops) or abort.
 * Returns `null` for terminal errors (invalid auth, bad config, policy refusal).
 */
export function planGoalRecoveryWait(
  error: unknown,
  attempt: number,
  options?: { provider?: string; nowMs?: number },
): GoalRecoveryPlan | null {
  if (!error) return null;

  // Hard terminal local/policy errors never wait.
  if (error instanceof Error && (
    error.name === 'ExecutionLimitError' ||
    error.name === 'ProviderRefusalError' ||
    error.name === 'ProviderUnavailableError' ||
    error.name === 'SessionRecoveryError'
  )) {
    return null;
  }

  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  const statusCode = (error as { status?: unknown; statusCode?: unknown; code?: unknown })?.status
    ?? (error as { statusCode?: unknown })?.statusCode
    ?? (error as { code?: unknown })?.code;
  const numericStatus = typeof statusCode === 'number' ? statusCode : Number.parseInt(String(statusCode ?? ''), 10);

  // Explicit auth / invalid-key / model-not-found / bad-request failures are terminal.
  const isHardAuth =
    numericStatus === 401 ||
    /\b401\b/.test(message) ||
    lower.includes('invalid_api_key') ||
    lower.includes('invalid api key') ||
    lower.includes('authentication failed') ||
    lower.includes('incorrect api key') ||
    ((numericStatus === 403 || /\b403\b/.test(message)) && (lower.includes('signature') || lower.includes('access key')));
  if (isHardAuth) return null;

  const isChatGptQuota = error instanceof Error && error.name === 'ChatGPTPlanQuotaError';
  const isQuotaError =
    isChatGptQuota ||
    lower.includes('usage limit') ||
    lower.includes('quota') ||
    lower.includes('spending limit') ||
    lower.includes('daily limit') ||
    lower.includes('weekly limit') ||
    lower.includes('5-hour') ||
    lower.includes('resource_exhausted') ||
    lower.includes('credits remaining') ||
    lower.includes('credit balance') ||
    numericStatus === 402;

  const classified = classifyError(error);
  const isRateLimit =
    classified.category === 'rate_limit' ||
    numericStatus === 429 ||
    /\b429\b/.test(message) ||
    lower.includes('rate limit') ||
    lower.includes('too many requests');

  const isServer =
    classified.category === 'server' ||
    numericStatus === 529 ||
    (Number.isFinite(numericStatus) && numericStatus >= 500 && numericStatus < 600) ||
    lower.includes('overloaded') ||
    lower.includes('service unavailable') ||
    lower.includes('bad gateway') ||
    lower.includes('gateway timeout') ||
    lower.includes('internal server error');

  const isNetwork =
    error instanceof StreamInterruptedError ||
    classified.category === 'network' ||
    classified.category === 'timeout' ||
    lower.includes('fetch failed') ||
    lower.includes('econnreset') ||
    lower.includes('etimedout') ||
    lower.includes('eai_again') ||
    lower.includes('stream stopped') ||
    lower.includes('connection closed') ||
    lower.includes('connection lost');

  let kind: GoalRecoveryKind | null = null;
  if (isQuotaError) kind = 'quota';
  else if (isRateLimit) kind = 'rate_limit';
  else if (isServer) kind = 'server';
  else if (isNetwork) kind = 'network';

  if (!kind) return null;

  const hint = extractResetDelayMs(error, options);
  const idx = Math.max(0, attempt - 1);
  if (hint) {
    return {
      kind,
      delayMs: hint.delayMs,
      source: hint.source,
      reason: kind === 'quota'
        ? 'quota/usage limit reached'
        : kind === 'rate_limit'
          ? 'rate limit reached'
          : kind === 'server'
            ? 'provider overloaded/server error'
            : 'transient network/stream error',
    };
  }

  const table = kind === 'quota'
    ? QUOTA_BACKOFF_MS
    : kind === 'rate_limit'
      ? RATE_LIMIT_BACKOFF_MS
      : TRANSIENT_BACKOFF_MS;
  const delayMs = table[Math.min(idx, table.length - 1)]!;

  return {
    kind,
    delayMs,
    source: 'backoff',
    reason: kind === 'quota'
      ? 'quota/usage limit reached'
      : kind === 'rate_limit'
        ? 'rate limit reached'
        : kind === 'server'
          ? 'provider overloaded/server error'
          : 'transient network/stream error',
  };
}

/**
 * Format a wait duration compactly (e.g. `45s`, `5m`, `2h 15m`, `1d 3h`).
 */
export function formatWaitDuration(ms: number): string {
  const totalSec = Math.max(1, Math.ceil(ms / 1000));
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  if (mins > 0) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  return `${secs}s`;
}

/**
 * Sleep for `delayMs` in bounded, cancellable chunks (handles multi-day waits
 * safely without exceeding Node's 32-bit timer cap and reacts immediately to
 * AbortSignal / `/goal stop`).
 */
export async function waitForGoalRecovery(
  delayMs: number,
  signal?: AbortSignal,
  onTick?: (remainingMs: number) => void,
): Promise<void> {
  let remaining = Math.max(0, Math.round(delayMs));
  while (remaining > 0) {
    if (signal?.aborted) return;
    const chunk = Math.min(remaining, MAX_WAIT_CHUNK_MS);
    await cancellableDelay(chunk, signal);
    remaining -= chunk;
    if (remaining > 0 && !signal?.aborted) {
      onTick?.(remaining);
    }
  }
}

/**
 * Tokenize a free-form command string respecting single and double quotes
 * while keeping unquoted text intact.
 */
export function tokenizeGoalInput(input: string): string[] | { error: string } {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let tokenStarted = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        const next = input[i + 1]!;
        if (next === '"' || next === '\\') {
          current += next;
          i++;
          continue;
        }
      }
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      tokenStarted = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (tokenStarted) {
        tokens.push(current);
        current = '';
        tokenStarted = false;
      }
      continue;
    }
    current += ch;
    tokenStarted = true;
  }

  if (quote) {
    return { error: `Unterminated ${quote} quote in /goal command.` };
  }
  if (tokenStarted) {
    tokens.push(current);
  }
  return tokens;
}

function parsePositiveNumber(flag: string, raw: string | undefined): number | { error: string } {
  if (raw === undefined || raw.trim() === '' || raw.startsWith('--')) {
    return { error: `${flag} requires a positive number.` };
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    return { error: `${flag} must be a positive number (got ${JSON.stringify(raw)}).` };
  }
  return value;
}

function parseNonNegativeInt(flag: string, raw: string | undefined): number | { error: string } {
  if (raw === undefined || raw.trim() === '' || raw.startsWith('--')) {
    return { error: `${flag} requires a non-negative integer (0 = unlimited).` };
  }
  if (!/^\d+$/.test(raw.trim())) {
    return { error: `${flag} must be a non-negative integer (got ${JSON.stringify(raw)}).` };
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    return { error: `${flag} must be a non-negative integer (got ${JSON.stringify(raw)}).` };
  }
  return value;
}

/**
 * Parse tokens for `/goal ...` or `calliope goal ...` into a structured command.
 */
export function parseGoalTokens(tokens: readonly string[]): ParsedGoalCommand {
  if (tokens.length === 0) return { kind: 'empty' };
  if (tokens.length === 1 && tokens[0]!.toLowerCase() === 'stop') {
    return { kind: 'stop' };
  }

  let maxRounds: number = DEFAULT_GOAL_MAX_ROUNDS;
  let maxCost: number | undefined;
  let maxTime: number | undefined;
  let verify: string | undefined;
  let fromLast = false;
  const promptParts: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === '--') {
      promptParts.push(...tokens.slice(i + 1));
      break;
    }

    const eqIndex = token.indexOf('=');
    const flag = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
    const inlineValue = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined;
    const takeValue = (): string | undefined => (inlineValue !== undefined ? inlineValue : tokens[++i]);

    if (flag === '--last') {
      if (inlineValue !== undefined) {
        return { kind: 'error', message: '--last does not take a value.' };
      }
      fromLast = true;
      continue;
    }

    if (i === 0 && !fromLast && token.toLowerCase() === 'last') {
      fromLast = true;
      continue;
    }

    if (flag === '--max-rounds' || flag === '--max-iterations') {
      const parsed = parseNonNegativeInt(flag, takeValue());
      if (typeof parsed !== 'number') return { kind: 'error', message: parsed.error };
      maxRounds = resolveIterationLimit(parsed);
      continue;
    }

    if (flag === '--max-cost') {
      const parsed = parsePositiveNumber(flag, takeValue());
      if (typeof parsed !== 'number') return { kind: 'error', message: parsed.error };
      maxCost = parsed;
      continue;
    }

    if (flag === '--max-time') {
      const parsed = parsePositiveNumber(flag, takeValue());
      if (typeof parsed !== 'number') return { kind: 'error', message: parsed.error };
      maxTime = parsed;
      continue;
    }

    if (flag === '--verify') {
      const value = takeValue();
      if (!value || !value.trim() || (inlineValue === undefined && value.startsWith('--'))) {
        return { kind: 'error', message: '--verify requires a non-empty shell command.' };
      }
      verify = value.trim();
      continue;
    }

    promptParts.push(token);
  }

  const goal = promptParts.join(' ').trim();
  if (!goal && !fromLast) {
    return { kind: 'empty' };
  }

  return {
    kind: 'start',
    goal,
    ...(fromLast ? { fromLast: true } : {}),
    options: {
      maxRounds,
      ...(maxCost !== undefined ? { maxCost } : {}),
      ...(maxTime !== undefined ? { maxTime } : {}),
      ...(verify !== undefined ? { verify } : {}),
    },
  };
}

/**
 * Extract the verbatim text of the most recent non-empty assistant response.
 */
export function extractLastAssistantText(
  messages: readonly { role?: string; type?: string; content: unknown }[],
): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg) continue;
    const isAssistant = msg.role === 'assistant' || msg.type === 'assistant';
    if (!isAssistant) continue;
    let text = '';
    if (typeof msg.content === 'string') {
      text = msg.content.trim();
    } else if (Array.isArray(msg.content)) {
      text = msg.content
        .map(block => {
          if (typeof block === 'string') return block;
          if (block && typeof block === 'object' && 'text' in block && typeof (block as { text?: unknown }).text === 'string') {
            return (block as { text: string }).text;
          }
          return '';
        })
        .join('\n')
        .trim();
    }
    if (text) return text;
  }
  return null;
}

/**
 * Build a verbatim goal objective from the last assistant response, with an optional user addendum.
 */
export function resolveGoalFromLast(lastAssistantText: string, addendum?: string): string {
  const base = lastAssistantText.trim();
  const extra = addendum?.trim();
  if (!extra) return base;
  return `${base}\n\nAdditional instructions:\n${extra}`;
}

/**
 * Parse a REPL `/goal ...` argument string (everything after `/goal`).
 */
export function parseGoalCommand(rawArgs: string): ParsedGoalCommand {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { kind: 'empty' };
  const tokens = tokenizeGoalInput(trimmed);
  if (!Array.isArray(tokens)) {
    return { kind: 'error', message: tokens.error };
  }
  return parseGoalTokens(tokens);
}

/**
 * Extract text content from an assistant message (string or content-block array)
 * and detect whether it emitted the goal completion or cancellation marker.
 * If both appear, the marker appearing later in the text wins.
 */
export function detectGoalMarker(content: unknown): GoalMarker {
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map(block => {
        if (typeof block === 'string') return block;
        if (block && typeof block === 'object' && 'text' in block && typeof (block as { text?: unknown }).text === 'string') {
          return (block as { text: string }).text;
        }
        return '';
      })
      .join('\n');
  }
  if (!text) return null;

  const completeIdx = text.lastIndexOf(GOAL_COMPLETE_MARKER);
  const cancelledIdx = text.lastIndexOf(GOAL_CANCELLED_MARKER);
  if (completeIdx === -1 && cancelledIdx === -1) return null;
  return cancelledIdx > completeIdx ? 'cancelled' : 'complete';
}

/**
 * Build the round-1 prompt wrapping a user's free-form goal with persistent,
 * self-auditing execution instructions.
 */
export function buildGoalInitialPrompt(goal: string, options?: { verify?: string }): string {
  const lines = [
    '[GOAL MODE — autonomous execution until fully complete]',
    '',
    'Objective:',
    goal,
    '',
    'Instructions:',
    '- Work thoroughly and independently without pausing for routine confirmation.',
    '- Verify every change directly with tools (tests, builds, type checks, runtime checks).',
    '- Do not stop early with partial work or TODOs. If you hit an error, diagnose and fix it.',
  ];
  if (options?.verify) {
    lines.push(`- Before finishing, ensure this verification command passes: ${options.verify}`);
  }
  lines.push(
    `- Only when the objective is completely fulfilled and audited, include ${GOAL_COMPLETE_MARKER} in your final response.`,
    `- If the objective is genuinely blocked by an external requirement or explicitly cancelled, explain why and include ${GOAL_CANCELLED_MARKER}.`,
  );
  return lines.join('\n');
}

/**
 * Build the continuation/audit prompt for round 2+ when the agent stopped
 * without completing or when `--verify` failed.
 */
export function buildGoalAuditPrompt(
  goal: string,
  round: number,
  maxRounds: number,
  options?: { verifyCommand?: string; verifyFailure?: string; exitCode?: number | null },
): string {
  const roundLabel = isFiniteIterationLimit(maxRounds) ? `${round}/${maxRounds}` : `${round}`;
  if (options?.verifyFailure !== undefined) {
    const code = options.exitCode === null || options.exitCode === undefined ? 'non-zero' : String(options.exitCode);
    return [
      `[GOAL AUDIT — round ${roundLabel}: verification failed]`,
      `Verification command failed (exit ${code}): ${options.verifyCommand ?? '(verify)'}`,
      '',
      'Output:',
      options.verifyFailure || '(no output)',
      '',
      `Objective: ${goal}`,
      '',
      `Fix the root cause, re-verify directly, and emit ${GOAL_COMPLETE_MARKER} only after verification passes (or ${GOAL_CANCELLED_MARKER} if genuinely blocked).`,
    ].join('\n');
  }

  return [
    `[GOAL AUDIT — round ${roundLabel}]`,
    `Your previous response did not include ${GOAL_COMPLETE_MARKER} or ${GOAL_CANCELLED_MARKER}.`,
    '',
    `Original objective: ${goal}`,
    '',
    'Audit your work thoroughly:',
    '- Check what remains incomplete, untested, or unverified against the objective.',
    '- Inspect git status/diff, run tests/checks directly, and fix any issues you find.',
    `- Continue making progress now. Include ${GOAL_COMPLETE_MARKER} once everything is verified complete, or ${GOAL_CANCELLED_MARKER} if blocked.`,
  ].join('\n');
}

/**
 * Format a compact human-readable banner summarizing a started goal run.
 */
export function formatGoalStartSummary(goal: string, options: GoalRunOptions): string {
  const preview = goal.length > 72 ? `${goal.slice(0, 72)}...` : goal;
  const lines = [
    'Goal Mode Started',
    `  Goal: "${preview}"`,
    `  Max rounds: ${formatIterationLimit(options.maxRounds)}`,
  ];
  if (options.maxCost !== undefined) lines.push(`  Max cost: $${options.maxCost}`);
  if (options.maxTime !== undefined) lines.push(`  Max time: ${options.maxTime}s`);
  if (options.verify) lines.push(`  Verify gate: ${options.verify}`);
  lines.push('  Recovery: auto-waits on quota resets, rate limits, and transient errors');
  lines.push('  Use /goal stop to cancel');
  return lines.join('\n');
}

/**
 * Usage text for `/goal` (REPL) and `calliope goal` (CLI).
 */
export const GOAL_REPL_USAGE = [
  'Usage: /goal <free-form goal> [--verify "<cmd>"] [--max-rounds N] [--max-cost USD] [--max-time SEC]',
  '       /goal --last [additional instructions] [options]  (convert last assistant output verbatim into a goal)',
  'Example: /goal Refactor auth middleware and get all tests passing --verify "npm test" --max-cost 5',
  'Stop a running goal with /goal stop',
].join('\n');

/**
 * Run the optional `--verify` shell command and return bounded tail output.
 */
export async function runGoalVerificationCommand(
  command: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<GoalVerifyResult> {
  if (signal?.aborted) {
    return { passed: false, exitCode: null, output: 'Verification cancelled.' };
  }

  return new Promise<GoalVerifyResult>((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const appendChunk = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buf);
      totalBytes += buf.length;
      // Keep bounded tail memory if a test suite is noisy.
      while (totalBytes > MAX_VERIFY_OUTPUT_BYTES * 2 && chunks.length > 1) {
        const dropped = chunks.shift()!;
        totalBytes -= dropped.length;
      }
    };

    child.stdout?.on('data', appendChunk);
    child.stderr?.on('data', appendChunk);

    let settled = false;
    const finish = (result: GoalVerifyResult) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const onAbort = () => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      finish({ passed: false, exitCode: null, output: 'Verification cancelled.' });
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => {
      finish({ passed: false, exitCode: null, output: err.message });
    });

    child.on('close', (code) => {
      const combined = Buffer.concat(chunks);
      const bounded = combined.length > MAX_VERIFY_OUTPUT_BYTES
        ? combined.subarray(combined.length - MAX_VERIFY_OUTPUT_BYTES).toString('utf8')
        : combined.toString('utf8');
      finish({
        passed: code === 0,
        exitCode: code,
        output: bounded.trim(),
      });
    });
  });
}
