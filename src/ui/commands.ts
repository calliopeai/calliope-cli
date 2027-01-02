/**
 * UI Module - Command Handler
 *
 * Handles the slash commands exposed by the TUI. The surface is intentionally
 * small: see COMMAND_NAMES for the canonical list. Legacy/verbose commands have
 * been folded into subcommands of the survivors (e.g. /models -> /model list,
 * /add-dir -> /scope add, /set -> /config set, /breakloop -> /loop stop).
 */

import * as fs from 'fs';
import * as path from 'path';
import React from 'react';
import * as config from '../config.js';
import { MODE_CONFIG } from '../types.js';
import { getSystemPromptForProvider } from '../local-model.js';
import * as storage from '../storage.js';
import * as mcp from '../mcp.js';
import * as skills from '../skills.js';
import * as summarization from '../summarization.js';
import { addToScope, removeFromScope, getScopeSummary, getScopeDetails, resetScope } from '../scope.js';
import { fleetConfigured, fleetActive, fleetStatus, fleetEnable, fleetDisable, fleetPostMessage } from '../fleet.js';
import { getTerminalImageInfo, getImageModeLabel } from '../terminal-image.js';
import { resetContextWarnings } from './context.js';
import * as memory from '../memory.js';
import { getBudgetCaps, hasBudgetCaps, loadProjectSpend } from '../budget.js';
import type { IterationLedger } from '../iteration-ledger.js';
import {
  resolveIterationLimit,
  formatIterationLimit,
  isFiniteIterationLimit,
} from '../iteration-limit.js';
import type { Message as LLMMessage, LLMProvider, Mode } from '../types.js';
import { getModelContextLimit } from '../model-detection.js';
import type { ModelInfo } from '../model-detection.js';
import type { Session } from '../storage.js';
import type { UIMessage, SessionStats, ThinkingState, ConversationSnapshot } from './types.js';
import { formatHelp, suggestSimilarCommands } from './help.js';
import {
  BUG_REPL_USAGE,
  buildBugReportIssue,
  parseBugCommand,
  submitBugReportViaGh,
  type BugTelemetryLevel,
} from '../bug-report.js';
import { getVersion } from '../version-check.js';
import {
  GOAL_COMPLETE_MARKER,
  GOAL_REPL_USAGE,
  extractLastAssistantText,
  formatGoalStartSummary,
  parseGoalCommand,
  resolveGoalFromLast,
  type GoalRunOptions,
} from '../goal-mode.js';

// ============================================================================
// Command registry
// ============================================================================

/**
 * Canonical list of every slash-command label handled by the switch in
 * handleCommand(). Tests assert this stays in lockstep with the switch and a
 * superset of the completion roots. `/quit` is the sole alias (of `/exit`);
 * `/fleet` is flag-gated in completions but always handled here.
 */
export const COMMAND_NAMES = [
  '/help',
  '/status',
  '/clear',
  '/exit',
  '/quit',
  '/model',
  '/provider',
  '/doctor',
  '/permissions',
  '/auto',
  '/tools',
  '/run',
  '/orchestrate',
  '/panel',
  '/brain',
  '/kg',
  '/improve',
  '/agents',
  '/tasks',
  '/defaults',
  '/once',
  '/mode',
  '/undo',
  '/rewind',
  '/export',
  '/import',
  '/branch',
  '/checkout',
  '/diff',
  '/replay',
  '/resume',
  '/new',
  '/sessions',
  '/compact',
  '/scope',
  '/memory',
  '/mcp',
  '/skills',
  '/config',
  '/setup',
  '/trust',
  '/cost',
  '/goal',
  '/loop',
  '/restore',
  '/bug',
  '/debug',
  '/fleet',
] as const;

// ============================================================================
// CommandContext
// ============================================================================

export interface CommandContext {
  onWorkflowProgress?: (progress:import('../orchestration/progress.js').CoordinatorProgress)=>void;
  workflowHudMode?: import('./workflow-progress.js').WorkflowHudMode;
  setWorkflowHudMode?: (mode:import('./workflow-progress.js').WorkflowHudMode)=>void;
  toolOutputs?: () => import('../sessions/index.js').CapturedToolOutput[];
  showToolOutput?: (output: import('../sessions/index.js').CapturedToolOutput) => void;
  approvals?: import('../approvals/index.js').ApprovalStore;
  approve?: (decision:import('../runtime/types.js').PermissionDecision,signal?:AbortSignal)=>Promise<import('../approvals/index.js').ApprovalChoice>;
  signal?: AbortSignal;
  conversationCursor?: React.MutableRefObject<{ sessionId: string; revision: string | null } | null>;
  clearQueued?: () => void;
  provider?: LLMProvider;
  submitOnce?: (input: string) => Promise<void>;
  reloadDefaults?: (cwd: string) => void;
  // Current state
  actualProvider: LLMProvider;
  actualModel: string;
  model: string | undefined;
  mode: Mode;
  confirmMode: boolean;
  confirmCritical?: boolean;
  messages: UIMessage[];
  stats: SessionStats;
  loopActive: boolean;
  isProcessing: boolean;
  thinkingState: ThinkingState | null;
  streamingResponse: string;
  queuedMessages: string[];
  debugEnabled: boolean;
  modalMode: string;
  ledger?: IterationLedger;

  // State setters
  setProvider: (p: LLMProvider) => void;
  setModel: (m: string | undefined) => void;
  onRoute?: (decision: import('../routing/types.js').RoutingDecision | undefined) => void;
  setMode: (m: Mode | ((prev: Mode) => Mode)) => void;
  setConfirmMode: (enabled: boolean) => void;
  setConfirmCritical?: (enabled: boolean) => void;
  setMessages: (msgs: UIMessage[]) => void;
  setStats: (s: SessionStats) => void;
  setModalMode: (m: string) => void;
  setAvailableModels: (m: ModelInfo[]) => void;
  setLoopActive: (v: boolean) => void;
  setLoopPrompt: (v: string) => void;
  setLoopMaxIterations: (v: number) => void;
  setLoopCompletionPromise: (v: string | undefined) => void;
  setLoopIteration: (v: number) => void;
  setContextTokens: (v: number) => void;
  setDebugEnabled: (v: boolean) => void;

  // Refs
  llmMessages: React.MutableRefObject<LLMMessage[]>;
  undoStack: React.MutableRefObject<ConversationSnapshot[]>;
  redoStack: React.MutableRefObject<ConversationSnapshot[]>;
  loopCancelledRef: React.MutableRefObject<boolean>;
  sessionRef: React.MutableRefObject<Session | null>;

  // Callbacks
  addMessage: (type: UIMessage['type'], content: string) => void;
  estimateContextTokens: () => number;
  runLoop: (prompt: string, maxIter: number, completionPromise?: string) => void;
  runGoal?: (goal: string, options: GoalRunOptions) => void;
  cancelActiveTurn?: () => void;
  startFleetPolling: () => void;
  openProviderPicker?: () => void | Promise<void>;
}

// Builds the full system prompt including memory context (project + global).
// dir should be the project directory for the active/resumed session; provider
// selects the compact (local) vs full (cloud) base prompt (feature 5).
function buildFullSystemPrompt(dir: string, provider: LLMProvider): string {
  const base = getSystemPromptForProvider(provider);
  const mem = memory.buildMemoryContext(dir);
  return mem.trim() ? base + '\n\n--- Project Context ---\n' + mem : base;
}

function getActiveProjectDir(ctx: Pick<CommandContext, 'sessionRef'>): string {
  return ctx.sessionRef.current?.projectPath ?? process.cwd();
}

/** Refresh the active prompt; a failed reload must not retain revoked context. */
function refreshProjectContext(ctx: CommandContext): void {
  ctx.reloadDefaults?.(getActiveProjectDir(ctx));
  let content = getSystemPromptForProvider(ctx.actualProvider);
  try {
    content = buildFullSystemPrompt(getActiveProjectDir(ctx), ctx.actualProvider);
  } finally {
    const messages = ctx.llmMessages.current;
    ctx.llmMessages.current = [{ role: 'system', content }, ...messages.filter(message => message.role !== 'system')];
    ctx.setContextTokens(ctx.estimateContextTokens());
  }
}

