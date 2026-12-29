import { chatGPTSelected } from '../providers/chatgpt.js';
import type { TurnProgress } from '../sessions/turn-progress.js';
import { validateTurnRuntimeState, type TurnRuntimeState } from '../sessions/runtime-state.js';
import { ChatGPTStore, ChatGPTAuthError, ChatGPTQuotaError, fallbackPolicy, fallbackHistory, publicFallbackHistory, quotaCircuit, withAPIKeyAccess, type ChatGPTFallbackPolicy } from '../auth/chatgpt/index.js';
/** One model/tool turn engine. Clients adapt context, presentation and approval. */
import { chat } from '../providers/index.js';
import type { ChatOptions, StreamCallback, RetryCallback } from '../providers/types.js';
import type { ProviderAttemptBudget } from '../providers/types.js';
import { calculateMaxTokens } from '../providers/types.js';
import { executeTool, getTools, type ExecuteToolOptions } from '../tools.js';
import { DEFAULT_MODELS, calculateCost, type LLMProvider, type LLMResponse, type Message, type Tool, type ToolCall, type ToolResult, type Mode } from '../types.js';
import { cancellable, cancellableDelay, cancellationError, isCancellation, throwIfCancelled } from '../cancellation.js';
import { selectRoute, formatRoutingDecision, adaptRoutingPrompt, RoutingUnavailableError, type RouteCandidate, type RoutingDecision, type RoutingPreferences } from '../routing/index.js';
import { autoCompress, type CompressionResult } from '../auto-compressor.js';
import { withScope } from '../scope.js';
import { analyzeDependencies } from '../parallel-tools.js';
import { pruneStaleToolOutputs } from './tool-pruning.js';
import { getDiscoveredModels } from '../model-detection.js';
import { requiresResponsesAPI } from '../providers/openai.js';
import type { ReasoningEffort } from '../models/index.js';
import { getModelContextLimit } from '../model-detection.js';
import { isLocalBackend } from '../local-model.js';
import { resolveIterationLimit } from '../iteration-limit.js';
import { getBudgetCaps, evaluateBudget, hasBudgetCaps, loadProjectSpend, formatBudgetHalt, type BudgetVerdict } from '../budget.js';
import { RunLog } from '../runlog.js';
import * as config from '../config.js';
import { isDeclaredPrivate, providerTarget } from '../health/target.js';
import { executeHooks } from '../hooks.js';
import { resolvePermission, type PermissionContext } from './permissions.js';
import { bindHostToolRuntime, HostToolRuntimeError, type HostToolRuntime } from './host-tools.js';
import type { PermissionDecision } from './types.js';
import { repairToolCalls, type RepairEvent } from './repair.js';
import { hostCallback } from './host-callback.js';
import { shouldRetryTool } from './tool-retry.js';
import { withSession, makeToolOutput, saveToolOutput, type CapturedToolOutput, type RecoveryStatus } from '../sessions/index.js';
import { getSessionDirById, getSessionById } from '../storage.js';
import { assessToolRisk } from '../risk.js';
import type { ApprovalChoice, ApprovalStore } from '../approvals/index.js';
import { canonicalJson, digest } from '../approvals/index.js';
import type { ProviderRequestPurpose, RuntimeProviderRequestCheckpoint, RuntimeProviderResponseCheckpoint } from './provider-checkpoint.js';
import { StreamInterruptedError, StreamProtocolError, ProviderRefusalError } from '../errors.js';
import { ExecutionGuard, ExecutionLimitError, agentFiles, projectAttemptBudget, requestCostNanos, type AgentExecution } from '../execution/index.js';
import {randomUUID} from 'node:crypto';
import { assertExecutionBinding } from '../execution/delegated.js';
import { withReviewedModelLimits, reviewedOutputLimit } from '../execution/billing.js';
import type { RuntimeControl, ControlBoundary, ControlCheckpoint, ControlReadyCheckpoint } from './control.js';
import { completionCheckLimit, completionVerdict, type CompletionCheck, type CompletionVerification } from './completion.js';
import { MAX_CONSECUTIVE_CONTINUATIONS } from './continuation-limit.js';
import { assertTurnRecoveryOptions, takeTurnRecovery, type ActiveTurnRecovery, type PreparedTurnRecovery, type RecoveredTurn } from './turn-recovery.js';

export { MAX_CONSECUTIVE_CONTINUATIONS } from './continuation-limit.js';

export interface RuntimeRequest { provider: LLMProvider; model: string; messages: Message[]; tools: Tool[]; route?: RouteCandidate }
interface ProviderOperation { id: string; purpose: ProviderRequestPurpose; parentOperationId: string | null }
export type TurnReason = 'completed' | 'cancelled' | 'budget' | 'iteration_limit' | 'length' | 'empty_response' | 'invalid_tool_arguments' | 'waiting_for_user' | 'stopped';
export interface TurnTotals { inputTokens: number; outputTokens: number; cost: number; toolCalls: number; durationMs: number }
export interface TurnResult { reason: TurnReason; iterations: number; totals: TurnTotals; budget?: BudgetVerdict; verification?: CompletionVerification }
export interface TurnOptions {
  /** Opaque host-admitted original checkpoint; it cannot be supplied as a data-only packet. */
  recovery?: PreparedTurnRecovery | ActiveTurnRecovery;
  /** Every tool is dispatched exclusively through this trusted host transport. */
  toolRuntime?: HostToolRuntime;
  /** Planning calls reserve measured prompt size while retaining the reviewed context ceiling. */
  measuredInputReservation?: boolean;
  /** Proposal turns retain their structured contract instead of summarizing it away. */
  disableCompression?: boolean;
  execution?: AgentExecution;
  reasoningEffort?: ChatOptions['reasoningEffort'];
  client?: 'terminal' | 'headless' | 'acp' | 'library';
  sessionId: string; cwd: string; provider: LLMProvider; model?: string; prompt: string;
  messages: { current: Message[] }; signal?: AbortSignal; mode?: Mode;
  maxIterations?: number; maxRetries?: number; parallel?: boolean; continueOnLength?: boolean;
  /** Host verification can return bounded feedback without restarting this turn. */
  completionCheck?: CompletionCheck;
  maxCompletionChecks?: number;
  /** Per-invocation run cost cap (USD); tightens, never loosens, configured `budget.maxCostPerRun`. */
  maxCostPerRun?: number;
  /** Bound provider transport retries independently from tool/turn retries. */
  maxProviderRetries?: number;
  /** Optional circuit breaker wired into the shared turn engine (for headless/ACP/library clients). */
  circuitBreaker?: import('../circuit-breaker/index.js').CircuitBreaker;
  inheritScope?: boolean; runlog?: RunLog; toolOptions?: ExecuteToolOptions;
  approvals?: ApprovalStore;
  captureToolOutput?: boolean;
  confirmation: PermissionContext['confirmation']; approve?: (call: ToolCall, decision: PermissionDecision, signal?: AbortSignal) => Promise<ApprovalChoice>;
  /** Synchronous client checkpoint fence, rechecked at final admission; can only narrow authority. */
  validateToolAdmission?: (call: ToolCall) => boolean;
  tools?: () => Tool[];
  prepare?: (request: RuntimeRequest, iteration: number) => Promise<RuntimeRequest>;
  onCompression?: (result: CompressionResult) => void;
  onToken?: StreamCallback; onRetry?: RetryCallback;
  onThinking?: (thought: string) => void;
  onStreamReset?: () => void;
  onStreamEvent?: ChatOptions['onStreamEvent'];
  onUsage?: (response: LLMResponse, request: RuntimeRequest, cost: number) => void;
  /** Host admission of each original reservation before inference transport. */
  onProviderRequestReserved?: (checkpoint: RuntimeProviderRequestCheckpoint) => Promise<void>;
  /** Retain correlated provider facts under the original execution guard and turn.
   * A failed acknowledgment stops this turn. Late responses may arrive after cancellation.
   * This does not authorize replacement execution or reinterpret v1/v2 snapshots as resumable.
   */
  onProviderResponseReceived?: (checkpoint: RuntimeProviderResponseCheckpoint) => Promise<void>;
  /** Called each time a `continueOnLength` turn asks the model to continue after a truncated or empty reply. */
  onContinue?: (event: { reason: 'length' | 'empty'; attempt: number; max: number; iteration: number }) => void;
  onResponse?: (response: LLMResponse, iteration: number) => void | 'stop' | Promise<void | 'stop'>;
  onRepair?: (event: RepairEvent) => void;
  onToolStart?: (call: ToolCall, iteration: number) => void | Promise<void>;
  onPermission?: (call: ToolCall, decision: PermissionDecision) => void | Promise<void>;
  beforeTool?: (call: ToolCall, iteration: number) => void | Promise<void>;
  onToolOutput?: (call: ToolCall, chunk: string) => void;
  onToolResult?: (call: ToolCall, result: ToolResult, iteration: number, output?: CapturedToolOutput) => void | Promise<void>;
  /** Wait within this same turn, attempt and budget; abort must settle the wait. */
  answerQuestion?: (call: ToolCall, signal?: AbortSignal) => Promise<string>;
  /** Acknowledge an answered question after its checkpoint, before continuing execution. */
  onQuestionCommitted?: (call: ToolCall, result: ToolResult, signal?: AbortSignal) => Promise<void>;
  onToolRetry?: (call: ToolCall, attempt: number, result: ToolResult) => void;
  onIterationEnd?: (iteration: number) => void;
  onError?: (error: unknown, iteration: number) => 'retry' | 'stop' | void | Promise<'retry' | 'stop' | void>;
  onWarning?: (message: string) => void;
  routing?: RoutingPreferences;
  smart?: import('../routing/smart.js').SmartRoutingSelection;
  preferenceSources?: RoutingDecision['preferenceSources'];
  onRoute?: (decision: RoutingDecision) => void | Promise<void>;
  /** Must finish before execution continues. A failed recovery write stops the turn. */
  onCheckpoint?: (messages: Message[], status: RecoveryStatus, progress?: TurnProgress, runtimeState?: TurnRuntimeState) => void | Promise<void>;
  /** Capture recovery evidence; this does not authorize restoring or replacing execution. */
  retainRuntimeState?: boolean;
  /** Opt-in explicit phase/effect capture; existing callers retain the v1 wire. */
  runtimeStateVersion?: 1 | 2;
  runtimeClock?: { startedAt: number; deadline: number | null };
  /** Emit a one-shot soft budget wrap-up reminder before hitting time/cost/iteration caps. */
  softBudgetWarning?: boolean;
  /** Optional wall-clock window for soft wrap-up warnings without enabling runtime state capture. */
  softClock?: { startedAt: number; deadline: number | null };
  /** Non-destructively prune stale bulky tool outputs in batched watermarks for long-horizon runs. */
  pruneStaleToolOutputs?: boolean;
  /** In autonomous headless mode, inject at most one verification turn if code files were mutated without a passing check afterward. */
  autoVerifyOnMutate?: boolean;
  /** Step up reasoning effort for one recovery turn when LOOP GUARD fires and no explicit effort is pinned. */
  adaptiveEffort?: boolean;
  /** Opt-in secondary provider/model for stuck-turn (LOOP GUARD) or refusal escalation (#618). Off by default. */
  escalateModel?: { provider: LLMProvider; model: string };
  /** Opt-in independent secondary provider/model for a single read-only pre-completion review (#618). Off by default. */
  verifyModel?: { provider: LLMProvider; model: string };
  /** Runs after the writer and control observation, before any later effect. */
  onRuntimeStateCommitted?: (state: Readonly<TurnRuntimeState>, progress: Readonly<TurnProgress>, signal?: AbortSignal) => Promise<void>;
  /** Persist consumed iteration/check allowance before effects through the checkpoint writer. */
  retainTurnProgress?: boolean;
  /** Acknowledge a saved allowance admission before provider/verifier effects. */
  onTurnProgressCommitted?: (progress: Readonly<TurnProgress>, signal?: AbortSignal) => Promise<void>;
  /** Cooperatively control this same turn at persisted, quiescent boundaries. */
  control?: RuntimeControl;
  /** Defer pause until this turn can be recovered by a replacement worker. */
  pauseAtRecoverableCheckpoint?: boolean;
  /** Proof from the existing checkpoint writer; this callback does not write another journal. */
  controlSnapshot?: () => ControlCheckpoint;
  onControlReady?: (checkpoint: ControlReadyCheckpoint, signal?: AbortSignal) => Promise<void>;
  onControlCommitted?: ControlBoundary['committed'];
  /** Called once before the first allowed medium-or-higher-risk action in a turn. */
  onSafetyBranch?: (call: ToolCall) => Promise<void>;
}

