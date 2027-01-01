/** Terminal presentation adapter for the shared turn runtime. */
import type React from 'react';
import { approvalDisplayText } from '../approvals/index.js';
import { runTurn } from '../runtime/index.js';
import { cancellableDelay, isCancellation, throwIfCancelled } from '../cancellation.js';
import * as config from '../config.js';
import { estimateContextUsage } from '../providers/types.js';
import { getTools } from '../tools.js';
import { RISK_CONFIG } from '../types.js';
import { assessToolRisk } from '../risk.js';
import { formatError, classifyError } from '../errors.js';
import { getAvailableProviders } from '../providers/index.js';
import * as storage from '../storage.js';
import { formatRoutingDecision, isNotableRoutingDecision, type RoutingDecision } from '../routing/index.js';
import { fleetActive, fleetMirrorAssistant } from '../fleet.js';
import * as summarization from '../summarization.js';
import { createStreamFlusher } from '../streaming.js';
import { ToolProgress } from './tool-progress.js';
import { checkAndWarnContextLimit } from './context.js';
import { CircuitBreaker } from '../circuit-breaker.js';
import type { SmartRoutingConfig } from '../router.js';
import type { Message as LLMMessage, LLMProvider, Mode, MessageContent } from '../types.js';
import type { SessionStats, ThinkingState, ActivityState } from './types.js';
import type { Session } from '../storage.js';
import { SessionRecoveryError } from '../sessions/index.js';
import { IterationLedger } from '../iteration-ledger.js';
import { shouldCheckpoint, createCheckpoint } from '../checkpoint.js';
import { startPreventSleep, stopPreventSleep } from '../prevent-sleep.js';
import { resolveIterationLimit, formatIterationProgress, isFiniteIterationLimit } from '../iteration-limit.js';
import { formatBudgetHalt } from '../budget.js';
import {
  GOAL_COMPLETE_MARKER,
  buildGoalAuditPrompt,
  buildGoalInitialPrompt,
  detectGoalMarker,
  formatWaitDuration,
  planGoalRecoveryWait,
  runGoalVerificationCommand,
  waitForGoalRecovery,
  type GoalRunOptions,
} from '../goal-mode.js';

function summarizeMessageContent(content: MessageContent): string {
  if (typeof content === 'string') {
    return content;
  }

  return content
    .map(block => {
      if (block.type === 'text') return block.text;
      if (block.type === 'image') return '[image]';
      return '[content]';
    })
    .join(' ')
    .trim();
}

// ============================================================================
// Agent Context Interface
// ============================================================================

export interface AgentContext {
  approvals?: import('../approvals/index.js').ApprovalStore;
  approve?: (decision: import('../runtime/types.js').PermissionDecision, signal?: AbortSignal) => Promise<import('../approvals/index.js').ApprovalChoice>;
  onCheckpoint?: import('../runtime/turn.js').TurnOptions['onCheckpoint'];
  signal?: AbortSignal;
  // State
  provider: LLMProvider;
  model: string | undefined;
  onRoute?: (decision: RoutingDecision) => void;
  onTurnError?: (error: unknown) => void;
  preferenceSources?: RoutingDecision['preferenceSources'];
  afterLoopTurn?: () => Promise<boolean>;
  mode: Mode;
  confirmMode: boolean;
  confirmCritical?: boolean;
  autoRoute: boolean;
  actualProvider: string;
  actualModel: string;
  stats: SessionStats;

  // Iteration Ledger
  ledger?: IterationLedger;

  // Circuit Breaker & Smart Routing
  circuitBreaker?: CircuitBreaker;
  smartRouteActive?: boolean;
  smartRoutingConfig?: SmartRoutingConfig;
  setBreakerHealth?: (health: 'ok' | 'warning' | 'tripped') => void;

  // Setters
  setStats: (fn: SessionStats | ((prev: SessionStats) => SessionStats)) => void;
  setStreamingResponse: (fn: string | ((prev: string) => string)) => void;
  setThinkingState: (v: ThinkingState | null) => void;
  setActivityState: (v: ActivityState | null) => void;
  setContextTokens: (v: number) => void;
  setIsProcessing: (v: boolean) => void;
  setEditingQueueIndex: (v: number | null) => void;
  setLoopIteration: (v: number) => void;
  setLoopActive: (v: boolean) => void;

  // Refs
  llmMessages: React.MutableRefObject<LLMMessage[]>;
  loopCancelledRef: React.MutableRefObject<boolean>;
  sessionRef: React.MutableRefObject<Session | null>;

  // Callbacks
  addMessage: (type: 'user' | 'assistant' | 'tool' | 'system' | 'error', content: string, isError?: boolean, output?: import('../sessions/index.js').CapturedToolOutput) => void;
  estimateContextTokens: () => number;
  validateAndRepairMessages: () => boolean;

  // Debug
  debugLog: (label: string, ...args: unknown[]) => void;
}

// ============================================================================
// Validate and Repair Messages
// ============================================================================

/**
 * Validate and repair message history to ensure tool_use always has tool_result.
 */
