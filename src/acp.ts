/**
 * Calliope CLI - Agent Client Protocol (ACP) agent mode.
 *
 * `calliope acp` speaks the Agent Client Protocol (https://agentclientprotocol.com)
 * over stdio JSON-RPC, so editors that speak ACP (Zed, JetBrains, Neovim, …) can
 * drive Calliope as a coding agent. This module is the adapter: it maps the ACP
 * surface onto Calliope's existing agent core (the same provider `chat`, `TOOLS`,
 * `executeTool`, governance and audit pieces the headless runner uses) — no forked
 * agent logic.
 *
 * Baseline agent surface implemented: `initialize`, `authenticate`, `session/new`,
 * `session/load`, `session/prompt`, `session/set_mode`, `session/set_config_option`;
 * `session/cancel`; streaming `session/update`
 * notifications; and the `session/request_permission` flow. When the client advertises `fs`
 * capabilities, file tools are routed through the client's `fs/read_text_file` and
 * `fs/write_text_file` so edits land on the editor's (possibly unsaved) buffers.
 *
 * The protocol owns stdout/stdin; ALL diagnostics go to stderr (see {@link log}),
 * so a stray `console.log` never corrupts the JSON-RPC stream. The whole module is
 * lazy-loaded from bin.ts only for the `acp` subcommand, so it adds nothing to the
 * default cold-start path.
 */

import {boundAcpInput,ACP_INPUT_LIMIT_METHOD} from './acp/input.js';
import {readAcpControls,saveAcpControls,type AcpControls} from './acp/controls.js';
import { ApprovalStore, type ApprovalChoice } from './approvals/index.js';
import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
  agent as createAgent,
  methods,
  type AgentContext,
  ndJsonStream,
  RequestError,
  PROTOCOL_VERSION,
  type Stream,
  type ClientCapabilities,
  type ContentBlock,
  type SessionNotification,
  type ToolKind,
  type InitializeRequest,
  type InitializeResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type AuthenticateResponse,
  type PromptRequest,
  type PromptResponse,
  type CancelNotification,
  type SetSessionModeRequest,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk';

import * as config from './config.js';
import { selectProvider } from './providers/index.js';
import { completePendingTools, runTurn } from './runtime/index.js';
import { createSession, getSessionById, getSessionDirById, readSessionConversation, saveSessionConversation } from './storage.js';
import { SessionRecoveryError, readToolOutputs, type ConversationState } from './sessions/index.js';
import { resolvePreferences, type ResolvedPreference } from './preferences/index.js';
import {getAvailableModels} from './model-detection.js';
import { cancellable, isCancellation } from './cancellation.js';
import { TOOLS, type FsDelegate } from './tools.js';
import { DEFAULT_MODELS } from './types.js';
import type { Message, LLMProvider, ToolCall, ToolResult } from './types.js';
import { getSystemPromptForProvider } from './local-model.js';
import * as memory from './memory.js';
import { resolveIterationLimit } from './iteration-limit.js';
import { formatBudgetHalt } from './budget.js';
import { RunLog } from './runlog.js';
import { ExecutionGuard, type AgentExecution } from './execution/guard.js';
import { connectDelegatedExecution, executionBinding, assertExecutionBinding, type DelegatedExecutionOptions } from './execution/delegated.js';

// ============================================================================
// Diagnostics — stderr only (stdout carries the protocol).
// ============================================================================

function log(message: string): void {
  process.stderr.write(`[calliope-acp] ${message}\n`);
}

/** Chatty per-request trace, gated on CALLIOPE_DEBUG (matches the rest of the CLI). */
function debug(message: string): void {
  if (process.env.CALLIOPE_DEBUG === '1') log(message);
}

/**
 * Best-effort human message from a thrown value. Handles Error instances and the
 * bare `{ code, message, data }` JSON-RPC error object the SDK rejects with.
 */
function errMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'object' && err !== null && 'message' in err) {
    const m = (err as { message?: unknown }).message;
    if (typeof m === 'string') return m;
  }
  return String(err);
}

// ============================================================================
// Tool → permission / presentation mapping
// ============================================================================

