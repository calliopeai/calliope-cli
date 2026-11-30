/**
 * Wave D tests:
 *  - Track D1: Live thinking visibility (runTurn -> agent.ts setThinkingState + throttling + reset)
 *  - Track D4: Structural state machines (TurnExecutionState, AcpSession turn union, useQueueState)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { Text } from 'ink';
import { render, cleanup } from 'ink-testing-library';
import { client as createClient, methods, type Stream } from '@agentclientprotocol/sdk';

const { tmpHome } = vi.hoisted(() => {
  const _fs = require('fs') as typeof import('fs');
  const _path = require('path') as typeof import('path');
  const _os = require('os') as typeof import('os');
  const dir = _fs.mkdtempSync(_path.join(_os.tmpdir(), 'calliope-wave-d-test-'));
  return { tmpHome: dir };
});

vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('os')>('os');
  return { ...actual, homedir: () => tmpHome };
});

vi.mock('../src/config.js', async original => ({
  ...await original<typeof import('../src/config.js')>(),
  default: {},
  get: vi.fn((key: string) => {
    if (key === 'maxIterations') return 10;
    if (key === 'defaultProvider') return 'anthropic';
    if (key === 'defaultModel') return 'claude-sonnet-4-6';
    return undefined;
  }),
  getConfig: vi.fn(() => ({ defaultProvider: 'anthropic' })),
  getApiKey: vi.fn(() => 'test-key'),
}));

const mockChat = vi.fn();

vi.mock('../src/providers/index.js', () => ({
  chat: (...args: unknown[]) => mockChat(...args),
  selectProvider: (p: string) => (p && p !== 'auto' ? p : 'anthropic'),
  getAvailableProviders: () => ['anthropic'],
}));

vi.mock('../src/model-detection.js', async original => ({
  ...await original<typeof import('../src/model-detection.js')>(),
  getAvailableModels: vi.fn(async () => []),
}));

vi.mock('../src/routing/index.js', async original => ({
  ...await original<typeof import('../src/routing/index.js')>(),
  selectRoute: vi.fn(async (input: { provider?: string; model?: string }) => {
    const provider = (input.provider && input.provider !== 'auto' ? input.provider : 'anthropic') as 'anthropic';
    const model = input.model || 'claude-sonnet-4-6';
    return {
      version: 1 as const,
      id: 'test-route-id',
      at: new Date().toISOString(),
      status: 'selected' as const,
      mode: 'explicit' as const,
      requested: { provider, model },
      selected: { provider, model, evidence: 'live' as const },
      alternatives: [],
      exclusions: [],
      reason: 'test-route',
    };
  }),
}));

vi.mock('../src/tools.js', () => ({
  checkToolBoundary: vi.fn(() => undefined),
  TOOLS: [],
  executeTool: vi.fn(),
  getTools: vi.fn(() => []),
}));

import { runTurn } from '../src/runtime/turn.js';
import { runAgentImpl, type AgentContext } from '../src/ui/agent.js';
import type { ThinkingState } from '../src/ui/types.js';
import { validateExecutionState, type TurnExecutionState } from '../src/sessions/execution-state.js';
import { serveAcp } from '../src/acp.js';
import { useQueueState, type QueueStateHook } from '../src/ui/state/use-queue-state.js';
import type { Submission } from '../src/preferences/index.js';
import type { ChatOptions, StreamCallback } from '../src/providers/types.js';

function createInMemoryStreamPair(): { clientStream: Stream; agentStream: Stream } {
  const c2a = new TransformStream();
  const a2c = new TransformStream();
  return {
    clientStream: { readable: a2c.readable, writable: c2a.writable },
    agentStream: { readable: c2a.readable, writable: a2c.writable },
  };
}

function makeSubmission(text: string): Submission {
  return { text } as unknown as Submission;
}

describe('Wave D1: Live thinking visibility', () => {
  beforeEach(() => {
    mockChat.mockReset();
  });

  it('forwards onThinking through runTurn to chat options', async () => {
    const receivedThoughts: string[] = [];
    mockChat.mockImplementation(
      async (
        _provider: string,
        _messages: unknown[],
        _tools: unknown[],
        _model: string,
        onToken?: StreamCallback,
        _onRetry?: unknown,
        options?: ChatOptions,
      ) => {
        options?.onThinking?.('Step 1: inspect files. ');
        options?.onThinking?.('Step 2: synthesize.');
        onToken?.('Final answer');
        return {
          content: 'Final answer',
          finishReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      },
    );

    const messages = { current: [{ role: 'user' as const, content: 'hi' }] };
    const result = await runTurn({
      sessionId: 'sess-thinking-1',
      cwd: tmpHome,
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      prompt: 'hi',
      messages,
      confirmation: 'none',
      onToken: () => {},
      onThinking: thought => receivedThoughts.push(thought),
    });

    expect(result.reason).toBe('completed');
    expect(receivedThoughts).toEqual(['Step 1: inspect files. ', 'Step 2: synthesize.']);
  });

  it('wires onThinking in runAgentImpl to setThinkingState with throttling and clears on stream start', async () => {
    vi.useFakeTimers();
    try {
      const thinkingUpdates: Array<ThinkingState | null> = [];
      let capturedOnToken: StreamCallback | undefined;
      let capturedOptions: ChatOptions | undefined;

      mockChat.mockImplementation(
        async (
          _provider: string,
          _messages: unknown[],
          _tools: unknown[],
          _model: string,
          onToken?: StreamCallback,
          _onRetry?: unknown,
          options?: ChatOptions,
        ) => {
          capturedOnToken = onToken;
          capturedOptions = options;
          // First chunk flushes immediately
          options?.onThinking?.('Analyzing architecture...');
          // Second chunk within 120ms is throttled
          options?.onThinking?.(' Checking invariants.');
          // Advance past throttle window -> trailing flush fires
          vi.advanceTimersByTime(130);
          // Once visible tokens start, thinking state clears and late thinking chunks are ignored
          onToken?.('Hello');
          options?.onThinking?.('Late thought after stream start');
          return {
            content: 'Hello',
            finishReason: 'stop',
            usage: { inputTokens: 10, outputTokens: 5 },
          };
        },
      );

      const ctx: AgentContext = {
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        mode: 'work',
        confirmMode: false,
        autoRoute: false,
        actualProvider: 'anthropic',
        actualModel: 'claude-sonnet-4-6',
        stats: { inputTokens: 0, outputTokens: 0, cost: 0, messageCount: 0 },
        setStats: vi.fn(),
        setStreamingResponse: vi.fn(),
        setThinkingState: v => thinkingUpdates.push(v),
        setActivityState: vi.fn(),
        setContextTokens: vi.fn(),
        setIsProcessing: vi.fn(),
        setEditingQueueIndex: vi.fn(),
        setLoopIteration: vi.fn(),
        setLoopActive: vi.fn(),
        llmMessages: { current: [] },
        loopCancelledRef: { current: false },
        sessionRef: { current: null },
        addMessage: vi.fn(),
        estimateContextTokens: () => 0,
        validateAndRepairMessages: () => false,
        debugLog: vi.fn(),
      };

      const ok = await runAgentImpl(ctx, 'Explain this');
      expect(ok).toBe(true);
      expect(capturedOnToken).toBeDefined();
      expect(capturedOptions?.onThinking).toBeDefined();

      const liveThinking = thinkingUpdates.filter(
        (u): u is ThinkingState => u !== null && u.status === 'Thinking...',
      );
      expect(liveThinking).toHaveLength(2);
      expect(liveThinking[0]).toMatchObject({
        status: 'Thinking...',
        detail: `${'Analyzing architecture...'.length} chars`,
        thinking: 'Analyzing architecture...',
        iteration: 1,
        maxIterations: 10,
      });
      const totalChars = 'Analyzing architecture...'.length + ' Checking invariants.'.length;
      expect(liveThinking[1]).toMatchObject({
        status: 'Thinking...',
        detail: `${totalChars} chars`,
        thinking: 'Analyzing architecture... Checking invariants.',
        iteration: 1,
        maxIterations: 10,
      });
      // After onToken fired, setThinkingState(null) was called and no further Thinking... updates occurred
      const lastThinkingIdx = thinkingUpdates.findLastIndex(u => u?.status === 'Thinking...');
      expect(thinkingUpdates[lastThinkingIdx + 1]).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('resets thought counters on onStreamReset', async () => {
    const thinkingUpdates: Array<ThinkingState | null> = [];
    mockChat.mockImplementation(
      async (
        _provider: string,
        _messages: unknown[],
        _tools: unknown[],
        _model: string,
        onToken?: StreamCallback,
        _onRetry?: unknown,
        options?: ChatOptions,
      ) => {
        options?.onThinking?.('First attempt thought');
        options?.onStreamReset?.();
        options?.onThinking?.('Retry');
        onToken?.('Done');
        return {
          content: 'Done',
          finishReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      },
    );

    const ctx: AgentContext = {
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      mode: 'work',
      confirmMode: false,
      autoRoute: false,
      actualProvider: 'anthropic',
      actualModel: 'claude-sonnet-4-6',
      stats: { inputTokens: 0, outputTokens: 0, cost: 0, messageCount: 0 },
      setStats: vi.fn(),
      setStreamingResponse: vi.fn(),
      setThinkingState: v => thinkingUpdates.push(v),
      setActivityState: vi.fn(),
      setContextTokens: vi.fn(),
      setIsProcessing: vi.fn(),
      setEditingQueueIndex: vi.fn(),
      setLoopIteration: vi.fn(),
      setLoopActive: vi.fn(),
      llmMessages: { current: [] },
      loopCancelledRef: { current: false },
      sessionRef: { current: null },
      addMessage: vi.fn(),
      estimateContextTokens: () => 0,
      validateAndRepairMessages: () => false,
      debugLog: vi.fn(),
    };

    await runAgentImpl(ctx, 'Retry test');
    const liveThinking = thinkingUpdates.filter(
      (u): u is ThinkingState => u !== null && u.status === 'Thinking...',
    );
    expect(liveThinking).toHaveLength(2);
    expect(liveThinking[0]!.detail).toBe(`${'First attempt thought'.length} chars`);
    expect(liveThinking[1]!.detail).toBe(`${'Retry'.length} chars`);
    expect(liveThinking[1]!.thinking).toBe('Retry');
  });
});

describe('Wave D4: TurnExecutionState discriminated union validation', () => {
  it('accepts all valid phase/effect combinations', () => {
    const validStates: TurnExecutionState[] = [
      { phase: 'ready', activeEffects: [] },
      { phase: 'response_recorded', activeEffects: [] },
      { phase: 'context_recorded', activeEffects: [] },
      { phase: 'provider_pending', activeEffects: [{ kind: 'provider', id: 'req-1' }] },
      { phase: 'verification_pending', activeEffects: [{ kind: 'verification', id: 'ver-1' }] },
      { phase: 'question_pending', activeEffects: [{ kind: 'question', id: 'q-1' }] },
      { phase: 'tools_pending', activeEffects: [] },
      { phase: 'tools_pending', activeEffects: [{ kind: 'tool', id: 't-1' }] },
      {
        phase: 'tools_pending',
        activeEffects: [
          { kind: 'tool', id: 't-1' },
          { kind: 'tool', id: 't-2' },
        ],
      },
    ];

    for (const state of validStates) {
      expect(() => validateExecutionState(state)).not.toThrow();
    }
  });

  it('rejects mismatched phase/effect pairs and invalid cardinalities', () => {
    const invalidStates: unknown[] = [
      { phase: 'ready', activeEffects: [{ kind: 'provider', id: 'req-1' }] },
      { phase: 'response_recorded', activeEffects: [{ kind: 'tool', id: 't-1' }] },
      { phase: 'context_recorded', activeEffects: [{ kind: 'tool', id: 't-1' }] },
      { phase: 'provider_pending', activeEffects: [] },
      { phase: 'provider_pending', activeEffects: [{ kind: 'tool', id: 't-1' }] },
      {
        phase: 'provider_pending',
        activeEffects: [
          { kind: 'provider', id: 'p-1' },
          { kind: 'provider', id: 'p-2' },
        ],
      },
      { phase: 'verification_pending', activeEffects: [] },
      { phase: 'verification_pending', activeEffects: [{ kind: 'provider', id: 'p-1' }] },
      { phase: 'question_pending', activeEffects: [] },
      { phase: 'question_pending', activeEffects: [{ kind: 'tool', id: 't-1' }] },
      { phase: 'tools_pending', activeEffects: [{ kind: 'provider', id: 'p-1' }] },
      {
        phase: 'tools_pending',
        activeEffects: [
          { kind: 'tool', id: 'dup' },
          { kind: 'tool', id: 'dup' },
        ],
      },
    ];

    for (const state of invalidStates) {
      expect(() => validateExecutionState(state)).toThrow();
    }
  });
});

describe('Wave D4: AcpSession turn state machine', () => {
  beforeEach(() => {
    mockChat.mockReset();
  });

  it('treats session/cancel on an idle session as a no-op and transitions cleanly across running/cancelled/idle', async () => {
    const { clientStream, agentStream } = createInMemoryStreamPair();
    const agent = serveAcp(agentStream);
    const conn = createClient()
      .onNotification('session/update', () => {})
      .connect(clientStream);

    await conn.agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} });
    const { sessionId } = await conn.agent.request(methods.agent.session.new, { cwd: tmpHome, mcpServers: [] });

    // Cancel while idle must be a clean no-op (no stale cancelled flag)
    await conn.agent.notify(methods.agent.session.cancel, { sessionId });

    mockChat.mockResolvedValueOnce({
      content: 'Idle cancel did not poison next prompt',
      finishReason: 'stop',
      usage: { inputTokens: 5, outputTokens: 5 },
    });
    const first = await conn.agent.request(methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: 'text', text: 'hello after idle cancel' }],
    });
    expect(first.stopReason).toBe('end_turn');

    // Now start a running turn and cancel it mid-flight
    let releasePending!: () => void;
    const pending = new Promise<void>(resolve => {
      releasePending = resolve;
    });
    mockChat.mockImplementationOnce(
      (_p: string, _m: unknown[], _t: unknown[], _model: string, _onToken?: StreamCallback, _onRetry?: unknown, opts?: ChatOptions) =>
        new Promise((_resolve, reject) => {
          releasePending();
          opts?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        }),
    );

    const runningPrompt = conn.agent.request(methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: 'text', text: 'slow turn' }],
    });
    await pending;
    await conn.agent.notify(methods.agent.session.cancel, { sessionId });
    const cancelledResult = await runningPrompt;
    expect(cancelledResult.stopReason).toBe('cancelled');

    // Session is back to idle; a subsequent prompt succeeds
    mockChat.mockResolvedValueOnce({
      content: 'Recovered cleanly',
      finishReason: 'stop',
      usage: { inputTokens: 5, outputTokens: 5 },
    });
    const afterCancel = await conn.agent.request(methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: 'text', text: 'follow up' }],
    });
    expect(afterCancel.stopReason).toBe('end_turn');

    await agent.shutdown();
  });
});

describe('Wave D4: useQueueState editingQueueIndex bounds invariant', () => {
  afterEach(() => {
    cleanup();
  });

  it('clears editingQueueIndex when setQueuedMessages shrinks the queue below it', async () => {
    let latest!: QueueStateHook;

    function Harness() {
      latest = useQueueState();
      return React.createElement(
        Text,
        null,
        `len=${latest.queuedMessages.length},edit=${String(latest.editingQueueIndex)}`,
      );
    }

    const app = render(React.createElement(Harness));
    const flush = () => new Promise(resolve => setTimeout(resolve, 10));

    // Seed 3 messages and edit index 2
    latest.setQueuedMessages([makeSubmission('a'), makeSubmission('b'), makeSubmission('c')]);
    latest.setEditingQueueIndex(2);
    await flush();
    expect(latest.queuedMessages).toHaveLength(3);
    expect(latest.editingQueueIndex).toBe(2);

    // Shrink to 2 items -> index 2 is now out of bounds, must clear to null
    latest.setQueuedMessages(prev => prev.slice(0, 2));
    await flush();
    expect(latest.queuedMessages).toHaveLength(2);
    expect(latest.editingQueueIndex).toBeNull();

    // Edit index 0, shrink to 1 item -> index 0 is still in bounds
    latest.setEditingQueueIndex(0);
    await flush();
    expect(latest.editingQueueIndex).toBe(0);

    latest.setQueuedMessages(prev => prev.slice(0, 1));
    await flush();
    expect(latest.queuedMessages).toHaveLength(1);
    expect(latest.editingQueueIndex).toBe(0);

    // Clear queue -> index 0 is out of bounds, must clear to null
    latest.setQueuedMessages([]);
    await flush();
    expect(latest.queuedMessages).toHaveLength(0);
    expect(latest.editingQueueIndex).toBeNull();

    app.unmount();
  });
});
