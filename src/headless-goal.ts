/**
 * Headless CLI runner for free-form Goal Mode (`calliope goal <prompt>`).
 *
 * Runs self-audited rounds inside one persistent session with cumulative spend
 * and wall-clock caps, optional `--verify "<cmd>"` gating, and sleep prevention.
 */

import { runTurn, type TurnOptions, type TurnResult } from './runtime/index.js';
import { createSession, saveSessionConversation } from './storage.js';
import { cancellationError, isCancellation, throwIfCancelled } from './cancellation.js';
import * as config from './config.js';
import { selectProvider, ProviderUnavailableError } from './providers/index.js';
import { supportsAdaptiveThinking } from './providers/anthropic.js';
import { getTools } from './tools.js';
import { DEFAULT_MODELS, type LLMProvider, type Message } from './types.js';
import { getSystemPromptForProvider } from './local-model.js';
import * as memory from './memory.js';
import { resolveIterationLimit, formatIterationProgress } from './iteration-limit.js';
import { RunLog } from './runlog.js';
import { resolvePreferences, parseModelFlags } from './preferences/index.js';
import { startPreventSleep, stopPreventSleep } from './prevent-sleep.js';
import {
  BUDGET_EXIT_CODE,
  CAP_EXIT_CODE,
  parseHeadlessEffort,
  type HeadlessCapKind,
  type HeadlessEvent,
  type HeadlessOutputMode,
} from './headless.js';
import {
  GOAL_COMPLETE_MARKER,
  buildGoalAuditPrompt,
  buildGoalInitialPrompt,
  detectGoalMarker,
  formatWaitDuration,
  parseGoalTokens,
  planGoalRecoveryWait,
  runGoalVerificationCommand,
  waitForGoalRecovery,
  type GoalRunOptions,
} from './goal-mode.js';
import type { ReasoningEffort } from './models/index.js';

export interface HeadlessGoalOptions extends GoalRunOptions {
  goal: string;
  provider?: LLMProvider;
  model?: string;
  outputMode?: HeadlessOutputMode;
  maxIterationsPerRound?: number;
  maxRetries?: number;
  reasoningEffort?: ReasoningEffort;
  confirmCritical?: boolean;
  cwd?: string;
  signal?: AbortSignal;
}

export interface HeadlessGoalDeps {
  runTurnFn?: (options: TurnOptions) => Promise<TurnResult>;
  verifyFn?: typeof runGoalVerificationCommand;
  waitFn?: typeof waitForGoalRecovery;
  emitFn?: (event: HeadlessEvent, mode: HeadlessOutputMode) => void;
  now?: () => number;
}

function defaultEmit(event: HeadlessEvent, mode: HeadlessOutputMode): void {
  if (mode === 'json') {
    process.stdout.write(JSON.stringify(event) + '\n');
    return;
  }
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
      break;
  }
}

async function readStdinPrompt(signal?: AbortSignal): Promise<string> {
  if (process.stdin.isTTY) return '';
  return new Promise<string>((resolve, reject) => {
    const input = process.stdin;
    const chunks: Buffer[] = [];
    const cleanup = () => {
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.removeListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const onData = (chunk: Buffer | string) => chunks.push(Buffer.from(chunk));
    const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks).toString('utf8').trim()); };
    const onError = (err: Error) => { cleanup(); reject(err); };
    const onAbort = () => { input.pause(); onError(cancellationError()); };
    input.on('data', onData);
    input.once('end', onEnd);
    input.once('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (input.readableEnded) onEnd();
  });
}

/**
 * Execute a free-form autonomous goal headlessly in one persistent session.
 */