export function validateAndRepairMessagesImpl(ctx: AgentContext): boolean {
  const messages = ctx.llmMessages.current;
  let repaired = false;

  // Build O(1) lookup of existing tool result IDs instead of O(N^2) slice().some()
  const existingToolResults = new Set<string>();
  for (const m of messages) {
    if (m.role === 'tool' && m.toolCallId) existingToolResults.add(m.toolCallId);
  }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      for (const toolCall of msg.toolCalls) {
        if (!existingToolResults.has(toolCall.id)) {
          ctx.debugLog('repair', 'Adding missing tool_result for', toolCall.id);
          let insertPos = i + 1;
          while (insertPos < messages.length && messages[insertPos]!.role === 'tool') {
            insertPos++;
          }
          messages.splice(insertPos, 0, {
            role: 'tool',
            content: '[Error: Tool execution was interrupted. Please retry.]',
            toolCallId: toolCall.id,
          });
          existingToolResults.add(toolCall.id);
          repaired = true;
        }
      }
    }
  }

  if (repaired) {
    ctx.addMessage('system', 'Repaired corrupted message history (missing tool results).');
  }
  return repaired;
}

const surfacedWarnings = new Set<string>();

let previousTurnMode: string | null = null;

/** Test seam: clear the plan-to-work transition tracking and warning cache. */
export function _resetModeTracking(): void {
  previousTurnMode = null;
  surfacedWarnings.clear();
}