/** Map a Calliope tool name to the ACP tool kind (drives client icons/UX). */
function toolKind(name: string): ToolKind {
  switch (name) {
    case 'read_file':
    case 'list_files':
    case 'glob':
    case 'grep':
      return 'read';
    case 'write_file':
    case 'edit_file':
      return 'edit';
    case 'shell':
    case 'execute_code':
    case 'git':
      return 'execute';
    case 'web_search':
    case 'web_fetch':
      return 'fetch';
    case 'think':
    case 'create_plan':
      return 'think';
    default:
      return 'other';
  }
}

/** A short human-readable title for a tool call, e.g. `read_file: src/a.ts`. */
function toolTitle(toolCall: ToolCall): string {
  const a = toolCall.arguments as Record<string, unknown>;
  const hint =
    typeof a.path === 'string'
      ? a.path
      : typeof a.command === 'string'
        ? a.command
        : typeof a.pattern === 'string'
          ? a.pattern
          : typeof a.query === 'string'
            ? a.query
            : '';
  return hint ? `${toolCall.name}: ${hint}` : toolCall.name;
}

/** Absolute file location(s) a tool touches, for the client's follow-along UI. */
function toolLocations(toolCall: ToolCall, cwd: string): { path: string }[] | undefined {
  const p = (toolCall.arguments as Record<string, unknown>).path;
  if (typeof p !== 'string' || p.length === 0) return undefined;
  return [{ path: path.isAbsolute(p) ? p : path.join(cwd, p) }];
}

/**
 * Flatten an ACP prompt (content blocks) into the plain text Calliope's agent
 * loop consumes. Baseline requires Text and ResourceLink; a resource link is
 * surfaced as an `@uri` mention, and an embedded text resource is inlined.
 */
function promptToText(blocks: ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text') {
      parts.push(block.text);
    } else if (block.type === 'resource_link') {
      parts.push(`@${block.uri}`);
    } else if (block.type === 'resource') {
      const resource = block.resource as { text?: unknown; uri?: unknown };
      if (typeof resource.text === 'string') {
        parts.push(resource.text);
      } else if (typeof resource.uri === 'string') {
        parts.push(`@${resource.uri}`);
      }
    }
    // image / audio blocks are not advertised in promptCapabilities; ignore.
  }
  return parts.join('\n');
}

// ============================================================================
// Session state
// ============================================================================

type AcpTurnState =
  | { status: 'idle' }
  | { status: 'running'; controller: AbortController; done: Promise<PromptResponse['stopReason']>; cancelled: boolean };

interface AcpSession {
  controls: AcpControls;
  modelOptions: {value:string;name:string}[];
  id: string;
  cwd: string;
  /** Configured provider passed to `chat` (may be 'auto'). */
  provider: LLMProvider;
  /** Resolved provider used for the system prompt, cost model, and local flag. */
  resolvedProvider: LLMProvider;
  /** Configured model, or '' to let the provider pick its default. */
  model: string;
  preference: ResolvedPreference;
  revision: string | null;
  messages: Message[];
  runlog: RunLog;
  /** Explicit turn lifecycle state; cancel() on an idle session is a no-op. */
  turn: AcpTurnState;
}

/** Provider/model preferences for a session's project; session/new and session/load resolve them alike. */
function sessionPreferences(cwd: string, controls?: AcpControls): Pick<AcpSession, 'preference' | 'provider' | 'resolvedProvider' | 'model'> {
  let preference: ResolvedPreference;
  try { preference = resolvePreferences(cwd, {session:controls?.selection}); }
  catch (error) { throw RequestError.invalidParams({ error: error instanceof Error ? error.message : String(error) }); }
  const { provider } = preference, model = preference.model || '';

  // Resolve the provider so 'auto' picks a real backend for the system prompt,
  // cost model, and local-backend flag (mirrors the headless runner). Fall back
  // to the raw provider if selection throws (chat() surfaces the real error).
  let resolvedProvider: LLMProvider;
  try {
    resolvedProvider = selectProvider(provider);
  } catch {
    resolvedProvider = provider;
  }
  return { preference, provider, resolvedProvider, model };
}

// ============================================================================
// The agent
// ============================================================================