export async function runHeadlessGoal(
  options: HeadlessGoalOptions,
  deps?: HeadlessGoalDeps,
): Promise<number> {
  const outputMode = options.outputMode ?? 'text';
  const emit = deps?.emitFn ?? defaultEmit;
  const runTurnFn = deps?.runTurnFn ?? runTurn;
  const verifyFn = deps?.verifyFn ?? runGoalVerificationCommand;
  const waitFn = deps?.waitFn ?? waitForGoalRecovery;
  const clockNow = deps?.now ?? Date.now;
  const isoNow = () => new Date(clockNow()).toISOString();

  const startedAt = clockNow();
  const deadline = options.maxTime !== undefined ? startedAt + Math.floor(options.maxTime * 1000) : null;
  let timedOut = false;
  const deadlineController = deadline !== null ? new AbortController() : undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (deadline !== null && deadlineController) {
    const remaining = Math.max(0, deadline - clockNow());
    const expire = () => { timedOut = true; deadlineController.abort(); };
    if (remaining === 0) expire();
    else timer = setTimeout(expire, Math.min(remaining, 2 ** 31 - 1));
  }
  const combinedSignal = deadlineController
    ? (options.signal ? AbortSignal.any([options.signal, deadlineController.signal]) : deadlineController.signal)
    : options.signal;

  const cwd = options.cwd || process.cwd();
  const maxIterationsPerRound = resolveIterationLimit(options.maxIterationsPerRound ?? config.get('maxIterations'));
  const maxRetries = options.maxRetries ?? 3;

  let resolvedProvider: LLMProvider;
  let resolvedModel: string | undefined;
  let preferenceSources: ReturnType<typeof resolvePreferences>['sources'];
  try {
    const pref = resolvePreferences(cwd, {
      turn: {
        ...(options.provider !== undefined ? { provider: options.provider } : {}),
        ...(options.model !== undefined ? { model: options.model } : {}),
      },
    });
    for (const warning of pref.warnings) {
      emit({ type: 'status', timestamp: isoNow(), data: { message: warning } }, outputMode);
    }
    preferenceSources = pref.sources;
    resolvedModel = pref.model;
    try {
      resolvedProvider = selectProvider(pref.provider);
    } catch (err) {
      if (err instanceof ProviderUnavailableError) {
        emit({ type: 'error', timestamp: isoNow(), data: { message: err.message } }, outputMode);
        clearTimeout(timer);
        return 2;
      }
      resolvedProvider = pref.provider;
    }
  } catch (error) {
    emit({ type: 'error', timestamp: isoNow(), data: { message: error instanceof Error ? error.message : String(error) } }, outputMode);
    clearTimeout(timer);
    return 2;
  }

  let sessionId: string;
  try {
    sessionId = createSession(cwd, { activate: false }).id;
  } catch {
    emit({ type: 'error', timestamp: isoNow(), data: { message: 'Session recovery directory could not be created; check disk space and permissions.' } }, outputMode);
    clearTimeout(timer);
    return 1;
  }

  const systemPrompt = getSystemPromptForProvider(resolvedProvider);
  const memoryContext = memory.buildMemoryContext(cwd);
  const fullSystemPrompt = memoryContext.trim()
    ? `${systemPrompt}\n\n--- Project Context ---\n${memoryContext}`
    : systemPrompt;

  const messages: Message[] = [{ role: 'system', content: fullSystemPrompt }];
  let revision: string | null = null;
  const runlog = RunLog.open(sessionId);

  emit({
    type: 'status',
    timestamp: isoNow(),
    data: {
      message: `Goal session ${sessionId} (${resolvedProvider}/${resolvedModel || DEFAULT_MODELS[resolvedProvider]})`,
      sessionId,
      provider: resolvedProvider,
      model: resolvedModel || DEFAULT_MODELS[resolvedProvider],
      goal: options.goal,
      maxRounds: Number.isFinite(options.maxRounds) ? options.maxRounds : null,
      ...(options.verify ? { verify: options.verify } : {}),
    },
  }, outputMode);

  let totalCost = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalIterations = 0;
  let completedRounds = 0;
  let recoveryAttempt = 0;
  let pendingVerifyFailure: { output: string; exitCode: number | null } | undefined;

  const emitDone = (reason: string, stoppedBy: HeadlessCapKind | null = null) => {
    emit({
      type: 'done',
      timestamp: isoNow(),
      data: {
        rounds: completedRounds,
        iterations: totalIterations,
        reason,
        costUsd: totalCost,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        elapsedMs: clockNow() - startedAt,
        stoppedBy,
        limits: {
          maxRounds: Number.isFinite(options.maxRounds) ? options.maxRounds : null,
          maxCost: options.maxCost,
          maxTime: options.maxTime,
        },
      },
    }, outputMode);
  };

  startPreventSleep();
  try {
    for (let i = 0; i < options.maxRounds; i++) {
      if (timedOut || (deadline !== null && clockNow() >= deadline)) {
        const msg = `Time cap reached: ${((clockNow() - startedAt) / 1000).toFixed(1)}s of ${options.maxTime}s. Halting goal.`;
        emit({ type: 'budget_exceeded', kind: 'time', timestamp: isoNow(), data: { cap: options.maxTime, spent: (clockNow() - startedAt) / 1000, costUsd: totalCost, elapsedMs: clockNow() - startedAt, message: msg } }, outputMode);
        emitDone('budget', 'time');
        return CAP_EXIT_CODE;
      }
      if (options.signal?.aborted) {
        emitDone('cancelled');
        return 130;
      }
      if (options.maxCost !== undefined && totalCost >= options.maxCost) {
        const msg = `Cost cap reached: $${totalCost.toFixed(4)} of $${options.maxCost}. Halting goal.`;
        emit({ type: 'budget_exceeded', kind: 'cost', timestamp: isoNow(), data: { cap: options.maxCost, spent: totalCost, costUsd: totalCost, elapsedMs: clockNow() - startedAt, message: msg } }, outputMode);
        emitDone('budget', 'cost');
        return CAP_EXIT_CODE;
      }

      completedRounds = i + 1;
      emit({
        type: 'status',
        timestamp: isoNow(),
        data: { message: `Goal round ${formatIterationProgress(completedRounds, options.maxRounds)}`, round: completedRounds },
      }, outputMode);

      const roundPrompt = i === 0
        ? buildGoalInitialPrompt(options.goal, { verify: options.verify })
        : buildGoalAuditPrompt(options.goal, completedRounds, options.maxRounds, pendingVerifyFailure
          ? { verifyCommand: options.verify, verifyFailure: pendingVerifyFailure.output, exitCode: pendingVerifyFailure.exitCode }
          : undefined);
      const savedVerifyFailure = pendingVerifyFailure;
      pendingVerifyFailure = undefined;
      const messageCountBeforeRound = messages.length;
      messages.push({ role: 'user', content: roundPrompt });

      const remainingCost = options.maxCost !== undefined ? Math.max(0.000001, options.maxCost - totalCost) : undefined;
      let result: TurnResult;
      try {
        result = await runTurnFn({
          captureToolOutput: true,
          client: 'headless',
          sessionId,
          cwd,
          provider: resolvedProvider,
          model: resolvedModel,
          prompt: roundPrompt,
          preferenceSources,
          messages: { current: messages },
          signal: combinedSignal,
          maxIterations: maxIterationsPerRound,
          maxRetries,
          continueOnLength: true,
          ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
          ...(remainingCost !== undefined ? { maxCostPerRun: remainingCost } : {}),
          runlog,
          confirmation: options.confirmCritical ? 'critical' : 'none',
          tools: getTools,
          onCheckpoint: (history, status, progress, runtimeState) => {
            const saved = saveSessionConversation(sessionId, history, {
              expectedRevision: revision,
              status,
              progress,
              ...(runtimeState ? { runtimeState } : {}),
            });
            revision = saved.revision;
            runlog.sessionCheckpoint({ revision: saved.revision, status, messageCount: saved.messages.length, checksum: saved.checksum });
          },
          onResponse: response => {
            if (!response.toolCalls?.length) {
              emit({ type: 'message', timestamp: isoNow(), data: { role: 'assistant', content: response.content } }, outputMode);
            }
          },
          ...(resolvedProvider === 'anthropic' && supportsAdaptiveThinking(resolvedModel || DEFAULT_MODELS.anthropic) ? { onToken: () => {} } : {}),
          onToolStart: call => emit({ type: 'tool_call', timestamp: isoNow(), data: { id: call.id, name: call.name, arguments: call.arguments } }, outputMode),
          onToolResult: (call, toolResult) => emit({ type: 'tool_result', timestamp: isoNow(), data: { toolCallId: call.id, name: call.name, result: toolResult.result, isError: !!toolResult.isError } }, outputMode),
          onWarning: message => emit({ type: 'status', timestamp: isoNow(), data: { message } }, outputMode),
        });
      } catch (roundErr) {
        if (timedOut && !options.signal?.aborted) {
          const msg = `Time cap reached: ${((clockNow() - startedAt) / 1000).toFixed(1)}s of ${options.maxTime}s. Halting goal.`;
          emit({ type: 'budget_exceeded', kind: 'time', timestamp: isoNow(), data: { cap: options.maxTime, spent: (clockNow() - startedAt) / 1000, costUsd: totalCost, elapsedMs: clockNow() - startedAt, message: msg } }, outputMode);
          emitDone('budget', 'time');
          return CAP_EXIT_CODE;
        }
        if (options.signal?.aborted || isCancellation(roundErr)) {
          emitDone('cancelled');
          return 130;
        }
        const plan = planGoalRecoveryWait(roundErr, recoveryAttempt + 1, {
          provider: resolvedProvider,
          nowMs: clockNow(),
        });
        if (!plan) throw roundErr;

        if (deadline !== null && clockNow() + plan.delayMs >= deadline) {
          const msg = `Time cap (${options.maxTime}s) would be exceeded while waiting ${formatWaitDuration(plan.delayMs)} for ${plan.kind} reset. Halting goal.`;
          emit({ type: 'budget_exceeded', kind: 'time', timestamp: isoNow(), data: { cap: options.maxTime, spent: (clockNow() - startedAt) / 1000, costUsd: totalCost, elapsedMs: clockNow() - startedAt, message: msg } }, outputMode);
          emitDone('budget', 'time');
          return CAP_EXIT_CODE;
        }

        recoveryAttempt += 1;
        if (messages.length > messageCountBeforeRound && messages.at(-1)?.role === 'user') {
          messages.splice(messageCountBeforeRound);
        }
        const resumeAt = new Date(clockNow() + plan.delayMs).toISOString();
        emit({
          type: 'status',
          timestamp: isoNow(),
          data: {
            message: `Goal paused (${plan.reason}, ${plan.source}): waiting ${formatWaitDuration(plan.delayMs)} before retry #${recoveryAttempt} (resumes ~${resumeAt}).`,
            waiting: true,
            kind: plan.kind,
            source: plan.source,
            delayMs: plan.delayMs,
            resumeAt,
            attempt: recoveryAttempt,
          },
        }, outputMode);

        await waitFn(plan.delayMs, combinedSignal);
        if (timedOut && !options.signal?.aborted) {
          const msg = `Time cap reached while waiting for ${plan.kind} reset. Halting goal.`;
          emit({ type: 'budget_exceeded', kind: 'time', timestamp: isoNow(), data: { cap: options.maxTime, spent: (clockNow() - startedAt) / 1000, costUsd: totalCost, elapsedMs: clockNow() - startedAt, message: msg } }, outputMode);
          emitDone('budget', 'time');
          return CAP_EXIT_CODE;
        }
        if (options.signal?.aborted) {
          emitDone('cancelled');
          return 130;
        }
        pendingVerifyFailure = savedVerifyFailure;
        i -= 1;
        continue;
      }

      recoveryAttempt = 0;
      totalIterations += result.iterations;
      totalCost += result.totals?.cost ?? 0;
      totalInputTokens += result.totals?.inputTokens ?? 0;
      totalOutputTokens += result.totals?.outputTokens ?? 0;

      if (timedOut && !options.signal?.aborted) {
        const msg = `Time cap reached: ${((clockNow() - startedAt) / 1000).toFixed(1)}s of ${options.maxTime}s. Halting goal.`;
        emit({ type: 'budget_exceeded', kind: 'time', timestamp: isoNow(), data: { cap: options.maxTime, spent: (clockNow() - startedAt) / 1000, costUsd: totalCost, elapsedMs: clockNow() - startedAt, message: msg } }, outputMode);
        emitDone('budget', 'time');
        return CAP_EXIT_CODE;
      }

      if (result.reason === 'cancelled' || options.signal?.aborted) {
        emitDone('cancelled');
        return 130;
      }

      if (result.reason === 'budget') {
        const isHardCostCap = options.maxCost !== undefined && totalCost >= options.maxCost - 1e-9;
        if (isHardCostCap) {
          const msg = `Cost cap reached: $${totalCost.toFixed(4)} of $${options.maxCost}. Halting goal.`;
          emit({ type: 'budget_exceeded', kind: 'cost', timestamp: isoNow(), data: { cap: options.maxCost, spent: totalCost, costUsd: totalCost, elapsedMs: clockNow() - startedAt, message: msg } }, outputMode);
          emitDone('budget', 'cost');
          return CAP_EXIT_CODE;
        }
        emitDone('budget');
        return BUDGET_EXIT_CODE;
      }

      if (result.reason !== 'completed') {
        emit({ type: 'error', timestamp: isoNow(), data: { message: `Goal round ${completedRounds} ended with reason: ${result.reason}`, reason: result.reason } }, outputMode);
        emitDone(result.reason);
        return 4;
      }

      const lastAssistant = [...messages].reverse().find(m => m.role === 'assistant');
      const marker = detectGoalMarker(lastAssistant?.content);

      if (marker === 'cancelled') {
        emit({ type: 'status', timestamp: isoNow(), data: { message: 'Goal cancelled by agent.' } }, outputMode);
        emitDone('cancelled');
        return 130;
      }

      if (marker === 'complete') {
        if (options.verify) {
          emit({ type: 'status', timestamp: isoNow(), data: { message: `Running verification: ${options.verify}`, verify: options.verify } }, outputMode);
          const verified = await verifyFn(options.verify, cwd, combinedSignal);
          if (timedOut && !options.signal?.aborted) {
            const msg = `Time cap reached during verification. Halting goal.`;
            emit({ type: 'budget_exceeded', kind: 'time', timestamp: isoNow(), data: { cap: options.maxTime, spent: (clockNow() - startedAt) / 1000, costUsd: totalCost, elapsedMs: clockNow() - startedAt, message: msg } }, outputMode);
            emitDone('budget', 'time');
            return CAP_EXIT_CODE;
          }
          if (options.signal?.aborted) {
            emitDone('cancelled');
            return 130;
          }
          if (verified.passed) {
            emit({ type: 'status', timestamp: isoNow(), data: { message: `Verification passed; goal complete after ${completedRounds} round(s).`, verifyPassed: true } }, outputMode);
            emitDone('completed');
            return 0;
          }
          emit({ type: 'status', timestamp: isoNow(), data: { message: `Verification failed (exit ${verified.exitCode ?? 'unknown'}); continuing audit.`, verifyPassed: false, exitCode: verified.exitCode } }, outputMode);
          pendingVerifyFailure = { output: verified.output, exitCode: verified.exitCode };
          continue;
        }
        emit({ type: 'status', timestamp: isoNow(), data: { message: `Goal complete after ${completedRounds} round(s).`, marker: GOAL_COMPLETE_MARKER } }, outputMode);
        emitDone('completed');
        return 0;
      }
    }

    emit({ type: 'error', timestamp: isoNow(), data: { message: `Goal stopped after ${completedRounds} round(s) without completion.` } }, outputMode);
    emitDone('max_rounds');
    return 4;
  } catch (error) {
    if (options.signal?.aborted || isCancellation(error)) {
      emitDone('cancelled');
      return 130;
    }
    emit({ type: 'error', timestamp: isoNow(), data: { message: error instanceof Error ? error.message : String(error) } }, outputMode);
    emitDone('error');
    return 1;
  } finally {
    clearTimeout(timer);
    stopPreventSleep();
  }
}