function contextResult(call: ToolCall, result: ToolResult, limit: number, answeredQuestion = false): string {
  if (!result.isError && call.name === 'ask_question' && !answeredQuestion) return '[Waiting for user response. The user will reply with their answer.]';
  if (!result.isError && call.name === 'create_plan') return '[Plan displayed to user. Waiting for approval. Do NOT proceed with execution until the user approves.]';
  const max = limit < 8000 ? Math.floor(limit * 0.6) : limit < 16000 ? Math.floor(limit * 0.8) : limit < 32000 ? 20000 : 50000;
  const half = Math.floor(max / 2);
  return result.result.length <= max ? result.result : result.result.slice(0, half) + `\n[Tool output truncated: ${result.result.length - max} chars]\n` + result.result.slice(-half);
}

/** Cancel/stop paths complete outstanding tool pairs without claiming execution. */
export function completePendingTools(messages: Message[], reason: string): void {
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role !== 'assistant' || !message.toolCalls?.length) continue;
    let end = index + 1;
    while (end < messages.length && messages[end]!.role === 'tool') end++;
    const recorded = new Set(messages.slice(index + 1, end).map(result => result.toolCallId));
    for (const call of message.toolCalls) if (!recorded.has(call.id)) {
      messages.splice(end++, 0, { role: 'tool', toolCallId: call.id, content: `[${reason}; no result recorded. Do not assume completion or replay automatically.]` });
      recorded.add(call.id);
    }
    index = end - 1;
  }
}

export async function runTurn(options: TurnOptions): Promise<TurnResult> {
  if (options.recovery) options = { ...options };
  assertExecutionBinding(getSessionById(options.sessionId)?.executionBinding, options.execution);
  const guard=options.execution?new ExecutionGuard(options.execution,options.cwd):undefined;
  let recovered: RecoveredTurn | undefined;
  if (options.recovery) {
    if (!guard) throw new ExecutionLimitError('authority', 'Recovery requires the original execution ledger.');
    recovered = takeTurnRecovery(options.recovery, options.cwd, options.execution);
  }
  try {
    if (recovered) {
      assertTurnRecoveryOptions(options, recovered);
      if (options.control !== options.recovery!.control)
        throw new ExecutionLimitError('authority', 'Recovery requires its original restored controller.');
      options.messages = { current: structuredClone(recovered.messages) };
    }
    if(!guard)return withSession(options.sessionId, () => withScope(options.cwd, () => executeTurn(options), options.inheritScope));
    const controller=new AbortController(),abort=()=>controller.abort(options.signal?.reason);
    options.signal?.addEventListener('abort',abort,{once:true});if(options.signal?.aborted)abort();
    const deadline = Math.min(guard.deadline, recovered?.runtimeState.deadline ?? Infinity);
    if(Date.now()>=deadline)controller.abort();
    const timer=setTimeout(()=>controller.abort(),Math.max(0,deadline-Date.now()));
    try{return await withSession(options.sessionId,()=>withScope(options.cwd,()=>executeTurn({...options,signal:controller.signal},guard,recovered),options.inheritScope));}
    finally{clearTimeout(timer);options.signal?.removeEventListener('abort',abort);}
  } finally {
    if (recovered) options.recovery!.control.stop(new Error('Original recovered invocation ended.'));
  }
}