class CalliopeAgent {
  private readonly approvals = new ApprovalStore();
  private clientCapabilities: ClientCapabilities = {};
  private readonly sessions = new Map<string, AcpSession>();
  /** Tail of the outgoing write chain; awaited to flush notifications. */
  private lastWrite: Promise<void> = Promise.resolve();

  constructor(private readonly conn: AgentContext, private readonly execution?: AgentExecution) {}

  private controlsState(session: AcpSession) {
    return {modes:{currentModeId:session.controls.mode,availableModes:[
      {id:'work',name:'Work',description:'Use normal permissions and confirmations.'},
      {id:'plan',name:'Plan',description:'Analyze and plan without executing workspace mutations.'},
    ]},configOptions:this.configOptions(session)};
  }
  private configOptions(session: AcpSession): SessionConfigOption[] {
    const current=session.controls.selection?.model ? 'model:'+session.controls.selection.model : 'default';
    const options=[{value:'default',name:this.execution?'Parent-managed model':`Configured model${session.model?': '+session.model:''}`}];
    if(!this.execution) options.push(...session.modelOptions);
    if(!options.some(option=>option.value===current)) options.push({value:current,name:session.model});
    return [{id:'model',name:'Model',category:'model',type:'select',currentValue:current,options}];
  }
  private async discoverModels(session: AcpSession, signal?: AbortSignal): Promise<void> {
    session.modelOptions=[];
    if(this.execution)return;
    const bounded=signal?AbortSignal.any([signal,AbortSignal.timeout(5000)]):AbortSignal.timeout(5000);
    try {
      const models=await getAvailableModels(session.resolvedProvider,{quiet:true,signal:bounded});
      session.modelOptions=models.filter(model=>model.evidence?.source==='live'&&model.capabilities?.chat!==false&&model.id.length<=512&&!/[\x00-\x1f\x7f]/.test(model.id))
        .slice(0,256).map(model=>({value:'model:'+model.id,name:model.name||model.id}));
    } catch {
      if(signal?.aborted)throw signal.reason;
      // Unavailable discovery never invents selectable model IDs.
    }
  }
  private idleSession(id:string):AcpSession {
    const session=this.sessions.get(id);
    if(!session)throw RequestError.invalidParams({error:`unknown session: ${id}`});
    if(session.turn.status==='running')throw RequestError.invalidParams({error:'A prompt is already running in this session'});
    if(readAcpControls(id).revision!==session.controls.revision)throw RequestError.invalidParams({error:'Session controls changed; load the current session before continuing.'});
    if(this.execution)new ExecutionGuard(this.execution,session.cwd).assertActive();
    return session;
  }
  async setMode(params:SetSessionModeRequest,signal?:AbortSignal) {
    signal?.throwIfAborted();
    let session=this.idleSession(params.sessionId);
    if(params.modeId!=='work'&&params.modeId!=='plan')throw RequestError.invalidParams({error:'Unsupported session mode'});
    if(this.execution){await new ExecutionGuard(this.execution,session.cwd).refreshAuthority(signal);session=this.idleSession(params.sessionId);}
    signal?.throwIfAborted();
    session.controls=saveAcpControls(session.id,{...session.controls,mode:params.modeId});
    await this.emit(session.id,{sessionUpdate:'current_mode_update',currentModeId:session.controls.mode});
    return {};
  }
  async setConfigOption(params:SetSessionConfigOptionRequest,signal?:AbortSignal):Promise<SetSessionConfigOptionResponse> {
    signal?.throwIfAborted();
    const session=this.idleSession(params.sessionId);
    if(params.configId!=='model'||typeof params.value!=='string')throw RequestError.invalidParams({error:'Unsupported session configuration'});
    if(this.execution)throw RequestError.invalidParams({error:'The parent controls the delegated model selection.'});
    const revision=session.controls.revision,provider=session.resolvedProvider;
    await this.discoverModels(session,signal);
    if(this.idleSession(params.sessionId)!==session||session.controls.revision!==revision||session.resolvedProvider!==provider)
      throw RequestError.invalidParams({error:'Session changed during model discovery; retry with its current controls.'});
    const value=params.value;
    if(value!=='default'&&!session.modelOptions.some(option=>option.value===value))throw RequestError.invalidParams({error:'Select a currently discovered model.'});
    const next={...session.controls,selection:value==='default'?undefined:{provider:session.resolvedProvider,model:value.slice(6)}};
    const preferences=sessionPreferences(session.cwd,next);
    const controls=saveAcpControls(session.id,next);
    Object.assign(session,preferences,{controls});
    const configOptions=this.configOptions(session);
    await this.emit(session.id,{sessionUpdate:'config_option_update',configOptions});
    return {configOptions};
  }

