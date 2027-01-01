/**
 * Calliope CLI - Headless Renderer
 *
 * Minimal, no-TTY renderer for agent orchestration.
 * Outputs structured JSON or plain text with no ANSI, no decorations.
 * Designed for piping, CI, scripting, and multi-agent fleet coordination.
 */

import { runTurn } from './runtime/index.js';
import { detectContainerLimits, formatContainerLimitsNote } from './runtime/container-limits.js';
import { MAX_CONSECUTIVE_CONTINUATIONS, type TurnOptions, type TurnTotals } from './runtime/turn.js';
import { claimTurnRecovery, type PreparedTurnRecovery, type ActiveTurnRecovery } from './runtime/turn-recovery.js';
import type { RuntimeControl, ControlCheckpoint, ControlReadyCheckpoint, ControlReceipt } from './runtime/control.js';
import type { TurnProgress } from './sessions/turn-progress.js';
import type { TurnRuntimeState } from './sessions/runtime-state.js';
import type { RecoveryStatus } from './sessions/format.js';
import { completionCheckLimit, type CompletionCheck } from './runtime/completion.js';
import { connectDelegatedExecution, executionBinding, type DelegatedExecutionOptions } from './execution/delegated.js';
import { ExecutionGuard } from './execution/guard.js';
import type { AgentExecution } from './execution/guard.js';
import { classifyError } from './errors.js';
import { createSession, readSessionConversation, saveSessionConversation } from './storage.js';
import { cancellationError, isCancellation, throwIfCancelled } from './cancellation.js';
import { createHash } from 'node:crypto';
import * as config from './config.js';
import { selectProvider, ProviderUnavailableError } from './providers/index.js';
import { supportsAdaptiveThinking } from './providers/anthropic.js';
import { requiresResponsesAPI } from './providers/openai.js';
import { getTools } from './tools.js';
import { initHeadlessMcpBridge } from './ide-mcp-bridge.js';
import { DEFAULT_MODELS } from './types.js';
import { getSystemPromptForProvider } from './local-model.js';
import * as memory from './memory.js';
import { resolveIterationLimit } from './iteration-limit.js';
import { RunLog } from './runlog.js';
import { formatBudgetHalt } from './budget.js';
import { resolvePreferences, type ResolvedPreference } from './preferences/index.js';
import type { Message, LLMProvider, ToolCall } from './types.js';
import type { PermissionDecision } from './runtime/types.js';
import { isReasoningEffort, REASONING_EFFORTS, type ReasoningEffort } from './models/index.js';

// ============================================================================
// Types
// ============================================================================

export interface HeadlessEvent {
  type: 'message' | 'tool_call' | 'tool_result' | 'error' | 'status' | 'done' | 'budget_exceeded';
  timestamp: string;
  /** Which hard cap stopped the run (budget_exceeded only). */
  kind?: HeadlessCapKind;
  data: Record<string, unknown>;
}

export type HeadlessCapKind = 'cost' | 'time';

/** Exit code when a hard cap stops the run; shared with configured budget caps. */
export const BUDGET_EXIT_CODE = 3;
/** A --max-cost or --max-time cap stopped the run (5 is planning-review). */
export const CAP_EXIT_CODE = 6;

export type HeadlessOutputMode = 'json' | 'text';

export const HEADLESS_PROGRESS_PROTOCOL_VERSION = 1;
export const HEADLESS_RECOVERABLE_PAUSE_PROTOCOL_VERSION = 1;
/** Opt-in original-turn evidence only; does not advertise cold execution resume. */
export const HEADLESS_RUNTIME_STATE_PROTOCOL_VERSION = 1;
/** Explicit phase/effect capture only, without cold execution resume. */
export const HEADLESS_EXECUTION_STATE_PROTOCOL_VERSION = 2;
/** Host-supplied delegated-ledger I/O, preserving the original parent authority. */
export const HEADLESS_LEDGER_TRANSPORT_PROTOCOL_VERSION = 1;
/** Explicit single-use host decisions; question answers never grant tool authority. */
export const HEADLESS_TOOL_APPROVAL_PROTOCOL_VERSION = 1;

export interface HeadlessToolApprovalRequest extends ControlCheckpoint {
  readonly sessionId: string;
  readonly call: ToolCall;
  readonly decision: PermissionDecision;
}
/** The SDK accepts an inherited absolute wall-clock deadline. */
export const HEADLESS_ABSOLUTE_DEADLINE_PROTOCOL_VERSION = 1;

export interface HeadlessRuntimeStateReceipt extends ControlCheckpoint {
  readonly sessionId: string;
  readonly status: RecoveryStatus;
  readonly progress: Readonly<TurnProgress>;
  readonly runtimeState: Readonly<TurnRuntimeState>;
}

export interface HeadlessProgressReceipt extends ControlReadyCheckpoint {
  readonly progress: Readonly<TurnProgress>;
}

export interface HeadlessQuestionReceipt {
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly revision: string;
  readonly checksum: string;
  readonly answerSha256: string;
}