export async function runAgentImpl(ctx: AgentContext, content: MessageContent): Promise<boolean> {
  throwIfCancelled(ctx.signal);
  ctx.debugLog('runAgent', 'ENTER', typeof content === 'string' ? content.substring(0, 50) : '[complex]');

  // Validate message history before adding new content
  ctx.validateAndRepairMessages();

  ctx.llmMessages.current.push({ role: 'user', content });
  ctx.setStats(s => ({ ...s, messageCount: s.messageCount + 1 }));
  ctx.setStreamingResponse('');

  const maxIterations = resolveIterationLimit(config.get('maxIterations'));
  const hasParentRun = Boolean(
    ctx.ledger?.getActiveRun('loop') ||
    ctx.ledger?.getActiveRun('workflow') ||
    ctx.ledger?.getActiveRun('swarm') ||
    ctx.ledger?.getActiveRun('council')
  );
  const runId = ctx.ledger && !hasParentRun
    ? ctx.ledger.startRun('agent', summarizeMessageContent(content), {
        maxIterations: isFiniteIterationLimit(maxIterations) ? maxIterations : null,
      })
    : undefined;
  let runStatus: 'completed' | 'cancelled' | 'failed' | 'interrupted' | 'stopped' | undefined;
  let runErrorSummary: string | undefined;

  const sessionId = ctx.sessionRef.current?.id ?? 'session_adhoc';
  const projectDir = ctx.sessionRef.current?.projectPath ?? process.cwd();
  let provider = ctx.actualProvider as LLMProvider;
  let model = ctx.actualModel;
  const justLeftPlanMode = previousTurnMode === 'plan' && ctx.mode !== 'plan';
  previousTurnMode = ctx.mode;
  let flusher: ReturnType<typeof createStreamFlusher> | undefined;
  let iteration = 0;
  let streamStarted = false;
  let errorShown = false;
  let finalResponse = false;
  let lastResponseCost: number | undefined;
  const blocked = new Set<string>();
  const toolProgress = new ToolProgress();
  let progressTimer: ReturnType<typeof setTimeout> | undefined;
  let lastProgressFlush = 0;
  const PROGRESS_THROTTLE_MS = 100;
  let thoughtChars = 0;
  let recentThought = '';
  let thinkingTimer: ReturnType<typeof setTimeout> | undefined;
  let lastThinkingFlush = 0;
  const THINKING_THROTTLE_MS = 120;
  const MAX_RECENT_THOUGHT_CHARS = 240;
  const resetThinking = () => {
    if (thinkingTimer) { clearTimeout(thinkingTimer); thinkingTimer = undefined; }
    thoughtChars = 0;
    recentThought = '';
    lastThinkingFlush = 0;
  };
  const flushThinking = () => {
    if (streamStarted || ctx.signal?.aborted) return;
    ctx.setThinkingState({
      status: 'Thinking...',
      detail: `${thoughtChars} chars`,
      thinking: recentThought.trim() || undefined,
      iteration,
      maxIterations: isFiniteIterationLimit(maxIterations) ? maxIterations : undefined,
    });
  };
  const showToolProgress = (immediate = false) => {
    const now = Date.now();
    if (immediate || now - lastProgressFlush >= PROGRESS_THROTTLE_MS) {
      if (progressTimer) { clearTimeout(progressTimer); progressTimer = undefined; }
      lastProgressFlush = now;
      ctx.setActivityState(toolProgress.snapshot());
    } else if (!progressTimer) {
      progressTimer = setTimeout(() => {
        progressTimer = undefined;
        lastProgressFlush = Date.now();
        if (!ctx.signal?.aborted) ctx.setActivityState(toolProgress.snapshot());
      }, PROGRESS_THROTTLE_MS - (now - lastProgressFlush));
    }
  };
  const failed = ctx.ledger?.getFailedApproachesMessage();
  if (failed) ctx.llmMessages.current.push({ role: 'user', content: failed });
  ctx.circuitBreaker?.beginTurn();
  const clearDisplay = () => {
    if (progressTimer) { clearTimeout(progressTimer); progressTimer = undefined; }
    resetThinking();
    toolProgress.clear();
    flusher?.destroy();
    ctx.setThinkingState(null);
    ctx.setActivityState(null);
    ctx.setStreamingResponse('');
  };
  ctx.signal?.addEventListener('abort', clearDisplay, { once: true });
  try {
    const result = await runTurn({
      captureToolOutput: true,
      onCheckpoint: ctx.onCheckpoint,
      onSafetyBranch: ctx.onCheckpoint ? async () => {
        const { branchSession } = await import('../session-management/index.js');
        const branch = await branchSession(sessionId, { kind: 'safety', signal: ctx.signal, mode: ctx.mode });
        ctx.addMessage('system', `Recovery conversation branch: ${branch.session.id}. Use /checkout to recover its conversation and tool state.`);
      } : undefined,
      client: 'terminal', sessionId, cwd: projectDir, provider: ctx.provider, model: ctx.model,
      preferenceSources: ctx.preferenceSources,
      routing: (() => {
        const stored = config.get('routing');
        const merged = { ...ctx.smartRoutingConfig, ...stored };
        if (stored?.providerPool === undefined && ctx.smartRoutingConfig?.providerPool?.length === 0) {
          delete (merged as { providerPool?: unknown }).providerPool;
        }
        return merged;
      })(),
      onRoute: decision => {
        if (decision.selected) { provider = decision.selected.provider; model = decision.selected.model; }
        ctx.onRoute?.(decision);
        if (isNotableRoutingDecision(decision)) ctx.addMessage(decision.selected ? 'system' : 'error', formatRoutingDecision(decision));
      },
      prompt: summarizeMessageContent(content), messages: ctx.llmMessages,
      signal: ctx.signal, mode: ctx.mode, maxIterations,
      inheritScope: true, parallel: true, continueOnLength: true, tools: getTools,
      confirmation: ctx.confirmMode
        ? (ctx.mode === 'work' ? 'risk' : 'interactive')
        : ctx.confirmCritical
          ? 'critical'
          : 'none',
      approvals: ctx.approvals,
      approve: ctx.approve ? (_call, decision) => ctx.approve!(decision, ctx.signal) : undefined,
      prepare: async (request, index) => {
        iteration = index;
        finalResponse = false;
        ctx.ledger?.startIteration(ctx.ledger.getNextIterationNumber());
        flusher?.destroy();
        flusher = createStreamFlusher(delta => { if (!ctx.signal?.aborted) ctx.setStreamingResponse(prev => prev + delta); });
        resetThinking();
        streamStarted = false;
        ctx.setStreamingResponse('');
        ctx.setThinkingState({ status: index === 1 ? 'Analyzing request...' : 'Processing response...',
          detail: `Iteration ${formatIterationProgress(index, maxIterations)}`, iteration: index,
          maxIterations: isFiniteIterationLimit(maxIterations) ? maxIterations : undefined });
        ctx.setActivityState({ action: index === 1 ? 'Analyzing request' : 'Processing', target: `iteration ${index}`, startTime: Date.now() });
        ctx.llmMessages.current = summarization.validateMessageHistory(ctx.llmMessages.current);
        // Mode directives are transient; compaction never writes them into history.
        // Emit as trailing user notices (never role: 'system') so the top-level system
        // prompt stays byte-immutable across iterations and mode switches — preserving
        // prompt cache prefixes and Anthropic thinking block signature binding.
        let messages = [...ctx.llmMessages.current];
        if (ctx.mode === 'plan') messages.push({ role: 'user', content:
          '[MODE: PLAN] You are in PLAN mode: no mutating tools will execute. '
          + 'Read-only tools (read_file, list_files, think, create_plan, ask_question) ARE available — use them. '
          + 'Before proposing any plan, read the files you intend to change and cite file:line for every claim. '
          + 'State explicitly what you verified versus what you assume. '
          + 'A plan produced without reading anything will be marked unverified.' });
        if (justLeftPlanMode && index === 1) messages.push({ role: 'user', content:
          '[MODE: WORK] The user has just switched from plan mode to work mode and replied. '
          + 'Treat their message as approval to execute the plan discussed above. '
          + 'Carry it out now using tools, step by step. '
          + 'Never state that work is done unless you performed it with tool calls in this turn.' });
        else if (ctx.mode === 'work' && !justLeftPlanMode && index === 1) messages.push({ role: 'user', content:
          '[MODE: WORK] You are in WORK mode: execute directly. '
          + 'Read relevant files, make the requested edits, and run verification directly. '
          + 'Do not ask permission or call create_plan unless the user explicitly asks for a plan '
          + 'or you are genuinely blocked by ambiguity with materially different outcomes.' });
        return { ...request, messages };
      },
      onCompression: result => {
        ctx.setContextTokens(ctx.estimateContextTokens());
        ctx.addMessage('system', `Auto-compressed ${result.summarizedCount} messages using ${result.method} (${Math.round(result.originalTokens / 1000)}K → ${Math.round(result.compressedTokens / 1000)}K tokens)`);
      },
      onStreamReset: () => {
        flusher?.destroy(); flusher = createStreamFlusher(delta => { if (!ctx.signal?.aborted) ctx.setStreamingResponse(prev => prev + delta); });
        resetThinking();
        streamStarted = false; ctx.setStreamingResponse('');
      },
      onThinking: thought => {
        if (!thought || streamStarted || ctx.signal?.aborted) return;
        thoughtChars += thought.length;
        recentThought = (recentThought + thought).slice(-MAX_RECENT_THOUGHT_CHARS);
        const now = Date.now();
        if (now - lastThinkingFlush >= THINKING_THROTTLE_MS) {
          if (thinkingTimer) { clearTimeout(thinkingTimer); thinkingTimer = undefined; }
          lastThinkingFlush = now;
          flushThinking();
        } else if (!thinkingTimer) {
          thinkingTimer = setTimeout(() => {
            thinkingTimer = undefined;
            lastThinkingFlush = Date.now();
            flushThinking();
          }, THINKING_THROTTLE_MS - (now - lastThinkingFlush));
        }
      },
      onToken: token => {
        if (!streamStarted) {
          if (thinkingTimer) { clearTimeout(thinkingTimer); thinkingTimer = undefined; }
          ctx.setThinkingState(null);
          streamStarted = true;
        }
        flusher?.push(token);
      },
      onRetry: (attempt, error, delayMs) => ctx.setThinkingState({ status: `Retrying... (attempt ${attempt + 1})`,
        detail: `${approvalDisplayText(classifyError(error).message)} Waiting ${Math.round(delayMs / 1000)}s`, iteration,
        maxIterations: isFiniteIterationLimit(maxIterations) ? maxIterations : undefined }),
      onUsage: (response, request, cost) => {
        lastResponseCost = response.usage ? cost : undefined;
        if (!response.usage) return;
        const { inputTokens, outputTokens, cacheReadInputTokens = 0 } = response.usage;
        ctx.setStats(s => ({
          ...s,
          inputTokens: s.inputTokens + inputTokens,
          outputTokens: s.outputTokens + outputTokens,
          cachedTokens: (s.cachedTokens ?? 0) + cacheReadInputTokens,
          cost: s.cost + cost,
        }));
        ctx.ledger?.recordTokens(inputTokens, outputTokens, cost);
        storage.recordCost(cost, request.provider, sessionId);
      },
      onWarning: warning => {
        const key = `${sessionId}::${warning}`;
        if (!surfacedWarnings.has(key)) { surfacedWarnings.add(key); ctx.addMessage('system', warning); }
      },
      onResponse: (response, index) => {
        flusher?.flush();
        if (ctx.circuitBreaker) {
          const breaker = ctx.circuitBreaker.check({ iteration: index, inputTokens: response.usage?.inputTokens,
            outputTokens: response.usage?.outputTokens,
            cost: lastResponseCost,
            toolCalls: response.toolCalls?.map(call => ({ name: call.name, arguments: call.arguments })),
            content: response.content, timestamp: new Date() });
          ctx.setBreakerHealth?.(ctx.circuitBreaker.getHealth());
          if (breaker.tripped) {
            ctx.addMessage('system', `[!] Circuit breaker tripped: ${breaker.breaker}\n${breaker.message}\n\nUse /breaker resume to continue, /breaker status for details.`);
            runErrorSummary = breaker.message;
            return 'stop';
          }
        }
        if (fleetActive() && response.content) fleetMirrorAssistant(response.content);
        if (response.toolCalls?.length) {
          if (response.content) ctx.addMessage('assistant', response.content);
          ctx.setStreamingResponse(''); ctx.setThinkingState(null); return;
        }
        finalResponse = true;
        ctx.setThinkingState(null);
        ctx.addMessage('assistant', response.content);
        ctx.setStreamingResponse('');
        ctx.setContextTokens(ctx.estimateContextTokens());
        checkAndWarnContextLimit(provider, model, ctx.estimateContextTokens(), ctx.addMessage);
        if (response.finishReason === 'length') ctx.addMessage('system', '(auto-continuing...)');
        else if (!ctx.onCheckpoint) storage.saveMessageHistory(ctx.llmMessages.current);
        return undefined;
      },
      onRepair: event => {
        if (event.status === 'started') {
          ctx.addMessage('system', `[repair] Malformed tool call from local model (${event.reason}); attempting one repair…`);
        } else {
          ctx.ledger?.recordAction('repair', { tool: event.call.name, ...(event.corrected ? { to: event.corrected.name } : {}) }, event.status, event.status === 'ok' ? undefined : event.reason);
          ctx.addMessage('system', event.status === 'ok' ? `[repair] Repaired tool call -> ${event.corrected!.name}`
            : event.corrected ? '[repair] Repair did not resolve the malformed call; surfacing the error.' : '[repair] Repair produced no usable tool call; surfacing the original error.');
        }
      },
      onToolStart: call => { toolProgress.start(call.id, call.name); showToolProgress(); },
      onToolRetry: call => { toolProgress.retry(call.id); showToolProgress(); },
      onPermission: (call, decision) => {
        const risk = assessToolRisk(call);
        const display = risk.level !== 'none' ? ` [${RISK_CONFIG[risk.level].bar}]` : '';
        const preview = approvalDisplayText(String(call.arguments.command || call.arguments.path || '...'));
        if (decision.decision !== 'allow') {
          blocked.add(call.id);
          ctx.addMessage('tool', `${call.name}: ${preview}${display}\n${decision.reason}`);
          ctx.ledger?.recordAction(call.name, call.arguments, 'blocked', decision.reason);
        } else ctx.addMessage('tool', `▸ ${call.name}: ${preview}${display}`);
      },
      beforeTool: call => {
        const args = call.arguments;
        const thought = call.name === 'think' ? String(args.thought || '') : undefined;
        toolProgress.running(call.id); showToolProgress();
        ctx.setThinkingState({ status: thought ? 'Reasoning...' : `Executing ${call.name}...`, thinking: thought,
          detail: (thought || String(args.path || args.command || '...')).substring(0, 60), iteration,
          maxIterations: isFiniteIterationLimit(maxIterations) ? maxIterations : undefined });
        if (shouldCheckpoint(call.name, args, projectDir)) createCheckpoint(call.name, args, projectDir);
      },
      onToolOutput: (call, chunk) => {
        if (!ctx.signal?.aborted) { toolProgress.output(call.id, chunk); showToolProgress(); }
      },
      onToolResult: (call, result, _iteration, output) => {
        toolProgress.finish(call.id); showToolProgress();
        if (blocked.has(call.id)) return;
        const args = call.arguments;
        ctx.ledger?.recordAction(call.name, args, result.isError ? 'error' : 'ok', result.isError ? result.result : undefined);
        if (call.name === 'think' && !result.isError) ctx.addMessage('tool', output?.record.content ?? approvalDisplayText(String(args.thought || '')), false, output);
        else if (call.name === 'ask_question' && !result.isError) {
          let question = `[?] ${String(args.question || '')}`;
          if (typeof args.context === 'string') question += `\n   ${args.context}`;
          if (Array.isArray(args.options)) question += '\n' + args.options.map((o, i) => `   ${i + 1}. ${o}`).join('\n');
          ctx.addMessage('assistant', question);
        } else if (call.name === 'create_plan' && !result.isError) {
          let plan = `Plan: ${String(args.title || 'Plan')}\n`;
          if (typeof args.reasoning === 'string') plan += `\n   ${args.reasoning}\n`;
          if (Array.isArray(args.steps)) plan += '\n' + args.steps.map((step, i) => `   ${i + 1}. [ ] ${step}`).join('\n');
          ctx.addMessage('assistant', plan + '\n\n   Switch to work mode (Shift+Tab) and reply to execute, or give feedback to revise.');
        } else {
          const display = output?.record.content ?? approvalDisplayText((result.displayResult || result.result).slice(0, 65536));
          ctx.addMessage('tool', display, result.isError, output);
        }
      },
      onIterationEnd: () => { ctx.ledger?.endIteration(finalResponse ? 'success' : undefined); },
      onError: (error, index) => {
        ctx.onTurnError?.(error);
        clearDisplay();
        ctx.ledger?.endIteration('error');
        const message = approvalDisplayText(formatError(error, { provider, retrying: false }));
        ctx.addMessage('error', message);
        errorShown = true;
        runErrorSummary = message;
        if (ctx.circuitBreaker) {
          const breaker = ctx.circuitBreaker.check({ iteration: index, error: message, timestamp: new Date() });
          ctx.setBreakerHealth?.(ctx.circuitBreaker.getHealth());
          if (breaker.tripped) {
            ctx.addMessage('system', `[!] Circuit breaker tripped: ${breaker.breaker}\n${breaker.message}\n\nUse /config set circuitBreakersEnabled false to disable.`);
            return 'stop';
          }
        }
        const { category } = classifyError(error);
        const others = getAvailableProviders().filter(p => p !== provider);
        if (['rate_limit', 'server'].includes(category) && others.length) ctx.addMessage('system', `Hint: Try switching providers: /provider ${others[0]} or /model to see alternatives`);
        else if (['timeout', 'network'].includes(category)) ctx.addMessage('system', 'Hint: Network issue detected. Check connection and try again, or use /provider to switch.');
        else if (category === 'auth') ctx.addMessage('system', "Hint: Run 'calliope --setup' to reconfigure API keys.");
        if (ctx.circuitBreaker && ['rate_limit', 'server', 'timeout', 'network'].includes(category)) {
          ctx.addMessage('system', `Retrying... (circuit breaker will pause after ${ctx.circuitBreaker.getConfig().breakers['repeated-failure'].maxConsecutiveErrors} consecutive failures)`);
          return 'retry';
        }
        return undefined;
      },
    });
    runStatus = ['completed', 'waiting_for_user'].includes(result.reason) ? 'completed' : 'stopped';
    if (result.reason === 'cancelled') {
      runErrorSummary = 'Operation cancelled';
      ctx.ledger?.endIteration('error');
      ctx.validateAndRepairMessages();
    } else if (result.reason === 'iteration_limit') {
      runErrorSummary = `Reached ${maxIterations} iterations limit`;
      ctx.addMessage('system', `[!] Reached ${maxIterations} iterations limit. Task may be incomplete. Adjust with /config set maxIterations <number>.`);
    } else if (result.reason === 'budget' && result.budget) {
      runErrorSummary = formatBudgetHalt(result.budget);
      ctx.addMessage('system', `‖ ${runErrorSummary}`);
    } else if (result.reason === 'length' || result.reason === 'empty_response') {
      runErrorSummary = result.reason === 'length' ? 'Output length limit reached repeatedly' : 'The model returned empty replies repeatedly';
      ctx.addMessage('system', `[!] ${runErrorSummary}. Task may be incomplete.`);
    }
    if (runId) ctx.ledger?.finishRun(runId, runStatus, { errorSummary: runErrorSummary });
    ctx.setContextTokens(ctx.estimateContextTokens());
    if (ctx.mode === 'plan' && result.totals.toolCalls === 0 && result.reason !== 'cancelled') ctx.addMessage('system', '⚠ Unverified plan — the agent read nothing to produce this. Ask it to verify (it can read files in plan mode), or treat claims as assumptions.');
    return ['completed', 'waiting_for_user'].includes(result.reason);
  } catch (error) {
    ctx.onTurnError?.(error);
    const recoveryFailure = error instanceof SessionRecoveryError;
    const cancelled = !recoveryFailure && (ctx.signal?.aborted || isCancellation(error));
    if (recoveryFailure || !cancelled && !errorShown) ctx.addMessage('error', approvalDisplayText(formatError(error, { provider, retrying: false })));
    if (runId) ctx.ledger?.finishRun(runId, cancelled ? 'stopped' : 'failed', { errorSummary: cancelled ? 'Operation cancelled' : String(error) });
    return false;
  } finally { ctx.signal?.removeEventListener('abort', clearDisplay); clearDisplay(); }
}