  // ---- ACP: initialize --------------------------------------------------

  async initialize(params: InitializeRequest): Promise<InitializeResponse> {
    this.clientCapabilities = params.clientCapabilities ?? {};
    const requested = typeof params.protocolVersion === 'number' ? params.protocolVersion : PROTOCOL_VERSION;
    // Negotiate down to the newest version we both support (we support 1).
    const negotiated = requested >= 1 && requested <= PROTOCOL_VERSION ? requested : PROTOCOL_VERSION;
    debug(
      `initialize: client protocol v${requested} -> v${negotiated}; ` +
        `fs=${JSON.stringify(this.clientCapabilities.fs ?? {})} terminal=${this.clientCapabilities.terminal ?? false}`,
    );
    return {
      protocolVersion: negotiated,
      agentCapabilities: {
        _meta: { calliopeDelegation: { version: 1, workspaceBinding: 1, sessionBinding: 1 }, calliopeSessionControls: {version:1} },
        // MCP-over-ACP remains unsupported.
        loadSession: true,
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
      },
      // Calliope authenticates via locally-configured provider keys, so no ACP
      // auth method is required.
      authMethods: [],
    };
  }

  // ---- ACP: authenticate (no-op; no auth methods advertised) ------------

  async authenticate(): Promise<AuthenticateResponse> {
    return {};
  }

  // ---- ACP: session/new -------------------------------------------------

  async newSession(params: NewSessionRequest, signal?:AbortSignal): Promise<NewSessionResponse> {
    const cwd = params.cwd || process.cwd();
    let guard: ExecutionGuard | undefined;
    try {
      if (this.execution) { guard = new ExecutionGuard(this.execution, cwd); guard.assertActive(); }
    } catch (error) { throw RequestError.invalidParams({ error: errMessage(error) }); }
    const { preference, provider, resolvedProvider, model } = sessionPreferences(cwd);
    const costModel = model || DEFAULT_MODELS[resolvedProvider];

    const sessionId = createSession(cwd, { activate: false, prefix: 'acp', acpControlsVersion:1, ...(this.execution ? { executionBinding: executionBinding(this.execution) } : {}) }).id;
    const controls=saveAcpControls(sessionId,{version:1,revision:null,mode:'work'},true);
    const runlog = RunLog.open(sessionId);


    const systemPrompt = getSystemPromptForProvider(resolvedProvider);
    const memoryContext = guard ? memory.buildMemoryContext(cwd, { allowPath: file => !guard!.check({ id: 'context', name: 'read_file', arguments: { path: file } }) }) : memory.buildMemoryContext(cwd);
    const fullPrompt = memoryContext.trim()
      ? systemPrompt + '\n\n--- Project Context ---\n' + memoryContext
      : systemPrompt;
    const messages: Message[] = [{ role: 'system', content: fullPrompt }];
    // Commit the initial snapshot now, as terminal /new does, so session/load can
    // restore a session that was never prompted.
    const { revision } = saveSessionConversation(sessionId, messages, { expectedRevision: null, status: 'completed' });

    this.sessions.set(sessionId, {
      id: sessionId,
      cwd,
      provider,
      resolvedProvider,
      model,
      preference,
      revision,
      messages,
      runlog,
      turn: { status: 'idle' },
      controls, modelOptions:[],
    });
    const session=this.sessions.get(sessionId)!;
    await this.discoverModels(session,signal);
    debug(`session/new: ${sessionId} cwd=${cwd} provider=${resolvedProvider} model=${costModel}`);
    return { sessionId,...this.controlsState(session) };
  }