function formatSessionLogLimit(limit: number): string {
  return limit > 0 ? String(limit) : 'unlimited';
}

/**
 * Apply a `budget.*` config key. `off`/`none`/empty clears the cap. Throws on an
 * invalid number so the caller's try/catch surfaces the message.
 */
/** Policy is a security control, so a bad value clears nothing and is reported. */
function applyPolicyKey(field: 'command' | 'judgment' | 'judgmentProvider' | 'judgmentModel', value: string): string {
  const policy = { ...(config.get('policy') ?? {}) } as Record<string, unknown>;
  if (value === 'off' || value === 'none' || value === '') {
    delete policy[field];
    config.set('policy', policy);
    return `✓ policy.${field} cleared`;
  }
  if (field === 'judgmentProvider' && value !== 'typesafe' && value !== 'auto' && !config.getProviderNames().includes(value as never)) {
    throw new Error(`Unknown judgment provider "${value}" (a provider name, auto, or typesafe)`);
  }
  config.set('policy', { ...policy, [field]: value });
  return `✓ policy.${field} set`;
}

function applyBudgetKey(field: 'maxCostPerRun' | 'maxTokensPerRun' | 'maxCostPerProject', value: string): string {
  const budget = { ...(config.get('budget') ?? {}) } as Record<string, number>;
  if (value === 'off' || value === 'none' || value === '') {
    delete budget[field];
    config.set('budget', budget);
    return `✓ ${field} cleared`;
  }
  const num = Number(value);
  if (isNaN(num) || num < 0) {
    throw new Error(`${field} must be a non-negative number (or 'off' to clear)`);
  }
  budget[field] = field === 'maxTokensPerRun' ? Math.floor(num) : num;
  config.set('budget', budget);
  const unit = field === 'maxTokensPerRun' ? ' tokens' : ' USD';
  return `✓ ${field} set to ${budget[field]}${unit}`;
}

// ============================================================================
// handleCommand
// ============================================================================