export interface HeadlessOptions {
  /** A single-use original checkpoint admitted by the trusted host, never a session-name shortcut. */
  recovery?: PreparedTurnRecovery;
  /** Opt-in checkpoint evidence for future fenced recovery; does not enable resume. */
  retainRuntimeState?: boolean;
  /** Explicit phase/effect capture, without replacement execution authority. */
  runtimeStateVersion?: 1 | 2;
  /** Acknowledge each saved runtime checkpoint before the next effect; not recovery authority. */
  onRuntimeStateCommitted?: (receipt: HeadlessRuntimeStateReceipt, signal?: AbortSignal) => Promise<void>;
  /** Correlated response facts under the original delegated ledger, not replacement authority. */
  onProviderResponseReceived?: TurnOptions['onProviderResponseReceived'];
  onProviderRequestReserved?: TurnOptions['onProviderRequestReserved'];
  /** Trusted workspace transport; task text cannot configure this capability. */
  toolRuntime?: TurnOptions['toolRuntime'];
  /** Require approval (fail closed without approveTool) for critical-risk operations (--auto-safe / --confirm-critical). */
  confirmCritical?: boolean;
  /** Approve one exact saved-session request through the canonical permission resolver. */
  approveTool?: (request: HeadlessToolApprovalRequest, signal?: AbortSignal) => Promise<'allow' | 'reject' | 'cancelled'>;
  signal?: AbortSignal;
  /** Check external acceptance evidence and keep failed criteria in this same turn. */
  completionCheck?: CompletionCheck;
  maxCompletionChecks?: number;
  /** Control this original live turn; state and receipts do not recover a terminated process. */
  control?: RuntimeControl;
  /** Acknowledge pause only after a recoverable version 2 checkpoint can be saved. */
  pauseAtRecoverableCheckpoint?: boolean;
  onControlCommitted?: (receipt: ControlReceipt, signal?: AbortSignal) => Promise<void>;
  /** Acknowledge the first saved control checkpoint before any provider inference. */
  onControlReady?: (checkpoint: ControlReadyCheckpoint, signal?: AbortSignal) => Promise<void>;
  /** Acknowledge retained allowance before provider or verification work begins. */
  onTurnProgressCommitted?: (receipt: HeadlessProgressReceipt, signal?: AbortSignal) => Promise<void>;
  /** Answer an authorized host question in this same session, allowance and clock. Not a tool approval. */
  answerQuestion?: TurnOptions['answerQuestion'];
  /** Acknowledge the original conversation's saved answer before further execution. */
  onQuestionCommitted?: (receipt: HeadlessQuestionReceipt, signal?: AbortSignal) => Promise<void>;
  provider?: LLMProvider;
  model?: string;
  prompt?: string;
  outputMode?: HeadlessOutputMode;
  maxIterations?: number;
  maxRetries?: number;
  /** Hard spend cap in USD for this run (--max-cost / CALLIOPE_MAX_COST). */
  maxCost?: number;
  /** Hard wall-clock cap in seconds for this run (--max-time / CALLIOPE_MAX_TIME). */
  maxTime?: number;
  /** SDK host deadline in Unix milliseconds, exclusive with maxTime. */
  deadlineMs?: number;
  /** Explicit effort, subject to the provider's live capability checks. */
  reasoningEffort?: ReasoningEffort;
  cwd?: string;
  /** Run as a delegated child admitted through a parent's served ledger (#415). */
  ledger?: DelegatedExecutionOptions;
  /** Resume a prior saved session conversation in headless mode (--resume <sessionId>). */
  resumeSessionId?: string;
  /** Opt-in secondary provider/model for stuck-turn or refusal escalation (--escalate-model). */
  escalateModel?: { provider: LLMProvider; model: string };
  /** Opt-in independent secondary provider/model for pre-completion review (--verify-model). */
  verifyModel?: { provider: LLMProvider; model: string };
}

// ============================================================================
// Output
// ============================================================================

function emit(event: HeadlessEvent, mode: HeadlessOutputMode): void {
  if (mode === 'json') {
    process.stdout.write(JSON.stringify(event) + '\n');
  } else {
    // Plain text mode
    switch (event.type) {
      case 'message':
        process.stdout.write(String(event.data.content || '') + '\n');
        break;
      case 'tool_call':
        process.stdout.write(`[tool:${event.data.name}] ${JSON.stringify(event.data.arguments)}\n`);
        break;
      case 'tool_result':
        process.stdout.write(String(event.data.result || '') + '\n');
        break;
      case 'error':
        process.stderr.write(`ERROR: ${event.data.message}\n`);
        break;
      case 'status':
        process.stderr.write(`STATUS: ${event.data.message}\n`);
        break;
      case 'budget_exceeded':
        process.stderr.write(`BUDGET: ${event.data.message}\n`);
        break;
      case 'done':
        // Silence
        break;
    }
  }
}

function now(): string {
  return new Date().toISOString();
}

/**
 * Parse `--max-cost <usd>` / `--max-time <seconds>`, falling back to
 * CALLIOPE_MAX_COST / CALLIOPE_MAX_TIME. A flag wins over its env var; an empty
 * env var is unset. Invalid values throw: silently dropping a cap would let a
 * run overspend while the caller believes it is bounded.
 */