  // ---- ACP: session/load ------------------------------------------------

  /**
   * Restore a saved session and replay its conversation as session/update
   * notifications before responding. Same store and rules as terminal /resume:
   * the session must belong to `cwd`, its snapshot must verify, and tool calls
   * without a recorded result are closed as unknown outcomes. No provider
   * request is made and no tool runs.
   */
  async loadSession(params: LoadSessionRequest, signal?:AbortSignal): Promise<LoadSessionResponse> {
    const { sessionId, cwd } = params;
    if (this.sessions.get(sessionId)?.turn.status === 'running') throw RequestError.invalidParams({ error: 'A prompt is already running in this session' });
    const saved = getSessionById(sessionId);
    if (!saved) throw RequestError.invalidParams({ error: `unknown session: ${sessionId}` });
    let state: ConversationState;
    try {
      assertExecutionBinding(saved.executionBinding, this.execution, !!this.execution);
      if (this.execution) new ExecutionGuard(this.execution, cwd).assertActive();
      if (!path.isAbsolute(cwd) || realpathSync(cwd) !== realpathSync(saved.projectPath)) {
        throw new Error(`Session belongs to ${saved.projectPath}; load it with that working directory.`);
      }
      state = readSessionConversation(sessionId);
      if (state.revision === null) throw new Error('No recovery snapshot exists for this session; tool context cannot be reconstructed safely.');
    } catch (error) {
      throw RequestError.invalidParams({ error: errMessage(error) });
    }
    const controls=readAcpControls(sessionId);
    if(this.execution&&controls.selection)throw RequestError.invalidParams({error:'A delegated session cannot restore an independently selected model.'});
    const session: AcpSession = {
      id: sessionId, cwd, ...sessionPreferences(cwd,controls), revision: state.revision,
      messages: state.messages, runlog: RunLog.open(sessionId), turn: { status: 'idle' },
      controls,modelOptions:[],
    };
    // An idle copy already open here is replaced by the saved state; a prompt sent
    // before the load responds is refused as an unknown session.
    this.sessions.delete(sessionId);

    // Results the snapshot lacks are closed here; they and recorded tool errors replay as failed.
    const recorded = session.messages.length;
    const answered = new Set(session.messages.flatMap(m => (m.role === 'tool' ? [m.toolCallId!] : [])));
    completePendingTools(session.messages, 'Session interrupted; tool outcome unknown');
    const failed = new Set(session.messages.flatMap(m => (m.role === 'tool' && !answered.has(m.toolCallId!) ? [m.toolCallId!] : [])));
    // The conversation stores result text only; the bounded tool-output records keep isError.
    try {
      for (const record of readToolOutputs(getSessionDirById(sessionId)!).records) if (record.isError) failed.add(record.toolCallId);
    } catch { /* Records only refine statuses; the verified snapshot is the history. */ }

    const { messageText } = await import('./session-management/index.js');
    for (const message of session.messages) {
      if (message.role === 'system') continue;
      if (message.role === 'tool') {
        const text = messageText(message);
        await this.reportToolResult(session, message.toolCallId!, text, failed.has(message.toolCallId!));
        continue;
      }
      const text = messageText({ ...message, toolCalls: undefined });
      if (text) await this.emit(sessionId, { sessionUpdate: message.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk', content: { type: 'text', text } });
      for (const call of message.toolCalls ?? []) {
        await this.emit(sessionId, { sessionUpdate: 'tool_call', toolCallId: call.id, title: toolTitle(call), kind: toolKind(call.name), status: 'pending', rawInput: call.arguments });
      }
    }
    const notices = [
      session.messages.length !== recorded || state.status === 'active' || state.status === 'interrupted'
        ? 'Interrupted work: check the project state before retrying tools; no tool has been replayed.' : '',
      state.droppedMessages ? `${state.droppedMessages} older messages were omitted by retention.` : '',
    ].filter(Boolean);
    if (notices.length) await this.emit(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `[${notices.join(' ')}]\n` } });
    await this.flush();

    this.sessions.set(sessionId, session);
    await this.discoverModels(session,signal);
    session.runlog.policyEvent({ tool: 'session', source: 'session-recovery', decision: 'allow', durationMs: 0,
      reason: `session/load revision=${state.revision} messages=${session.messages.length}` });
    await session.runlog.flush();
    debug(`session/load: ${sessionId} cwd=${cwd} messages=${session.messages.length} status=${state.status}`);
    return this.controlsState(session);
  }