// ============================================================================
// Run Loop
// ============================================================================

/**
 * Agent loop - runs prompt repeatedly until completion promise or max iterations.
 */
export async function runLoopImpl(ctx: AgentContext, prompt: string, maxIter: number, completionPromise?: string): Promise<void> {
  ctx.setIsProcessing(true);

  // Prevent system sleep during long agent loops (macOS)
  startPreventSleep();

  let completedIterations = 0;
  let loopOutcome: 'running' | 'cancelled' | 'promise-met' | 'error' = 'running';
  let loopErrorSummary: string | undefined;
  const loopRunId = ctx.ledger?.startRun('loop', prompt, {
    completionPromise,
    maxIterations: isFiniteIterationLimit(maxIter) ? maxIter : null,
  });

  try {
    for (let i = 0; i < maxIter; i++) {
      // Check if cancelled
      if (ctx.loopCancelledRef.current || ctx.signal?.aborted) {
        ctx.addMessage('system', 'Loop cancelled by user.');
        loopOutcome = 'cancelled';
        break;
      }

      completedIterations = i + 1;
      ctx.setLoopIteration(completedIterations);
      ctx.addMessage('system', `Loop iteration ${formatIterationProgress(completedIterations, maxIter)}`);

      // First iteration: send original prompt. Subsequent: send continuation.
      const iterationPrompt = i === 0
        ? prompt
        : `Continue working on the task: "${prompt}"\n\nThis is iteration ${i + 1}. Review what you've done so far and continue making progress.`;

      try {
        // Run the agent
        if (!await runAgentImpl(ctx, iterationPrompt) || ctx.afterLoopTurn && !await ctx.afterLoopTurn()) {
          loopOutcome = ctx.signal?.aborted ? 'cancelled' : 'error';
          loopErrorSummary = 'Turn stopped; queued work and remaining loop iterations are paused';
          break;
        }

        // Check for completion promise in the last assistant message
        if (completionPromise) {
          const lastMessage = ctx.llmMessages.current[ctx.llmMessages.current.length - 1];
          if (lastMessage?.role === 'assistant') {
            const content = typeof lastMessage.content === 'string'
              ? lastMessage.content
              : JSON.stringify(lastMessage.content);
            if (content.includes(completionPromise)) {
              ctx.addMessage('system', `✓ Completion promise "${completionPromise}" detected. Loop finished.`);
              loopOutcome = 'promise-met';
              break;
            }
          }
        }

        // Check cancelled again after agent run
        if (ctx.loopCancelledRef.current || ctx.signal?.aborted) {
          ctx.addMessage('system', 'Loop cancelled by user.');
          loopOutcome = 'cancelled';
          break;
        }

        // Small delay between iterations
        if (i + 1 < maxIter) {
          await cancellableDelay(500, ctx.signal);
        }

      } catch (error) {
        if (ctx.signal?.aborted || isCancellation(error)) {
          ctx.addMessage('system', 'Loop cancelled by user.');
          loopOutcome = 'cancelled';
          break;
        }
        loopErrorSummary = error instanceof Error ? error.message : String(error);
        ctx.addMessage('error', `Loop error: ${loopErrorSummary}`);
        loopOutcome = 'error';
        break;
      }
    }

    if (loopOutcome === 'running') {
      if (completionPromise) {
        ctx.addMessage('system', `[!] Loop stopped after ${completedIterations} iteration${completedIterations === 1 ? '' : 's'} without matching completion promise "${completionPromise}".`);
      } else {
        ctx.addMessage('system', `✓ Loop completed ${completedIterations} iteration${completedIterations === 1 ? '' : 's'}.`);
      }
    }
  } finally {
    if (loopRunId) {
      const finalStatus = loopOutcome === 'cancelled'
        ? 'cancelled'
        : loopOutcome === 'error'
          ? 'failed'
          : loopOutcome === 'promise-met'
            ? 'completed'
            : completionPromise
              ? 'stopped'
              : 'completed';
      ctx.ledger?.finishRun(loopRunId, finalStatus, {
        errorSummary: loopErrorSummary
          || (finalStatus === 'cancelled' ? 'Stopped by user' : undefined)
          || (finalStatus === 'stopped' && completionPromise
            ? `Stopped after ${completedIterations} iterations without matching completion promise`
            : undefined),
      });
    }
    ctx.setLoopActive(false);
    ctx.setIsProcessing(false);
    stopPreventSleep();
  }
}