export async function handleCommand(cmd: string, ctx: CommandContext): Promise<void> {
  const parts = cmd.split(/\s+/);
  const command = parts[0]!.toLowerCase();

  switch (command) {
    case '/help': {
      ctx.addMessage('system', formatHelp(parts[1], { fleetEnabled: fleetConfigured() }));
      break;
    }

    case '/brain':
    case '/kg': {
      const { runBrainCommand } = await import('../brain/index.js');
      const { parseOrchestrationArgs } = await import('../orchestration/index.js');
      await runBrainCommand(parseOrchestrationArgs(cmd.slice(parts[0]!.length)), { kg:parts[0]==='/kg', cwd:getActiveProjectDir(ctx), signal:ctx.signal, mode:ctx.mode, confirmation:ctx.confirmMode?'mutating':ctx.confirmCritical?'critical':'none', approve:ctx.approve?(decision)=>ctx.approve!(decision,ctx.signal):undefined, write:text=>ctx.addMessage('system',text.trimEnd()) });
      break;
    }
    case '/improve': {
      const { runImprovementCommand } = await import('../improvement/index.js');
      const { parseOrchestrationArgs } = await import('../orchestration/index.js');
      await runImprovementCommand(parseOrchestrationArgs(cmd.slice(parts[0]!.length)), { onProgress:ctx.onWorkflowProgress, cwd:getActiveProjectDir(ctx), signal:ctx.signal, mode:ctx.mode, source:'repl', approvals:ctx.approvals, confirmation:ctx.confirmMode?'mutating':ctx.confirmCritical?'critical':'none', approve:ctx.approve?(decision,signal)=>ctx.approve!(decision,signal??ctx.signal):undefined, write:text=>ctx.addMessage('system',text.trimEnd()) });
      break;
    }
    case '/orchestrate': {
      const { runGoalCommand } = await import('../goals/index.js');
      const { parseOrchestrationArgs } = await import('../orchestration/index.js');
      const goalArgs = parseOrchestrationArgs(cmd.slice(parts[0]!.length));
      if (goalArgs[0] === 'fanout') ctx.setWorkflowHudMode?.('agents');
      await runGoalCommand(goalArgs, { onProgress:ctx.onWorkflowProgress, cwd: getActiveProjectDir(ctx), signal: ctx.signal, mode: ctx.mode, source: 'repl', ...(ctx.provider?{preference:{provider:ctx.provider,...(ctx.model?{model:ctx.model}:{})}}:{}), approvals:ctx.approvals,confirmation:ctx.confirmMode?'mutating':ctx.confirmCritical?'critical':'none',approve:ctx.approve?(decision,signal)=>ctx.approve!(decision,signal??ctx.signal):undefined,write:text=>ctx.addMessage('system',text.trimEnd()) });
      break;
    }
    case '/run':
    case '/agents':
    case '/tasks': {
      const { runOrchestrationCommand, parseOrchestrationArgs } = await import('../orchestration/index.js');
      if(command==='/agents'&&parts[1]==='hud'){const mode=parts[2]??'agents';if(parts.length>3||!['agents','workflows','off'].includes(mode)){ctx.addMessage('error','Usage: /agents hud agents|workflows|off');return;}ctx.setWorkflowHudMode?.(mode as import('./workflow-progress.js').WorkflowHudMode);ctx.addMessage('system',`Workflow HUD: ${mode}.`);return;}
      if(command==='/agents'&&parts[1]==='fanout'){
        const { runGoalCommand } = await import('../goals/index.js');
        ctx.setWorkflowHudMode?.('agents');
        await runGoalCommand(parseOrchestrationArgs(cmd.slice(parts[0]!.length)), { onProgress:ctx.onWorkflowProgress, cwd: getActiveProjectDir(ctx), signal: ctx.signal, mode: ctx.mode, source: 'repl', ...(ctx.provider?{preference:{provider:ctx.provider,...(ctx.model?{model:ctx.model}:{})}}:{}), approvals:ctx.approvals,confirmation:ctx.confirmMode?'mutating':ctx.confirmCritical?'critical':'none',approve:ctx.approve?(decision,signal)=>ctx.approve!(decision,signal??ctx.signal):undefined,write:text=>ctx.addMessage('system',text.trimEnd()) });
        break;
      }
      await runOrchestrationCommand(command.slice(1) as 'run' | 'agents' | 'tasks', parseOrchestrationArgs(cmd.slice(parts[0]!.length)), { onProgress:ctx.onWorkflowProgress, cwd: getActiveProjectDir(ctx), signal: ctx.signal, mode: ctx.mode, source: 'repl', approvals:ctx.approvals,confirmation:ctx.confirmMode?'mutating':ctx.confirmCritical?'critical':'none',approve:ctx.approve?(decision,signal)=>ctx.approve!(decision,signal??ctx.signal):undefined,write: text => ctx.addMessage('system', text.trimEnd()) });
      break;
    }

    case '/tools': {
      const { handleToolOutputCommand } = await import('./tool-output-commands.js');
      handleToolOutputCommand(parts, ctx); break;
    }

    case '/auto':
    case '/permissions': {
      const setting = parts[1]?.toLowerCase();
      const enableAuto = command === '/auto' && setting === 'on'
        || command === '/permissions' && ['off', 'auto'].includes(setting ?? '');
      const enableAutoSafe = command === '/auto' && ['safe', 'critical'].includes(setting ?? '')
        || command === '/permissions' && ['critical', 'auto-safe'].includes(setting ?? '');
      const disableAuto = command === '/auto' && setting === 'off'
        || command === '/permissions' && ['on', 'ask'].includes(setting ?? '');
      if (enableAuto || enableAutoSafe || disableAuto) {
        if (enableAuto || enableAutoSafe) ctx.setMode('work');
        ctx.setConfirmMode(disableAuto);
        ctx.setConfirmCritical?.(enableAutoSafe);
        ctx.addMessage('system', enableAuto
          ? 'Auto mode ON — tool confirmation prompts are disabled for this REPL session. Project policy, scope, sandbox and orchestration authority still apply.'
          : enableAutoSafe
            ? 'Auto-Safe mode ON — non-critical tools run automatically; critical operations require confirmation. Project policy, scope, sandbox and orchestration authority still apply.'
            : 'Auto mode OFF — tool confirmation prompts are enabled.');
        break;
      }
      if (command === '/auto') {
        const label = ctx.confirmMode ? 'OFF' : ctx.confirmCritical ? 'SAFE (confirm critical only)' : 'ON';
        ctx.addMessage('system', `Auto mode ${label}. Use /auto on, /auto safe, or /auto off.`);
        break;
      }
      const { runPermissions } = await import('../approvals/index.js');
      await runPermissions(parts.slice(1), { cwd: getActiveProjectDir(ctx), sessionId: ctx.sessionRef.current?.id,
        store: ctx.approvals, signal: ctx.signal, write: text => ctx.addMessage('system', text.trimEnd()) });
      break;
    }

    case '/doctor': {
      const { diagnoseProviders, formatDoctor } = await import('../doctor.js');
      const { report, exitCode } = await diagnoseProviders(parts.slice(1), {
        signal: ctx.signal,
        onProgress: provider => ctx.addMessage('system', `Checking ${provider} model discovery...`),
      });
      ctx.addMessage(exitCode ? 'error' : 'system', parts.includes('--json') ? JSON.stringify(report) : formatDoctor(report));
      break;
    }

    case '/provider':
    case '/model':
    case '/defaults': {
      const { handleModelCommand } = await import('./model-commands.js');
      await handleModelCommand(cmd, ctx);
      break;
    }
    case '/once': {
      if (ctx.submitOnce) await ctx.submitOnce(cmd);
      else ctx.addMessage('error', 'Usage: /once [--provider <name>] [--model <id>] -- <prompt>');
      break;
    }

    case '/mode':
      if (parts[1] === 'auto') {
        ctx.setMode('work');
        ctx.setConfirmMode(false);
        ctx.setConfirmCritical?.(false);
        ctx.addMessage('system', 'Mode: * Auto — work mode with tool confirmation prompts disabled for this REPL session. Project policy, scope, sandbox and orchestration authority still apply.');
      } else if (parts[1] === 'auto-safe') {
        ctx.setMode('work');
        ctx.setConfirmMode(false);
        ctx.setConfirmCritical?.(true);
        ctx.addMessage('system', 'Mode: * Auto-Safe — work mode that runs non-critical tools automatically and prompts before critical operations. Project policy, scope, sandbox and orchestration authority still apply.');
      } else if (parts[1] && ['plan', 'hybrid', 'work'].includes(parts[1])) {
        const m = parts[1] as Mode;
        ctx.setMode(m);
        ctx.setConfirmMode(true);
        ctx.setConfirmCritical?.(false);
        ctx.addMessage('system', `Mode: ${MODE_CONFIG[m].icon} ${MODE_CONFIG[m].label} - ${MODE_CONFIG[m].description}`);
      } else {
        const currentConfig = MODE_CONFIG[ctx.mode];
        const currentLabel = ctx.confirmMode
          ? `${currentConfig.icon} ${currentConfig.label}`
          : ctx.confirmCritical ? '* Auto-Safe' : '* Auto';
        ctx.addMessage('system', `Mode: ${currentLabel}\nOptions: plan, hybrid, work, auto-safe, auto\nUse Shift+Tab to cycle modes`);
      }
      break;

    case '/clear':
      ctx.setMessages([]);
      ctx.llmMessages.current = [{ role: 'system', content: buildFullSystemPrompt(getActiveProjectDir(ctx), ctx.actualProvider) }];
      ctx.ledger?.reset();
      ctx.setStats({ inputTokens: 0, outputTokens: 0, cost: 0, messageCount: 0 });
      resetContextWarnings(); // Reset context warning state
      break;

    case '/undo': {
      if (ctx.undoStack.current.length === 0) {
        ctx.addMessage('system', 'Nothing to undo.');
        break;
      }

      // Save current state to redo stack
      ctx.redoStack.current.push({
        messages: [...ctx.messages],
        llmMessages: [...ctx.llmMessages.current],
        timestamp: new Date(),
      });

      // Restore previous state
      const prevState = ctx.undoStack.current.pop()!;
      ctx.setMessages(prevState.messages);
      ctx.llmMessages.current = prevState.llmMessages;
      ctx.setContextTokens(ctx.estimateContextTokens());

      ctx.addMessage('system', `✓ Undone (${ctx.undoStack.current.length} more available)`);
      break;
    }

    case '/rewind': {
      const sub = (parts[1] ?? '').toLowerCase();
      const { listCheckpoints, revertToLastCheckpoint } = await import('../checkpoint.js');
      if (sub === 'list') {
        const checkpoints = listCheckpoints();
        if (checkpoints.length === 0) {
          ctx.addMessage('system', 'No git checkpoints found. Checkpoints are recorded automatically before edits in a git repo.');
        } else {
          const list = checkpoints.slice(0, 15).map((cp, i) => `  [${i}] ${cp.hash}  ${cp.subject} (${new Date(cp.timestamp).toLocaleString()})`).join('\n');
          ctx.addMessage('system', `Checkpoints (newest first):\n${list}\n\nRun /rewind to roll back the last turn + workspace checkpoint, or /restore <path> [index] for a single file.`);
        }
        break;
      }

      const actions: string[] = [];
      if (ctx.undoStack.current.length > 0) {
        ctx.redoStack.current.push({
          messages: [...ctx.messages],
          llmMessages: [...ctx.llmMessages.current],
          timestamp: new Date(),
        });
        const prevState = ctx.undoStack.current.pop()!;
        ctx.setMessages(prevState.messages);
        ctx.llmMessages.current = prevState.llmMessages;
        ctx.setContextTokens(ctx.estimateContextTokens());
        actions.push(`conversation (${ctx.undoStack.current.length} more undo steps)`);
      }

      if (sub !== 'conversation') {
        const reverted = revertToLastCheckpoint();
        if (reverted) {
          actions.push(`workspace files reverted to checkpoint ${reverted}`);
        }
      }

      if (actions.length === 0) {
        ctx.addMessage('system', 'Nothing to rewind (no undo steps or git checkpoints available).');
      } else {
        ctx.addMessage('system', `✓ Rewound ${actions.join(' + ')}.`);
      }
      break;
    }

    case '/status': {
      const imgInfo = getTerminalImageInfo();
      const modeLabel = ctx.confirmMode ? ctx.mode : ctx.confirmCritical ? 'auto-safe' : 'auto';
      let statusMsg = `${ctx.actualProvider}:${ctx.actualModel} | mode: ${modeLabel} | ${ctx.stats.messageCount} msgs | ${ctx.stats.inputTokens + ctx.stats.outputTokens} tokens | terminal: ${getImageModeLabel(imgInfo.mode)}${imgInfo.truecolor ? ' (truecolor)' : ''} ${imgInfo.width}cols`;

      // Add fleet status if active
      const fleetSt = fleetStatus();
      if (fleetSt) {
        statusMsg += `\nFleet: active (${fleetSt.nick}) | irc:${fleetSt.config?.ircAddr} | #${fleetSt.config?.channel}`;
      }

      // Show budget state when any cap is configured.
      const caps = getBudgetCaps();
      if (hasBudgetCaps(caps)) {
        const parts: string[] = [];
        if (typeof caps.maxCostPerRun === 'number') parts.push(`run<=$${caps.maxCostPerRun}`);
        if (typeof caps.maxTokensPerRun === 'number') parts.push(`run<=${caps.maxTokensPerRun}tok`);
        if (typeof caps.maxCostPerProject === 'number') {
          const spent = loadProjectSpend(getActiveProjectDir(ctx)).spentUsd;
          parts.push(`project $${spent.toFixed(4)}/$${caps.maxCostPerProject}`);
        }
        statusMsg += `\nBudget: ${parts.join(' | ')}`;
      }

      // Show telemetry status when OTel / Prometheus is active.
      const { telemetry } = await import('../telemetry/runtime.js');
      const tel = telemetry.getStatus();
      if (tel.enabled) {
        const telParts: string[] = [];
        if (tel.tracesEndpoint) telParts.push(`otlp:${tel.tracesEndpoint}`);
        if (tel.metricsServerUrl) telParts.push(`metrics:${tel.metricsServerUrl}`);
        if (tel.pushgatewayUrl) telParts.push(`pushgateway:${tel.pushgatewayUrl}`);
        if (tel.activeTraceId) telParts.push(`trace:${tel.activeTraceId}`);
        statusMsg += `\nTelemetry: active (${tel.serviceName})${telParts.length ? ' | ' + telParts.join(' | ') : ''}`;
      }

      ctx.addMessage('system', statusMsg);
      break;
    }

    case '/fleet': {
      const subCmd = parts[1];

      if (subCmd === 'enable') {
        if (fleetActive()) {
          ctx.addMessage('system', 'Fleet mode is already active.');
          break;
        }
        const sessionId = ctx.sessionRef.current?.id || 'default';
        const cwd = getActiveProjectDir(ctx);
        fleetEnable(sessionId, cwd).then((enabled) => {
          if (enabled) {
            const status = fleetStatus();
            let msg = '✓ Fleet mode enabled\n';
            msg += `  Nick:      ${status?.nick}\n`;
            msg += `  IRC:       ${status?.config?.ircAddr}\n`;
            msg += `  Channel:   #${status?.config?.channel}`;
            ctx.addMessage('system', msg);
            ctx.startFleetPolling();
          } else {
            ctx.addMessage('system', 'Failed to enable fleet mode — check relay config (~/.config/scuttlebot-relay.env, .scuttlebot.yaml).');
          }
        }).catch((err: unknown) => {
          ctx.addMessage('system', `Failed to enable fleet mode: ${err instanceof Error ? err.message : String(err)}`);
        });
        break;
      }

      if (subCmd === 'disable') {
        if (!fleetConfigured() && !fleetActive()) {
          ctx.addMessage('system', 'Fleet mode is not enabled.');
          break;
        }
        fleetDisable().then(() => {
          ctx.addMessage('system', 'Fleet mode disabled.');
        }).catch((err: unknown) => {
          ctx.addMessage('system', `Error disabling fleet mode: ${err instanceof Error ? err.message : String(err)}`);
        });
        break;
      }

      if (!fleetActive()) {
        ctx.addMessage('system', 'Fleet mode is off.\n\nRun: /fleet enable\n\nRelay config is read from ~/.config/scuttlebot-relay.env and .scuttlebot.yaml.\nDocs: docs/fleet.md');
        break;
      }

      if (subCmd) {
        const message = parts.slice(1).join(' ');
        fleetPostMessage(message);
        ctx.addMessage('system', 'Message posted to the fleet channel.');
        break;
      }

      const status = fleetStatus();
      let statusText = 'Fleet Status\n────────────────────\n';
      statusText += `Nick:        ${status?.nick}\n`;
      statusText += `IRC:         ${status?.config?.ircAddr}\n`;
      statusText += `Channel:     #${status?.config?.channel}\n`;
      statusText += `Connected:   ${status?.connected ? 'yes' : 'no'}`;
      statusText += '\n\nCommands:\n  /fleet <message>  Post to the fleet channel\n  /fleet disable    Disable fleet mode';
      ctx.addMessage('system', statusText);
      break;
    }

    case '/config': {
      if (parts[1] === 'set') {
        // /config set <key> <value> (absorbs the old /set)
        const key = parts[2];
        const value = parts.slice(3).join(' ');
        if (!key || !value) {
          ctx.addMessage('system', `Usage: /config set <key> <value>
Available keys:
  maxIterations <number>                  - Max agent iterations (current: ${config.get('maxIterations')})
  sessionLogLimit <number>                - Cap retained session log items (current: ${formatSessionLogLimit(config.get('sessionLogLimit'))}, 0 = unlimited)
  collapseTools <bool>                    - Auto-collapse tool output
  toolDisplayLimit <number>               - Tools shown expanded (0 = all)
  diffStyle <inline|unified|side-by-side> - Diff display style
  sandboxMode <auto|native|docker|off>    - Code execution sandbox
  permissionMode <auto|auto-safe|confirm> - Default startup permission mode (current: ${config.get('permissionMode')})
  routing.enabled <bool>                  - Smart model routing
  routing.costSensitivity <0-1>           - Cost vs quality (0 = best, 1 = cheapest)
  theme <dark|light|no-color>             - Color theme
  budget.maxCostPerRun <usd|off>          - Halt a run at this spend (0/off = no cap)
  budget.maxTokensPerRun <n|off>          - Halt a run at this token count
  budget.maxCostPerProject <usd|off>      - Halt when project spend reaches this
  audit.enabled <bool>                    - Audit run log (on by default)
  policy.command <path|off>               - Pre-tool policy hook script
  policy.judgment <rules.json|off>        - Built-in judgment policy classifier (opt-in)
  policy.judgmentProvider <name|off>      - Backend that answers policy judgments
  policy.judgmentModel <id|off>           - Model that answers policy judgments`);
          break;
        }

        try {
          if (key === 'maxIterations') {
            const num = parseInt(value, 10);
            if (isNaN(num) || num < 0 || num > 1000000) {
              ctx.addMessage('error', 'maxIterations must be 0-1000000 (0 = unlimited)');
              break;
            }
            config.set('maxIterations', num);
            ctx.addMessage('system', `✓ maxIterations set to ${formatIterationLimit(resolveIterationLimit(num))}`);
          } else if (key === 'sessionLogLimit') {
            const num = parseInt(value, 10);
            if (isNaN(num) || num < 0 || num > 100000) {
              ctx.addMessage('error', 'sessionLogLimit must be 0-100000 (0 = unlimited)');
              break;
            }
            config.set('sessionLogLimit', num);
            ctx.ledger?.setRetentionLimit(num);
            ctx.addMessage('system', `✓ sessionLogLimit set to ${num === 0 ? 'unlimited (set > 0 to cap)' : num}`);
          } else if (key === 'collapseTools') {
            const bool = value === 'true';
            config.set('collapseTools', bool);
            ctx.addMessage('system', `✓ collapseTools set to ${bool}`);
          } else if (key === 'toolDisplayLimit') {
            const num = parseInt(value, 10);
            if (isNaN(num) || num < 0 || num > 100) {
              ctx.addMessage('error', 'toolDisplayLimit must be 0-100 (0 = all expanded)');
              break;
            }
            config.set('toolDisplayLimit', num);
            ctx.addMessage('system', `✓ toolDisplayLimit set to ${num}`);
          } else if (key === 'diffStyle') {
            if (value !== 'inline' && value !== 'unified' && value !== 'side-by-side') {
              ctx.addMessage('error', 'diffStyle must be inline, unified, or side-by-side');
              break;
            }
            config.set('diffStyle', value);
            ctx.addMessage('system', `✓ diffStyle set to ${value}`);
          } else if (key === 'sandboxMode') {
            if (value !== 'auto' && value !== 'native' && value !== 'docker' && value !== 'off') {
              ctx.addMessage('error', 'sandboxMode must be auto, native, docker, or off');
              break;
            }
            config.set('sandboxMode', value);
            ctx.addMessage('system', `✓ sandboxMode set to ${value}`);
          } else if (key === 'permissionMode') {
            if (value !== 'auto' && value !== 'auto-safe' && value !== 'confirm') {
              ctx.addMessage('error', 'permissionMode must be auto, auto-safe, or confirm');
              break;
            }
            config.set('permissionMode', value);
            ctx.addMessage('system', `✓ permissionMode set to ${value}`);
          } else if (key === 'routing.enabled') {
            const bool = value === 'true';
            const routing = config.get('routing') ?? { enabled: false, costSensitivity: 0.3 };
            config.set('routing', { ...routing, enabled: bool });
            ctx.addMessage('system', `✓ routing.enabled set to ${bool}`);
          } else if (key === 'routing.costSensitivity') {
            const num = Number(value);
            if (isNaN(num) || num < 0 || num > 1) {
              ctx.addMessage('error', 'routing.costSensitivity must be between 0 and 1');
              break;
            }
            const routing = config.get('routing') ?? { enabled: false, costSensitivity: 0.3 };
            config.set('routing', { ...routing, costSensitivity: num });
            ctx.addMessage('system', `✓ routing.costSensitivity set to ${num}`);
          } else if (key === 'theme') {
            const themes = await import('../themes.js');
            if (themes.setCurrentTheme(value)) {
              themes.clearThemeCache();
              ctx.addMessage('system', `✓ theme set to ${value}`);
            } else {
              ctx.addMessage('error', `Theme not found: ${value}. Options: dark, light, no-color`);
            }
          } else if (key === 'budget.maxCostPerRun') {
            ctx.addMessage('system', applyBudgetKey('maxCostPerRun', value));
          } else if (key === 'budget.maxTokensPerRun') {
            ctx.addMessage('system', applyBudgetKey('maxTokensPerRun', value));
          } else if (key === 'budget.maxCostPerProject') {
            ctx.addMessage('system', applyBudgetKey('maxCostPerProject', value));
          } else if (key === 'audit.enabled') {
            const bool = value === 'true';
            config.set('audit', { ...(config.get('audit') ?? {}), enabled: bool });
            ctx.addMessage('system', `✓ audit.enabled set to ${bool}`);
          } else if (key === 'policy.command' || key === 'policy.judgment' || key === 'policy.judgmentProvider' || key === 'policy.judgmentModel') {
            ctx.addMessage('system', applyPolicyKey(key.slice('policy.'.length) as Parameters<typeof applyPolicyKey>[0], value));
          } else {
            ctx.addMessage('error', `Unknown config key: ${key}`);
          }
        } catch (err) {
          ctx.addMessage('error', `Failed to set ${key}: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else {
        ctx.addMessage('system', `Config: ${config.getConfigPath()}\nProviders: ${config.getConfiguredProviders().join(', ') || 'none'}\npermissionMode: ${config.get('permissionMode')}\nmaxIterations: ${config.get('maxIterations')}\nsessionLogLimit: ${formatSessionLogLimit(config.get('sessionLogLimit'))} (set > 0 to cap)\n\nChange a setting with /config set <key> <value>`);
      }
      break;
    }

    case '/bug': {
      const rawBugArgs = cmd.trim().slice(parts[0]!.length).trim();
      const defaultTelemetry = (config.get('bugReportTelemetry') as BugTelemetryLevel | undefined) || 'minimal';
      const parsed = parseBugCommand(rawBugArgs, defaultTelemetry);

      if (parsed.kind === 'error') {
        ctx.addMessage('error', parsed.message || 'Invalid /bug arguments.');
        break;
      }

      if (parsed.kind === 'usage') {
        ctx.addMessage('system', `${BUG_REPL_USAGE}\n\nCurrent global default telemetry: ${defaultTelemetry}`);
        break;
      }

      if (parsed.kind === 'config' && parsed.level) {
        config.set('bugReportTelemetry', parsed.level);
        ctx.addMessage('system', `Global bug report telemetry set to "${parsed.level}". Override per report with --telemetry <minimal|standard|full>.`);
        break;
      }

      const recentErrors = ctx.messages
        .filter(m => m.type === 'error')
        .map(m => m.content);
      const recentTools = ctx.messages
        .filter(m => m.type === 'tool')
        .map(m => m.content);

      const issue = buildBugReportIssue({
        version: getVersion(),
        provider: ctx.actualProvider,
        model: ctx.actualModel,
        mode: ctx.mode,
        telemetry: parsed.level || defaultTelemetry,
        crash: parsed.crash,
        title: parsed.title || 'Bug report',
        stats: {
          inputTokens: ctx.stats.inputTokens,
          outputTokens: ctx.stats.outputTokens,
          cost: ctx.stats.cost,
          messageCount: ctx.messages.length,
        },
        recentErrors,
        recentTools,
      });

      if (parsed.submit) {
        const result = submitBugReportViaGh(issue);
        if (result.ok) {
          ctx.addMessage('system', `Filed GitHub issue: ${result.issueUrl}`);
        } else {
          ctx.addMessage('system', `Could not file via \`gh\` (${result.error}).\n\nOpen this pre-filled link to submit:\n${issue.url}`);
        }
      } else {
        ctx.addMessage(
          'system',
          `Bug report preview (telemetry: ${parsed.level || defaultTelemetry}):\n\nTitle: ${issue.title}\n\n${issue.body}\n\nSubmit directly with:\n  /bug ${rawBugArgs} --submit\n\nOr open pre-filled GitHub issue:\n${issue.url}`,
        );
      }
      break;
    }

    case '/setup':
      ctx.addMessage('system', 'Run `calliope --setup` to reconfigure.');
      break;

    case '/goal': {
      const rawGoalArgs = cmd.trim().slice(parts[0]!.length).trim();
      const parsed = parseGoalCommand(rawGoalArgs);

      if (parsed.kind === 'stop') {
        if (ctx.loopActive) {
          ctx.loopCancelledRef.current = true;
          ctx.cancelActiveTurn?.();
          ctx.setLoopActive(false);
          ctx.addMessage('system', 'Goal cancelled');
        } else {
          ctx.addMessage('system', 'No active goal to cancel');
        }
        break;
      }

      if (parsed.kind === 'error') {
        ctx.addMessage('error', parsed.message);
        break;
      }

      if (parsed.kind === 'empty') {
        ctx.addMessage('system', GOAL_REPL_USAGE);
        break;
      }

      if (ctx.loopActive) {
        ctx.addMessage('system', 'A goal or loop is already running. Use /goal stop to stop it first.');
        break;
      }

      if (ctx.isProcessing) {
        ctx.addMessage('system', 'A turn is already running. Cancel it before starting a goal.');
        break;
      }

      let goalText = parsed.goal;
      if (parsed.fromLast) {
        const lastAssistant =
          extractLastAssistantText(ctx.llmMessages.current) ??
          extractLastAssistantText(ctx.messages);
        if (!lastAssistant) {
          ctx.addMessage('error', 'No previous assistant response found to convert into a goal.');
          break;
        }
        goalText = resolveGoalFromLast(lastAssistant, parsed.goal);
      }

      ctx.setLoopActive(true);
      ctx.setLoopPrompt(goalText);
      ctx.setLoopMaxIterations(parsed.options.maxRounds);
      ctx.setLoopCompletionPromise(GOAL_COMPLETE_MARKER);
      ctx.setLoopIteration(0);
      ctx.loopCancelledRef.current = false;

      ctx.addMessage('system', formatGoalStartSummary(goalText, parsed.options));

      if (ctx.runGoal) {
        ctx.runGoal(goalText, parsed.options);
      } else {
        ctx.runLoop(goalText, parsed.options.maxRounds, GOAL_COMPLETE_MARKER);
      }
      break;
    }

    case '/loop': {
      // /loop stop absorbs the old /cancel-loop, /breakloop, /stop
      if (parts[1] === 'stop') {
        if (ctx.loopActive) {
          ctx.loopCancelledRef.current = true;
          ctx.cancelActiveTurn?.();
          ctx.setLoopActive(false);
          ctx.addMessage('system', 'Loop cancelled');
        } else {
          ctx.addMessage('system', 'No active loop to cancel');
        }
        break;
      }

      // Parse /loop "<prompt>" [--max-iterations N] [--completion-promise "text"]
      if (ctx.loopActive) {
        ctx.addMessage('system', 'Loop already running. Use /loop stop to stop it first.');
        break;
      }

      if (ctx.isProcessing) {
        ctx.addMessage('system', 'A turn is already running. Cancel it before starting a loop.');
        break;
      }

      const loopArgs = parts.slice(1).join(' ');
      const maxIterMatch = loopArgs.match(/--max-iterations\s+(\d+)/);
      const completionMatch = loopArgs.match(/--completion-promise\s+"([^"]+)"/);

      let prompt = loopArgs
        .replace(/--max-iterations\s+\d+/, '')
        .replace(/--completion-promise\s+"[^"]+"/, '')
        .trim();

      // Handle quoted prompt
      const quotedMatch = prompt.match(/^"([^"]+)"$/);
      if (quotedMatch) prompt = quotedMatch[1]!;

      if (!prompt) {
        ctx.addMessage('system', `Usage: /loop "<prompt>" [--max-iterations N] [--completion-promise "text"]
Example: /loop "Build a REST API" --max-iterations 50 --completion-promise "DONE"
Stop a running loop with /loop stop`);
        break;
      }

      const defaultMaxIterations = resolveIterationLimit(config.get('maxIterations'));
      const loopMaxIterations = maxIterMatch
        ? resolveIterationLimit(parseInt(maxIterMatch[1]!, 10))
        : defaultMaxIterations;

      // Start the loop
      ctx.setLoopActive(true);
      ctx.setLoopPrompt(prompt);
      ctx.setLoopMaxIterations(loopMaxIterations);
      ctx.setLoopCompletionPromise(completionMatch ? completionMatch[1] : undefined);
      ctx.setLoopIteration(0);
      ctx.loopCancelledRef.current = false;

      ctx.addMessage('system', `Agent Loop Started
  Prompt: "${prompt.substring(0, 50)}${prompt.length > 50 ? '...' : ''}"
  Max iterations: ${formatIterationLimit(loopMaxIterations)}
  ${completionMatch ? `Completion promise: "${completionMatch[1]}"` : isFiniteIterationLimit(loopMaxIterations) ? 'No completion promise (runs until max iterations)' : 'No completion promise (runs until stopped)'}
  Use /loop stop to stop`);

      // Start the loop execution (non-blocking)
      ctx.runLoop(prompt, loopMaxIterations, completionMatch?.[1]);
      break;
    }

    case '/mcp': {
      const subCmd = parts[1];
      if (subCmd === 'list' || !subCmd) {
        const servers = mcp.listServers();
        if (servers.length === 0) {
          ctx.addMessage('system', 'No MCP servers registered.\n\nUsage:\n  /mcp add <url>  - Register MCP server\n  /mcp remove <id> - Remove server');
        } else {
          const list = servers.map(s => {
            const status = s.status === 'connected' ? '●' : s.status === 'error' ? '✗' : '○';
            return `${status} ${s.name} (${s.tools.length} tools)\n   ${s.url}`;
          }).join('\n\n');
          ctx.addMessage('system', `MCP Servers:\n\n${list}`);
        }
      } else if (subCmd === 'add' && parts[2]) {
        const url = parts[2];
        ctx.addMessage('system', `Registering MCP server: ${url}...`);
        try {
          const server = await mcp.registerServer(url);
          ctx.addMessage('system', `✓ Registered: ${server.name} (${server.tools.length} tools)`);
        } catch (e) {
          ctx.addMessage('error', `Failed to register: ${e instanceof Error ? e.message : String(e)}`);
        }
      } else if ((subCmd === 'remove' || subCmd === 'rm') && parts[2]) {
        if (mcp.unregisterServer(parts[2])) {
          ctx.addMessage('system', '✓ Server removed');
        } else {
          ctx.addMessage('error', 'Server not found');
        }
      } else if (subCmd === 'refresh') {
        const servers = mcp.listServers();
        let connected = 0;
        for (const s of servers) {
          const updated = await mcp.refreshServer(s.id);
          if (updated?.status === 'connected') connected++;
        }
        ctx.addMessage('system', `Refreshed ${servers.length} servers (${connected} connected)`);
      } else if (subCmd === 'tools') {
        const tools = mcp.getMCPTools();
        if (tools.length === 0) {
          ctx.addMessage('system', 'No MCP tools available. Add servers with /mcp add <url>');
        } else {
          const list = tools.map(t => `• ${t.name}\n  ${t.description}`).join('\n\n');
          ctx.addMessage('system', `MCP Tools:\n\n${list}`);
        }
      } else {
        ctx.addMessage('system', 'Usage: /mcp [list|add <url>|remove <id>|refresh|tools]');
      }
      break;
    }

    case '/skills': {
      const subCmd = parts[1];
      if (subCmd === 'list' || !subCmd) {
        // Show every installed skill with its trust state (#137) — including
        // CHANGED entries that getSkills() withholds from the model.
        const listed = skills.listSkills();
        if (listed.length === 0) {
          ctx.addMessage('system', 'No skills installed.\n\nUsage:\n  /skills add <name>     - Install from agentskills.io\n  /skills add <github-url> - Install from GitHub\n  /skills add <path>     - Install from local directory');
        } else {
          const list = listed.map(s => {
            const src = s.source === 'github' ? '(GitHub)' : s.source === 'registry' ? '(agentskills.io)' : '(local)';
            const trust =
              s.trust === 'pinned' ? (s.fingerprint ?? 'pinned') :
              s.trust === 'changed' ? 'CHANGED — reinstall to re-trust' :
              'UNVERIFIED';
            const desc = s.description ? `${s.description.substring(0, 80)}...` : '';
            return `• ${s.name} ${src} [${trust}]\n  ${desc}`;
          }).join('\n\n');
          ctx.addMessage('system', `Installed Skills:\n\n${list}`);
        }
      } else if (subCmd === 'add' && parts[2]) {
        const source = parts[2];
        ctx.addMessage('system', `Installing skill: ${source}...`);
        // Snapshot pinned fingerprints so a re-install can show old→new rather
        // than re-pinning silently (#137). The remote name is only known after
        // the fetch, so we key the lookup by the returned skill's name.
        const priorFingerprints = new Map(skills.listSkills().map(s => [s.name, s.fingerprint]));
        try {
          let skill;
          if (source.startsWith('http')) {
            skill = await skills.installFromGithub(source);
          } else if (fs.existsSync(source)) {
            skill = skills.installLocalSkill(source);
          } else {
            skill = await skills.installFromRegistry(source);
          }
          if (skill) {
            const prev = priorFingerprints.get(skill.metadata.name);
            const now = skill.fingerprint ?? '(unverified)';
            if (prev && prev !== skill.fingerprint) {
              ctx.addMessage('system', `✓ Re-pinned ${skill.metadata.name}: ${prev} → ${now} (content updated)`);
            } else {
              ctx.addMessage('system', `✓ Installed ${skill.metadata.name} — pinned ${now} (trust-on-first-use)`);
            }
          } else {
            ctx.addMessage('error', 'Failed to install skill');
          }
        } catch (e) {
          ctx.addMessage('error', `Failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      } else if ((subCmd === 'remove' || subCmd === 'rm') && parts[2]) {
        if (skills.uninstallSkill(parts[2])) {
          ctx.addMessage('system', '✓ Skill removed');
        } else {
          ctx.addMessage('error', 'Skill not found');
        }
      } else if (subCmd === 'info' && parts[2]) {
        const skill = skills.getSkill(parts[2]);
        if (skill) {
          let info = `# ${skill.metadata.name}\n\n`;
          info += `${skill.metadata.description}\n\n`;
          if (skill.metadata.compatibility) info += `Compatibility: ${skill.metadata.compatibility}\n`;
          if (skill.metadata.license) info += `License: ${skill.metadata.license}\n`;
          if (skill.sourceUrl) info += `Source: ${skill.sourceUrl}\n`;
          info += skill.fingerprint ? `Fingerprint: ${skill.fingerprint} (${skill.trust})\n` : 'Fingerprint: none (UNVERIFIED)\n';
          ctx.addMessage('system', info);
        } else {
          // getSkill withholds a tampered skill; surface WHY, not a bare
          // "not found", so the trust state stays visible (#137).
          const changed = skills.listSkills().find(s => s.name === parts[2] && s.trust === 'changed');
          if (changed) {
            ctx.addMessage('error', `Skill "${parts[2]}" CHANGED since install (pinned ${changed.fingerprint}) — content no longer matches. Reinstall to re-trust.`);
          } else {
            ctx.addMessage('error', 'Skill not found');
          }
        }
      } else {
        ctx.addMessage('system', 'Usage: /skills [list|add <source>|remove <name>|info <name>]');
      }
      break;
    }

    case '/memory': {
      const memoryModule = await import('../memory.js');
      const subCmd = parts[1];
      const cwd = getActiveProjectDir(ctx);

      if (subCmd === 'sources' || subCmd === 'reload') {
        try {
          if (subCmd === 'reload') refreshProjectContext(ctx);
          const { loadRepositoryInstructions } = await import('../instructions.js');
          const sources = loadRepositoryInstructions(cwd);
          ctx.addMessage('system', [
            subCmd === 'reload' ? 'Project context reloaded for subsequent turns.' : 'Applicable AGENTS.md files on disk (use /memory reload after edits):',
            ...sources.map(source => `${source.path}\n  Scope: ${source.scope} (${Buffer.byteLength(source.content)} bytes)`),
            ...(sources.length ? [] : ['No trusted AGENTS.md files apply. Use /trust status to inspect project trust.']),
          ].join('\n'));
        } catch (error) {
          ctx.addMessage('error', error instanceof Error ? error.message : String(error));
        }
      } else if (subCmd === 'init') {
        const memPath = memoryModule.initProjectMemory(cwd);
        ctx.addMessage('system', `Created: ${memPath}\nEdit the file to add context and preferences.`);
      } else if (subCmd === 'show' || !subCmd) {
        const memPath = memoryModule.findProjectMemory(cwd);
        if (!memPath) {
          ctx.addMessage('system', 'No CALLIOPE.md found.\nRun /memory init to create one.');
        } else {
          const mem = memoryModule.loadMemory(memPath);
          let info = `Memory: ${memPath}\n\n`;
          if (mem.context.length) info += `**Context:**\n${mem.context.map((c: string) => `  - ${c}`).join('\n')}\n\n`;
          if (mem.preferences.length) info += `**Preferences:**\n${mem.preferences.map((p: string) => `  - ${p}`).join('\n')}\n\n`;
          if (mem.history.length) info += `**History:**\n${mem.history.slice(-5).map((h: string) => `  - ${h}`).join('\n')}\n`;
          ctx.addMessage('system', info);
        }
      } else if (subCmd === 'add' && parts[2]) {
        const type = parts[2] as 'context' | 'preference' | 'history' | 'note';
        const content = parts.slice(3).join(' ');
        if (!content) {
          ctx.addMessage('error', 'Usage: /memory add <type> <content>');
        } else {
          let memPath = memoryModule.findProjectMemory(cwd);
          if (!memPath) {
            memPath = memoryModule.initProjectMemory(cwd);
          }
          memoryModule.addMemoryEntry(memPath, {
            type,
            content,
            timestamp: new Date().toISOString().split('T')[0],
          });
          ctx.addMessage('system', `Added ${type}: ${content}`);
        }
      } else if (subCmd === 'remove' && parts[2]) {
        const type = parts[2] as 'context' | 'preference' | 'history' | 'note';
        const content = parts.slice(3).join(' ');
        const memPath = memoryModule.findProjectMemory(cwd);
        if (memPath && memoryModule.removeMemoryEntry(memPath, type, content)) {
          ctx.addMessage('system', `Removed matching ${type}`);
        } else {
          ctx.addMessage('error', 'Entry not found');
        }
      } else if (subCmd === 'global') {
        const globalMem = memoryModule.getGlobalMemory();
        let info = 'Global Memory:\n\n';
        if (globalMem.preferences.length) info += `**Preferences:**\n${globalMem.preferences.map((p: string) => `  - ${p}`).join('\n')}\n`;
        if (globalMem.notes.length) info += `**Notes:**\n${globalMem.notes.map((n: string) => `  - ${n}`).join('\n')}\n`;
        ctx.addMessage('system', info || 'No global memories yet.');
      } else {
        ctx.addMessage('system', 'Usage: /memory [init|show|sources|reload|add <type> <text>|remove <type> <text>|global]');
      }
      break;
    }

    case '/scope': {
      const subCmd = parts[1];
      if (subCmd === 'add') {
        // Absorbs the old /add-dir
        const dirPath = parts.slice(2).join(' ').replace(/^["']|["']$/g, '');
        if (!dirPath) {
          ctx.addMessage('system', 'Usage: /scope add <path>\n\nAdd a directory to the allowed scope.\nThe agent can only access files within scope.');
        } else {
          const result = addToScope(dirPath);
          if (result.success) {
            ctx.addMessage('system', `✓ ${result.message}`);
          } else {
            ctx.addMessage('error', result.message);
          }
        }
      } else if (subCmd === 'remove') {
        // Absorbs the old /remove-dir
        const dirPath = parts.slice(2).join(' ').replace(/^["']|["']$/g, '');
        if (!dirPath) {
          ctx.addMessage('system', 'Usage: /scope remove <path>\n\nRemove a directory from the allowed scope.');
        } else {
          const result = removeFromScope(dirPath);
          if (result.success) {
            ctx.addMessage('system', `✓ ${result.message}`);
          } else {
            ctx.addMessage('error', result.message);
          }
        }
      } else if (subCmd === 'details' || subCmd === 'full') {
        ctx.addMessage('system', getScopeDetails());
      } else if (subCmd === 'reset') {
        resetScope(process.cwd());
        ctx.addMessage('system', '✓ Scope reset to current directory only');
      } else {
        ctx.addMessage('system', getScopeSummary());
      }
      break;
    }

    case '/trust': {
      const { checkTrust, trustProject, untrustProject, listTrustedProjects, removeFromRegistry } = await import('../trust.js');
      const trustSubCmd = parts[1] || 'status';

      if (trustSubCmd === 'status') {
        const trust = checkTrust(getActiveProjectDir(ctx));
        ctx.addMessage('system', `Trust: ${trust.trusted ? '✓ Trusted' : '✗ Untrusted'}\n${trust.reason}${trust.changed ? '\n[!] CALLIOPE.md has changed since trust was granted' : ''}`);
      } else if (trustSubCmd === 'add' || trustSubCmd === 'yes') {
        const dir = parts[2] || getActiveProjectDir(ctx);
        trustProject(dir, parts.slice(3).join(' ') || undefined);
        ctx.addMessage('system', `✓ Trusted: ${dir}`);
      } else if (trustSubCmd === 'remove' || trustSubCmd === 'no') {
        // Absorbs the old /untrust
        const dir = parts[2] || getActiveProjectDir(ctx);
        untrustProject(dir);
        ctx.addMessage('system', `✗ Untrusted: ${dir}`);
      } else if (trustSubCmd === 'list') {
        const projects = listTrustedProjects();
        if (projects.length === 0) {
          ctx.addMessage('system', 'No projects in trust registry.');
        } else {
          const list = projects.map(p =>
            `  ${p.entry.trusted ? '✓' : '✗'} ${p.path}${p.entry.note ? ` (${p.entry.note})` : ''}`
          ).join('\n');
          ctx.addMessage('system', `Trust registry:\n${list}`);
        }
      } else if (trustSubCmd === 'clear') {
        const dir = parts[2] || getActiveProjectDir(ctx);
        removeFromRegistry(dir);
        ctx.addMessage('system', `Removed from trust registry: ${dir}`);
      } else {
        ctx.addMessage('system', 'Usage: /trust [status|add|remove|list|clear]\n  /trust add [path]    - trust a project\n  /trust remove [path] - untrust a project');
      }
      if (['add', 'yes', 'remove', 'no', 'clear'].includes(trustSubCmd)) {
        try { refreshProjectContext(ctx); }
        catch (error) { ctx.addMessage('error', error instanceof Error ? error.message : String(error)); }
      }
      break;
    }

    case '/cost': {
      const subCmd = parts[1];
      if (subCmd === 'reset') {
        storage.resetCosts();
        ctx.addMessage('system', '✓ Cost tracking reset');
      } else {
        ctx.addMessage('system', storage.getCostSummary());
      }
      break;
    }

    case '/compact': {
      const subCmd = parts[1];
      if (subCmd === 'status') {
        const msgCount = ctx.llmMessages.current.length;
        if (msgCount < 5) {
          ctx.addMessage('system', 'Not enough messages to summarize.');
        } else {
          const summary = summarization.extractKeyInfo(ctx.llmMessages.current);
          let info = 'Context Summary:\n\n';
          if (summary.topics.length) info += `**Topics:** ${summary.topics.join(', ')}\n`;
          if (summary.decisions.length) info += `**Decisions:**\n${summary.decisions.map((d: string) => `  - ${d}`).join('\n')}\n`;
          if (summary.actions.length) info += `**Actions:**\n${summary.actions.map((a: string) => `  - ${a}`).join('\n')}\n`;
          if (summary.codeChanges.length) info += `**Code Changes:**\n${summary.codeChanges.slice(0, 5).map((c: string) => `  - ${c}`).join('\n')}\n`;
          ctx.addMessage('system', info || 'No key information extracted.');
        }
      } else {
        // Default: summarize and compact the conversation
        const result = summarization.summarizeConversation(ctx.llmMessages.current, {
          maxTokens: summarization.compactionTargetTokens(
            ctx.actualProvider && ctx.actualModel ? getModelContextLimit(ctx.actualProvider, ctx.actualModel) : undefined
          ),
        });
        if (result.summarizedCount > 0) {
          ctx.llmMessages.current = result.messages;
          ctx.setContextTokens(ctx.estimateContextTokens());
          ctx.addMessage('system', `✓ Compacted ${result.summarizedCount} messages (${result.originalTokens} → ${result.reducedTokens} tokens)`);
        } else {
          ctx.addMessage('system', 'Context already within limits, no compaction needed.');
        }
      }
      break;
    }

    case '/debug': {
      const subCmd = parts[1];
      if (subCmd === 'on') {
        ctx.setDebugEnabled(true);
        ctx.addMessage('system', 'Debug logging ON (output to stderr). Use /debug off to disable.');
      } else if (subCmd === 'off') {
        ctx.setDebugEnabled(false);
        ctx.addMessage('system', 'Debug logging OFF');
      } else {
        // Show internal state for debugging stuck issues
        const debugInfo = [
          `isProcessing: ${ctx.isProcessing}`,
          `queuedMessages: ${ctx.queuedMessages.length}`,
          `modalMode: ${ctx.modalMode}`,
          `confirmMode: ${ctx.confirmMode}`,
          `confirmCritical: ${Boolean(ctx.confirmCritical)}`,
          `loopActive: ${ctx.loopActive}`,
          `thinkingState: ${ctx.thinkingState ? JSON.stringify(ctx.thinkingState) : 'null'}`,
          `streamingResponse length: ${ctx.streamingResponse.length}`,
          `llmMessages count: ${ctx.llmMessages.current.length}`,
          `mode: ${ctx.mode}`,
          `debugEnabled: ${ctx.debugEnabled}`,
        ];
        ctx.addMessage('system', `Debug State:\n${debugInfo.join('\n')}\n\nUse /debug on|off to toggle logging.`);
      }
      break;
    }

    case '/export':
    case '/import':
    case '/branch':
    case '/checkout':
    case '/diff':
    case '/replay':
    case '/new':
    case '/sessions':
    case '/resume': {
      const { handleSessionCommand } = await import('./session-commands.js');
      await handleSessionCommand(parts, ctx);
      break;
    }

    case '/restore': {
      const { restoreFromCheckpoint, listCheckpoints } = await import('../checkpoint.js');
      const restorePath = parts[1];

      if (!restorePath) {
        // No arg: list available checkpoints (absorbs the old /checkpoint list)
        const checkpoints = listCheckpoints();
        if (checkpoints.length === 0) {
          ctx.addMessage('system', 'No checkpoints found. Checkpoints are created automatically (as git commits) before destructive tool calls, and require a git repository.');
        } else {
          const list = checkpoints.slice(0, 20).map((cp, i) => {
            const time = new Date(cp.timestamp).toLocaleString();
            return `  ${i}. ${cp.hash} ${cp.subject} - ${time}`;
          }).join('\n');
          ctx.addMessage('system', `Checkpoints (newest first):\n${list}${checkpoints.length > 20 ? `\n  ... and ${checkpoints.length - 20} more` : ''}\n\nUse /restore <path> [index] to restore a file.`);
        }
        break;
      }

      const idx = parts[2] ? parseInt(parts[2]) : 0;
      const absRestorePath = path.resolve(restorePath);
      const checkpoints = listCheckpoints(absRestorePath);

      if (checkpoints.length === 0) {
        ctx.addMessage('error', `No checkpoints found for: ${restorePath}`);
        break;
      }

      const restored = restoreFromCheckpoint(absRestorePath, idx);
      if (restored !== undefined) {
        const relPath = path.relative(process.cwd(), absRestorePath);
        const cp = checkpoints[idx]!;
        ctx.addMessage('system', `✓ Restored ${relPath} from checkpoint ${cp.hash} (${new Date(cp.timestamp).toLocaleString()})`);
      } else {
        ctx.addMessage('error', `Failed to restore: checkpoint index ${idx} not found for ${restorePath}`);
      }
      break;
    }

    case '/panel': {
      const rest = cmd.slice(command.length).trim();
      if (!rest || rest === 'help' || rest === '--help') {
        ctx.addMessage('system',
          'Multi-model agent panel (live discovery, zero hardcoded models):\n' +
          '  /panel discover [query]          — search live models across configured providers\n' +
          '  /panel <m1, m2, ...> -- <goal>   — resolve models and stage a panel orchestration plan\n' +
          '  Example: /panel neon, astra -- review our auth architecture',
        );
        break;
      }
      const { discoverModelsAcrossProviders, buildAgentPanelPlan } = await import('../self-config.js');
      if (parts[1]?.toLowerCase() === 'discover') {
        const query = rest.slice('discover'.length).trim() || undefined;
        const { matches, configuredProviders } = await discoverModelsAcrossProviders(query, ctx.signal);
        if (matches.length === 0) {
          ctx.addMessage('system', query
            ? `No live models matched "${query}" across [${configuredProviders.join(', ') || 'none'}].`
            : `No live models discovered across [${configuredProviders.join(', ') || 'none'}].`);
        } else {
          const lines = matches.slice(0, 20).map(m =>
            `  - ${m.provider}:${m.model.id}${m.model.name && m.model.name !== m.model.id ? ` (${m.model.name})` : ''}`
          );
          ctx.addMessage('system', `Matched ${matches.length} live model(s):\n${lines.join('\n')}`);
        }
        break;
      }
      const sepIdx = rest.indexOf('--');
      const modelsPart = (sepIdx >= 0 ? rest.slice(0, sepIdx) : rest).trim();
      const goal = (sepIdx >= 0 ? rest.slice(sepIdx + 2) : '').trim() || 'Evaluate and advise on the current workspace';
      const requestedModels = modelsPart.split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
      const panelMode = ctx.mode === 'work' ? 'work' : ctx.mode === 'plan' ? 'plan' : 'review';
      const built = await buildAgentPanelPlan({
        goal,
        models: requestedModels,
        cwd: process.cwd(),
        mode: panelMode,
        signal: ctx.signal,
      });
      ctx.addMessage(built.ok ? 'system' : 'error', built.message);
      break;
    }

    case '/exit':
    case '/quit':
      process.exit(0);

    default: {
      const visibleCommands = COMMAND_NAMES.filter(
        c => c !== '/quit' && (c !== '/fleet' || fleetConfigured()),
      );
      const suggestions = suggestSimilarCommands(command, visibleCommands);
      const hint = suggestions.length > 0
        ? ` Did you mean ${suggestions.join(' or ')}?`
        : '';
      ctx.addMessage('error', `Unknown command: ${command}.${hint} Type /help for available commands.`);
    }
  }
}
