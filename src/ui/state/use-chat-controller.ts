/**
 * UI orchestration - chat controller
 *
 * Assembles every state group, the long-lived refs, the agent/command context
 * builders, and all handlers, then returns flat prop bags for the four regions
 * plus resetSession(). This is the "orchestration" half of the old TerminalChat
 * body; index.tsx keeps only composition. It carries no JSX, so it is a plain
 * module (not a component file).
 */

import { providerChoices, createSubmission, drainSubmissions, type ModelPreference, type ResolvedPreference, type Submission } from '../../preferences/index.js';
import { isCancellation } from '../../cancellation.js';
import { TurnController } from '../../turn-controller.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from 'ink';
import * as config from '../../config.js';
import { selectProvider, ProviderUnavailableError } from '../../providers/index.js';
import { registerCliCommandRunner } from '../../cli-command-bridge.js';
import { DEFAULT_MODELS } from '../../types.js';
import { getSystemPromptForProvider } from '../../local-model.js';
import type { Message as LLMMessage, LLMProvider, Mode, MessageContent } from '../../types.js';
import { getModelContextLimit } from '../../model-detection.js';
import type { ModelInfo } from '../../model-detection.js';
import type { RoutingDecision } from '../../routing/index.js';
import { detectComplexity } from '../../risk.js';
import * as storage from '../../storage.js';
import { RunLog } from '../../runlog.js';
import { parseFileReferences, processFilesForMessage, formatFileInfo } from '../../files.js';
import * as memory from '../../memory.js';
import { CircuitBreaker } from '../../circuit-breaker.js';
import { IterationLedger } from '../../iteration-ledger.js';
import { getDefaultSmartRoutingConfig } from '../../router.js';
import type { SmartRoutingConfig } from '../../router.js';
import { fleetActive, fleetStartPolling, fleetPostMessage } from '../../fleet.js';
import { runAgentImpl, runGoalImpl, runLoopImpl, validateAndRepairMessagesImpl } from '../agent.js';
import type { GoalRunOptions } from '../../goal-mode.js';
import type { AgentContext } from '../agent.js';
import { handleCommand } from '../commands.js';
import type { CommandContext } from '../commands.js';
import { resetContextWarnings } from '../context.js';
import { requestSelfRestart } from '../self-restart.js';
import { isDebugEnabled, setDebugEnabled, debugLog } from '../debug-log.js';
import type { UIMessage, ConversationSnapshot, SessionInfo } from '../types.js';
import type { ProviderEntry } from '../modals/index.js';

import { useTerminalWidth } from './use-terminal-width.js';
import { useProcessingState } from './use-processing-state.js';
import { useTranscriptState } from './use-transcript-state.js';
import { useSessionStats } from './use-session-stats.js';
import { useModelState } from './use-model-state.js';
import { useApprovalState } from './use-approval-state.js';
import { useModalState } from './use-modal-state.js';
import { useQueueState } from './use-queue-state.js';
import { useLoopState } from './use-loop-state.js';
import { useSessionInit } from './use-session-init.js';
import type { TranscriptRegionProps } from '../regions/transcript-region.js';
import type { StatusRegionProps } from '../regions/status-region.js';
import type { InputRegionProps } from '../regions/input-region.js';
import type { ModalHostProps } from '../regions/modal-host.js';

import {workflowSnapshot,retainWorkflows,type WorkflowSnapshot,type WorkflowHudMode} from '../workflow-progress.js';
import type {CoordinatorProgress} from '../../orchestration/progress.js';
import type {WorkflowRegionProps} from '../regions/workflow-region.js';

const MAX_UNDO_HISTORY = 10;

export interface ChatController {
  width: number;
  resetSession: () => void;
  transcript: TranscriptRegionProps;
  workflow: WorkflowRegionProps;
  status: StatusRegionProps;
  input: InputRegionProps;
  modal: ModalHostProps;
}

function makeCircuitBreaker(): CircuitBreaker {
  if (config.get('circuitBreakersEnabled') === false) {
    return null as unknown as CircuitBreaker;
  }
  const iterTimeSec = config.get('maxIterationTime');
  const cb = new CircuitBreaker();
  if (typeof iterTimeSec === 'number' && iterTimeSec > 0) {
    cb.adjust('wall-clock', { maxIterationDurationMs: iterTimeSec * 1000 });
  }
  // Local/free providers: disable cost breaker, relax token limits
  const prov = config.get('defaultProvider');
  if (prov === 'ollama') {
    cb.adjust('cost-runaway', { maxSessionCost: 999999, maxCostPerMinute: 999999 });
    cb.adjust('token-burn', { maxTokensPerIteration: 500_000, maxTotalTokens: 20_000_000 });
  }
  return cb;
}