async function executeTurn(options: TurnOptions,guard?:ExecutionGuard,recovered?:RecoveredTurn): Promise<TurnResult> {
  const retainProviderResponse = options.onProviderResponseReceived;
  const retainProviderRequest = options.onProviderRequestReserved;
  const originalSessionId = options.sessionId;
  if (retainProviderResponse !== undefined &&
      (typeof retainProviderResponse !== 'function' || !guard || options.retainRuntimeState !== true))
    throw new ExecutionLimitError('invalid', 'Runtime provider checkpoints require the original execution guard, runtime capture and a host callback.');
  if (retainProviderRequest !== undefined &&
      (typeof retainProviderRequest !== 'function' || !guard || options.retainRuntimeState !== true))
    throw new ExecutionLimitError('invalid', 'Runtime provider requests require the original execution guard, runtime capture and a host callback.');
  if (options.retainRuntimeState !== undefined && typeof options.retainRuntimeState !== 'boolean')
    throw new Error('Runtime state capture requires an explicit boolean.');
  if (options.onRuntimeStateCommitted !== undefined &&
      (typeof options.onRuntimeStateCommitted !== 'function' || options.retainRuntimeState !== true))
    throw new Error('Runtime checkpoint acknowledgment requires capture and a host callback.');
  if (options.runtimeStateVersion !== undefined &&
      (options.retainRuntimeState !== true || ![1, 2].includes(options.runtimeStateVersion)))
    throw new Error('Runtime state version requires capture and version 1 or 2.');
  if (options.pauseAtRecoverableCheckpoint !== undefined &&
      (typeof options.pauseAtRecoverableCheckpoint !== 'boolean' || options.pauseAtRecoverableCheckpoint &&
        (!options.control || options.runtimeStateVersion !== 2 || !options.onRuntimeStateCommitted)))
    throw new Error('Recoverable pause requires execution control and acknowledged version 2 runtime state.');
  const { signal, messages } = options;
  options.circuitBreaker?.beginTurn();
  const toolRuntime = bindHostToolRuntime(options.toolRuntime, options.execution);
  if(guard?.requiresHostedTools&&!toolRuntime?.accounted)
    throw new ExecutionLimitError('authority','Task workspace execution requires the original accounted tool host.');
  const started = recovered?.runtimeState.startedAt ?? Date.now();
  const totals: TurnTotals = recovered ? { inputTokens: recovered.runtimeState.totals.inputTokens,
    outputTokens: recovered.runtimeState.totals.outputTokens, cost: recovered.runtimeState.totals.estimatedCostUsd,
    toolCalls: recovered.runtimeState.totals.toolCalls, durationMs: 0 }
    : { inputTokens: 0, outputTokens: 0, cost: 0, toolCalls: 0, durationMs: 0 };
  const runlog = options.runlog ?? RunLog.open(options.sessionId);
  const configuredCaps = getBudgetCaps();
  let caps = options.maxCostPerRun === undefined ? configuredCaps
    : { ...configuredCaps, maxCostPerRun: Math.min(configuredCaps.maxCostPerRun ?? Infinity, options.maxCostPerRun) };
  if (recovered?.runtimeState.maxCostUsd !== null && recovered?.runtimeState.maxCostUsd !== undefined)
    caps = { ...caps, maxCostPerRun: Math.min(caps.maxCostPerRun ?? Infinity, recovered.runtimeState.maxCostUsd) };
  const trackProject = typeof caps.maxCostPerProject === 'number';
  const projectRunId=guard?.manifest.runId??randomUUID();
  const seenWarnings = new Set<string>();
  const activeEffects = new Map<string, TurnRuntimeState['effect']>();
  const repairedIds = new Set<string>();
  let reason: TurnReason | 'error' = 'iteration_limit';
  let iterations = recovered?.progress.iterations ?? 0;
  let budget: BudgetVerdict | undefined;
  type ExecuteOutcome =
    | { readonly kind: 'completed' }
    | { readonly kind: 'waiting_for_user' }
    | { readonly kind: 'permission_cancelled' };
  type TerminalFailure =
    | { readonly kind: 'checkpoint'; readonly error: unknown }
    | { readonly kind: 'provider_checkpoint'; readonly error: ExecutionLimitError }
    | { readonly kind: 'question_commit'; readonly error: unknown }
    | { readonly kind: 'safety'; readonly error: unknown }
    | { readonly kind: 'control'; readonly error: unknown }
    | { readonly kind: 'completion'; readonly error: unknown };
  let terminalFailure: TerminalFailure | null = null;
  let checkpointWaitCancelled = false;
  const isCheckpointFailed = () => terminalFailure?.kind === 'checkpoint';
  const getProviderCheckpointError = (): ExecutionLimitError | undefined =>
    terminalFailure?.kind === 'provider_checkpoint' ? terminalFailure.error : undefined;
  const isNonFatalBoundaryExit = (error: unknown): boolean =>
    isCancellation(error)
    || (error instanceof ExecutionLimitError && (error.code === 'budget' || error.code === 'deadline'))
    || (error instanceof Error && error.name === 'RuntimeBudgetExceeded');
  let completionChecks = recovered?.progress.completionChecks ?? 0;
  let continuations = recovered?.runtimeState.continuations ?? 0;
  let forceDisableThinkingOnce = false;
  let verification: CompletionVerification | undefined;
  const completionLimit = recovered?.progress.completionLimit ?? completionCheckLimit(options.completionCheck, options.maxCompletionChecks);
  const limit = recovered ? recovered.progress.iterationLimit ?? Infinity : resolveIterationLimit(options.maxIterations ?? config.get('maxIterations'));
  if ((options.retainTurnProgress || options.onTurnProgressCommitted || options.retainRuntimeState) && !options.onCheckpoint)
    throw new Error('Turn allowance retention requires a conversation checkpoint writer.');
  const progress: TurnProgress | undefined = recovered ? structuredClone(recovered.progress) : options.retainTurnProgress || options.onTurnProgressCommitted || options.retainRuntimeState ? {
    version: 1, turnId: randomUUID(), iterationLimit: Number.isFinite(limit) ? Math.floor(limit) : null,
    completionLimit, iterations: 0, completionChecks: 0,
  } : undefined;
  const runtimeState: TurnRuntimeState | undefined = recovered ? structuredClone(recovered.runtimeState) : options.retainRuntimeState ? {
    ...(options.runtimeStateVersion === 2 ? { version: 2 as const, execution: { phase: 'ready' as const, activeEffects: [] } } : { version: 1 as const }),
    turnId: progress!.turnId, startedAt: options.runtimeClock?.startedAt ?? started,
    deadline: options.runtimeClock?.deadline ?? null,
    maxCostUsd: caps.maxCostPerRun !== undefined && Number.isFinite(caps.maxCostPerRun) ? caps.maxCostPerRun : null,
    continuations: 0, responseUsageComplete: true,
    totals: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, toolCalls: 0 }, effect: { kind: 'quiescent' },
  } : undefined;
  if (recovered && runtimeState)
    runtimeState.maxCostUsd = caps.maxCostPerRun !== undefined && Number.isFinite(caps.maxCostPerRun) ? caps.maxCostPerRun : null;
  if (runtimeState) validateTurnRuntimeState(runtimeState);
  const effect = (value: TurnRuntimeState['effect']) => {
    if (!runtimeState) return;
    runtimeState.effect = value;
    if (runtimeState.version === 2) {
      if (value.kind === 'quiescent') {
        runtimeState.execution = { phase: 'ready', activeEffects: [] };
      } else if (value.kind === 'provider') {
        runtimeState.execution = { phase: 'provider_pending', activeEffects: [{ kind: 'provider', id: value.id }] };
      } else if (value.kind === 'verification') {
        runtimeState.execution = { phase: 'verification_pending', activeEffects: [{ kind: 'verification', id: value.id }] };
      } else if (value.kind === 'question') {
        runtimeState.execution = { phase: 'question_pending', activeEffects: [{ kind: 'question', id: value.id }] };
      } else {
        const toolEffects = [...activeEffects.values()]
          .filter((item): item is { kind: 'tool'; id: string } => item.kind === 'tool')
          .map(item => ({ kind: 'tool' as const, id: item.id }));
        runtimeState.execution = { phase: 'tools_pending', activeEffects: toolEffects };
      }
    }
  };
  const recordedResponse = () => {
    if (runtimeState?.version === 2) runtimeState.execution = { phase: 'response_recorded', activeEffects: [] };
  };
  if (completionLimit && (!options.onCheckpoint || !options.controlSnapshot))
    throw new Error('Completion verification requires the conversation writer and saved checkpoint proof.');
  if (options.onControlReady !== undefined && (typeof options.onControlReady !== 'function' || !options.control))
    throw new Error('Initial control acknowledgment requires a controller and host callback.');
  if (options.control) {
    options.control.bind(options.sessionId);
    if (!options.onCheckpoint || !options.controlSnapshot) {
      const error = new Error('Execution control requires the conversation writer and its saved checkpoint proof.');
      options.control.stop(error); throw error;
    }
  }
  let safetyBranch: Promise<void> | undefined;
  let softBudgetWarned = false;
  let activeWrapUpNotice: string | undefined;
  const recentToolCalls: Array<{ sig: string; outputSnippet: string }> = [];
  let consecutiveToolFailures = 0;
  let pendingLoopGuardNotice: string | undefined;
  let escalateEffortOnce = false;
  let escalateModelOnce = false;
  let modelEscalationsUsed = 0;
  const MAX_MODEL_ESCALATIONS = 3;
  let autoVerifyUsed = false;
  let councilVerifyUsed = false;
  let midRunPivotUsed = false;
  let loopGuardCount = 0;
  let shellMutated = false;
  const mutatedPathsSinceCheck = new Set<string>();
  const allMutatedPaths = new Set<string>();
  const MUTATING_FILE_TOOLS = new Set(['write_file', 'edit_file']);
  const TRIVIAL_READONLY_SHELL_PATTERN = /^\s*(?:ls|ll|pwd|cat|head|tail|wc|stat|file|which|type|id|whoami|uname|date|echo|printf|true|find|grep|rg|ag|sed\s+-n|awk|git\s+(?:status|diff|log|show|branch))\b/;
  const HOUSEKEEPING_SHELL_PATTERN = /^\s*(?:rm|rmdir|mv|cp|mkdir|chmod|chown|touch|ln)\b/;
  const isNonVerificationShell = (command: string): boolean => {
    const trimmed = command.trim();
    if (!trimmed) return true;
    const segments = trimmed.split(/(?:&&|\|\||;|\n)/).map(s => s.trim()).filter(Boolean);
    if (!segments.length) return true;
    return segments.every(seg => TRIVIAL_READONLY_SHELL_PATTERN.test(seg) || HOUSEKEEPING_SHELL_PATTERN.test(seg));
  };
  const recordToolForLoopGuard = (call: ToolCall, result: ToolResult): void => {
    const failed = Boolean(result.isError) || (call.name === 'shell' && /^Exit code [1-9]\d*/.test(result.result));
    if (MUTATING_FILE_TOOLS.has(call.name) && !failed) {
      const targetPath = typeof call.arguments.path === 'string' ? call.arguments.path : '';
      if (targetPath) {
        allMutatedPaths.add(targetPath);
        mutatedPathsSinceCheck.add(targetPath);
      }
    } else if (call.name === 'shell' && !failed) {
      const cmd = typeof call.arguments.command === 'string' ? call.arguments.command : '';
      if (!isNonVerificationShell(cmd)) {
        shellMutated = true;
        mutatedPathsSinceCheck.clear();
      }
    }
    if (!options.softBudgetWarning) return;
    consecutiveToolFailures = failed ? consecutiveToolFailures + 1 : 0;
    // A successful file edit/write changes workspace state, so re-running the same
    // build/test command afterward is normal iteration rather than a stuck loop.
    if (MUTATING_FILE_TOOLS.has(call.name) && !failed) {
      recentToolCalls.length = 0;
      return;
    }
    const sig = `${call.name}:${JSON.stringify(call.arguments)}`;
    const outputSnippet = (result.result || '').slice(0, 512);
    const priorSameSig = recentToolCalls.filter(entry => entry.sig === sig);
    const sameOutputAsPrior = priorSameSig.some(entry => entry.outputSnippet === outputSnippet);
    recentToolCalls.push({ sig, outputSnippet });
    if (recentToolCalls.length > 6) recentToolCalls.shift();
    const identicalCount = priorSameSig.length + 1;
    const stuckIdentical = identicalCount >= 3 && (failed || sameOutputAsPrior);
    if (stuckIdentical || consecutiveToolFailures >= 3) {
      loopGuardCount++;
      const escalateGuidance = loopGuardCount >= 2
        ? ' This is a repeated stall — stop patching symptoms, inspect the exact root cause (headers, ABI, flags, or spec requirements) directly, or switch to a fundamentally simpler approach.'
        : '';
      pendingLoopGuardNotice = stuckIdentical
        ? `[LOOP GUARD: You ran the exact same ${call.name} call ${identicalCount} times without new progress. Stop repeating it and try a different approach.${escalateGuidance}]`
        : `[LOOP GUARD: ${consecutiveToolFailures} consecutive tool/command failures. Step back, read the exact error output carefully, and switch to a different strategy instead of retrying the same pattern.${escalateGuidance}]`;
      if (options.adaptiveEffort && options.reasoningEffort === undefined) {
        escalateEffortOnce = true;
      }
      if (options.escalateModel && modelEscalationsUsed < MAX_MODEL_ESCALATIONS) {
        escalateModelOnce = true;
      }
      if (consecutiveToolFailures >= 3) consecutiveToolFailures = 0;
    }
  };
  const resolveAdaptiveEffort = (provider: LLMProvider, model: string): ReasoningEffort | undefined => {
    if (provider !== 'anthropic' && provider !== 'google' && !(provider === 'openai' && requiresResponsesAPI(model))) return undefined;
    const discovered = getDiscoveredModels(provider)?.find(m => m.id === model || m.aliases?.includes(model));
    const supported = discovered?.reasoningEfforts;
    if (!supported?.length) return undefined;
    if (supported.includes('high')) return 'high';
    if (supported.includes('medium')) return 'medium';
    return undefined;
  };
  const computeMidRunPivotNotice = (): string | undefined => {
    if (!options.softBudgetWarning || midRunPivotUsed || activeWrapUpNotice) return undefined;
    const clock = options.softClock ?? options.runtimeClock;
    if (!clock || clock.deadline === null) return undefined;
    const totalMs = clock.deadline - clock.startedAt;
    if (totalMs < 120_000) return undefined;
    const remainingMs = clock.deadline - Date.now();
    const elapsedMs = totalMs - remainingMs;
    const wrapThresholdMs = Math.min(180_000, Math.max(20_000, totalMs * 0.15));
    if (elapsedMs < totalMs * 0.5 || remainingMs <= wrapThresholdMs) return undefined;
    midRunPivotUsed = true;
    if (options.adaptiveEffort && options.reasoningEffort === undefined) {
      escalateEffortOnce = true;
    }
    return `[MID-RUN CHECKPOINT: ~50% of time budget used. Pause briefly to verify your approach is converging: if a build, algorithm, or debug path is stalling, pivot to a simpler/faster strategy now and verify incrementally against the task spec.]`;
  };
  const computeSoftBudgetNotice = (): string | undefined => {
    if (!options.softBudgetWarning) return undefined;
    const reasons: string[] = [];
    const clock = options.softClock ?? options.runtimeClock;
    if (clock && clock.deadline !== null) {
      const totalMs = Math.max(1, clock.deadline - clock.startedAt);
      const remainingMs = clock.deadline - Date.now();
      const thresholdMs = Math.min(180_000, Math.max(20_000, totalMs * 0.15));
      if (remainingMs > 2_000 && remainingMs <= thresholdMs) {
        reasons.push('time budget nearly exhausted');
      }
    }
    if (options.maxCostPerRun !== undefined && options.maxCostPerRun > 0 && totals.cost > 0) {
      const remainingUsd = options.maxCostPerRun - totals.cost;
      if (remainingUsd > 0 && remainingUsd <= options.maxCostPerRun * 0.2) {
        reasons.push('cost budget nearly exhausted');
      }
    }
    if (Number.isFinite(limit) && limit >= 4 && (limit - iterations) <= 1) {
      reasons.push('iteration limit nearly reached');
    }
    if (!reasons.length) return undefined;
    return `[BUDGET WRAP-UP: ${reasons.join(', ')}. Stop exploratory searches now, leave your best verified artifact on disk instead of starting a long sweep, run one fast verification check, and output a clear final summary.]`;
  };
  // Parallel tools can finish together: serialize snapshots and copy each boundary now.
  let checkpointTail = Promise.resolve();
  const checkpoint = (status: RecoveryStatus): Promise<void> => {
    if (!options.onCheckpoint || isCheckpointFailed()) return checkpointTail;
    // Message entries in messages.current are append-only immutable objects; a shallow
    // slice avoids O(N^2) structuredClone overhead across multi-tool turns.
    const copy = messages.current.slice();
    const allowance = progress ? structuredClone(progress) : undefined;
    if (runtimeState) {
      runtimeState.continuations = continuations;
      runtimeState.totals = { inputTokens: totals.inputTokens, outputTokens: totals.outputTokens,
        estimatedCostUsd: totals.cost, toolCalls: totals.toolCalls };
    }
    const capturedRuntime = runtimeState ? structuredClone(runtimeState) : undefined;
    if (capturedRuntime?.version === 2) validateTurnRuntimeState(capturedRuntime);
    let writeStarted = false, locallySaved = false;
    const preceding = status === 'cancelled' && signal?.aborted && checkpointWaitCancelled && !isCheckpointFailed()
      ? checkpointTail.catch(error => { if (!isCancellation(error)) throw error; }) : checkpointTail;
    checkpointTail = preceding.then(async () => {
      writeStarted = true;
      if (capturedRuntime) await options.onCheckpoint!(copy, status, allowance, capturedRuntime);
      else await options.onCheckpoint!(copy, status, allowance);
      if (options.control) options.control.observe(options.controlSnapshot!());
      locallySaved = true;
      if (status !== 'cancelled') throwIfCancelled(signal);
      // An aborted final checkpoint stays local; the host's prior acknowledgment remains authoritative.
      if (capturedRuntime && options.onRuntimeStateCommitted && !(status === 'cancelled' && signal?.aborted)) {
        const result: unknown = await cancellable(Promise.resolve(options.onRuntimeStateCommitted(
          Object.freeze(structuredClone(capturedRuntime)), Object.freeze(structuredClone(allowance!)), signal)), signal);
        if (result !== undefined) throw new Error('Invalid runtime checkpoint acknowledgment.');
      }
      if (status !== 'cancelled') throwIfCancelled(signal);
    }).catch(error => {
      if (signal?.aborted && isCancellation(error) &&
          (locallySaved || !writeStarted && checkpointWaitCancelled))
        checkpointWaitCancelled = true;
      else terminalFailure = { kind: 'checkpoint', error };
      throw error;
    });
    return checkpointTail;
  };
  const acknowledgeProgress = async (): Promise<void> => {
    if (!progress || !options.onTurnProgressCommitted) return;
    throwIfCancelled(signal);
    try {
      const result: unknown = await cancellable(Promise.resolve(options.onTurnProgressCommitted(Object.freeze(structuredClone(progress)), signal)), signal);
      if (result !== undefined) throw new Error('Invalid allowance acknowledgment.');
    } catch (error) {
      throwIfCancelled(signal);
      terminalFailure ??= { kind: 'control', error };
      throw new Error('Turn allowance checkpoint was not acknowledged.');
    }
  };
  let currentRequest: RuntimeRequest = { provider: options.provider, model: options.model || DEFAULT_MODELS[options.provider], messages: messages.current, tools: [] };
  const origin = { provider: options.provider, model: options.model };
  let paidFallback: { policy: ChatGPTFallbackPolicy; clientId: string } | undefined;
  const activateFallback = async (): Promise<void> => {
    throwIfCancelled(signal);
    if (config.get('routing')?.dataPolicy === 'private' && !withAPIKeyAccess(() => isDeclaredPrivate('openai'))) {
      const reason = 'outside-private-policy: the OpenAI API-key target is not declared in routing.privateTargets; paid fallback refused.';
      runlog.policyEvent({tool:'provider',source:'chatgpt-fallback',decision:'deny',reason,durationMs:0});
      throw new ExecutionLimitError('authority',reason);
    }
    const policy = fallbackPolicy(), account = new ChatGPTStore().active();
    if (!policy || !chatGPTSelected() || !account?.accessToken || !config.getApiKey('openai'))
      throw new ChatGPTAuthError('ChatGPT quota reached; paid fallback requires an enabled policy, the same signed-in account and an OpenAI API key.');
    if (guard || options.smart) throw new ExecutionLimitError('authority','Reviewed execution cannot change billing targets automatically. Review an API-key run explicitly.');
    const converted = publicFallbackHistory(messages.current, account.clientId, policy.model);
    paidFallback = { policy, clientId: account.clientId };
    messages.current = converted;
    currentRequest = { ...currentRequest, provider: 'openai', model: policy.model, messages: converted, route: undefined };
    await checkpoint('active');
    const notice = `ChatGPT fallback: this session uses paid OpenAI API-key access (${policy.model}); shared project cap $${policy.maxProjectCostUsd}.`;
    runlog.policyEvent({tool:'provider',source:'chatgpt-fallback',decision:'allow',reason:notice,durationMs:0});
    await hostCallback('onWarning', () => options.onWarning?.(notice));
  };
  const access = <T>(action: () => T): T => paidFallback ? withAPIKeyAccess(action) : action();
  const resolveRoute = async (input: RuntimeRequest, initial = false, extra: ChatOptions = {}, stream = true, allowTargetSwitch = false): Promise<RuntimeRequest> => {
    throwIfCancelled(signal);
    const decision = await access(() => selectRoute({ provider: paidFallback ? 'openai' : initial ? options.provider : input.provider, model: paidFallback ? paidFallback.policy.model : initial ? options.model : input.model,
      ...(initial || paidFallback || allowTargetSwitch ? {} : { origin }), messages: input.messages, preferences: options.routing, smart:options.smart, signal, project:options.cwd,
      requirements: { reasoningEffort: options.reasoningEffort, tools: input.tools.length > 0, streaming: stream && !!options.onToken,
        vision: input.messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image')),
        json: extra.format !== undefined,
        inputTokens: Math.ceil(JSON.stringify(input.messages).length / 3), outputTokens: 250 },
    }));
    if (recovered && decision.selected && (decision.selected.provider !== recovered.request.provider || decision.selected.model !== recovered.request.model))
      throw new ExecutionLimitError('authority', 'Original recovery route cannot change provider or model.');
    if (options.preferenceSources) decision.preferenceSources = options.preferenceSources;
    runlog.routingDecision(decision);
    if (options.onRoute) await cancellable(hostCallback('onRoute', () => options.onRoute!(recovered ? structuredClone(decision) : decision)),signal);
    else await hostCallback('onWarning', () => options.onWarning?.(formatRoutingDecision(decision)));
    if (decision.status === 'cancelled') throw cancellationError();
    if (!decision.selected) {
      if (!paidFallback && (input.provider === 'openai' || initial && options.provider === 'openai') && chatGPTSelected() && quotaCircuit() && fallbackPolicy()) {
        await activateFallback();
        return resolveRoute({ ...input, provider: 'openai', model: paidFallback!.policy.model, messages: publicFallbackHistory(input.messages, paidFallback!.clientId, paidFallback!.policy.model), route: undefined }, initial, extra, stream);
      }
      throw new RoutingUnavailableError(decision);
    }
    if (recovered && (decision.selected.provider !== recovered.request.provider || decision.selected.model !== recovered.request.model ||
        providerTarget(decision.selected.provider).key !== recovered.request.target))
      throw new ExecutionLimitError('authority', 'Original recovery dispatch target changed.');
    return { ...input, provider: decision.selected.provider, model: decision.selected.model, route: decision.selected,
      messages: adaptRoutingPrompt(input.messages, decision.selected.provider) };
  };
  const checkBudget = () => {
    if (recovered && providerTarget(recovered.request.provider).key !== recovered.request.target)
      throw new ExecutionLimitError('authority', 'Original recovery provider target changed.');
    if (terminalFailure?.kind === 'provider_checkpoint') throw terminalFailure.error;
    guard?.assertActive(signal);
    if (!hasBudgetCaps(caps)) return;
    const verdict = evaluateBudget(caps, { runCostUsd: totals.cost, runTokens: totals.inputTokens + totals.outputTokens, projectCostUsd: trackProject ? loadProjectSpend(options.cwd).spentUsd : 0 });
    if (verdict.exceeded) {
      budget = verdict;
      const error = new Error(formatBudgetHalt(verdict));
      error.name = 'RuntimeBudgetExceeded';
      throw error;
    }
  };
  const controlBoundary: ControlBoundary = {
    sessionId: options.sessionId, signal,
    checkpoint: async () => { await checkpoint('active'); return options.controlSnapshot!(); },
    canPause: options.pauseAtRecoverableCheckpoint ? () =>
      runtimeState?.version === 2 && runtimeState.effect.kind === 'quiescent' &&
      runtimeState.execution.activeEffects.length === 0 &&
      (runtimeState.execution.phase === 'ready' || runtimeState.execution.phase === 'context_recorded') : undefined,
    validate: async () => { throwIfCancelled(signal); await guard?.refreshAuthority(signal); checkBudget(); },
    steer: text => { messages.current.push({ role: 'user', content: text }); runlog.userPrompt(text); },
    committed: options.onControlCommitted,
  };
  const boundary = async (allowSteering: boolean): Promise<boolean> => {
    if (!options.control) return false;
    const before = messages.current.length;
    try { await options.control.boundary(controlBoundary, allowSteering); }
    catch (error) { if (!isNonFatalBoundaryExit(error)) terminalFailure ??= { kind: 'control', error }; throw error; }
    throwIfCancelled(signal); checkBudget();
    return messages.current.length > before;
  };
  const parked = async <T>(operation: Promise<T>): Promise<T> => {
    if (!options.control) return cancellable(operation, signal);
    try { return await options.control.parked(operation, controlBoundary); }
    catch (error) { if (!isNonFatalBoundaryExit(error)) terminalFailure ??= { kind: 'control', error }; throw error; }
  };
  const providerOperation = (purpose: ProviderRequestPurpose, parentOperationId: string | null = null): ProviderOperation =>
    Object.freeze({ id: randomUUID(), purpose, parentOperationId });
  const requestCore = async (input: RuntimeRequest, extra: ChatOptions, stream: boolean, operation: ProviderOperation, allowTargetSwitch = false): Promise<LLMResponse> => {
    toolRuntime?.assertAvailable();
    if (terminalFailure?.kind === 'provider_checkpoint') throw terminalFailure.error;
    if (runtimeState) { effect({ kind: 'provider', id: operation.id }); await checkpoint('active'); }
    throwIfCancelled(signal);
    await guard?.refreshAuthority(signal);
    checkBudget();
    if(guard)input={...input,tools:toolRuntime?.accounted?guard.hostedTools(input.tools):guard.tools(input.tools)};
    const alreadyPaid = !!paidFallback;
    input = await resolveRoute(input, false, extra, stream, allowTargetSwitch);
    if (paidFallback && !alreadyPaid) return withAPIKeyAccess(() => requestCore(input, extra, stream, operation));
    throwIfCancelled(signal);
    if(guard)input={...input,tools:toolRuntime?.accounted?guard.hostedTools(input.tools):guard.tools(input.tools)};
    if (retainProviderResponse || retainProviderRequest) input = { ...input, messages: structuredClone(input.messages), tools: structuredClone(input.tools) };
    const policy = paidFallback ? fallbackPolicy() : undefined;
    const requestTracksProject = trackProject || !!paidFallback;
    const outputLimit=input.route?reviewedOutputLimit(input.route,options.cwd):null;
    const outputMaximum=guard?Math.min(guard.maxOutputTokens,outputLimit??guard.maxOutputTokens)
      :policy?Math.min(policy.maxOutputTokens,outputLimit??policy.maxOutputTokens):trackProject?outputLimit??0:undefined;
    const maxOutputTokens=guard||requestTracksProject?withReviewedModelLimits(input.route,options.cwd,
      ()=>calculateMaxTokens(input.provider,input.model,input.messages,input.tools,outputMaximum,stream&&!!options.onToken)):undefined;
    const assertPaidAdmission = () => {
      if (!paidFallback) return;
      const current = fallbackPolicy(), account = new ChatGPTStore().active();
      if (!policy || !current || current.model !== paidFallback.policy.model || !account?.accessToken || account.clientId !== paidFallback.clientId || !config.getApiKey('openai') || current.maxProjectCostUsd < policy.maxProjectCostUsd || current.maxOutputTokens < maxOutputTokens!)
        throw new ExecutionLimitError('authority','API-key fallback was disabled or its account/model/limits changed. Retry with the current policy or start a new session.');
    };
    assertPaidAdmission();
    const requestController=!guard&&requestTracksProject?new AbortController():undefined;
    const abortRequest=()=>requestController?.abort(signal?.reason);
    const requestSignal=requestController?.signal??signal;
    let attemptBudget:ProviderAttemptBudget|undefined;
    try {
      attemptBudget=guard?.budget(input.route,input.messages,input.tools,stream&&!!options.onToken,signal,event=>runlog.policyEvent({tool:'provider',source:'execution-budget',decision:event.stage==='exceeded'?'deny':'allow',reason:JSON.stringify(event),durationMs:0}),maxOutputTokens)
        ??(requestTracksProject?projectAttemptBudget(options.cwd,projectRunId,input.route,input.messages,input.tools,stream&&!!options.onToken,maxOutputTokens!,requestSignal,(requestId,stage,quoteEvidence)=>runlog.policyEvent({tool:'provider',source:'project-budget',decision:stage==='exceeded'?'deny':'allow',reason:JSON.stringify({requestId,stage,quoteEvidence}),durationMs:0}),options.measuredInputReservation??false,policy?.maxProjectCostUsd):undefined);
    } catch (error) {
      runlog.policyEvent({tool:'provider',source:'execution-budget',decision:'deny',reason:error instanceof Error?error.message:'Budget admission failed',durationMs:0});
      throw error;
    }
    if (paidFallback && attemptBudget) {
      const nativeBudget = attemptBudget;
      attemptBudget = { ...nativeBudget, reserve: async actual => {
        assertPaidAdmission();
        const ticket = await nativeBudget.reserve(actual);
        assertPaidAdmission();
        return ticket;
      } };
    }
    const responseContext = retainProviderResponse || retainProviderRequest ? Object.freeze({
      version: 1 as const, sessionId: originalSessionId, turnId: progress!.turnId, ...guard!.identity,
      operationId: operation.id, parentOperationId: operation.parentOperationId, purpose: operation.purpose, iteration: iterations,
      runtimeRequestSha256: digest(canonicalJson({ provider: input.provider, model: input.model, messages: input.messages, tools: input.tools,
        format: extra.format ?? null, maxOutputTokens: maxOutputTokens ?? null, reasoningEffort: options.reasoningEffort ?? null, streaming: stream && !!options.onToken })),
    }) : undefined;
    signal?.addEventListener('abort',abortRequest,{once:true});if(signal?.aborted)abortRequest();
    const requestTimer=requestController?setTimeout(()=>requestController.abort(),60000):undefined;
    let response:LLMResponse;
    try {response = await withReviewedModelLimits(input.route, options.cwd, () => chat(input.provider, input.messages, input.tools, input.model, stream ? options.onToken : undefined, options.onRetry, { ...extra, signal:requestSignal,
      ...(attemptBudget?{maxOutputTokens,attemptBudget}:{}),
      ...(responseContext && retainProviderResponse ? { onResponseReceived: async (checkpoint: import('../providers/types.js').ProviderResponseCheckpoint) => {
        try {
          const acknowledgment: unknown = await retainProviderResponse!(Object.freeze({ ...responseContext, checkpoint }));
          if (acknowledgment !== undefined) throw new Error('Invalid runtime provider acknowledgment');
        } catch {
          const failure = terminalFailure?.kind === 'provider_checkpoint'
            ? terminalFailure.error
            : new ExecutionLimitError('unavailable', 'Runtime provider response checkpoint was not acknowledged; no further execution is authorized.');
          terminalFailure ??= { kind: 'provider_checkpoint', error: failure };
          throw failure;
        }
      } } : {}),
      ...(responseContext && retainProviderRequest ? { onRequestReserved: async (checkpoint: import('../providers/types.js').ProviderRequestCheckpoint) => {
        try {
          const acknowledgment: unknown = await retainProviderRequest(Object.freeze({ ...responseContext, checkpoint }));
          if (acknowledgment !== undefined) throw new Error('Invalid runtime provider request acknowledgment');
        } catch {
          const failure = terminalFailure?.kind === 'provider_checkpoint'
            ? terminalFailure.error
            : new ExecutionLimitError('unavailable', 'Runtime provider request checkpoint was not acknowledged; no further execution is authorized.');
          terminalFailure ??= { kind: 'provider_checkpoint', error: failure };
          throw failure;
        }
      } } : {}),
      reasoningEffort: extra.reasoningEffort ?? options.reasoningEffort,
      promptCacheKey: options.sessionId,
      ...(paidFallback ? { maxProviderRetries: 0 } : options.maxProviderRetries !== undefined ? { maxProviderRetries: options.maxProviderRetries } : {}),
      selectionMode: origin.provider === 'auto' ? 'auto' : 'explicit',
      onThinking: stream ? options.onThinking : undefined,
      onStreamReset: stream ? options.onStreamReset : undefined,
      onStreamEvent: event => { runlog.streamAttempt(event, { iteration: iterations, provider: input.provider, model: input.model }); return options.onStreamEvent?.(event); },
      onHealthWarning: (message, denied = false) => {
        runlog.policyEvent({ tool: 'provider', source: 'provider-health', decision: denied ? 'deny' : 'allow', reason: message, durationMs: 0 });
        // Health presentation is explicitly best-effort, and cannot grant execution.
        void hostCallback('onWarning', () => options.onWarning?.(message)).catch(() => {});
      },
    }));}catch(error){runlog.policyEvent({tool:'provider',source:'provider-call',decision:'deny',reason:error instanceof Error?error.message:'Provider call failed',durationMs:0});throw error;}finally{if(requestTimer)clearTimeout(requestTimer);signal?.removeEventListener('abort',abortRequest);}
    if (paidFallback) response = { ...response, providerMetadata: { ...response.providerMetadata, openai: { chatgptFallback: { clientId: paidFallback.clientId, model: paidFallback.policy.model } } } };
    const admittedPrices = attemptBudget?.billingRates;
    const prices = admittedPrices ?? input.route?.price;
    const costSource = response.billing === 'subscription' ? 'subscription' : admittedPrices ? 'admission' : paidFallback ? 'fallback' : prices?.input !== undefined && prices.output !== undefined ? 'discovery' : 'fallback';
    const cacheRead = response.usage?.cacheReadInputTokens ?? 0;
    const cacheCreation = response.usage?.cacheCreationInputTokens ?? 0;
    const cacheIncludedInInput = input.provider !== 'bedrock';
    const effectiveDiscoveryInput = response.usage
      ? (cacheIncludedInInput
          ? Math.max(0, response.usage.inputTokens - cacheRead - cacheCreation)
          : Math.max(0, response.usage.inputTokens))
        + cacheRead * 0.1 + cacheCreation * 1.25
      : 0;
    const cost = response.billing === 'subscription' ? 0 : response.usage ? admittedPrices
      ? requestCostNanos(response.usage.inputTokens, response.usage.outputTokens, admittedPrices.input, admittedPrices.output) / 1e9
      : prices?.input !== undefined && prices.output !== undefined
      ? effectiveDiscoveryInput / 1000000 * prices!.input! + response.usage.outputTokens / 1000000 * prices!.output!
      : calculateCost(input.model, response.usage.inputTokens, response.usage.outputTokens, {
          cacheReadInputTokens: cacheRead,
          cacheCreationInputTokens: cacheCreation,
          cacheIncludedInInput,
        }) : 0;
    totals.inputTokens += response.usage?.inputTokens ?? 0;
    totals.outputTokens += response.usage?.outputTokens ?? 0;
    totals.cost += cost;
    if (runtimeState && !response.usage) runtimeState.responseUsageComplete = false;
    throwIfCancelled(signal);
    // Project accounting is committed by the attempt receipt, including retries and unknown outcomes.
    runlog.assistantMessage({ content: response.content, tokens: { input: response.usage?.inputTokens ?? 0, output: response.usage?.outputTokens ?? 0 }, usageReported: !!response.usage, cost, costSource });
    await hostCallback('onUsage', () => options.onUsage?.(response, input, cost));
    for (const warning of response.warnings ?? []) if (!seenWarnings.has(warning)) { seenWarnings.add(warning); await hostCallback('onWarning', () => options.onWarning?.(warning)); }
    return response;
  };
  const request = async (input: RuntimeRequest, extra: ChatOptions = {}, stream = true, operation = providerOperation('primary'), allowTargetSwitch = false): Promise<LLMResponse> => {
    const paidInput = () => paidFallback ? { ...input, provider: 'openai' as const, model: paidFallback.policy.model,
      messages: publicFallbackHistory(input.messages, paidFallback.clientId, paidFallback.policy.model), route: undefined } : input;
    try { return await access(() => requestCore(paidInput(), extra, stream, operation, allowTargetSwitch)); }
    catch (error) {
      throwIfCancelled(signal);
      if (paidFallback && error instanceof Error && (('status' in error && error.status === 429) || ('code' in error && ['insufficient_quota','rate_limit_exceeded'].includes(String(error.code)))))
        throw new StreamProtocolError('API-key fallback quota or rate limit reached. Paid inference stopped; check the API account before retrying.');
      if (paidFallback || !(error instanceof ChatGPTQuotaError) || error.partial || input.provider !== 'openai' || !fallbackPolicy()) throw error;
      await activateFallback();
      return request(paidInput(), extra, stream, operation);
    }
  };
  const report = async (call: ToolCall, result: ToolResult, durationMs: number, answeredQuestion = false) => {
    let output: CapturedToolOutput | undefined;
    if (options.captureToolOutput) {
      try {
        const content = call.name === 'think' && !result.isError && typeof call.arguments.thought === 'string' ? call.arguments.thought
          : result.displayResult && result.displayResult !== result.result ? `${result.result}\n\n--- Tool preview ---\n${result.displayResult}` : result.result;
        output = { record: makeToolOutput(call.id, call.name, content, !!result.isError), saved: false };
        const dir = getSessionDirById(options.sessionId);
        if (!dir) throw new Error('Session storage is unavailable.');
        saveToolOutput(dir, output.record); output.saved = true;
      } catch { await hostCallback('onWarning', () => options.onWarning?.('Tool output could not be saved. The tool has already finished and will not be repeated; use /tools to inspect any retained output.')); }
    }
    runlog.toolResult({ id: call.id, result: result.result, isError: !!result.isError, durationMs, ...(output ? { output: { id: output.record.id, hash: output.record.hash, truncated: output.record.truncated, saved: output.saved } } : {}) });
    const toolMessageContent = !result.isError && !answeredQuestion && result.content
      ? result.content
      : contextResult(call, result, getModelContextLimit(currentRequest.provider, currentRequest.model), answeredQuestion);
    messages.current.push({ role: 'tool', toolCallId: call.id, content: toolMessageContent });
    await checkpoint('active');
    throwIfCancelled(signal);
    if (answeredQuestion && options.onQuestionCommitted) {
      try {
        // Its saved revision must stay stable until the host acknowledges it.
        // Pause remains requested until this already-started receipt settles.
        await cancellable(options.onQuestionCommitted(structuredClone(call), structuredClone(result), signal), signal);
      } catch (error) { if (!isCancellation(error)) terminalFailure ??= { kind: 'question_commit', error }; throw error; }
      throwIfCancelled(signal); checkBudget();
    }
    await options.onToolResult?.(structuredClone(call), result, iterations, output);
    recordToolForLoopGuard(call, result);
  };
  const settleToolEffect = async (call: ToolCall): Promise<void> => {
    if (runtimeState) {
      activeEffects.delete(call.id);
      let index = messages.current.length - 1;
      while (index >= 0 && messages.current[index]!.role !== 'assistant') index--;
      const assistant = messages.current[index];
      const recorded = new Set(messages.current.slice(index + 1).filter(message => message.role === 'tool').map(message => message.toolCallId));
      const pending = assistant?.toolCalls?.find(tool => !recorded.has(tool.id));
      effect(activeEffects.values().next().value ?? (pending ? { kind: 'tool', id: pending.id } : { kind: 'quiescent' }));
      await checkpoint('active');
    }
  };
  const execute = async (pendingCall: ToolCall): Promise<ExecuteOutcome> => {
    const call = structuredClone(pendingCall), outputCall = structuredClone(call);
    throwIfCancelled(signal);
    checkBudget();
    runlog.toolCall({ id: call.id, name: call.name, args: call.arguments });
    totals.toolCalls++;
    if (runtimeState?.version === 2) {
      const pending: TurnRuntimeState['effect'] = { kind: call.name === 'ask_question' ? 'question' : 'tool', id: call.id };
      activeEffects.set(call.id, pending); effect(pending); await checkpoint('active');
    }
    await options.onToolStart?.(structuredClone(call), iterations);
    let validateAdmission: (() => PermissionDecision | undefined) | undefined;
    const authorize = async (): Promise<PermissionDecision> => {
      validateAdmission = undefined;
      const decision = await resolvePermission(call, {
        get cwd() { return options.cwd; }, get mode() { return options.mode; },
        get confirmation() { return guard && (options.confirmation === 'none' || options.confirmation === 'critical') ? 'mutating' : options.confirmation; },
        signal, get sessionId() { return options.sessionId; }, get approvals() { return options.approvals; },
        authority: (call, cwd) => {
          const denied = toolRuntime ? toolRuntime.denial(call) ?? (toolRuntime.accounted ? guard!.checkHosted(call, cwd) : guard?.check(call, cwd)) : guard?.check(call, cwd);
          if (denied) return denied;
          return options.validateToolAdmission && options.validateToolAdmission(structuredClone(call)) !== true
            ? 'Original client tool checkpoint changed; refresh before execution.' : undefined;
        },
        approve: options.approve ? pending => options.approve!(structuredClone(call), structuredClone(pending), signal) : undefined,
        audit: event => runlog.policyEvent(event), onAdmission: validate => { validateAdmission = validate; } });
      await options.onPermission?.(structuredClone(call), structuredClone(decision));
      return decision;
    };
    const decision = await authorize();
    throwIfCancelled(signal);
    if (decision.decision === 'cancelled') {
      if (runtimeState?.version === 2) await settleToolEffect(call);
      return { kind: 'permission_cancelled' };
    }
    if (decision.decision !== 'allow') {
      await report(call, { toolCallId: call.id, result: decision.reason, isError: true }, decision.durationMs);
      if (runtimeState?.version === 2) await settleToolEffect(call);
      return { kind: 'completed' };
    }
    await checkpointTail;
    throwIfCancelled(signal);
    if (options.onSafetyBranch && ['medium', 'high', 'critical'].includes(assessToolRisk(call).level)) {
      safetyBranch ??= Promise.resolve().then(() => { throwIfCancelled(signal); return options.onSafetyBranch!(structuredClone(call)); }).catch(error => { if (!isCancellation(error)) terminalFailure ??= { kind: 'safety', error }; throw error; });
      await safetyBranch;
    }
    // A parallel result may have failed to persist while this tool awaited permission.
    await checkpointTail;
    throwIfCancelled(signal);
    await options.beforeTool?.(structuredClone(call), iterations);
    throwIfCancelled(signal);
    checkBudget();
    const toolStarted = Date.now();
    if (runtimeState?.version === 1) {
      const pending: TurnRuntimeState['effect'] = { kind: call.name === 'ask_question' ? 'question' : 'tool', id: call.id };
      activeEffects.set(call.id, pending); effect(pending); await checkpoint('active');
    }
    const runTool = async (): Promise<ToolResult> => {
      await checkpointTail;
      if (terminalFailure?.kind === 'safety') await safetyBranch;
      await guard?.refreshAuthority(signal);
      throwIfCancelled(signal);
      const invalid = validateAdmission?.();
      if (invalid || !validateAdmission) return { toolCallId: call.id,
        result: invalid?.reason ?? 'Execution admission is missing; tool refused.', isError: true };
      try {
        if (toolRuntime) return await toolRuntime.execute(call, {
          signal, timeoutMs: Math.min(120000, guard ? Math.max(1, guard.deadline - Date.now()) : 120000),
          onOutput: chunk => options.onToolOutput?.(outputCall, chunk),
        });
        const softCapMs = options.softClock?.deadline != null && !guard && call.name === 'shell'
          ? Math.max(15_000, Math.floor(options.softClock.deadline - Date.now() - 15_000))
          : undefined;
        const effectiveCall = softCapMs !== undefined && typeof call.arguments?.timeout_ms === 'number' && call.arguments.timeout_ms > softCapMs
          ? { ...call, arguments: { ...call.arguments, timeout_ms: softCapMs } }
          : call;
        const defaultTimeoutMs = Math.min(
          120000,
          guard ? Math.max(1, guard.deadline - Date.now()) : 120000,
          softCapMs ?? 120000,
        );
        return await executeTool(effectiveCall, options.cwd, defaultTimeoutMs, chunk => options.onToolOutput?.(outputCall, chunk), {
      ...options.toolOptions, ...(guard?{authority:guard.check,brain:{...guard.brainContext(),runlog,mode:options.mode},fs:agentFiles(guard,options.execution!.agentId,call,signal)}:{}), signal, appendAnchorHash: isLocalBackend(currentRequest.provider), auditPermission: event => runlog.policyEvent(event),
    }); } catch (error) {
        throwIfCancelled(signal);
        if (isCancellation(error) || error instanceof HostToolRuntimeError) throw error;
        return { toolCallId: call.id, result: `Error: ${error instanceof Error ? error.message : String(error)}`, isError: true };
      }
    };
    let result = await runTool();
    throwIfCancelled(signal);
    for (let attempt = 1; !toolRuntime && result.isError && attempt <= (options.maxRetries ?? 0) && shouldRetryTool(call.name, result.result); attempt++) {
      await cancellableDelay(Math.min(250 * 2 ** (attempt - 1), 4000), signal);
      options.onToolRetry?.(structuredClone(call), attempt, result);
      const retryDecision = await authorize();
      throwIfCancelled(signal);
      if (retryDecision.decision !== 'allow') {
        await report(call, { toolCallId: call.id, result: retryDecision.reason, isError: true }, Date.now() - toolStarted);
        if (runtimeState?.version === 2) await settleToolEffect(call);
        return retryDecision.decision === 'cancelled' ? { kind: 'permission_cancelled' } : { kind: 'completed' };
      }
      result = await runTool();
      throwIfCancelled(signal);
    }
    let answeredQuestion = false;
    if (!result.isError && call.name === 'ask_question' && options.answerQuestion) {
      const answer = await parked(options.answerQuestion(structuredClone(call), signal));
      throwIfCancelled(signal);checkBudget();
      if (typeof answer !== 'string' || !answer.trim() || answer.length > 8192) throw new Error('Question answer must be nonempty text of at most 8192 characters.');
      result = {toolCallId:call.id,result:answer};answeredQuestion = true;
    }
    await report(call, result, Date.now() - toolStarted, answeredQuestion);
    if (!signal?.aborted) {
      const post = executeHooks('post-tool', { tool: call.name, toolArgs: call.arguments, toolResult: result.result }, { signal, bounded: !!guard }).catch(async error => {
        throwIfCancelled(signal); await hostCallback('onWarning', () => options.onWarning?.(`Post-tool hook failed: ${String(error)}`));
      });
      if (guard || options.control || runtimeState) await post; else void post.catch(() => {});
    }
    const waiting = !result.isError && !answeredQuestion && ['ask_question', 'create_plan'].includes(call.name);
    if (!waiting) await settleToolEffect(call);
    return waiting ? { kind: 'waiting_for_user' } : { kind: 'completed' };
  };

  runlog.runStart({ mode: options.client ?? 'library', session: options.sessionId, cwd: options.cwd, provider: options.provider, model: currentRequest.model, config: config.getConfig() as unknown as Record<string, unknown> });
  if (!recovered) runlog.userPrompt(options.prompt);
  const availableTools = () => {
    const tools = toolRuntime ? toolRuntime.tools() : (options.tools ?? getTools)();
    return guard ? toolRuntime?.accounted ? guard.hostedTools(tools) : guard.tools(tools) : tools;
  };
  try {
    throwIfCancelled(signal);
    if (options.onQuestionCommitted && !options.onCheckpoint) {
      throw new Error('Question delivery acknowledgement requires a conversation checkpoint writer.');
    }
    await checkpoint('active');
    throwIfCancelled(signal);
    if (options.onControlReady) {
      try {
        const saved = options.controlSnapshot!();
        if (!saved || typeof saved.revision !== 'string' || !saved.revision ||
            typeof saved.checksum !== 'string' || !/^[a-f0-9]{64}$/.test(saved.checksum))
          throw new Error('Initial control checkpoint is unavailable.');
        const proof = Object.freeze({ sessionId: options.sessionId, revision: saved.revision, checksum: saved.checksum });
        const acknowledgment: unknown = await cancellable(Promise.resolve(options.onControlReady(proof, signal)), signal);
        if (acknowledgment !== undefined) throw new Error('Invalid control acknowledgment.');
        throwIfCancelled(signal);
        const current = options.controlSnapshot!();
        if (current.revision !== proof.revision || current.checksum !== proof.checksum)
          throw new Error('Initial control checkpoint changed.');
      } catch {
        throwIfCancelled(signal);
        throw new Error('Initial control checkpoint was not acknowledged.');
      }
      await guard?.refreshAuthority(signal);
    }
    await boundary(true);
    checkBudget();
    if ((options.provider === 'openai' || options.provider === 'auto') && chatGPTSelected() && (fallbackHistory(messages.current) || (options.provider === 'openai' && quotaCircuit() && fallbackPolicy()))) await activateFallback();
    currentRequest = await resolveRoute({ ...currentRequest, tools: availableTools() }, true);
    messages.current = currentRequest.messages;
    for (iterations = recovered?.nextIteration ?? 1; iterations <= limit; iterations++) {
      try {
        await boundary(true);
        throwIfCancelled(signal);
        checkBudget();
        const continuingIteration = !!recovered && iterations === recovered.nextIteration && iterations === recovered.progress.iterations;
        if (progress && !continuingIteration) { progress.iterations = iterations; await checkpoint('active'); await acknowledgeProgress(); }
        currentRequest = { ...currentRequest, messages: messages.current, tools: availableTools() };
        const discoveredAt = Date.parse(currentRequest.route?.discoveredAt ?? '');
        if (currentRequest.route?.evidence === 'live' && (!Number.isFinite(discoveredAt) ||
            discoveredAt > Date.now() + 1000 || Date.now() - discoveredAt > 180000))
          currentRequest = await resolveRoute(currentRequest);
        const compressed = options.disableCompression || continuingIteration && recovered?.runtimeState.execution.phase === 'context_recorded' ? {
          compressed:false, method:'none' as const, messages:messages.current,
          originalTokens:0, compressedTokens:0, summarizedCount:0,
        } : await access(() => withReviewedModelLimits(currentRequest.route, options.cwd, () => autoCompress(messages.current, getModelContextLimit(currentRequest.provider, currentRequest.model), currentRequest.provider, currentRequest.model, signal,
          async (summaryMessages, summaryModel) => {
            const response = await request({ ...currentRequest, model: summaryModel || currentRequest.model, messages: summaryMessages, tools: [] }, {}, false, providerOperation('compression'));
            checkBudget();
            return response;
          }, currentRequest.tools)));
        const providerError = getProviderCheckpointError();
        if (providerError) throw providerError;
        if (compressed.compressed) {
          messages.current = compressed.messages;
          currentRequest.messages = messages.current;
          if (runtimeState?.version === 2) {
            effect({ kind: 'quiescent' });
            runtimeState.execution = { phase: 'context_recorded', activeEffects: [] };
            await checkpoint('active');
          }
          await hostCallback('onCompression', () => options.onCompression?.(compressed));
        }
        await boundary(true);
        if (options.prepare) currentRequest = await options.prepare(currentRequest, iterations);
        await boundary(false);
        throwIfCancelled(signal);
        const primaryOperation = providerOperation('primary');
        const primaryExtra: ChatOptions = {};
        let turnEscalatedTarget: { provider: LLMProvider; model: string } | undefined;
        if (forceDisableThinkingOnce) {
          primaryExtra.disableThinking = true;
          forceDisableThinkingOnce = false;
          escalateEffortOnce = false;
          escalateModelOnce = false;
        } else if (escalateModelOnce && options.escalateModel && modelEscalationsUsed < MAX_MODEL_ESCALATIONS && !guard && !retainProviderResponse && !retainProviderRequest && !options.retainRuntimeState) {
          escalateModelOnce = false;
          escalateEffortOnce = false;
          modelEscalationsUsed++;
          turnEscalatedTarget = options.escalateModel;
          await hostCallback('onWarning', () => options.onWarning?.(`[MODEL ESCALATION] Escalating recovery turn to ${turnEscalatedTarget!.provider}/${turnEscalatedTarget!.model} (${modelEscalationsUsed}/${MAX_MODEL_ESCALATIONS}).`));
        } else if (escalateEffortOnce && !guard && !retainProviderResponse && !retainProviderRequest) {
          escalateEffortOnce = false;
          const escalated = resolveAdaptiveEffort(currentRequest.provider, currentRequest.model);
          if (escalated) {
            primaryExtra.reasoningEffort = escalated;
            await hostCallback('onWarning', () => options.onWarning?.(`[ADAPTIVE EFFORT] Escalating reasoning effort to ${escalated} for recovery turn.`));
          }
        }
        const freshWrapUp = computeSoftBudgetNotice();
        if (freshWrapUp) {
          activeWrapUpNotice = freshWrapUp;
          if (!softBudgetWarned) {
            softBudgetWarned = true;
            await hostCallback('onWarning', () => options.onWarning?.(freshWrapUp));
          }
        }
        const midRunPivot = computeMidRunPivotNotice();
        // Append dynamic notices as trailing user messages rather than system messages so
        // providers (Google systemInstruction, Anthropic system[]) never hoist them to position 0
        // and invalidate the cached prompt prefix.
        const ephemeralNotices: Message[] = [];
        if (activeWrapUpNotice) ephemeralNotices.push({ role: 'user', content: activeWrapUpNotice });
        else if (midRunPivot) {
          await hostCallback('onWarning', () => options.onWarning?.(midRunPivot));
          ephemeralNotices.push({ role: 'user', content: midRunPivot });
        }
        if (pendingLoopGuardNotice) {
          const loopMsg = pendingLoopGuardNotice;
          pendingLoopGuardNotice = undefined;
          await hostCallback('onWarning', () => options.onWarning?.(loopMsg));
          ephemeralNotices.push({ role: 'user', content: loopMsg });
        }
        const normalizeMessagesForCrossProvider = (msgs: Message[]): Message[] =>
          msgs.map(m => {
            if (!m.providerMetadata) return m;
            const { calliopeRouting } = m.providerMetadata as Record<string, unknown>;
            if (calliopeRouting !== undefined) {
              return { ...m, providerMetadata: { calliopeRouting } };
            }
            const copy = { ...m };
            delete copy.providerMetadata;
            return copy;
          });
        const activeContextLimit = getModelContextLimit(currentRequest.provider, currentRequest.model);
        const estimatedMessageChars = currentRequest.messages.reduce((sum, m) =>
          sum + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content).length), 0);
        const underContextPressure = estimatedMessageChars >= activeContextLimit * 4 * 0.65;
        const baseOutboundMessages = options.pruneStaleToolOutputs && underContextPressure && !guard && !retainProviderResponse && !retainProviderRequest && !options.retainRuntimeState
          ? pruneStaleToolOutputs(currentRequest.messages).messages
          : currentRequest.messages;
        const effectiveRequest = turnEscalatedTarget
          ? { ...currentRequest, provider: turnEscalatedTarget.provider, model: turnEscalatedTarget.model, route: undefined }
          : currentRequest;
        const outboundMessages = turnEscalatedTarget
          ? normalizeMessagesForCrossProvider(baseOutboundMessages)
          : baseOutboundMessages;
        const outboundRequest = ephemeralNotices.length
          ? { ...effectiveRequest, messages: [...outboundMessages, ...ephemeralNotices] }
          : outboundMessages !== effectiveRequest.messages
            ? { ...effectiveRequest, messages: outboundMessages }
            : effectiveRequest;
        const isImageRejectionError = (err: unknown): boolean => {
          const status = (err as { status?: unknown })?.status;
          const msg = err instanceof Error ? err.message : String(err);
          const is400 = status === 400 || /\b400\b/.test(msg);
          return is400 && /usage policy|invalid prompt|invalid.*image|image.*invalid|unsupported image|could not process image/i.test(msg);
        };
        const stripImageBlocksInPlace = (msgs: Message[], reason: string): boolean => {
          let stripped = false;
          const notice = `[Image omitted: provider rejected image attachment (${reason.slice(0, 160)}). Inspect the image file programmatically via shell/Python instead.]`;
          for (let i = 0; i < msgs.length; i++) {
            const m = msgs[i]!;
            if (!Array.isArray(m.content) || !m.content.some(b => b.type === 'image')) continue;
            stripped = true;
            msgs[i] = {
              ...m,
              content: m.content.map(b => b.type === 'image' ? { type: 'text' as const, text: notice } : b),
            };
          }
          return stripped;
        };
        let response: LLMResponse;
        let escalatedResponseUsed = Boolean(turnEscalatedTarget);
        try {
          response = await request(outboundRequest, primaryExtra, true, primaryOperation, Boolean(turnEscalatedTarget));
        } catch (reqError) {
          const errMsg = reqError instanceof Error ? reqError.message : String(reqError);
          if (turnEscalatedTarget) {
            escalatedResponseUsed = false;
            await hostCallback('onWarning', () => options.onWarning?.(`[MODEL ESCALATION] Escalated turn to ${turnEscalatedTarget!.provider}/${turnEscalatedTarget!.model} failed (${errMsg.slice(0, 140)}); falling back to primary model.`));
            const primaryFallbackOutbound = ephemeralNotices.length
              ? { ...currentRequest, messages: [...baseOutboundMessages, ...ephemeralNotices] }
              : baseOutboundMessages !== currentRequest.messages
                ? { ...currentRequest, messages: baseOutboundMessages }
                : currentRequest;
            response = await request(primaryFallbackOutbound, primaryExtra, true, primaryOperation, false);
          } else if (!guard && !retainProviderResponse && !retainProviderRequest && isImageRejectionError(reqError) && stripImageBlocksInPlace(messages.current, errMsg)) {
            await hostCallback('onWarning', () => options.onWarning?.(`Provider rejected image attachment (${errMsg.slice(0, 140)}); stripping image blocks and retrying.`));
            const strippedOutbound = ephemeralNotices.length
              ? { ...effectiveRequest, messages: [...messages.current, ...ephemeralNotices] }
              : { ...effectiveRequest, messages: messages.current };
            response = await request(strippedOutbound, primaryExtra, true, primaryOperation, false);
          } else if (options.escalateModel && modelEscalationsUsed < MAX_MODEL_ESCALATIONS && !guard && !retainProviderResponse && !retainProviderRequest && !options.retainRuntimeState && reqError instanceof ProviderRefusalError) {
            modelEscalationsUsed++;
            escalatedResponseUsed = true;
            const fallback = options.escalateModel;
            await hostCallback('onWarning', () => options.onWarning?.(`[MODEL ESCALATION] Primary model refused; escalating turn to ${fallback.provider}/${fallback.model} (${modelEscalationsUsed}/${MAX_MODEL_ESCALATIONS}).`));
            response = await request(
              { ...outboundRequest, provider: fallback.provider, model: fallback.model, route: undefined, messages: normalizeMessagesForCrossProvider(outboundRequest.messages) },
              primaryExtra,
              true,
              primaryOperation,
              true,
            );
          } else {
            throw reqError;
          }
        }
        throwIfCancelled(signal);
        const storedProviderMetadata = escalatedResponseUsed
          ? { calliopeRouting: { provider: currentRequest.provider, model: currentRequest.model } }
          : { ...response.providerMetadata, calliopeRouting: { provider: currentRequest.provider, model: currentRequest.model } };
        // A reply cut off by the output limit may carry a partial tool call: never run, store or repair it.
        if (options.continueOnLength && response.finishReason === 'length' && response.toolCalls?.length) response = { ...response, toolCalls: undefined };
        try { checkBudget(); }
        catch (error) {
          messages.current.push({ role: 'assistant', content: response.content, ...(response.toolCalls?.length ? { toolCalls: response.toolCalls } : {}), providerMetadata: storedProviderMetadata });
          recordedResponse();
          await checkpoint('active');
          throwIfCancelled(signal);
          await hostCallback('onResponse', () => options.onResponse?.(response, iterations));
          throw error;
        }
        if (options.continueOnLength && response.finishReason === 'error' && response.errorCode === 'invalid_tool_arguments') {
          messages.current.push({ role: 'assistant', content: response.content,
            providerMetadata: storedProviderMetadata });
          recordedResponse();
          await checkpoint('active');
          throwIfCancelled(signal);
          const stop = await hostCallback('onResponse', () => options.onResponse?.(response, iterations));
          throwIfCancelled(signal);
          checkBudget();
          if (stop === 'stop') { reason = 'stopped'; await hostCallback('onIterationEnd', () => options.onIterationEnd?.(iterations)); break; }
          if (++continuations > MAX_CONSECUTIVE_CONTINUATIONS) {
            effect({ kind: 'quiescent' });
            reason = 'invalid_tool_arguments';
            await hostCallback('onIterationEnd', () => options.onIterationEnd?.(iterations));
            break;
          }
          messages.current.push({ role: 'user', content:
            'Your previous tool-call arguments were malformed and no tools from that response were executed. Send complete valid JSON arguments using the existing tools. Do not repeat tools with recorded successful results.' });
          effect({ kind: 'quiescent' });
          await checkpoint('active');
          await hostCallback('onWarning', () => options.onWarning?.(`Requesting corrected tool arguments (${continuations}/${MAX_CONSECUTIVE_CONTINUATIONS}) under the original allowance; no malformed tools were executed.`));
          await hostCallback('onIterationEnd', () => options.onIterationEnd?.(iterations));
          continue;
        }
        if (response.finishReason === 'error') throw response.errorCode === 'refusal' ? new ProviderRefusalError()
          : new Error(response.errorCode === 'invalid_tool_arguments'
            ? 'Provider returned malformed tool arguments; no tools were executed.' : 'Provider returned an unsuccessful completion');
        response = await repairToolCalls({ ...currentRequest, response, repairedIds, signal,
          request: async (repairMessages, format) => { const value = await request({ ...currentRequest, messages: repairMessages }, { format }, false, providerOperation('repair', primaryOperation.id)); checkBudget(); return value; },
          onRepair: options.onRepair });
        const repairProviderError = getProviderCheckpointError();
        if (repairProviderError) throw repairProviderError;
        throwIfCancelled(signal);
        const pendingCalls = response.toolCalls ? structuredClone(response.toolCalls) : undefined;
        messages.current.push({ role: 'assistant', content: response.content, ...(pendingCalls?.length ? { toolCalls: structuredClone(pendingCalls) } : {}), providerMetadata: storedProviderMetadata });
        if (pendingCalls?.length) effect({ kind: 'tool', id: pendingCalls[0]!.id });
        else recordedResponse();
        await checkpoint('active');
        throwIfCancelled(signal);
        const stop = await hostCallback('onResponse', () => options.onResponse?.(response, iterations));
        throwIfCancelled(signal);
        checkBudget();
        if (stop === 'stop') { reason = 'stopped'; break; }
        const truncated = response.finishReason === 'length';
        const empty = !pendingCalls?.length && !truncated && !response.content?.trim();
        if (options.continueOnLength && (truncated || empty)) {
          if (++continuations > MAX_CONSECUTIVE_CONTINUATIONS) {
            effect({ kind: 'quiescent' });
            reason = truncated ? 'length' : 'empty_response';
            await hostCallback('onIterationEnd', () => options.onIterationEnd?.(iterations));
            break;
          }
          await hostCallback('onContinue', () => options.onContinue?.({ reason: truncated ? 'length' : 'empty', attempt: continuations, max: MAX_CONSECUTIVE_CONTINUATIONS, iteration: iterations }));
          const exhaustedThinkingOnly = truncated && !response.content?.trim() && !pendingCalls?.length;
          const truncatedTool = truncated && !!response.truncatedToolCalls;
          if (exhaustedThinkingOnly || (truncated && continuations >= 2)) {
            forceDisableThinkingOnce = true;
          }
          if (truncatedTool) {
            messages.current.push({ role: 'user', content: 'Your previous turn hit the output token limit while generating a tool call and the truncated tool call was discarded. Split the work into smaller incremental tool calls or shorter files/commands and continue now.' });
          } else if (exhaustedThinkingOnly) {
            messages.current.push({ role: 'user', content: 'Your previous turn exhausted the output token limit during internal reasoning before emitting a response or tool call. Proceed immediately with a concrete tool call or incremental step now.' });
          } else {
            messages.current.push({ role: 'user', content: 'Please continue where you left off.' });
          }
          if (runtimeState) { effect({ kind: 'quiescent' }); await checkpoint('active'); }
          await hostCallback('onIterationEnd', () => options.onIterationEnd?.(iterations));
          continue;
        }
        continuations = 0;
        if (!pendingCalls?.length) {
          effect({ kind: 'quiescent' });
          if (await boundary(true)) { await hostCallback('onIterationEnd', () => options.onIterationEnd?.(iterations)); continue; }
          if (!truncated && !empty && !options.completionCheck && options.autoVerifyOnMutate &&
              !autoVerifyUsed && mutatedPathsSinceCheck.size > 0 && !activeWrapUpNotice &&
              iterations < limit && !guard && !retainProviderResponse && !retainProviderRequest) {
            const autoVerifyEnv = process.env.CALLIOPE_AUTO_VERIFY?.trim().toLowerCase();
            if (autoVerifyEnv !== '0' && autoVerifyEnv !== 'off' && autoVerifyEnv !== 'false') {
              autoVerifyUsed = true;
              const files = [...mutatedPathsSinceCheck].slice(0, 6).join(', ');
              const nudge = `[AUTO-VERIFY] Modified ${files} without a passing verification check after the last edit; requesting one verification pass.`;
              await hostCallback('onWarning', () => options.onWarning?.(nudge));
              messages.current.push({
                role: 'user',
                content: `[Verification Check] You modified ${files} without running a passing build or test verification command after your last edit. Before giving your final response:\n1. Re-read the original task requirements line-by-line (exact file paths, CLI flags, output formats, units, numeric bounds, exit codes, and any performance/runtime constraints).\n2. Re-open and inspect your final persisted output file(s) from disk to verify shape, schema, sign/physical sanity, and exact values — not just in-memory variables or syntax checks.\n3. Run a concrete end-to-end and edge-case verification check against every quantitative constraint in the prompt and confirm non-empty passing output.\n4. Fix any discrepancy before finalizing.`,
              });
              await checkpoint('active');
              await hostCallback('onIterationEnd', () => options.onIterationEnd?.(iterations));
              continue;
            }
          }
          if (!truncated && !empty && !options.completionCheck && options.verifyModel &&
              !councilVerifyUsed && (allMutatedPaths.size > 0 || shellMutated) && !activeWrapUpNotice &&
              iterations < limit && !guard && !retainProviderResponse && !retainProviderRequest && !options.retainRuntimeState) {
            councilVerifyUsed = true;
            const verifierCandidates = [
              options.verifyModel,
              ...(options.escalateModel && (options.escalateModel.provider !== options.verifyModel.provider || options.escalateModel.model !== options.verifyModel.model)
                ? [options.escalateModel]
                : []),
            ];
            const recentToolEvidence = messages.current
              .filter(m => m.role === 'tool')
              .slice(-4)
              .map((m, idx) => `Tool result #${idx + 1}:\n${typeof m.content === 'string' ? m.content.slice(0, 1500) : JSON.stringify(m.content).slice(0, 1500)}`)
              .join('\n\n');
            const mutatedSummary = allMutatedPaths.size > 0 ? [...allMutatedPaths].join(', ') : '(workspace modified via shell)';
            const reviewMessages: Message[] = [
              {
                role: 'system',
                content: 'You are an independent code/task completion reviewer. Given the original user request, modified files, recent tool outputs, and the worker agent\'s final summary, reply strictly with "PASS" if the work is concretely verified complete, or "FAIL: <concise specific defect or missing check>" if a real bug or unverified requirement remains.',
              },
              {
                role: 'user',
                content: `Original task:\n${options.prompt}\n\nModified files: ${mutatedSummary}\n\nRecent tool outputs:\n${recentToolEvidence || '(none)'}\n\nWorker final summary:\n${response.content}`,
              },
            ];
            let reviewResult: { verifier: { provider: LLMProvider; model: string }; content: string } | undefined;
            for (const verifier of verifierCandidates) {
              try {
                const review = await request(
                  { provider: verifier.provider, model: verifier.model, messages: reviewMessages, tools: [], route: undefined },
                  {},
                  false,
                  providerOperation('primary', primaryOperation.id),
                  true,
                );
                reviewResult = { verifier, content: (review.content || '').trim() };
                break;
              } catch (verifyErr) {
                const msg = verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
                await hostCallback('onWarning', () => options.onWarning?.(`[COUNCIL VERIFY] ${verifier.provider}/${verifier.model} call failed (${msg.slice(0, 120)}); ${verifierCandidates.length > 1 ? 'trying fallback verifier.' : 'proceeding with primary completion.'}`));
              }
            }
            if (reviewResult) {
              const { verifier, content: verdictText } = reviewResult;
              if (/^FAIL\b/i.test(verdictText)) {
                const feedback = verdictText.replace(/^FAIL\s*:?\s*/i, '').trim() || 'Independent verifier flagged incomplete work.';
                await hostCallback('onWarning', () => options.onWarning?.(`[COUNCIL VERIFY] ${verifier.provider}/${verifier.model} flagged defect: ${feedback.slice(0, 180)}`));
                messages.current.push({
                  role: 'user',
                  content: `[Independent Verifier Feedback (${verifier.provider}/${verifier.model})]\n${feedback}\n\nAddress this defect and verify with a concrete tool check before finalizing.`,
                });
                await checkpoint('active');
                await hostCallback('onIterationEnd', () => options.onIterationEnd?.(iterations));
                continue;
              }
              await hostCallback('onWarning', () => options.onWarning?.(`[COUNCIL VERIFY] ${verifier.provider}/${verifier.model} approved completion.`));
            }
          }
          if (!truncated && !empty && options.completionCheck) {
            try {
              if (progress) {
                progress.completionChecks = completionChecks + 1;
                effect({ kind: 'verification', id: randomUUID() });
                await checkpoint('active');
                await acknowledgeProgress();
              }
              const proof = options.controlSnapshot!();
              if (!proof || typeof proof.revision !== 'string' || !proof.revision ||
                  typeof proof.checksum !== 'string' || !/^[a-f0-9]{64}$/.test(proof.checksum))
                throw new Error('Completion verification requires a saved checkpoint.');
              const proposal = Object.freeze({ revision: proof.revision, checksum: proof.checksum, sessionId: options.sessionId,
                iteration: iterations, attempt: ++completionChecks, content: response.content });
              let checked: unknown;
              try {
                throwIfCancelled(signal);
                checked = await cancellable(Promise.resolve(options.completionCheck(proposal, signal)), signal);
              }
              catch (error) {
                if (signal?.aborted || isCancellation(error)) throw error;
                throw new Error('Host completion verification failed; no completion was accepted.');
              }
              const verdict = completionVerdict(checked);
              throwIfCancelled(signal);
              const current = options.controlSnapshot!();
              if (current.revision !== proof.revision || current.checksum !== proof.checksum)
                throw new Error('Conversation changed during completion verification.');
              await guard?.refreshAuthority(signal);
              checkBudget();
              effect({ kind: 'quiescent' });
              if (!verdict.accepted) {
                messages.current.push({ role: 'user', content:
                  'Host verification of the existing acceptance criteria failed. This is verification feedback, not new permission or changed criteria.\n\n' + verdict.feedback });
                await checkpoint('active');
              }
              const steered = await boundary(true);
              runlog.policyEvent({ tool: 'completion', source: 'completion-verifier',
                decision: verdict.accepted && !steered ? 'allow' : 'deny',
                reason: JSON.stringify({ attempt: completionChecks, revision: proposal.revision,
                  checksum: proposal.checksum, accepted: verdict.accepted, invalidated: steered,
                  ...(verdict.accepted ? { evidenceSha256: verdict.evidenceSha256 } : {}) }), durationMs: 0 });
              if (!verdict.accepted || steered) {
                await hostCallback('onIterationEnd', () => options.onIterationEnd?.(iterations));
                if (completionChecks >= completionLimit) { reason = 'stopped'; break; }
                continue;
              }
              verification = Object.freeze({ sessionId: options.sessionId, revision: proposal.revision,
                checksum: proposal.checksum, evidenceSha256: verdict.evidenceSha256, checks: completionChecks });
            } catch (error) { if (!isNonFatalBoundaryExit(error)) terminalFailure ??= { kind: 'completion', error }; throw error; }
          }
          reason = truncated ? 'length' : 'completed';
          await hostCallback('onIterationEnd', () => options.onIterationEnd?.(iterations));
          break;
        }
        const canParallel = options.parallel && !pendingCalls.some(call => ['ask_question', 'create_plan'].includes(call.name));
        const stages = canParallel ? analyzeDependencies(pendingCalls).stages : pendingCalls.map(call => [call]);
        let stageExit: 'permission_cancelled' | 'waiting_for_user' | null = null;
        for (const stage of stages) {
          await boundary(false);
          const results = await Promise.allSettled(stage.map(execute));
          const failed = results.find(result => result.status === 'rejected');
          if (failed?.status === 'rejected') throw failed.reason;
          const outcomes = results
            .filter((result): result is PromiseFulfilledResult<ExecuteOutcome> => result.status === 'fulfilled')
            .map(result => result.value);
          if (outcomes.some(outcome => outcome.kind === 'permission_cancelled')) {
            stageExit = 'permission_cancelled';
            break;
          }
          if (outcomes.some(outcome => outcome.kind === 'waiting_for_user')) {
            stageExit = 'waiting_for_user';
            break;
          }
        }
        await hostCallback('onIterationEnd', () => options.onIterationEnd?.(iterations));
        if (stageExit) { reason = stageExit === 'permission_cancelled' ? 'cancelled' : 'waiting_for_user'; break; }
      } catch (error) {
        const providerError = getProviderCheckpointError();
        if (providerError) throw providerError;
        toolRuntime?.assertAvailable();
        if (terminalFailure || signal?.aborted || isCancellation(error) || error instanceof HostToolRuntimeError || error instanceof ExecutionLimitError || (error instanceof Error && error.name === 'RuntimeBudgetExceeded')) throw error;
        if (runtimeState?.version === 2 && activeEffects.size) throw error;
        completePendingTools(messages.current, 'Tool execution interrupted');
        const action = await options.onError?.(error, iterations);
        if (action === 'retry' && !(error instanceof StreamInterruptedError) && !(error instanceof StreamProtocolError) && !(error instanceof ProviderRefusalError)) { await cancellableDelay(2000, signal); continue; }
        if (action === 'stop') { reason = 'stopped'; break; }
        throw error;
      }
    }
    iterations = Math.min(iterations, limit);
  } catch (error) {
    if (terminalFailure) { reason = 'error'; throw error; }
    if (signal?.aborted || isCancellation(error) || error instanceof ExecutionLimitError && error.code==='deadline') reason = 'cancelled';
    else if (error instanceof ExecutionLimitError && error.code==='budget') {
      reason = 'budget'; budget = { exceeded: true, message: error.message };
      runlog.policyEvent({tool:'provider',source:'execution-budget',decision:'deny',reason:error.message,durationMs:0});
    }
    else if (budget?.exceeded) {
      reason = 'budget';
      runlog.budgetEvent({ scope: budget.scope ?? 'run', kind: budget.kind ?? 'cost', spent: budget.spent ?? 0, cap: budget.cap ?? 0, message: formatBudgetHalt(budget) });
    } else { reason = 'error'; throw error; }
  } finally {
    options.control?.stop(new Error(`Turn ended: ${reason}`));
    completePendingTools(messages.current, reason);
    try {
      if (!isCheckpointFailed()) await checkpoint(reason === 'completed' || reason === 'cancelled' || reason === 'waiting_for_user' ? reason : 'interrupted');
    } catch (error) {
      if (!isCheckpointFailed() && checkpointWaitCancelled && signal?.aborted && isCancellation(error)) {
        reason = 'cancelled';
        try { await checkpoint('cancelled'); }
        catch (saveError) { reason = 'error'; throw saveError; }
      } else { reason = 'error'; throw error; }
    }
    finally {
      totals.durationMs = Date.now() - started;
      runlog.runEnd({ totals, exitReason: reason });
      await runlog.flush();
    }
  }
  return { reason, iterations, totals, budget, ...(verification && reason === 'completed' ? { verification } : {}) };
}