export function parseHeadlessCaps(args: readonly string[], env: NodeJS.ProcessEnv = process.env): { maxCost?: number; maxTime?: number } {
  const read = (flag: string, variable: string): number | undefined => {
    const index = args.indexOf(flag);
    const source = index === -1 ? variable : flag;
    const raw = index === -1 ? env[variable]?.trim() || undefined : args[index + 1];
    if (index === -1 && raw === undefined) return undefined;
    const value = raw === undefined || raw.startsWith('--') ? NaN : Number(raw);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${source} must be a positive number (got ${raw === undefined ? 'no value' : JSON.stringify(raw)})`);
    return value;
  };
  const maxCost = read('--max-cost', 'CALLIOPE_MAX_COST');
  const maxTime = read('--max-time', 'CALLIOPE_MAX_TIME');
  return { ...(maxCost !== undefined ? { maxCost } : {}), ...(maxTime !== undefined ? { maxTime } : {}) };
}

/** A requested effort is never silently dropped; the flag wins over its environment default. */
export function parseHeadlessEffort(args: readonly string[], env: NodeJS.ProcessEnv = process.env): ReasoningEffort | undefined {
  const flag = '--reasoning-effort';
  const found = args.map((value, index) => ({ value, index })).filter(({ value }) => value === flag || value.startsWith(flag + '='));
  if (found.length > 1) throw new Error(`${flag} may be specified only once`);
  const item = found[0];
  const raw = item ? (item.value === flag ? args[item.index + 1] : item.value.slice(flag.length + 1))?.trim() : env.CALLIOPE_REASONING_EFFORT?.trim();
  if (!item && !raw) return undefined;
  if (!isReasoningEffort(raw)) throw new Error(`${item ? flag : 'CALLIOPE_REASONING_EFFORT'} must be one of ${REASONING_EFFORTS.join(', ')}`);
  return raw;
}

/** Parse `--resume <sessionId>` (or `--resume=<sessionId>`) for headless multi-turn sessions. */
export function parseHeadlessResume(args: readonly string[]): string | undefined {
  const flag = '--resume';
  const found = args.map((value, index) => ({ value, index })).filter(({ value }) => value === flag || value.startsWith(flag + '='));
  if (found.length > 1) throw new Error(`${flag} may be specified only once`);
  const item = found[0];
  if (!item) return undefined;
  const raw = (item.value === flag ? args[item.index + 1] : item.value.slice(flag.length + 1))?.trim();
  if (!raw || raw.startsWith('--')) throw new Error(`${flag} requires a session ID`);
  return raw;
}

const VALID_COUNCIL_PROVIDERS = new Set<string>([
  'anthropic', 'openai', 'google', 'openrouter', 'deepseek', 'groq', 'xai', 'mistral',
  'cerebras', 'together', 'fireworks', 'huggingface', 'bedrock', 'ollama', 'openai-compat',
]);

function parseProviderModelSpec(raw: string, source: string): { provider: LLMProvider; model: string } {
  const slash = raw.indexOf('/');
  if (slash <= 0 || slash === raw.length - 1) {
    throw new Error(`${source} must be in <provider>/<model> format (got ${JSON.stringify(raw)})`);
  }
  const provider = raw.slice(0, slash).trim().toLowerCase();
  const model = raw.slice(slash + 1).trim();
  if (!VALID_COUNCIL_PROVIDERS.has(provider) || !model) {
    throw new Error(`${source} has unsupported provider ${JSON.stringify(provider)}`);
  }
  return { provider: provider as LLMProvider, model };
}

/** Parse opt-in `--escalate-model` and `--verify-model` flags (strictly off unless requested). */
export function parseHeadlessCouncil(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): { escalateModel?: { provider: LLMProvider; model: string }; verifyModel?: { provider: LLMProvider; model: string } } {
  const readSpec = (flag: string, envVar: string): { provider: LLMProvider; model: string } | undefined => {
    const found = args.map((value, index) => ({ value, index })).filter(({ value }) => value === flag || value.startsWith(flag + '='));
    if (found.length > 1) throw new Error(`${flag} may be specified only once`);
    const item = found[0];
    const raw = item ? (item.value === flag ? args[item.index + 1] : item.value.slice(flag.length + 1))?.trim() : env[envVar]?.trim();
    if (!item && !raw) return undefined;
    if (!raw || raw.startsWith('--')) throw new Error(`${item ? flag : envVar} requires a <provider>/<model> value`);
    return parseProviderModelSpec(raw, item ? flag : envVar);
  };
  const escalateModel = readSpec('--escalate-model', 'CALLIOPE_ESCALATE_MODEL');
  const verifyModel = readSpec('--verify-model', 'CALLIOPE_VERIFY_MODEL');
  return {
    ...(escalateModel ? { escalateModel } : {}),
    ...(verifyModel ? { verifyModel } : {}),
  };
}

// ============================================================================
// Headless Runner
// ============================================================================

interface RunClock { started: number; deadline: number | null; timedOut: boolean }
const headlessControls = new WeakSet<RuntimeControl>();
export async function runHeadless(options: HeadlessOptions): Promise<number> {
  let invocation = options;
  let recovery: ActiveTurnRecovery | undefined;
  if (options.recovery) {
    invocation = { ...options };
    try {
      if (!options.ledger || options.prompt || options.deadlineMs !== undefined || options.control && options.control !== options.recovery.control)
        throw new Error('Headless recovery requires its original ledger and no replacement prompt or controller.');
      const restored = recovery = claimTurnRecovery(options.recovery);
      const oldTime = restored.deadline === null ? undefined : (restored.deadline - restored.startedAt) / 1000;
      if (options.maxTime !== undefined && (oldTime === undefined || Math.floor(restored.startedAt + options.maxTime * 1000) !== restored.deadline))
        throw new Error('Original headless recovery clock changed.');
      if (options.maxIterations !== undefined && resolveIterationLimit(options.maxIterations) !== (restored.iterationLimit ?? Infinity))
        throw new Error('Original headless recovery iteration limit changed.');
      invocation = { ...invocation, control: restored.control,
        provider: options.provider ?? restored.request.provider, model: options.model ?? restored.request.model,
        reasoningEffort: options.reasoningEffort ?? restored.request.reasoningEffort ?? undefined,
        maxRetries: options.maxRetries ?? restored.policy.maxRetries, maxTime: oldTime,
        maxCompletionChecks: options.maxCompletionChecks ?? (restored.completionLimit || undefined) };
    } catch (error) {
      emit({ type: 'error', timestamp: now(), data: { message: error instanceof Error ? error.message : 'Original headless recovery was refused.' } }, options.outputMode || 'json');
      recovery?.control.stop(new Error('Original headless recovery ended before runtime admission.'));
      return 2;
    }
  }
  options = invocation;
  const control = options.control;
  if (control) {
    if (headlessControls.has(control) || control.state.sessionId && !recovery || control.state.phase === 'stopped') {
      emit({ type: 'error', timestamp: now(), data: { message: 'Execution controller already belongs to a headless invocation or turn.' } }, options.outputMode || 'json');
      return 2;
    }
    // Reserve before asynchronous preflight. A rejected second invocation must
    // not end another invocation's pending pause or stop its original turn.
    headlessControls.add(control);
  }
  try { return await runHeadlessWithClock(invocation, recovery); }
  finally {
    if (control && (!control.state.sessionId || recovery))
      control.stop(new Error('Headless run ended before runtime admission.'));
  }
}

async function runHeadlessWithClock(options: HeadlessOptions, recovery?: ActiveTurnRecovery): Promise<number> {
  const started = recovery?.startedAt ?? Date.now();
  const absolute = options.deadlineMs;
  if (absolute !== undefined && (!Number.isSafeInteger(absolute) || absolute <= 0 || options.maxTime !== undefined)) {
    emit({ type: 'error', timestamp: now(), data: { message: 'A positive absolute deadline in milliseconds is exclusive with maxTime.' } }, options.outputMode || 'json');
    return 2;
  }
  const until = recovery ? recovery.deadline
    : absolute ?? (options.maxTime === undefined ? null : Math.floor(started + options.maxTime * 1000));
  const clock: RunClock = { started, deadline: until, timedOut: false };
  if (until === null) return run(options, options.signal, clock, recovery);
  const remaining = Math.max(0, until - Date.now());
  if (absolute !== undefined) options = { ...options, maxTime: Math.max(0, until - started) / 1000 };
  // The time cap aborts like cancellation; `clock.timedOut` tells the two apart.
  const deadline = new AbortController();
  const expire = () => { clock.timedOut = true; deadline.abort(); };
  if (remaining === 0) expire();
  const timer = deadline.signal.aborted ? undefined : setTimeout(expire, Math.min(remaining, 2 ** 31 - 1));
  try { return await run(options, options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal, clock, recovery); }
  finally { clearTimeout(timer); }
}

async function run(options: HeadlessOptions, signal: AbortSignal | undefined, clock: RunClock, recovery?: ActiveTurnRecovery): Promise<number> {
  const outputMode = options.outputMode || 'json';
  const approveTool = options.approveTool;
  if (approveTool !== undefined && typeof approveTool !== 'function') {
    emit({ type: 'error', timestamp: now(), data: { message: 'Headless tool approval requires an explicit host callback.' } }, outputMode);
    return 2;
  }
  const providerResponseWriter = options.onProviderResponseReceived;
  const providerRequestWriter = options.onProviderRequestReserved;
  if (providerResponseWriter !== undefined &&
      (typeof providerResponseWriter !== 'function' || options.retainRuntimeState !== true || !options.ledger)) {
    emit({ type: 'error', timestamp: now(), data: { message: 'Headless provider checkpoints require runtime capture, the original delegated ledger and a host callback.' } }, outputMode);
    return 2;
  }
  if (providerRequestWriter !== undefined &&
      (typeof providerRequestWriter !== 'function' || options.retainRuntimeState !== true || !options.ledger)) {
    emit({ type: 'error', timestamp: now(), data: { message: 'Headless provider requests require runtime capture, the original delegated ledger and a host callback.' } }, outputMode);
    return 2;
  }
  if (options.retainRuntimeState !== undefined && typeof options.retainRuntimeState !== 'boolean') {
    emit({ type: 'error', timestamp: now(), data: { message: 'Runtime state capture requires an explicit boolean.' } }, outputMode);
    return 2;
  }
  if (options.onRuntimeStateCommitted !== undefined &&
      (typeof options.onRuntimeStateCommitted !== 'function' || options.retainRuntimeState !== true)) {
    emit({ type: 'error', timestamp: now(), data: { message: 'Runtime checkpoint acknowledgment requires capture and a host callback.' } }, outputMode);
    return 2;
  }
  if (options.runtimeStateVersion !== undefined &&
      (options.retainRuntimeState !== true || ![1, 2].includes(options.runtimeStateVersion))) {
    emit({ type: 'error', timestamp: now(), data: { message: 'Runtime state version requires capture and version 1 or 2.' } }, outputMode);
    return 2;
  }
  try { completionCheckLimit(options.completionCheck, options.maxCompletionChecks); }
  catch {
    emit({ type: 'error', timestamp: now(), data: { message: 'Completion verification requires a host callback and 1 to 8 checks.' } }, outputMode);
    return 2;
  }
  if (options.onControlReady !== undefined && typeof options.onControlReady !== 'function') {
    emit({ type: 'error', timestamp: now(), data: { message: 'Initial control acknowledgment requires a host callback.' } }, outputMode);
    return 2;
  }
  if (options.onTurnProgressCommitted !== undefined && typeof options.onTurnProgressCommitted !== 'function') {
    emit({ type: 'error', timestamp: now(), data: { message: 'Turn allowance acknowledgment requires a host callback.' } }, outputMode);
    return 2;
  }
  if ((options.onControlCommitted || options.onControlReady) && !options.control) {
    emit({ type: 'error', timestamp: now(), data: { message: 'Control acknowledgment requires an execution controller.' } }, outputMode);
    return 2;
  }
  if (options.pauseAtRecoverableCheckpoint !== undefined &&
      (typeof options.pauseAtRecoverableCheckpoint !== 'boolean' || options.pauseAtRecoverableCheckpoint &&
        (!options.control || options.runtimeStateVersion !== 2 || !options.onRuntimeStateCommitted))) {
    emit({ type: 'error', timestamp: now(), data: { message: 'Recoverable pause requires execution control and acknowledged version 2 runtime state.' } }, outputMode);
    return 2;
  }
  if (options.reasoningEffort !== undefined && !isReasoningEffort(options.reasoningEffort)) {
    emit({ type: 'error', timestamp: now(), data: { message: 'Invalid headless reasoning effort' } }, outputMode);
    return 2;
  }
  if (options.resumeSessionId !== undefined && recovery) {
    emit({ type: 'error', timestamp: now(), data: { message: '--resume cannot be combined with turn recovery.' } }, outputMode);
    return 2;
  }
  const summary = (totals: TurnTotals | undefined, stoppedBy: HeadlessCapKind | null) => ({
    costUsd: totals?.cost ?? 0, inputTokens: totals?.inputTokens ?? 0, outputTokens: totals?.outputTokens ?? 0,
    elapsedMs: Date.now() - clock.started, stoppedBy, limits: { maxCost: options.maxCost, maxTime: options.maxTime },
  });
  const timeCapHit = () => clock.timedOut && !options.signal?.aborted;
  const capExceeded = (kind: HeadlessCapKind, totals: TurnTotals | undefined, message: string): void => {
    const elapsedMs = Date.now() - clock.started;
    emit({ type: 'budget_exceeded', kind, timestamp: now(), data: {
      cap: kind === 'cost' ? options.maxCost : options.maxTime,
      spent: kind === 'cost' ? totals?.cost ?? 0 : elapsedMs / 1000,
      costUsd: totals?.cost ?? 0, elapsedMs, message } }, outputMode);
    if (outputMode === 'json') process.stderr.write(message + '\n');
  };
  const timeMessage = () => `Time cap reached: ${((Date.now() - clock.started) / 1000).toFixed(1)}s of ${options.maxTime}s. Halting.`;
  const maxIterations = recovery ? recovery.iterationLimit ?? Infinity
    : resolveIterationLimit(options.maxIterations ?? config.get('maxIterations'));
  const maxRetries = options.maxRetries ?? 3;
  const cwd = options.cwd || process.cwd();
  let preference: ResolvedPreference;
  try { preference = resolvePreferences(cwd, { turn: { ...(options.provider !== undefined ? { provider: options.provider } : {}), ...(options.model !== undefined ? { model: options.model } : {}) } }); }
  catch (error) { emit({ type: 'error', timestamp: now(), data: { message: error instanceof Error ? error.message : String(error) } }, outputMode); return 2; }
  const { provider, model } = preference;
  for (const warning of preference.warnings) emit({ type: 'status', timestamp: now(), data: { message: warning } }, outputMode);

  // Build prompt from stdin or --prompt flag
  let prompt = options.prompt || '';

  try {
    throwIfCancelled(signal);
    if (!recovery && !prompt && !process.stdin.isTTY) {
      prompt = await new Promise<string>((resolve, reject) => {
        const input = process.stdin;
        const chunks: Buffer[] = [];
        const cleanup = () => {
          input.removeListener('data', data);
          input.removeListener('end', end);
          input.removeListener('error', fail);
          signal?.removeEventListener('abort', abort);
        };
        const data = (chunk: Buffer | string) => chunks.push(Buffer.from(chunk));
        const end = () => { cleanup(); resolve(Buffer.concat(chunks).toString('utf8').trim()); };
        const fail = (error: Error) => { cleanup(); reject(error); };
        const abort = () => { input.pause(); fail(cancellationError()); };
        input.on('data', data);
        input.once('end', end);
        input.once('error', fail);
        signal?.addEventListener('abort', abort, { once: true });
        if (input.readableEnded) end();
      });
    }
  } catch (error) {
    if (timeCapHit()) {
      capExceeded('time', undefined, timeMessage());
      emit({ type: 'done', timestamp: now(), data: { reason: 'budget', ...summary(undefined, 'time') } }, outputMode);
      return CAP_EXIT_CODE;
    }
    if (signal?.aborted || isCancellation(error)) {
      emit({ type: 'done', timestamp: now(), data: { reason: 'cancelled' } }, outputMode);
      return 130;
    }
    emit({ type: 'error', timestamp: now(), data: { message: String(error) } }, outputMode);
    return 1;
  }

  if (!prompt && !recovery) {
    emit({
      type: 'error',
      timestamp: now(),
      data: { message: 'No prompt provided. Use --prompt or pipe to stdin.' },
    }, outputMode);
    return 1;
  }

  // Resolve the provider so 'auto' picks up a local backend correctly, then
  // select the compact-vs-full system prompt for it (feature 5).
  //
  // An explicitly-requested-but-unconfigured provider is a hard, actionable
  // failure: print the fix to stderr and exit 2 rather than silently switching
  // providers (#217). 'auto'-with-no-keys throws a plain Error instead — keep
  // the old lenient fallback so chat() below surfaces that as a normal error.
  let resolvedProvider: LLMProvider;
  try {
    resolvedProvider = selectProvider(provider);
  } catch (err) {
    if (err instanceof ProviderUnavailableError) {
      emit({ type: 'error', timestamp: now(), data: { message: err.message } }, outputMode);
      return 2;
    }
    resolvedProvider = provider;
  }

  // ---- Delegated child (#415): every request is admitted by the parent's ledger --
  let execution: AgentExecution | undefined;
  if (options.ledger) {
    try {
      execution = await connectDelegatedExecution(cwd, options.ledger);
      emit({ type: 'status', timestamp: now(), data: { message: `Delegated child ${options.ledger.agentId}: admitted through the parent ledger` } }, outputMode);
    } catch (error) {
      emit({ type: 'error', timestamp: now(), data: { message: `Parent ledger refused this child: ${(error as Error).message}` } }, outputMode);
      return 1;
    }
  }

  // Build messages
  const systemPrompt = getSystemPromptForProvider(resolvedProvider);
  const contextGuard = execution ? new ExecutionGuard(execution, cwd) : undefined;
  // A hosted workspace is not a filesystem grant to this SDK process. Its
  // caller supplies initial context through the prompt or the declared tools.
  const memoryContext = recovery || options.toolRuntime ? '' : contextGuard ? memory.buildMemoryContext(cwd, { allowPath: file => !contextGuard.check({ id: 'context', name: 'read_file', arguments: { path: file } }) }) : memory.buildMemoryContext(cwd);
  const containerLimitsNote = !options.toolRuntime && !execution && process.env.CALLIOPE_CONTAINER === '1'
    ? formatContainerLimitsNote(detectContainerLimits())
    : '';
  const containerNote = !options.toolRuntime && !execution && process.env.CALLIOPE_CONTAINER === '1' && process.env.CALLIOPE_SCOPE === '/'
    ? `\n\n[Container Environment]\nYou are running directly inside the target Linux container with root filesystem scope (/). Execute requested package installs, system configurations, and services live on this machine rather than only writing setup scripts.${containerLimitsNote}`
    : '';
  const autonomousNote = !options.toolRuntime && !execution && !options.answerQuestion && !options.retainRuntimeState
    ? '\n\n[Autonomous Headless Mode]\nYou are running non-interactively with no human available to respond. Complete the task autonomously using your tools, never pause to ask permission to continue, and verify your changes by running the actual build or test runner and checking its output.'
    : '';
  const fullPrompt = (memoryContext.trim()
    ? systemPrompt + '\n\n--- Project Context ---\n' + memoryContext
    : systemPrompt) + containerNote + autonomousNote;

  let resumed: ReturnType<typeof readSessionConversation> | undefined;
  if (options.resumeSessionId) {
    try {
      resumed = readSessionConversation(options.resumeSessionId);
      if (!resumed.messages.length) {
        emit({ type: 'error', timestamp: now(), data: { message: `Session ${options.resumeSessionId} has no conversation messages to resume.` } }, outputMode);
        return 2;
      }
    } catch (error) {
      emit({ type: 'error', timestamp: now(), data: { message: error instanceof Error ? error.message : `Failed to load session ${options.resumeSessionId}` } }, outputMode);
      return 2;
    }
  }

  const messages: Message[] = recovery ? [] : resumed ? [
    ...(resumed.messages[0]?.role === 'system' ? [] : [{ role: 'system' as const, content: fullPrompt }]),
    ...resumed.messages,
    { role: 'user', content: prompt },
  ] : [
    { role: 'system', content: fullPrompt },
    { role: 'user', content: prompt },
  ];


  emit({
    type: 'status',
    timestamp: now(),
    data: {
      message: resumed ? `Resuming headless session (${resumed.messages.length} prior messages); selecting a route` : 'Starting headless session; selecting a route',
      provider: resolvedProvider,
      model: model || DEFAULT_MODELS[resolvedProvider],
      ...(resumed ? { resumedSessionId: options.resumeSessionId, priorMessageCount: resumed.messages.length } : {}),
    },
  }, outputMode);

  // ---- Governance (#189): audit run log, budget caps, policy hook ----------
  let sessionId: string;
  try { sessionId = recovery?.sessionId ?? options.resumeSessionId ?? createSession(cwd, { activate: false, ...(execution ? { executionBinding: executionBinding(execution) } : {}) }).id; }
  catch { emit({ type: 'error', timestamp: now(), data: { message: 'Session recovery directory could not be created; check disk space and permissions.' } }, outputMode); return 1; }
  let revision: string | null = recovery?.checkpoint.revision ?? resumed?.revision ?? null;
  let savedQuestion: ReturnType<typeof saveSessionConversation> | undefined;
  let savedControl: ControlCheckpoint | undefined = recovery?.checkpoint;
  let savedProgress: ReturnType<typeof saveSessionConversation> | undefined;
  emit({ type: 'status', timestamp: now(), data: { message: `Session: ${sessionId}`, sessionId } }, outputMode);
  const runlog = RunLog.open(sessionId);
  if (runlog.enabled) emit({ type: 'status', timestamp: now(), data: { message: `Run log: ${runlog.filePath}` } }, outputMode);
  if (!options.toolRuntime) {
    await initHeadlessMcpBridge(cwd, {
      reservedToolNames: new Set(getTools().map((t) => t.name)),
    });
  }
  const cumulativeUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0, cacheReadInputTokens: 0 };
  try {
    const result = await runTurn({
      ...(recovery ? { recovery } : {}),
      ...(providerResponseWriter ? { onProviderResponseReceived: providerResponseWriter } : {}),
      ...(providerRequestWriter ? { onProviderRequestReserved: providerRequestWriter } : {}),
      ...(options.retainRuntimeState ? { retainRuntimeState: true, runtimeStateVersion: options.runtimeStateVersion, runtimeClock: { startedAt: clock.started,
        deadline: clock.deadline } } : {}),
      ...(!options.retainRuntimeState && !options.ledger ? {
        softBudgetWarning: true,
        pruneStaleToolOutputs: true,
        autoVerifyOnMutate: !options.completionCheck && !options.answerQuestion && !options.toolRuntime,
        adaptiveEffort: options.reasoningEffort === undefined && !options.toolRuntime,
        ...(options.escalateModel ? { escalateModel: options.escalateModel } : {}),
        ...(options.verifyModel ? { verifyModel: options.verifyModel } : {}),
        ...(() => {
          if (clock.deadline !== null) {
            return { softClock: { startedAt: clock.started, deadline: clock.deadline } };
          }
          const softSec = Number(process.env.CALLIOPE_SOFT_DEADLINE_SEC);
          if (Number.isFinite(softSec) && softSec >= 30) {
            return { softClock: { startedAt: clock.started, deadline: clock.started + Math.floor(softSec * 1000) } };
          }
          return {};
        })(),
        ...(!options.control ? { parallel: true } : {}),
      } : {}),
      captureToolOutput: true,
      client: 'headless',
      onSafetyBranch: async () => {
        const { branchSession } = await import('./session-management/index.js');
        const branch = await branchSession(sessionId, { kind: 'safety', signal, runlog });
        emit({ type: 'status', timestamp: now(), data: { message: `Recovery conversation branch: ${branch.session.id}`, sessionId: branch.session.id } }, outputMode);
      },
      retainTurnProgress: !!(options.control || options.completionCheck || options.onTurnProgressCommitted),
      onCheckpoint: (history, status, progress, runtimeState) => {
        const saved = saveSessionConversation(sessionId, history, { expectedRevision: revision, status, progress,
          ...(runtimeState ? { runtimeState } : {}) });
        revision = saved.revision;
        if (progress) savedProgress = saved;
        if (options.onQuestionCommitted) savedQuestion = saved;
        if (options.control || options.completionCheck || approveTool) savedControl = { revision: saved.revision, checksum: saved.checksum };
        runlog.sessionCheckpoint({ revision: saved.revision, status, messageCount: saved.messages.length, checksum: saved.checksum });
      },
      onRuntimeStateCommitted: options.onRuntimeStateCommitted ? async (runtimeState, progress, receiptSignal) => {
        if (!savedProgress || JSON.stringify(savedProgress.progress) !== JSON.stringify(progress) ||
            JSON.stringify(savedProgress.runtimeState) !== JSON.stringify(runtimeState))
          throw new Error('Runtime checkpoint evidence is unavailable.');
        const proof = Object.freeze({ sessionId, revision: savedProgress.revision, checksum: savedProgress.checksum,
          status: savedProgress.status, progress: Object.freeze(structuredClone(progress)),
          runtimeState: Object.freeze(structuredClone(runtimeState)) });
        const result: unknown = await options.onRuntimeStateCommitted!(proof, receiptSignal);
        if (result !== undefined) throw new Error('Invalid runtime checkpoint acknowledgment.');
        const current = readSessionConversation(sessionId);
        if (current.revision !== proof.revision || !('checksum' in current) || current.checksum !== proof.checksum)
          throw new Error('Runtime checkpoint changed before acknowledgment.');
      } : undefined,
      onTurnProgressCommitted: options.onTurnProgressCommitted ? async (progress, progressSignal) => {
        if (!savedProgress || JSON.stringify(savedProgress.progress) !== JSON.stringify(progress))
          throw new Error('Turn allowance checkpoint is unavailable.');
        const proof = Object.freeze({ sessionId, revision: savedProgress.revision, checksum: savedProgress.checksum,
          progress: Object.freeze(structuredClone(progress)) });
        const result = await options.onTurnProgressCommitted!(proof, progressSignal);
        if (result !== undefined) throw new Error('Invalid turn allowance acknowledgment.');
        const current = readSessionConversation(sessionId);
        if (current.revision !== proof.revision || !('checksum' in current) || current.checksum !== proof.checksum)
          throw new Error('Turn allowance checkpoint changed during acknowledgment.');
      } : undefined,
      continueOnLength: true,
      onContinue: ({ reason, attempt, max }) => {
        const message = `[continue ${attempt}/${max}] ${reason === 'length' ? 'output length limit reached' : 'empty model reply'}; asking the model to continue`;
        emit({ type: 'status', timestamp: now(), data: { message, continuing: true, reason, attempt, max } }, outputMode);
        process.stderr.write(message + '\n');
      },
      sessionId, cwd, provider, model, prompt, execution,
      ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
      preferenceSources: preference.sources,
      messages: { current: messages }, signal, maxIterations, maxRetries,
      control: options.control,
      pauseAtRecoverableCheckpoint: options.pauseAtRecoverableCheckpoint,
      controlSnapshot: options.control || options.completionCheck ? () => {
        if (!savedControl) throw new Error('Execution control checkpoint is unavailable.');
        return savedControl;
      } : undefined,
      maxCompletionChecks: options.maxCompletionChecks,
      completionCheck: options.completionCheck ? async (proposal, completionSignal) => {
        const verdict = await options.completionCheck!(proposal, completionSignal);
        const saved = readSessionConversation(sessionId);
        if (saved.revision !== proposal.revision || !('checksum' in saved) || saved.checksum !== proposal.checksum)
          throw new Error('Conversation changed during completion verification.');
        return verdict;
      } : undefined,
      onControlReady: options.onControlReady ? async (proof, readySignal) => {
        const acknowledgment = await options.onControlReady!(proof, readySignal);
        const saved = readSessionConversation(sessionId);
        if (saved.revision !== proof.revision || !('checksum' in saved) || saved.checksum !== proof.checksum)
          throw new Error('Initial conversation changed during acknowledgment.');
        return acknowledgment;
      } : undefined,
      onControlCommitted: options.control ? async (receipt, controlSignal) => {
        await options.onControlCommitted?.(receipt, controlSignal);
        const current = readSessionConversation(sessionId);
        if (current.revision !== receipt.revision)
          throw new Error('Conversation changed during execution control; reload before continuing.');
        emit({ type: 'status', timestamp: now(), data: { control: receipt } }, outputMode);
      } : undefined,
      answerQuestion: options.answerQuestion,
      onQuestionCommitted: options.onQuestionCommitted ? async (call, toolResult, questionSignal) => {
        const message = savedQuestion?.messages.at(-1);
        if (toolResult.isError || !savedQuestion || message?.role !== 'tool' || message.toolCallId !== call.id || message.content !== toolResult.result) {
          throw new Error('Question answer was not saved in the original conversation; delivery was not acknowledged.');
        }
        const receipt: HeadlessQuestionReceipt = Object.freeze({ sessionId, toolCallId: call.id,
          revision: savedQuestion.revision, checksum: savedQuestion.checksum,
          answerSha256: createHash('sha256').update(toolResult.result).digest('hex') });
        await options.onQuestionCommitted!(receipt, questionSignal);
        if (readSessionConversation(sessionId).revision !== receipt.revision) {
          throw new Error('Conversation changed while question delivery was being acknowledged; reload before continuing.');
        }
      } : undefined,
      ...(options.maxCost !== undefined ? { maxCostPerRun: options.maxCost } : {}),
      runlog, confirmation: approveTool ? 'mutating' : options.confirmCritical ? 'critical' : 'none',
      tools: () => getTools().filter(t => {
        if (t.name === 'create_plan') return false;
        if (t.name === 'ask_question' && !options.answerQuestion) return false;
        return true;
      }),
      toolRuntime: options.toolRuntime,
      validateToolAdmission: approveTool ? () => {
        const current = readSessionConversation(sessionId);
        return !!savedControl && current.revision === savedControl.revision && 'checksum' in current && current.checksum === savedControl.checksum;
      } : undefined,
      approve: approveTool ? async (call, decision, approvalSignal) => {
        const saved = readSessionConversation(sessionId);
        if (!savedControl || saved.revision !== savedControl.revision || !('checksum' in saved) || saved.checksum !== savedControl.checksum)
          throw new Error('Tool approval requires the original saved conversation.');
        const request = Object.freeze({ sessionId, ...savedControl, call, decision });
        const answer = await approveTool(request, approvalSignal);
        const current = readSessionConversation(sessionId);
        if (current.revision !== request.revision || !('checksum' in current) || current.checksum !== request.checksum)
          throw new Error('Conversation changed during tool approval; reload before continuing.');
        return answer;
      } : undefined,
      onUsage: (response, _input, cost) => {
        cumulativeUsage.inputTokens += response.usage?.inputTokens ?? 0;
        cumulativeUsage.outputTokens += response.usage?.outputTokens ?? 0;
        cumulativeUsage.cacheReadInputTokens += response.usage?.cacheReadInputTokens ?? 0;
        cumulativeUsage.costUsd += cost;
        if (outputMode === 'json') {
          emit({
            type: 'status',
            timestamp: now(),
            data: {
              message: 'usage',
              usage: {
                inputTokens: cumulativeUsage.inputTokens,
                outputTokens: cumulativeUsage.outputTokens,
                costUsd: cumulativeUsage.costUsd,
                ...(cumulativeUsage.cacheReadInputTokens > 0 ? { cacheReadInputTokens: cumulativeUsage.cacheReadInputTokens } : {}),
              },
            },
          }, outputMode);
        }
      },
      onResponse: response => {
        if (!response.toolCalls?.length) emit({ type: 'message', timestamp: now(), data: { role: 'assistant', content: response.content } }, outputMode);
      },
      // Stream internally on Anthropic adaptive-thinking, OpenAI (Responses + Chat Completions),
      // Google Gemini, and OpenAI-compatible reasoning providers so headless runs get full output
      // limits and never hit silent non-streaming HTTP/proxy timeouts on long thinking turns.
      // Because `onToken` is a silent no-op (nothing is written until `onResponse`),
      // `onStreamReset` is safe and lets `withRetry` recover from mid-stream network drops.
      ...((resolvedProvider === 'anthropic' && supportsAdaptiveThinking(model || DEFAULT_MODELS.anthropic)) ||
          resolvedProvider === 'openai' ||
          resolvedProvider === 'google' ||
          resolvedProvider === 'openrouter' ||
          resolvedProvider === 'xai' ||
          resolvedProvider === 'fireworks' ||
          resolvedProvider === 'cerebras' ||
          resolvedProvider === 'openai-compat'
        ? { onToken: () => {}, onStreamReset: () => {} }
        : {}),
      onToolStart: call => emit({ type: 'tool_call', timestamp: now(), data: { id: call.id, name: call.name, arguments: call.arguments } }, outputMode),
      onToolResult: (call, toolResult) => emit({ type: 'tool_result', timestamp: now(), data: { toolCallId: call.id, name: call.name, result: toolResult.result, isError: !!toolResult.isError } }, outputMode),
      onToolRetry: (_call, attempt, toolResult) => { process.stderr.write(`[retry ${attempt}/${maxRetries}] tool failed: ${toolResult.result}\n`); },
      onRetry: (attempt, error, delayMs) => {
        const classified = classifyError(error);
        const waitSec = (delayMs / 1000).toFixed(1);
        const message = `[provider retry ${attempt}] ${classified.category}: ${classified.message}; waiting ${waitSec}s`;
        emit({ type: 'status', timestamp: now(), data: { message, retrying: true, attempt, delayMs, category: classified.category } }, outputMode);
        process.stderr.write(message + '\n');
      },
      onWarning: message => emit({ type: 'status', timestamp: now(), data: { message } }, outputMode),
      onRoute: decision => emit({ type: 'status', timestamp: now(), data: { message: decision.reason, routing: decision, provider: decision.selected?.provider, model: decision.selected?.model } }, outputMode),
    });
    // A configured budget cap tighter than --max-cost keeps its own (status) reporting.
    const stoppedBy: HeadlessCapKind | null = result.reason === 'cancelled' && timeCapHit() ? 'time'
      : result.reason === 'budget' && result.budget?.scope === 'run' && result.budget.kind === 'cost' && options.maxCost !== undefined && result.budget.cap === options.maxCost ? 'cost' : null;
    if (stoppedBy) capExceeded(stoppedBy, result.totals, stoppedBy === 'time' ? timeMessage() : formatBudgetHalt(result.budget!));
    else if (result.budget?.exceeded) {
      const message = formatBudgetHalt(result.budget);
      emit({ type: 'status', timestamp: now(), data: { message } }, outputMode);
      process.stderr.write(message + '\n');
    }
    if (!stoppedBy && (result.reason === 'length' || result.reason === 'empty_response' || result.reason === 'invalid_tool_arguments')) {
      const message = `Run gave up: ${result.reason === 'length' ? 'output length limit reached' : result.reason === 'invalid_tool_arguments' ? 'malformed tool arguments' : 'empty model replies'} (${result.reason}) after ${MAX_CONSECUTIVE_CONTINUATIONS} consecutive continuations.`;
      emit({ type: 'error', timestamp: now(), data: { message, reason: result.reason } }, outputMode);
      process.stderr.write(message + '\n');
    }
    emit({ type: 'done', timestamp: now(), data: { iterations: result.iterations, reason: stoppedBy ? 'budget' : result.reason,
      ...(result.verification && !stoppedBy ? { verification: result.verification } : {}),
      ...(cumulativeUsage.cacheReadInputTokens > 0 ? { cacheReadInputTokens: cumulativeUsage.cacheReadInputTokens } : {}),
      ...summary(result.totals, stoppedBy) } }, outputMode);
    if (stoppedBy) return CAP_EXIT_CODE;
    return result.reason === 'cancelled' ? 130 : result.reason === 'budget' ? BUDGET_EXIT_CODE : result.reason === 'completed' ? 0 : 4;
  } catch (error) {
    emit({ type: 'error', timestamp: now(), data: { message: error instanceof Error ? error.message : String(error), ...(cumulativeUsage.inputTokens || cumulativeUsage.outputTokens || cumulativeUsage.costUsd ? { usage: { ...cumulativeUsage } } : {}) } }, outputMode);
    return 1;
  }
}