export function useChatController(initial?: ModelPreference, skipPermissions = true, initialConfirmCritical = false): ChatController {
  const { exit } = useApp();
  const width = useTerminalWidth();

  // -- State groups ---------------------------------------------------------
  const proc = useProcessingState();
  const sessionRef = useRef<storage.Session | null>(null);
  const conversationCursor = useRef<{ sessionId: string; revision: string | null } | null>(null);
  const transcript = useTranscriptState(sessionRef);
  const stats = useSessionStats();
  const modelState = useModelState(initial, skipPermissions, initialConfirmCritical);
  const modal = useModalState();
  const approval = useApprovalState();
  const queue = useQueueState();
  const loop = useLoopState();

  const { messages, collapseSettings, clearCount, addMessage, setMessages } = transcript;
  const { isProcessing, isProcessingRef, thinkingState, streamingResponse, activityState,
    setIsProcessing, setThinkingState, setStreamingResponse, setActivityState } = proc;
  const { provider, model, mode, confirmMode, confirmCritical, autoRoute, smartRouteActive, breakerHealth,
    setProvider, setModel, setMode, setBreakerHealth, cycleMode } = modelState;
  const { queuedMessages, setQueuedMessages, queuedMessagesRef, editingQueueIndex, setEditingQueueIndex } = queue;
  const [workflows,setWorkflows]=useState<WorkflowSnapshot[]>([]);
  const [workflowHudMode,setWorkflowHudMode]=useState<WorkflowHudMode>('agents');
  const onWorkflowProgress=useCallback((progress:CoordinatorProgress)=>{const next=workflowSnapshot(progress);setWorkflows(previous=>retainWorkflows(previous,next));},[]);
  const [lastRoute, setLastRoute] = useState<RoutingDecision>();
  const [isRunningTurn, setIsRunningTurn] = useState(false);
  const { loopActive, loopCancelledRef, setLoopActive } = loop;

  // -- Long-lived refs ------------------------------------------------------
  const turnController = useRef(new TurnController());
  useEffect(() => () => turnController.current.cancel(), []);
  const surfacedProviderErrorRef = useRef<string | null>(null);
  const inputSubmitRef = useRef<((value: string) => void) | null>(null);
  const openProviderPickerRef = useRef<(() => Promise<void>) | null>(null);
  const undoStack = useRef<ConversationSnapshot[]>([]);
  const redoStack = useRef<ConversationSnapshot[]>([]);
  const llmMessages = useRef<LLMMessage[]>([{ role: 'system', content: getSystemPromptForProvider(provider) }]);
  const ledgerRef = useRef<IterationLedger>(new IterationLedger());
  const circuitBreakerRef = useRef<CircuitBreaker>(makeCircuitBreaker());
  const smartRoutingConfigRef = useRef<SmartRoutingConfig>({
    ...getDefaultSmartRoutingConfig(),
    ...config.get('routing'),
    enabled: config.get('routing')?.enabled ?? false,
    costSensitivity: config.get('routing')?.costSensitivity ?? 0.3,
  });

  // -- Derived --------------------------------------------------------------
  // Resolve the true serving provider. An explicitly-selected provider with no
  // credential must NOT silently fall back (#217): keep the status bar honest
  // (show the real, unconfigured selection — not a provider that won't serve)
  // and surface the fix once, keeping the UI alive so the user can /setup or
  // /config set. 'auto' with no keys degrades to 'auto' for display.
  let actualProvider: LLMProvider;
  let providerErrorMessage: string | undefined;
  try {
    actualProvider = selectProvider(provider);
  } catch (err) {
    providerErrorMessage = err instanceof Error ? err.message : String(err);
    actualProvider = err instanceof ProviderUnavailableError ? err.provider : 'auto';
  }
  // Only let lastRoute override actualProvider/actualModel during an active
  // inference turn (e.g. /once override) or when it matches the current
  // session provider/model — never let a stale route hijack /model list.
  const matchingRoute = lastRoute?.selected && (isRunningTurn || lastRoute.requested.provider === provider && lastRoute.requested.model === (model ?? null)) ? lastRoute.selected : undefined;
  if (matchingRoute) actualProvider = matchingRoute.provider;
  const actualModel = matchingRoute?.model || model || DEFAULT_MODELS[actualProvider];
  const isModalActive = modal.hasRenderableModal || approval.pending !== null;
  const contextPercentage = Math.round((stats.contextTokens / getModelContextLimit(actualProvider, actualModel)) * 100);
  const resolvedBreakerHealth = config.get('circuitBreakersEnabled') !== false ? breakerHealth : undefined;

  // Surface a provider-credential problem once per unique message (per session).
  useEffect(() => {
    if (providerErrorMessage && surfacedProviderErrorRef.current !== providerErrorMessage) {
      surfacedProviderErrorRef.current = providerErrorMessage;
      addMessage('system', `[!] ${providerErrorMessage}`);
    }
  }, [providerErrorMessage, addMessage]);

  // -- Core helpers ---------------------------------------------------------
  const selection: ResolvedPreference = { provider, model, sources: modelState.sources, warnings: modelState.warnings };
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  useEffect(() => { for (const warning of modelState.warnings) addMessage('system', warning); }, [modelState.warnings, addMessage]);

  const handleEditQueuedMessage = useCallback((index: number, newMsg: string) => {
    try {
      setQueuedMessages(previous => previous.flatMap((message, i) => i !== index ? [message]
        : newMsg ? [{ ...createSubmission(newMsg, message.base), id: message.id }] : []));
      addMessage('system', `${newMsg ? 'Updated' : 'Deleted'} queued message #${index + 1}`);
    } catch (error) { addMessage('error', error instanceof Error ? error.message : 'Cannot edit queued message'); }
  }, [addMessage, setQueuedMessages]);

  const validateAndRepairMessages = useCallback(() => {
    return validateAndRepairMessagesImpl({ llmMessages, addMessage, debugLog } as AgentContext);
  }, [addMessage]);

  // Estimate context tokens (conservative: ~2.5 chars/token + 1.35x overhead)
  const estimateContextTokens = useCallback(() => {
    let chars = 0;
    let msgCount = 0;
    for (const msg of llmMessages.current) {
      msgCount++;
      if (typeof msg.content === 'string') {
        chars += msg.content.length;
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === 'text') {
            chars += block.text.length;
          } else if (block.type === 'image') {
            chars += 1000; // Images count as ~250 tokens
          }
        }
      }
      if (msg.toolCalls) {
        for (const tool of msg.toolCalls) {
          chars += JSON.stringify(tool.arguments || {}).length;
        }
      }
    }
    return Math.round((chars / 2.5) * 1.35 + msgCount * 50);
  }, []);

  const saveUndoState = useCallback(() => {
    undoStack.current.push({
      messages: [...messages],
      llmMessages: [...llmMessages.current],
      timestamp: new Date(),
    });
    if (undoStack.current.length > MAX_UNDO_HISTORY) {
      undoStack.current.shift();
    }
    redoStack.current = [];
  }, [messages]);

  // -- Agent / command context builders ------------------------------------
  const buildAgentContext = useCallback((): AgentContext => ({
    provider, model, mode, confirmMode, confirmCritical, autoRoute, actualProvider, actualModel,
    approvals: approval.store,
    approve: (decision, signal) => !confirmMode && !confirmCritical ? Promise.resolve('allow')
      : decision.request ? approval.request(decision.request, signal) : Promise.resolve('reject'),
    preferenceSources: modelState.sources,
    onCheckpoint: (messages, status) => {
      const cursor = conversationCursor.current;
      if (!cursor || cursor.sessionId !== sessionRef.current?.id) throw new Error('Session recovery unavailable; start /new before continuing.');
      const snapshot = storage.saveSessionConversation(cursor.sessionId, messages, { expectedRevision: cursor.revision, status });
      cursor.revision = snapshot.revision;
      RunLog.open(cursor.sessionId).sessionCheckpoint({ revision: snapshot.revision, status: snapshot.status, messageCount: snapshot.messages.length, checksum: snapshot.checksum });
    },
    stats: stats.stats,
    ledger: ledgerRef.current,
    circuitBreaker: circuitBreakerRef.current || undefined,
    smartRouteActive,
    smartRoutingConfig: smartRoutingConfigRef.current,
    onRoute: setLastRoute,
    setBreakerHealth,

    setStats: stats.setStats,
    setStreamingResponse,
    setThinkingState,
    setActivityState,
    setContextTokens: stats.setContextTokens,
    setIsProcessing,
    setEditingQueueIndex,
    setLoopIteration: loop.setLoopIteration,
    setLoopActive,

    llmMessages,
    loopCancelledRef,
    sessionRef,

    addMessage,
    estimateContextTokens,
    validateAndRepairMessages,

    debugLog,
  }), [approval.store, approval.request, provider, model, modelState.sources, mode, confirmMode, confirmCritical, autoRoute, smartRouteActive, actualProvider, actualModel,
    stats.stats, stats.setStats, stats.setContextTokens, setBreakerHealth, setStreamingResponse,
    setThinkingState, setActivityState, setIsProcessing, setQueuedMessages, setEditingQueueIndex,
    loop.setLoopIteration, setLoopActive, addMessage, estimateContextTokens, validateAndRepairMessages]);
  const agentContextRef = useRef(buildAgentContext);
  agentContextRef.current = buildAgentContext;

  const runSubmission = useCallback(async (first: Submission, signal: AbortSignal, modeOverride?: Mode) => {
    setIsRunningTurn(true);
    try {
      const outcome = await drainSubmissions(first, {
        signal,
        next: () => {
          const next = queuedMessagesRef.current[0];
          if (next) { setQueuedMessages(previous => previous.slice(1)); setEditingQueueIndex(null); }
          return next;
        },
        run: async submission => {
          const activeCwd = sessionRef.current?.projectPath ?? process.cwd();
          const { text, files } = parseFileReferences(submission.prompt, activeCwd);
          addMessage('user', files.length ? `${text}\nAttached: ${formatFileInfo(files)}` : submission.prompt);
          let content: MessageContent = submission.prompt;
          if (files.length) {
            // Retain attached images; the shared router validates discovered vision
            // support before inference instead of a static provider-name guess.
            const prepared = processFilesForMessage(text || submission.prompt, files, true);
            content = prepared.content;
            for (const warning of prepared.warnings) addMessage('system', warning);
          }
          if (fleetActive()) fleetPostMessage(text || submission.prompt);
          return runAgentImpl({ ...agentContextRef.current(), signal, ...(submission.id === first.id && modeOverride ? { mode: modeOverride } : {}), provider: submission.selection.provider,
            model: submission.selection.model, preferenceSources: submission.selection.sources }, content);
        },
      });
      if (outcome === 'limit' && queuedMessagesRef.current.length) addMessage('system', 'Processed 100 turns; remaining queued work is paused. Submit a new turn to continue.');
      return outcome === 'empty';
    } finally {
      setIsRunningTurn(false);
    }
  }, [addMessage, setQueuedMessages, setEditingQueueIndex]);

  const runAgent = useCallback(async (submission: Submission, modeOverride?: Mode) => {
    await turnController.current.run(async signal => { await runSubmission(submission, signal, modeOverride); });
  }, [runSubmission]);

  const runLoop = useCallback(async (prompt: string, maxIter: number, completionPromise?: string) => {
    setIsRunningTurn(true);
    try {
      await turnController.current.run(signal => runLoopImpl({ ...buildAgentContext(), signal, afterLoopTurn: async () => {
        const next = queuedMessagesRef.current[0];
        if (!next) return true;
        setQueuedMessages(previous => previous.slice(1)); setEditingQueueIndex(null);
        return runSubmission(next, signal);
      } }, prompt, maxIter, completionPromise));
    } finally {
      setIsRunningTurn(false);
    }
  }, [buildAgentContext, runSubmission, setQueuedMessages, setEditingQueueIndex]);

  const runGoal = useCallback(async (goal: string, options: GoalRunOptions) => {
    setIsRunningTurn(true);
    try {
      await turnController.current.run(signal => runGoalImpl({ ...buildAgentContext(), signal, afterLoopTurn: async () => {
        const next = queuedMessagesRef.current[0];
        if (!next) return true;
        setQueuedMessages(previous => previous.slice(1)); setEditingQueueIndex(null);
        return runSubmission(next, signal);
      } }, goal, options));
    } finally {
      setIsRunningTurn(false);
    }
  }, [buildAgentContext, runSubmission, setQueuedMessages, setEditingQueueIndex]);

  const handleFleetInstruction = useCallback((instruction: string) => {
    if (isProcessingRef.current) {
      try { setQueuedMessages(prev => [...prev, createSubmission(instruction, selectionRef.current)]); }
      catch (error) { addMessage('error', error instanceof Error ? error.message : 'Cannot queue instruction'); }
    } else {
      void inputSubmitRef.current?.(instruction);
    }
  }, [setQueuedMessages, addMessage]);

  const buildCommandContext = useCallback((): CommandContext => ({
    onWorkflowProgress,workflowHudMode,setWorkflowHudMode,
    toolOutputs: transcript.toolOutputs,
    showToolOutput: output => { modal.setToolOutput(output); modal.setModalMode('tool-output'); },
    approvals: approval.store,
    approve: (decision,signal) => !confirmMode && !confirmCritical ? Promise.resolve('allow')
      : decision.request ? approval.request(decision.request,signal) : Promise.resolve('reject'),
    cancelActiveTurn: () => turnController.current.cancel(),
    provider, actualProvider, actualModel, model, mode, confirmMode, confirmCritical,
    reloadDefaults: modelState.reload,
    conversationCursor,
    clearQueued: () => { setQueuedMessages([]); setEditingQueueIndex(null); },
    submitOnce: async input => { inputSubmitRef.current?.(input); },
    messages, stats: stats.stats, loopActive, isProcessing, thinkingState, streamingResponse,
    queuedMessages: queuedMessages.map(message => message.text), debugEnabled: isDebugEnabled(), modalMode: modal.modalMode,
    ledger: ledgerRef.current,

    setProvider: (p: LLMProvider) => { setLastRoute(undefined); setProvider(p); },
    setModel: (m: string | undefined) => { setLastRoute(undefined); setModel(m); },
    onRoute: setLastRoute,
    setMode, setConfirmMode: modelState.setConfirmMode, setConfirmCritical: modelState.setConfirmCritical,
    setMessages,
    setStats: stats.setStats,
    setModalMode: modal.setModalMode as (m: string) => void,
    setAvailableModels: modal.setAvailableModels,
    setLoopActive,
    setLoopPrompt: loop.setLoopPrompt,
    setLoopMaxIterations: loop.setLoopMaxIterations,
    setLoopCompletionPromise: loop.setLoopCompletionPromise,
    setLoopIteration: loop.setLoopIteration,
    setContextTokens: stats.setContextTokens,
    setDebugEnabled,

    llmMessages,
    undoStack,
    redoStack,
    loopCancelledRef,
    sessionRef,

    addMessage,
    estimateContextTokens,
    runLoop,
    runGoal,
    startFleetPolling: () => { fleetStartPolling(handleFleetInstruction); },
    openProviderPicker: () => openProviderPickerRef.current?.(),
  }), [onWorkflowProgress,workflowHudMode,approval.store, approval.request, transcript.toolOutputs, provider, modelState.reload, actualProvider, actualModel, model, mode, confirmMode, confirmCritical, messages, stats.stats, stats.setStats,
    stats.setContextTokens, loopActive, isProcessing, thinkingState, streamingResponse, queuedMessages,
    modal.modalMode, modal.setModalMode, modal.setToolOutput, modal.setAvailableModels, setProvider, setModel, setMode, modelState.setConfirmMode, modelState.setConfirmCritical,
    setMessages, setLoopActive, loop.setLoopPrompt, loop.setLoopMaxIterations, loop.setLoopCompletionPromise,
    loop.setLoopIteration, addMessage, estimateContextTokens, runLoop, runGoal, handleFleetInstruction]);

  const buildCommandContextRef = useRef(buildCommandContext);
  buildCommandContextRef.current = buildCommandContext;

  const handleCommandWrapped = useCallback(async (cmd: string): Promise<void> => {
    const parts = cmd.trim().split(/\s+/);
    const controlled = ['/provider', '/model', '/defaults', '/permissions', '/auto', '/new', '/resume', '/branch', '/checkout', '/diff', '/replay', '/export', '/import'].includes(parts[0]!.toLowerCase()) || parts[0] === '/doctor' && parts.includes('--probe')
      || parts[0]!.toLowerCase()==='/run'&&!!parts[1]&&!['list','status','replay','cancel'].includes(parts[1]!) || parts[0]!.toLowerCase()==='/agents'&&(parts[1]==='retry'||parts[1]==='fanout')
      || parts[0]!.toLowerCase()==='/orchestrate'&&!['list','status','proposal','replay','cancel'].includes(parts[1]??'');
    try {
      const orchestration=parts[0]!.toLowerCase()==='/agents'?await import('../../orchestration/index.js'):undefined;
      if(orchestration?.isSpawnArgs(orchestration.parseOrchestrationArgs(cmd.slice(parts[0]!.length)))){
        setIsProcessing(true);
        try{await turnController.current.join(signal=>handleCommand(cmd,{...buildCommandContextRef.current(),isProcessing:false,signal}));}
        finally{if(!turnController.current.busy)setIsProcessing(false);}
      } else if (controlled) {
        if (turnController.current.busy) { addMessage('error', 'Wait for the active operation or cancel it before starting another operation or changing settings.'); return; }
        setIsProcessing(true);
        try { await turnController.current.run(signal => handleCommand(cmd, { ...buildCommandContextRef.current(), isProcessing: false, signal })); }
        finally { if (!turnController.current.busy) setIsProcessing(false); }
      } else await handleCommand(cmd, buildCommandContextRef.current());
    } catch (error) {
      if (!isCancellation(error)) addMessage('error', error instanceof Error ? error.message : 'Command failed');
    }
  }, [addMessage, setIsProcessing]);

  // Register the interactive REPL slash-command runner so the assistant's
  // `run_cli_command` tool can wire up allowlisted commands (e.g. `/goal --last`,
  // `/bug`, `/provider`, `/mcp`, `/skills`) when users ask in free-form language.
  useEffect(() => {
    return registerCliCommandRunner(async (cmd: string) => {
      const captured: string[] = [];
      const baseCtx = buildCommandContextRef.current();
      const captureCtx = {
        ...baseCtx,
        isProcessing: false,
        addMessage: (type: Parameters<typeof baseCtx.addMessage>[0], content: string) => {
          captured.push(content);
          baseCtx.addMessage(type, content);
        },
      };
      if (/^\/goal(?:\s|$)/i.test(cmd) && !/^\/goal\s+stop$/i.test(cmd.trim())) {
        // Defer starting a new goal loop until the current tool turn completes.
        setTimeout(() => {
          void handleCommand(cmd, { ...buildCommandContextRef.current(), isProcessing: false });
        }, 50);
        return { ok: true, output: `Scheduled ${cmd} to start immediately after this turn.` };
      }
      await handleCommand(cmd, captureCtx);
      return { ok: true, output: captured.join('\n') || `Executed ${cmd}.` };
    });
  }, []);

  // -- Submit (routing) -----------------------------------------------------
  // The input-widget concerns (history, clearing) live in InputRegion; this is
  // the content-processing half of the original handleSubmit.
  const onSubmitMessage = useCallback(async (trimmed: string) => {
    if (/^(exit|quit)$/i.test(trimmed)) {
      await handleCommandWrapped('/exit');
      return;
    }

    if (trimmed.startsWith('/') && !/^\/once(?:\s|$)/i.test(trimmed)) {
      await handleCommandWrapped(trimmed);
      return;
    }

    // ! prefix executes shell commands directly (async so the TUI stays responsive)
    if (trimmed.startsWith('!')) {
      const shellCmd = trimmed.slice(1).trim();
      if (shellCmd) {
        addMessage('system', `$ ${shellCmd}`);
        try {
          const { exec } = await import('child_process');
          const { promisify } = await import('util');
          const execAsync = promisify(exec);
          const activeCwd = sessionRef.current?.projectPath ?? process.cwd();
          const { stdout, stderr } = await execAsync(shellCmd, {
            cwd: activeCwd,
            encoding: 'utf-8',
            timeout: 30000,
            maxBuffer: 10 * 1024 * 1024,
          });
          const output = (stdout || stderr || '').trim();
          addMessage('system', output || '(no output)');
        } catch (err: unknown) {
          const execErr = err as { stderr?: string; message?: string };
          addMessage('error', execErr.stderr?.trim() || execErr.message || String(err));
        }
      }
      return;
    }

    let submission: Submission;
    try { submission = createSubmission(trimmed, selectionRef.current); }
    catch (error) { addMessage('error', error instanceof Error ? error.message : 'Invalid prompt'); return; }
    if (mode === 'hybrid') {
      const complexity = detectComplexity(submission.prompt);
      if (complexity.isComplex) {
        modal.setPendingComplexPrompt({ prompt: submission.prompt, submission, complexity });
        modal.setModalMode('complexity-warning');
        return;
      }
    }
    saveUndoState();
    setIsProcessing(true);
    try { await runAgent(submission); }
    catch (error) { if (!isCancellation(error)) addMessage('error', error instanceof Error ? error.message : 'Turn failed'); }
    finally {
      if (!turnController.current.busy) { setIsProcessing(false); setThinkingState(null); setStreamingResponse(''); }
    }
  }, [handleCommandWrapped, runAgent, addMessage, saveUndoState, mode, modal, setIsProcessing, setThinkingState, setStreamingResponse]);

  // -- Input action handlers ------------------------------------------------
  const handleQueueMessage = useCallback((msg: string) => {
    try { setQueuedMessages(prev => [...prev, createSubmission(msg, selectionRef.current)]); }
    catch (error) { addMessage('error', error instanceof Error ? error.message : 'Cannot queue message'); return; }
    addMessage('system', `Queued: "${msg.substring(0, 50)}${msg.length > 50 ? '...' : ''}"`);
  }, [addMessage, setQueuedMessages]);

  const handleEscape = useCallback(() => {
    if (isProcessing) {
      turnController.current.cancel();
      loopCancelledRef.current = true;
      setThinkingState(null);
      setStreamingResponse('');
      setActivityState(null);
      setLoopActive(false);
      setEditingQueueIndex(null);
      addMessage('system', '⏹ Cancellation requested. Waiting for active work to stop.');
    } else if (modal.modalMode !== 'none') {
      modal.closeModal();
    } else {
      addMessage('system', 'Press Ctrl+C again to quit, or /exit.');
    }
  }, [isProcessing, modal, addMessage, setIsProcessing, setThinkingState, setStreamingResponse, setActivityState,
    setLoopActive, setEditingQueueIndex]);

  const handleExit = useCallback(() => { turnController.current.cancel(); exit(); }, [exit]);

  const handleDirectSend = useCallback((msg: string) => {
    let submission: Submission;
    try { submission = createSubmission(msg, selectionRef.current); }
    catch (error) { addMessage('error', error instanceof Error ? error.message : 'Invalid prompt'); return; }
    addMessage('system', 'Interrupting the active turn before sending the new message...');
    loopCancelledRef.current = true;
    void turnController.current.replace(async signal => {
      setIsProcessing(true); setEditingQueueIndex(null); saveUndoState();
      await runSubmission(submission, signal);
    }).catch(error => {
      if (!isCancellation(error)) addMessage('error', error instanceof Error ? error.message : 'Turn failed');
    }).finally(() => {
      if (!turnController.current.busy) { setIsProcessing(false); setThinkingState(null); setStreamingResponse(''); setEditingQueueIndex(null); }
    });
  }, [addMessage, runSubmission, saveUndoState, setIsProcessing, setThinkingState, setStreamingResponse, setEditingQueueIndex]);

  // -- Modal handlers -------------------------------------------------------
  const handleModelSelect = useCallback((selectedModel: string) => {
    modal.closeModal();
    void handleCommandWrapped(`/model ${selectedModel}`);
  }, [handleCommandWrapped, modal]);

  const handleModalCancel = useCallback(() => {
    modal.closeModal();
  }, [modal]);

  const handleUpgradeConfirm = useCallback(async () => {
    modal.closeModal();
    addMessage('system', 'Upgrading...');
    try {
      const { performUpgrade } = await import('../../version-check.js');
      const success = await performUpgrade();
      if (success) {
        addMessage('system', 'Upgrade complete! Restarting...');
        requestSelfRestart(process.argv.slice(1));
        exit();
        return;
      }
      addMessage('error', 'Upgrade failed. Try: npm install -g @calliopelabs/cli@latest');
    } catch (e) {
      addMessage('error', `Upgrade failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, [addMessage, modal, exit]);

  const openProviderPicker = useCallback(async () => {
    modal.setProviderEntries(await providerChoices());
    modal.setModalMode('provider');
  }, [modal]);

  useEffect(() => { openProviderPickerRef.current = openProviderPicker; }, [openProviderPicker]);

  const handleProviderSelect = useCallback((entry: ProviderEntry) => {
    if (entry.configured) {
      modal.closeModal();
      void handleCommandWrapped(`/provider ${entry.id}`);
      return;
    }
    modal.setPendingSetupProvider(entry); modal.setModalMode('api-key-setup');
  }, [handleCommandWrapped, modal]);

  const handleProviderCancel = useCallback(() => {
    modal.closeModal();
  }, [modal]);

  const handleApiKeySubmit = useCallback((value: string) => {
    const entry = modal.pendingSetupProvider;
    if (!entry) {
      modal.closeModal();
      return;
    }
    try {
      if (entry.id === 'ollama') {
        config.setProviderCred('ollama', { baseUrl: value });
      } else if (entry.id === 'openai-compat') {
        config.setProviderCred(entry.id, { baseUrl: value });
      } else if (entry.id === 'bedrock') {
        process.env.AWS_PROFILE = value;
        delete process.env.AWS_ACCESS_KEY_ID;
        delete process.env.AWS_SECRET_ACCESS_KEY;
        delete process.env.AWS_SESSION_TOKEN;
        addMessage('system', `AWS_PROFILE=${value} set for this session. Add to shell rc to persist.`);
      } else {
        config.setProviderCred(entry.id, { apiKey: value });
      }
      addMessage('system', `Configured ${entry.label}. Checking model discovery...`);
      void handleCommandWrapped(`/provider ${entry.id}`);
    } catch (e) {
      addMessage('error', `Failed to configure ${entry.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
    modal.closeModal();
  }, [addMessage, handleCommandWrapped, modal]);

  const handleApiKeyCancel = useCallback(() => {
    modal.closeModal();
  }, [modal]);

  // -- Session-selector / resume handlers -----------------------------------
  const handleSessionSelect = useCallback((session: SessionInfo) => {
    modal.closeModal();
    void handleCommandWrapped(`/resume ${session.id}`);
  }, [handleCommandWrapped, modal]);

  const handleSessionDelete = useCallback((session: SessionInfo) => {
    if (storage.deleteSession(session.id)) {
      addMessage('system', `Deleted session: ${session.projectName}`);
      modal.setAvailableSessions(prev => prev.filter(s => s.id !== session.id));
    } else {
      addMessage('error', `Failed to delete session: ${session.projectName}`);
    }
  }, [addMessage, modal]);

  const handleSessionResume = useCallback(() => {
    modal.closeModal();
    void handleCommandWrapped('/resume');
  }, [handleCommandWrapped, modal]);

  const handleSessionResumeNew = useCallback(() => {
    modal.closeModal();
    void handleCommandWrapped('/new');
  }, [handleCommandWrapped, modal]);

  // -- Complexity-warning handlers ------------------------------------------
  const handleComplexityProceed = useCallback(async () => {
    const submission = modal.pendingComplexPrompt?.submission;
    modal.closeModal();
    if (!submission) return;

    saveUndoState();
    setIsProcessing(true);
    try {
      await runAgent(submission);
    } catch (error) {
      if (!isCancellation(error)) addMessage('error', error instanceof Error ? error.message : 'Turn failed');
    } finally {
      if (!turnController.current.busy) { setIsProcessing(false); setThinkingState(null); setStreamingResponse(''); }
    }
  }, [modal, saveUndoState, addMessage, runAgent, setIsProcessing, setThinkingState, setStreamingResponse]);

  const handleComplexityPlan = useCallback(() => {
    const submission = modal.pendingComplexPrompt?.submission;
    modal.closeModal();
    if (!submission) return;

    setMode('plan');
    addMessage('system', 'Switched to Plan mode - I\'ll describe what I would do without executing.');
    saveUndoState();
    setIsProcessing(true);
    void runAgent(submission, 'plan')
      .catch(error => { if (!isCancellation(error)) addMessage('error', error instanceof Error ? error.message : 'Turn failed'); })
      .finally(() => {
        if (!turnController.current.busy) { setIsProcessing(false); setThinkingState(null); setStreamingResponse(''); }
      });
  }, [modal, setMode, saveUndoState, addMessage, runAgent, setIsProcessing, setThinkingState, setStreamingResponse]);

  const handleComplexityCancel = useCallback(() => {
    modal.closeModal();
    addMessage('system', 'Operation cancelled.');
  }, [modal, addMessage]);

  const handleKeybindingsClose = useCallback(() => {
    modal.closeModal();
  }, [modal]);

  // -- Session reset (replaces the old full-remount reset) ------------------
  const resetSession = useCallback(() => {
    approval.cancel();
    setWorkflows([]);
    setLastRoute(undefined);
    proc.reset();
    transcript.reset();
    stats.reset();
    modelState.reset();
    modal.reset();
    queue.reset();
    loop.reset();
    llmMessages.current = [{ role: 'system', content: getSystemPromptForProvider(actualProvider) }];
    undoStack.current = [];
    redoStack.current = [];
    ledgerRef.current.reset();
    resetContextWarnings();
  }, [approval.cancel, proc, transcript, stats, modelState, modal, queue, loop, actualProvider]);

  // -- Mount initialization -------------------------------------------------
  useSessionInit({ sessionRef, conversationCursor, ledgerRef, llmMessages, addMessage, onFleetInstruction: handleFleetInstruction });

  // -- Region prop bags -----------------------------------------------------
  // Plain objects (not memoized): TerminalChat spreads them, so each region's
  // React.memo compares individual props — all of which are stable values or
  // stable useCallback refs when unchanged. This also keeps module-level reads
  // (debugEnabled) fresh on every render, matching the original.
  const transcriptProps: TranscriptRegionProps = {
    messages, collapseSettings, clearCount, isProcessing, thinkingState, streamingResponse, activityState,
    debugEnabled: isDebugEnabled(), mode, queuedCount: queuedMessages.length,
  };

  const statusProps: StatusRegionProps = {
    provider: actualProvider, model: actualModel, mode, stats: stats.stats,
    contextTokens: stats.contextTokens, breakerHealth: resolvedBreakerHealth, smartRouteActive, confirmMode, confirmCritical, width,
  };

  const queuedMessageTexts = useMemo(() => queuedMessages.map(message => message.text), [queuedMessages]);
  const handleApprovalAnswer = useCallback(
    (id: string, choice: Parameters<typeof approval.answer>[1]) => {
      if (approval.answer(id, choice) && choice === 'cancelled') turnController.current.cancel();
    },
    [approval.answer],
  );

  const inputProps: InputRegionProps = {
    onSubmitMessage, submitRef: inputSubmitRef, disabled: isModalActive, isProcessing,
    queuedCount: queuedMessages.length, queuedMessages: queuedMessageTexts, editingQueueIndex,
    onQueueMessage: handleQueueMessage, onEditQueuedMessage: handleEditQueuedMessage,
    onSetEditingQueueIndex: setEditingQueueIndex, onDirectSend: handleDirectSend,
    onEscape: handleEscape, onExit: handleExit, onCycleMode: cycleMode,
    currentMode: mode,
    activeProvider: provider !== 'auto' ? provider : actualProvider,
    contextPercentage, cwd: process.cwd(),
  };

  const modalProps: ModalHostProps = {
    toolOutput: modal.toolOutput,
    pendingApproval: approval.pending,
    onApprovalAnswer: handleApprovalAnswer,
    modalMode: approval.pending ? 'confirm' : modal.modalMode,
    availableModels: modal.availableModels,
    modelProvider: provider !== 'auto' ? provider : actualProvider,
    onModelSelect: handleModelSelect, onModalCancel: handleModalCancel,
    availableSessions: modal.availableSessions, onSessionSelect: handleSessionSelect, onSessionDelete: handleSessionDelete,
    latestVersion: modal.latestVersion, onUpgradeConfirm: handleUpgradeConfirm,
    previousSession: modal.previousSession, onSessionResume: handleSessionResume, onSessionResumeNew: handleSessionResumeNew,
    pendingComplexPrompt: modal.pendingComplexPrompt, onComplexityProceed: handleComplexityProceed,
    onComplexityPlan: handleComplexityPlan, onComplexityCancel: handleComplexityCancel,
    onKeybindingsClose: handleKeybindingsClose,
    providerEntries: modal.providerEntries, onProviderSelect: handleProviderSelect, onProviderCancel: handleProviderCancel,
    pendingSetupProvider: modal.pendingSetupProvider, onApiKeySubmit: handleApiKeySubmit, onApiKeyCancel: handleApiKeyCancel,
  };

  return {
    width,
    resetSession,
    transcript: transcriptProps,
    workflow: {workflows,mode:workflowHudMode,width},
    status: statusProps,
    input: inputProps,
    modal: modalProps,
  };
}