export interface RunGoalDeps {
  runTurnFn?: (ctx: AgentContext, prompt: MessageContent) => Promise<boolean>;
  verifyFn?: typeof runGoalVerificationCommand;
  waitFn?: typeof waitForGoalRecovery;
  now?: () => number;
  delayMs?: number;
}

/**
 * Free-form autonomous goal runner (`/goal`).
 *
 * Runs self-audited rounds until the agent emits `<!-- GOAL_COMPLETE -->`
 * (and optional `--verify` passes), emits `<!-- GOAL_CANCELLED -->`, or hits
 * round/cost/time limits or user cancellation. Automatically waits and resumes
 * across quota resets, rate limits, server overload, and transient network errors.
 */
export async function runGoalImpl(
  ctx: AgentContext,
  goal: string,
  options: GoalRunOptions,
  deps?: RunGoalDeps,
): Promise<void> {
  const runTurnFn = deps?.runTurnFn ?? runAgentImpl;
  const verifyFn = deps?.verifyFn ?? runGoalVerificationCommand;
  const waitFn = deps?.waitFn ?? waitForGoalRecovery;
  const now = deps?.now ?? Date.now;
  const delayMs = deps?.delayMs ?? 500;
  const maxRounds = options.maxRounds;
  const startedAt = now();
  const deadline = options.maxTime !== undefined ? startedAt + options.maxTime * 1000 : null;
  const baselineCost = ctx.ledger?.getTotals().totalCost ?? ctx.stats.cost;
  const projectDir = ctx.sessionRef.current?.projectPath ?? process.cwd();

  ctx.setIsProcessing(true);
  startPreventSleep();

  let completedRounds = 0;
  let recoveryAttempt = 0;
  let outcome: 'running' | 'completed' | 'cancelled' | 'budget' | 'error' = 'running';
  let errorSummary: string | undefined;
  let pendingVerifyFailure: { output: string; exitCode: number | null } | undefined;

  const goalRunId = ctx.ledger?.startRun('loop', goal, {
    completionPromise: GOAL_COMPLETE_MARKER,
    maxIterations: isFiniteIterationLimit(maxRounds) ? maxRounds : null,
  });

  const handleRecoverableWait = async (err: unknown, messageCountBeforeRound: number): Promise<'retry' | 'stop'> => {
    const plan = planGoalRecoveryWait(err, recoveryAttempt + 1, {
      provider: ctx.actualProvider || ctx.provider,
      nowMs: now(),
    });
    if (!plan) return 'stop';

    if (deadline !== null && now() + plan.delayMs >= deadline) {
      ctx.addMessage('system', `[!] Goal stopped: ${plan.reason}, and waiting ${formatWaitDuration(plan.delayMs)} would exceed --max-time (${options.maxTime}s).`);
      outcome = 'budget';
      errorSummary = `Time limit reached while waiting for ${plan.kind} reset`;
      return 'stop';
    }

    recoveryAttempt += 1;
    // Drop any unanswered user prompt appended during the failed round before retrying.
    if (ctx.llmMessages.current.length > messageCountBeforeRound && ctx.llmMessages.current.at(-1)?.role === 'user') {
      ctx.llmMessages.current.splice(messageCountBeforeRound);
    }

    const resumeAt = new Date(now() + plan.delayMs).toISOString();
    ctx.addMessage(
      'system',
      `[goal] Paused (${plan.reason}, ${plan.source}): waiting ${formatWaitDuration(plan.delayMs)} before retry #${recoveryAttempt} (resumes ~${resumeAt}). Use /goal stop to cancel.`,
    );
    ctx.setThinkingState({
      status: `Waiting for ${plan.kind === 'quota' ? 'quota reset' : 'retry'}...`,
      detail: `${formatWaitDuration(plan.delayMs)} remaining (attempt #${recoveryAttempt})`,
      iteration: completedRounds,
      maxIterations: isFiniteIterationLimit(maxRounds) ? maxRounds : undefined,
    });

    try {
      await waitFn(plan.delayMs, ctx.signal, remainingMs => {
        ctx.setThinkingState({
          status: `Waiting for ${plan.kind === 'quota' ? 'quota reset' : 'retry'}...`,
          detail: `${formatWaitDuration(remainingMs)} remaining (attempt #${recoveryAttempt})`,
          iteration: completedRounds,
          maxIterations: isFiniteIterationLimit(maxRounds) ? maxRounds : undefined,
        });
      });
    } catch (waitErr) {
      if (ctx.signal?.aborted || ctx.loopCancelledRef.current || isCancellation(waitErr)) {
        ctx.addMessage('system', 'Goal cancelled by user.');
        outcome = 'cancelled';
        return 'stop';
      }
      throw waitErr;
    } finally {
      ctx.setThinkingState(null);
    }

    if (ctx.loopCancelledRef.current || ctx.signal?.aborted) {
      ctx.addMessage('system', 'Goal cancelled by user.');
      outcome = 'cancelled';
      return 'stop';
    }

    ctx.addMessage('system', `[goal] Resuming round ${formatIterationProgress(completedRounds, maxRounds)} (retry #${recoveryAttempt}).`);
    return 'retry';
  };

  try {
    for (let i = 0; i < maxRounds; i++) {
      if (ctx.loopCancelledRef.current || ctx.signal?.aborted) {
        ctx.addMessage('system', 'Goal cancelled by user.');
        outcome = 'cancelled';
        break;
      }

      if (deadline !== null && now() >= deadline) {
        ctx.addMessage('system', `[!] Goal stopped: reached --max-time (${options.maxTime}s) after ${completedRounds} round${completedRounds === 1 ? '' : 's'}.`);
        outcome = 'budget';
        errorSummary = `Time limit reached (${options.maxTime}s)`;
        break;
      }

      if (options.maxCost !== undefined) {
        const spent = Math.max(0, (ctx.ledger?.getTotals().totalCost ?? ctx.stats.cost) - baselineCost);
        if (spent >= options.maxCost) {
          ctx.addMessage('system', `[!] Goal stopped: reached --max-cost ($${spent.toFixed(4)} / $${options.maxCost}).`);
          outcome = 'budget';
          errorSummary = `Cost limit reached ($${options.maxCost})`;
          break;
        }
      }

      completedRounds = i + 1;
      ctx.setLoopIteration(completedRounds);
      ctx.addMessage('system', `Goal round ${formatIterationProgress(completedRounds, maxRounds)}`);

      const roundPrompt = i === 0
        ? buildGoalInitialPrompt(goal, { verify: options.verify })
        : buildGoalAuditPrompt(goal, completedRounds, maxRounds, pendingVerifyFailure
          ? { verifyCommand: options.verify, verifyFailure: pendingVerifyFailure.output, exitCode: pendingVerifyFailure.exitCode }
          : undefined);
      const savedVerifyFailure = pendingVerifyFailure;
      pendingVerifyFailure = undefined;

      const messageCountBeforeRound = ctx.llmMessages.current.length;
      let lastTurnError: unknown;
      const roundCtx: AgentContext = {
        ...ctx,
        onTurnError: (err) => {
          lastTurnError = err;
          ctx.onTurnError?.(err);
        },
      };

      try {
        const turnOk = await runTurnFn(roundCtx, roundPrompt);
        if (!turnOk) {
          if (ctx.signal?.aborted || ctx.loopCancelledRef.current) {
            outcome = 'cancelled';
            errorSummary = 'Goal cancelled by user';
            break;
          }
          if (lastTurnError !== undefined && await handleRecoverableWait(lastTurnError, messageCountBeforeRound) === 'retry') {
            pendingVerifyFailure = savedVerifyFailure;
            i -= 1;
            continue;
          }
          if (outcome === 'running') {
            outcome = 'error';
            errorSummary = 'Turn stopped; remaining goal rounds paused';
          }
          break;
        }

        if (ctx.afterLoopTurn && !await ctx.afterLoopTurn()) {
          outcome = ctx.signal?.aborted || ctx.loopCancelledRef.current ? 'cancelled' : 'error';
          errorSummary = outcome === 'cancelled'
            ? 'Goal cancelled by user'
            : 'Turn stopped; remaining goal rounds paused';
          break;
        }

        // Successful round clears any backoff streak.
        recoveryAttempt = 0;

        if (ctx.loopCancelledRef.current || ctx.signal?.aborted) {
          ctx.addMessage('system', 'Goal cancelled by user.');
          outcome = 'cancelled';
          break;
        }

        const lastMessage = [...ctx.llmMessages.current].reverse().find(m => m.role === 'assistant');
        const marker = detectGoalMarker(lastMessage?.content);

        if (marker === 'cancelled') {
          ctx.addMessage('system', 'Goal cancelled by agent.');
          outcome = 'cancelled';
          break;
        }

        if (marker === 'complete') {
          if (options.verify) {
            ctx.addMessage('system', `Running goal verification: ${options.verify}`);
            const verified = await verifyFn(options.verify, projectDir, ctx.signal);
            if (ctx.loopCancelledRef.current || ctx.signal?.aborted) {
              ctx.addMessage('system', 'Goal cancelled by user.');
              outcome = 'cancelled';
              break;
            }
            if (verified.passed) {
              ctx.addMessage('system', `✓ Verification passed and goal completed in ${completedRounds} round${completedRounds === 1 ? '' : 's'}.`);
              outcome = 'completed';
              break;
            }
            ctx.addMessage('system', `[!] Verification failed (exit ${verified.exitCode ?? 'unknown'}); continuing goal audit.`);
            pendingVerifyFailure = { output: verified.output, exitCode: verified.exitCode };
          } else {
            ctx.addMessage('system', `✓ Goal completed in ${completedRounds} round${completedRounds === 1 ? '' : 's'}.`);
            outcome = 'completed';
            break;
          }
        }

        if (i + 1 < maxRounds && delayMs > 0) {
          await cancellableDelay(delayMs, ctx.signal);
        }
      } catch (error) {
        if (ctx.signal?.aborted || ctx.loopCancelledRef.current || isCancellation(error)) {
          ctx.addMessage('system', 'Goal cancelled by user.');
          outcome = 'cancelled';
          break;
        }
        if (await handleRecoverableWait(error, messageCountBeforeRound) === 'retry') {
          pendingVerifyFailure = savedVerifyFailure;
          i -= 1;
          continue;
        }
        if (outcome === 'running') {
          errorSummary = error instanceof Error ? error.message : String(error);
          ctx.addMessage('error', `Goal error: ${errorSummary}`);
          outcome = 'error';
        }
        break;
      }
    }

    if (outcome === 'running') {
      ctx.addMessage('system', `[!] Goal stopped after ${completedRounds} round${completedRounds === 1 ? '' : 's'} without reaching completion.`);
    }
  } finally {
    if (goalRunId) {
      const finalStatus = outcome === 'completed'
        ? 'completed'
        : outcome === 'cancelled'
          ? 'cancelled'
          : outcome === 'error'
            ? 'failed'
            : 'stopped';
      ctx.ledger?.finishRun(goalRunId, finalStatus, {
        errorSummary: errorSummary
          || (finalStatus === 'cancelled' ? 'Stopped by user' : undefined)
          || (finalStatus === 'stopped' ? `Stopped after ${completedRounds} rounds without completion` : undefined),
      });
    }
    ctx.setLoopActive(false);
    ctx.setIsProcessing(false);
    stopPreventSleep();
  }
}