/**
 * CLI entry point for `calliope goal <free-form prompt> [options]`.
 */
export async function runGoalCliCommand(
  rawArgs: string[],
  context?: { signal?: AbortSignal; confirmCritical?: boolean; maxRetries?: number; deps?: HeadlessGoalDeps },
): Promise<number> {
  const outputMode: HeadlessOutputMode = rawArgs.includes('--json') ? 'json' : 'text';
  const emit = context?.deps?.emitFn ?? defaultEmit;

  let modelParsed: ReturnType<typeof parseModelFlags>;
  try {
    modelParsed = parseModelFlags(rawArgs);
  } catch (error) {
    emit({ type: 'error', timestamp: new Date().toISOString(), data: { message: error instanceof Error ? error.message : 'Invalid provider/model options' } }, outputMode);
    return 2;
  }

  let reasoningEffort: ReasoningEffort | undefined;
  try {
    reasoningEffort = parseHeadlessEffort(modelParsed.args);
  } catch (error) {
    emit({ type: 'error', timestamp: new Date().toISOString(), data: { message: (error as Error).message } }, outputMode);
    return 2;
  }

  // Strip CLI-level flags already consumed before handing remaining tokens to parseGoalTokens.
  const goalTokens: string[] = [];
  for (let i = 0; i < modelParsed.args.length; i++) {
    const token = modelParsed.args[i]!;
    if (token === '--json' || token === '--headless' || token === '--auto' || token === '--auto-safe' || token === '--confirm-critical' || token === '--allow-critical' || token === '--god-mode' || token === '-g') {
      continue;
    }
    if (token === '--reasoning-effort' || token === '--max-retries' || token === '--otel-endpoint' || token === '--metrics-port') {
      i++;
      continue;
    }
    if (token.startsWith('--reasoning-effort=') || token.startsWith('--max-retries=')) {
      continue;
    }
    goalTokens.push(token);
  }
  if (modelParsed.literal.length > 0) {
    goalTokens.push('--', ...modelParsed.literal);
  }

  let parsed = parseGoalTokens(goalTokens);
  if (parsed.kind === 'stop') {
    emit({ type: 'error', timestamp: new Date().toISOString(), data: { message: '`calliope goal stop` is for the interactive REPL (`/goal stop`). Press Ctrl-C or send SIGTERM to cancel a CLI goal run.' } }, outputMode);
    return 2;
  }
  if (parsed.kind === 'error') {
    emit({ type: 'error', timestamp: new Date().toISOString(), data: { message: parsed.message } }, outputMode);
    return 2;
  }
  if (parsed.kind === 'empty') {
    try {
      throwIfCancelled(context?.signal);
      const stdinGoal = await readStdinPrompt(context?.signal);
      if (!stdinGoal) {
        emit({ type: 'error', timestamp: new Date().toISOString(), data: { message: 'No goal provided. Usage: calliope goal "<free-form goal>" [--verify "<cmd>"] [--max-rounds N] [--max-cost USD] [--max-time SEC] [--json]' } }, outputMode);
        return 2;
      }
      parsed = parseGoalTokens([...goalTokens, '--', stdinGoal]);
    } catch (error) {
      if (isCancellation(error) || context?.signal?.aborted) return 130;
      emit({ type: 'error', timestamp: new Date().toISOString(), data: { message: String(error) } }, outputMode);
      return 1;
    }
  }
  if (parsed.kind !== 'start') {
    emit({ type: 'error', timestamp: new Date().toISOString(), data: { message: 'No goal provided.' } }, outputMode);
    return 2;
  }

  return runHeadlessGoal({
    goal: parsed.goal,
    ...parsed.options,
    provider: modelParsed.preference.provider,
    model: modelParsed.preference.model ?? undefined,
    outputMode,
    maxRetries: context?.maxRetries,
    reasoningEffort,
    confirmCritical: context?.confirmCritical,
    signal: context?.signal,
  }, context?.deps);
}