  // ---- ACP: session/prompt ---------------------------------------------

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    const session = this.idleSession(params.sessionId);

    if (session.turn.status === 'running') throw RequestError.invalidParams({ error: 'A prompt is already running in this session' });
    const controller = new AbortController();
    const text = promptToText(params.prompt);
    session.messages.push({ role: 'user', content: text });
    debug(`session/prompt: ${session.id} (${text.length} chars)`);

    const done = this.runTurn(session, text, controller.signal);
    const turn: Extract<AcpTurnState, { status: 'running' }> = {
      status: 'running',
      controller,
      done,
      cancelled: false,
    };
    session.turn = turn;

    try {
      const stopReason = await done;
      return { stopReason };
    } catch (error) {
      if (!(error instanceof SessionRecoveryError) && (turn.cancelled || isCancellation(error))) return { stopReason: 'cancelled' };
      throw RequestError.internalError({ error: errMessage(error) });
    } finally {
      try { await session.runlog.flush(); }
      finally { session.turn = { status: 'idle' }; }
    }
  }

  // ---- ACP: session/cancel (notification) -------------------------------

  async cancel(params: CancelNotification): Promise<void> {
    const session = this.sessions.get(params.sessionId);
    if (session && session.turn.status === 'running') {
      session.turn.cancelled = true;
      session.turn.controller.abort();
      debug(`session/cancel: ${params.sessionId}`);
    }
  }

  // ---- The agent loop (ACP-flavoured mirror of the headless loop) --------

  private async runTurn(session: AcpSession, prompt: string, signal: AbortSignal): Promise<PromptResponse['stopReason']> {
    const messages = { current: session.messages };
    const controlRevision=session.controls.revision;
    const assertControls=()=>{
      if(readAcpControls(session.id).revision!==controlRevision)throw new Error('Session controls changed during execution; reload before continuing.');
    };
    let streamedChars = 0;
    try {
      for (const warning of session.preference.warnings) await this.emit(session.id, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `[Warning: ${warning}]\n` } });
      const result = await runTurn({
        captureToolOutput: true,
        client: 'acp',
        execution: this.execution,
        onSafetyBranch: async () => {
          const { branchSession } = await import('./session-management/index.js');
          const branch = await branchSession(session.id, { kind: 'safety', signal, runlog: session.runlog });
          await this.emit(session.id, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `Recovery conversation branch: ${branch.session.id}\n` } });
        },
        onCheckpoint: (history, status) => {
          const saved = saveSessionConversation(session.id, history, { expectedRevision: session.revision, status });
          session.revision = saved.revision;
          session.runlog.sessionCheckpoint({ revision: saved.revision, status, messageCount: saved.messages.length, checksum: saved.checksum });
        },
        sessionId: session.id, cwd: session.cwd, provider: session.provider,
        get mode(){assertControls();return session.controls.mode;},
        model: session.model || undefined, prompt, messages, signal,
        preferenceSources: session.preference.sources,
        runlog: session.runlog, maxIterations: resolveIterationLimit(config.get('maxIterations')),
        confirmation: 'mutating', approvals: this.approvals, tools: () => TOOLS, toolOptions: { fs: this.clientFsDelegate(session.id) },
        prepare: async request => { assertControls();streamedChars = 0; return request; },
        approve: (call, decision) => this.requestPermission(session, call, decision.request?.reusable ?? false),
        onToken: token => {
          if (!token || (session.turn.status === 'running' && session.turn.cancelled)) return;
          streamedChars += token.length;
          void this.emit(session.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: token } });
        },
        onResponse: async response => {
          if (!streamedChars && response.content) await this.emit(session.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: response.content } });
        },
        onToolStart: async call => {
          await this.emit(session.id, { sessionUpdate: 'tool_call', toolCallId: call.id, title: toolTitle(call), kind: toolKind(call.name), status: 'pending', rawInput: call.arguments });
        },
        beforeTool: async call => { await this.emit(session.id, { sessionUpdate: 'tool_call_update', toolCallId: call.id, status: 'in_progress' }); },
        onToolResult: async (call, value) => { await this.reportToolResult(session, call.id, value.displayResult || value.result, !!value.isError, value.result); },
        onWarning: warning => { void this.emit(session.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `\n[Warning: ${warning}]\n` } }); },
        onRoute: decision => {
          if (decision.selected) session.resolvedProvider = decision.selected.provider;
          void this.emit(session.id, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `\n[Route: ${decision.selected ? `${decision.selected.provider}/${decision.selected.model}` : 'unavailable'}; ${decision.reason}]\n` } });
        },
      });
      if (result.budget?.exceeded) await this.emit(session.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: formatBudgetHalt(result.budget) } });
      await this.flush();
      if (result.reason === 'cancelled') return 'cancelled';
      if (result.reason === 'budget') return 'refusal';
      if (result.reason === 'iteration_limit') return 'max_turn_requests';
      if (result.reason === 'length') return 'max_tokens';
      if (result.reason === 'empty_response') return 'refusal';
      return 'end_turn';
    } finally { session.messages = messages.current; }
  }

  /** Send a terminal (completed/failed) tool_call_update to the client. */
  private reportToolResult(
    session: AcpSession,
    toolCallId: string,
    text: string,
    isError: boolean,
    rawResult?: string,
  ): Promise<void> {
    return this.emit(session.id, {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: isError ? 'failed' : 'completed',
      content: [{ type: 'content', content: { type: 'text', text } }],
      rawOutput: { result: rawResult ?? text, isError },
    });
  }

  // ---- Gates: permission, then the hard hooks -------------------------

  /**
   * Ask the client to authorize a tool call. Returns the user's decision, or
   * falls back to Calliope's non-interactive default (deny) when the client does
   * not support the permission request at all.
   */
  private async requestPermission(session: AcpSession, toolCall: ToolCall, reusable: boolean): Promise<ApprovalChoice> {
    const signal = session.turn.status === 'running' ? session.turn.controller.signal : undefined;
    try {
      const res = await cancellable(this.conn.request(methods.client.session.requestPermission, {
        sessionId: session.id,
        toolCall: {
          toolCallId: toolCall.id,
          title: toolTitle(toolCall),
          kind: toolKind(toolCall.name),
          rawInput: toolCall.arguments,
        },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          ...(reusable ? [{ optionId: 'allow_always', name: 'Allow this exact operation for this session', kind: 'allow_always' as const }] : []),
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
        ],
      }), signal);
      const outcome = res.outcome;
      if (outcome.outcome === 'cancelled') return 'cancelled';
      if (outcome.outcome === 'selected') return outcome.optionId === 'allow' ? 'allow' : outcome.optionId === 'allow_always' && reusable ? 'allow_session' : 'reject';
      return 'reject';
    } catch (err) {
      if ((session.turn.status === 'running' && session.turn.cancelled) || isCancellation(err)) return 'cancelled';
      // Client can't handle permission requests: non-interactive default is to
      // deny anything that needed asking (read-only tools never reach here).
      log(
        `requestPermission unavailable (${errMessage(err)}); ` +
          `denying ${toolCall.name} under the non-interactive default`,
      );
      return 'reject';
    }
  }

  // ---- Client-side filesystem delegate ---------------------------------

  /**
   * Build an {@link FsDelegate} that routes file tool reads/writes through the
   * client's `fs/read_text_file` / `fs/write_text_file`, but only for the
   * capabilities the client advertised. Returns undefined when the client has no
   * fs capability, so tools fall back to local disk.
   */
  private clientFsDelegate(sessionId: string): FsDelegate | undefined {
    const fsCap = this.clientCapabilities.fs;
    if (!fsCap || (!fsCap.readTextFile && !fsCap.writeTextFile)) return undefined;

    const conn = this.conn;
    const delegate: FsDelegate = {};
    if (fsCap.readTextFile) {
      delegate.readTextFile = async (absPath: string): Promise<string> => {
        const res = await conn.request(methods.client.fs.readTextFile, { sessionId, path: absPath });
        return res.content;
      };
    }
    if (fsCap.writeTextFile) {
      delegate.writeTextFile = async (absPath: string, content: string): Promise<void> => {
        await conn.request(methods.client.fs.writeTextFile, { sessionId, path: absPath, content });
      };
    }
    return delegate;
  }

  // ---- Notification plumbing -------------------------------------------

  /**
   * Send a session/update notification. Writes serialize in call order via the
   * SDK's write queue, so the tail promise flushes everything before it. Errors
   * are swallowed to stderr — a failed notification must never crash the loop.
   */
  private emit(sessionId: string, update: SessionNotification['update']): Promise<void> {
    const p = this.conn.notify(methods.client.session.update, { sessionId, update }).catch((err) => {
      log(`sessionUpdate failed: ${errMessage(err)}`);
    });
    this.lastWrite = p;
    return p;
  }

  /** Await all pending outgoing notifications. */
  private flush(): Promise<void> {
    return this.lastWrite;
  }

  /** Close every session's audit log (best-effort) on shutdown. */
  async shutdown(): Promise<void> {
    for (const session of this.sessions.values()) {
      if (session.turn.status === 'running') {
        session.turn.cancelled = true;
        session.turn.controller.abort();
        await session.turn.done.catch(() => {});
      }
      await session.runlog.close();
    }
  }
}

// ============================================================================
// Entry points
// ============================================================================

/**
 * Wire a {@link CalliopeAgent} onto an ACP {@link Stream}. Exposed for tests,
 * which drive the SDK's client side against it over an in-memory stream pair.
 * The SDK calls onConnect before dispatch, so the returned agent is ready.
 */
export function serveAcp(stream: Stream, options: { execution?: AgentExecution } = {}): CalliopeAgent {
  let agent!: CalliopeAgent;
  createAgent()
    .onConnect(connection => { agent = new CalliopeAgent(connection.client, options.execution); })
    .onRequest(ACP_INPUT_LIMIT_METHOD, () => undefined, () => { throw RequestError.invalidParams({error:'ACP input complexity limit exceeded.'}); })
    .onRequest(methods.agent.initialize, ({params}) => agent.initialize(params))
    .onRequest(methods.agent.authenticate, () => agent.authenticate())
    .onRequest(methods.agent.session.new, ({params,signal}) => agent.newSession(params,signal))
    .onRequest(methods.agent.session.load, ({params,signal}) => agent.loadSession(params,signal))
    .onRequest(methods.agent.session.setMode, ({params,signal}) => agent.setMode(params,signal))
    .onRequest(methods.agent.session.setConfigOption, ({params,signal}) => agent.setConfigOption(params,signal))
    .onRequest(methods.agent.session.prompt, ({params}) => agent.prompt(params))
    .onNotification(methods.agent.session.cancel, ({params}) => agent.cancel(params))
    .connect({...stream, readable: boundAcpInput(stream.readable)});
  return agent;
}

/**
 * Run Calliope as an ACP agent over stdio (stdout/stdin carry JSON-RPC). Started
 * from bin.ts when argv[0] === 'acp'. Resolves when the client closes the stream.
 */
export async function runAcpAgent(options: { ledger?: DelegatedExecutionOptions } = {}): Promise<number> {
  const execution = options.ledger ? await connectDelegatedExecution(process.cwd(), options.ledger) : undefined;
  const input = Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>;
  const output = Writable.toWeb(process.stdout) as unknown as WritableStream<Uint8Array>;
  const stream = ndJsonStream(output, input);
  const agent = serveAcp(stream, { execution });
  log(`Calliope ACP agent ready on stdio (protocol v${PROTOCOL_VERSION}). Logs go to stderr.`);

  // Stay alive until the client disconnects (stdin closes).
  await new Promise<void>((resolve) => {
    const done = (): void => resolve();
    process.stdin.on('end', done);
    process.stdin.on('close', done);
    process.stdin.on('error', done);
  });

  await agent.shutdown();
  log('ACP client disconnected; shutting down.');
  return 0;
}
