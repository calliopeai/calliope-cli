import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  DEFAULT_GOAL_MAX_ROUNDS,
  GOAL_CANCELLED_MARKER,
  GOAL_COMPLETE_MARKER,
  GOAL_REPL_USAGE,
  buildGoalAuditPrompt,
  buildGoalInitialPrompt,
  detectGoalMarker,
  formatGoalStartSummary,
  formatWaitDuration,
  parseDurationMs,
  parseGoalCommand,
  parseGoalTokens,
  parseResetDelayMs,
  planGoalRecoveryWait,
  runGoalVerificationCommand,
  tokenizeGoalInput,
  waitForGoalRecovery,
} from '../src/goal-mode.js';
import { StreamInterruptedError, ProviderRefusalError } from '../src/errors.js';
import { clearLiveRateLimits, recordRateLimitHeaders } from '../src/usage/quota.js';
import { handleCommand, type CommandContext } from '../src/ui/commands.js';
import { runGoalImpl, type AgentContext } from '../src/ui/agent.js';
import { runGoalCliCommand, runHeadlessGoal } from '../src/headless-goal.js';
import { CAP_EXIT_CODE } from '../src/headless.js';
import { IterationLedger } from '../src/iteration-ledger.js';
import type { Message } from '../src/types.js';
import type { TurnOptions, TurnResult } from '../src/runtime/index.js';

function makeCommandContext(overrides: Partial<CommandContext> = {}): {
  ctx: CommandContext;
  messages: Array<{ type: string; content: string }>;
  runGoal: ReturnType<typeof vi.fn>;
  runLoop: ReturnType<typeof vi.fn>;
  cancelActiveTurn: ReturnType<typeof vi.fn>;
} {
  const messages: Array<{ type: string; content: string }> = [];
  const runGoal = vi.fn();
  const runLoop = vi.fn();
  const cancelActiveTurn = vi.fn();
  const ctx: CommandContext = {
    provider: 'anthropic',
    actualProvider: 'anthropic',
    actualModel: 'claude-sonnet-4-6',
    model: 'claude-sonnet-4-6',
    mode: 'auto',
    confirmMode: false,
    messages: [],
    stats: { inputTokens: 0, outputTokens: 0, cost: 0, messageCount: 0 },
    loopActive: false,
    isProcessing: false,
    thinkingState: null,
    streamingResponse: '',
    queuedMessages: [],
    debugEnabled: false,
    modalMode: 'none',
    setProvider: vi.fn(),
    setModel: vi.fn(),
    setMode: vi.fn(),
    setConfirmMode: vi.fn(),
    setMessages: vi.fn(),
    setStats: vi.fn(),
    setModalMode: vi.fn(),
    setAvailableModels: vi.fn(),
    setLoopActive: vi.fn(),
    setLoopPrompt: vi.fn(),
    setLoopMaxIterations: vi.fn(),
    setLoopCompletionPromise: vi.fn(),
    setLoopIteration: vi.fn(),
    setContextTokens: vi.fn(),
    setDebugEnabled: vi.fn(),
    llmMessages: { current: [] },
    undoStack: { current: [] },
    redoStack: { current: [] },
    loopCancelledRef: { current: false },
    sessionRef: { current: null },
    addMessage: (type, content) => { messages.push({ type, content }); },
    estimateContextTokens: () => 0,
    runLoop,
    runGoal,
    cancelActiveTurn,
    startFleetPolling: vi.fn(),
    ...overrides,
  };
  return { ctx, messages, runGoal, runLoop, cancelActiveTurn };
}

function makeAgentContext(overrides: Partial<AgentContext> = {}): {
  ctx: AgentContext;
  messages: Array<{ type: string; content: string }>;
  llmMessages: { current: Message[] };
  ledger: IterationLedger;
} {
  const messages: Array<{ type: string; content: string }> = [];
  const llmMessages: { current: Message[] } = { current: [] };
  const ledger = new IterationLedger();
  const ctx: AgentContext = {
    provider: 'openai',
    model: 'gpt-5.4',
    mode: 'auto',
    confirmMode: false,
    autoRoute: false,
    actualProvider: 'openai',
    actualModel: 'gpt-5.4',
    stats: { inputTokens: 0, outputTokens: 0, cost: 0, messageCount: 0 },
    ledger,
    setStats: vi.fn(),
    setStreamingResponse: vi.fn(),
    setThinkingState: vi.fn(),
    setActivityState: vi.fn(),
    setContextTokens: vi.fn(),
    setIsProcessing: vi.fn(),
    setEditingQueueIndex: vi.fn(),
    setLoopIteration: vi.fn(),
    setLoopActive: vi.fn(),
    llmMessages,
    loopCancelledRef: { current: false },
    sessionRef: { current: null },
    addMessage: (type, content) => { messages.push({ type, content }); },
    ...overrides,
  };
  return { ctx, messages, llmMessages, ledger };
}

describe('goal-mode parsing and helpers', () => {
  it('tokenizes unquoted, double-quoted, and single-quoted arguments', () => {
    expect(tokenizeGoalInput('fix the build --verify "npm test && npm run lint" --max-cost 2.5')).toEqual([
      'fix', 'the', 'build', '--verify', 'npm test && npm run lint', '--max-cost', '2.5',
    ]);
    expect(tokenizeGoalInput("ship it --verify 'echo \"ok\"'")).toEqual([
      'ship', 'it', '--verify', 'echo "ok"',
    ]);
    expect(tokenizeGoalInput('unterminated "quote')).toEqual({
      error: 'Unterminated " quote in /goal command.',
    });
  });

  it('parses free-form goal commands, flags, stop, and errors', () => {
    expect(parseGoalCommand('')).toEqual({ kind: 'empty' });
    expect(parseGoalCommand('stop')).toEqual({ kind: 'stop' });
    expect(parseGoalCommand('STOP')).toEqual({ kind: 'stop' });

    const simple = parseGoalCommand('Refactor parser and make all tests green');
    expect(simple).toEqual({
      kind: 'start',
      goal: 'Refactor parser and make all tests green',
      options: { maxRounds: Infinity },
    });
    expect(DEFAULT_GOAL_MAX_ROUNDS).toBe(Infinity);

    const full = parseGoalCommand(
      '--max-rounds 10 --max-cost 3.5 --max-time=1800 --verify "npm test" Fix auth edge cases',
    );
    expect(full).toEqual({
      kind: 'start',
      goal: 'Fix auth edge cases',
      options: { maxRounds: 10, maxCost: 3.5, maxTime: 1800, verify: 'npm test' },
    });

    const unlimited = parseGoalCommand('Overnight migration --max-iterations 0');
    expect(unlimited).toEqual({
      kind: 'start',
      goal: 'Overnight migration',
      options: { maxRounds: Infinity },
    });

    const literal = parseGoalTokens(['--max-rounds', '5', '--', '--not-a-flag', 'keep', 'working']);
    expect(literal).toEqual({
      kind: 'start',
      goal: '--not-a-flag keep working',
      options: { maxRounds: 5 },
    });

    expect(parseGoalCommand('--max-cost 0 fix it').kind).toBe('error');
    expect(parseGoalCommand('--max-time -5 fix it').kind).toBe('error');
    expect(parseGoalCommand('--max-rounds abc fix it').kind).toBe('error');
    expect(parseGoalCommand('--verify --max-cost 1 fix it').kind).toBe('error');
  });

  it('detects completion and cancellation markers accurately', () => {
    expect(detectGoalMarker(`All done.\n${GOAL_COMPLETE_MARKER}`)).toBe('complete');
    expect(detectGoalMarker(`Blocked.\n${GOAL_CANCELLED_MARKER}`)).toBe('cancelled');
    expect(detectGoalMarker('Still working...')).toBeNull();
    expect(detectGoalMarker(`${GOAL_COMPLETE_MARKER}\nWait, cancelled ${GOAL_CANCELLED_MARKER}`)).toBe('cancelled');
    expect(detectGoalMarker([{ type: 'text', text: `Done ${GOAL_COMPLETE_MARKER}` }])).toBe('complete');
    expect(detectGoalMarker(undefined)).toBeNull();
  });

  it('builds initial, audit, verify-failure prompts and start summary', () => {
    const initial = buildGoalInitialPrompt('Ship v2', { verify: 'npm test' });
    expect(initial).toContain('Ship v2');
    expect(initial).toContain('npm test');
    expect(initial).toContain(GOAL_COMPLETE_MARKER);
    expect(initial).toContain(GOAL_CANCELLED_MARKER);

    const audit = buildGoalAuditPrompt('Ship v2', 2, 10);
    expect(audit).toContain('round 2/10');
    expect(audit).toContain('Audit your work thoroughly');

    const verifyAudit = buildGoalAuditPrompt('Ship v2', 3, Infinity, {
      verifyCommand: 'npm test',
      verifyFailure: 'FAIL src/a.test.ts',
      exitCode: 1,
    });
    expect(verifyAudit).toContain('round 3: verification failed');
    expect(verifyAudit).toContain('exit 1');
    expect(verifyAudit).toContain('FAIL src/a.test.ts');

    const summary = formatGoalStartSummary('Ship v2', {
      maxRounds: 10,
      maxCost: 2,
      maxTime: 600,
      verify: 'npm test',
    });
    expect(summary).toContain('Max rounds: 10');
    expect(summary).toContain('Max cost: $2');
    expect(summary).toContain('Max time: 600s');
    expect(summary).toContain('Verify gate: npm test');
  });

  it('executes verification commands and respects abort signals', async () => {
    const ok = await runGoalVerificationCommand('node -e "console.log(\'verified-ok\')"', process.cwd());
    expect(ok.passed).toBe(true);
    expect(ok.exitCode).toBe(0);
    expect(ok.output).toContain('verified-ok');

    const fail = await runGoalVerificationCommand('node -e "console.error(\'boom\'); process.exit(2)"', process.cwd());
    expect(fail.passed).toBe(false);
    expect(fail.exitCode).toBe(2);
    expect(fail.output).toContain('boom');

    const controller = new AbortController();
    controller.abort();
    const aborted = await runGoalVerificationCommand('node -e "console.log(1)"', process.cwd(), controller.signal);
    expect(aborted.passed).toBe(false);
    expect(aborted.output).toContain('cancelled');
  });
});

describe('REPL /goal command handler', () => {
  it('prints usage when called with no arguments and reports flag errors', async () => {
    const { ctx, messages, runGoal } = makeCommandContext();
    await handleCommand('/goal', ctx);
    expect(messages.at(-1)?.content).toBe(GOAL_REPL_USAGE);
    expect(runGoal).not.toHaveBeenCalled();

    await handleCommand('/goal --max-cost -1 fix it', ctx);
    expect(messages.at(-1)?.type).toBe('error');
    expect(runGoal).not.toHaveBeenCalled();
  });

  it('starts a goal and stops an active goal cleanly', async () => {
    const { ctx, messages, runGoal, cancelActiveTurn } = makeCommandContext();
    await handleCommand('/goal Fix flaky tests --verify "npm test" --max-rounds 8', ctx);

    expect(ctx.setLoopActive).toHaveBeenCalledWith(true);
    expect(runGoal).toHaveBeenCalledWith('Fix flaky tests', { maxRounds: 8, verify: 'npm test' });
    expect(messages.some(m => m.content.includes('Goal Mode Started'))).toBe(true);

    // Stopping when active cancels the active turn.
    ctx.loopActive = true;
    await handleCommand('/goal stop', ctx);
    expect(ctx.loopCancelledRef.current).toBe(true);
    expect(cancelActiveTurn).toHaveBeenCalled();
    expect(ctx.setLoopActive).toHaveBeenCalledWith(false);
    expect(messages.at(-1)?.content).toBe('Goal cancelled');

    // Stopping when inactive reports cleanly.
    ctx.loopActive = false;
    await handleCommand('/goal stop', ctx);
    expect(messages.at(-1)?.content).toBe('No active goal to cancel');
  });

  it('refuses starting a goal when another goal or turn is active', async () => {
    const active = makeCommandContext({ loopActive: true });
    await handleCommand('/goal do work', active.ctx);
    expect(active.runGoal).not.toHaveBeenCalled();
    expect(active.messages.at(-1)?.content).toContain('already running');

    const busy = makeCommandContext({ isProcessing: true });
    await handleCommand('/goal do work', busy.ctx);
    expect(busy.runGoal).not.toHaveBeenCalled();
    expect(busy.messages.at(-1)?.content).toContain('turn is already running');
  });
});

describe('runGoalImpl audit and verification loop', () => {
  it('audits when marker is missing and completes when marker + verify pass', async () => {
    const { ctx, messages, llmMessages } = makeAgentContext();
    const seenPrompts: string[] = [];
    let verifyCalls = 0;

    const runTurnFn = vi.fn(async (_ctx: AgentContext, prompt: unknown) => {
      seenPrompts.push(String(prompt));
      if (seenPrompts.length === 1) {
        llmMessages.current.push({ role: 'assistant', content: 'Made initial edits.' });
      } else if (seenPrompts.length === 2) {
        llmMessages.current.push({ role: 'assistant', content: `Think it is done ${GOAL_COMPLETE_MARKER}` });
      } else {
        llmMessages.current.push({ role: 'assistant', content: `Fixed test failure ${GOAL_COMPLETE_MARKER}` });
      }
      return true;
    });

    const verifyFn = vi.fn(async () => {
      verifyCalls++;
      return verifyCalls === 1
        ? { passed: false, exitCode: 1, output: 'AssertionError: expected 2 to be 3' }
        : { passed: true, exitCode: 0, output: 'ok' };
    });

    await runGoalImpl(ctx, 'Fix math bug', { maxRounds: 5, verify: 'npm test' }, {
      runTurnFn,
      verifyFn,
      delayMs: 0,
    });

    expect(runTurnFn).toHaveBeenCalledTimes(3);
    expect(verifyFn).toHaveBeenCalledTimes(2);
    expect(seenPrompts[1]).toContain('GOAL AUDIT — round 2/5');
    expect(seenPrompts[2]).toContain('verification failed');
    expect(seenPrompts[2]).toContain('AssertionError');
    expect(messages.some(m => m.content.includes('Verification passed and goal completed in 3 rounds'))).toBe(true);
    expect(ctx.setLoopActive).toHaveBeenLastCalledWith(false);
    expect(ctx.setIsProcessing).toHaveBeenLastCalledWith(false);
  });

  it('stops on agent cancellation marker, cost cap, time cap, and max rounds', async () => {
    // Agent emits GOAL_CANCELLED
    const cancelled = makeAgentContext();
    await runGoalImpl(cancelled.ctx, 'Impossible task', { maxRounds: 5 }, {
      delayMs: 0,
      runTurnFn: async () => {
        cancelled.llmMessages.current.push({ role: 'assistant', content: `Blocked ${GOAL_CANCELLED_MARKER}` });
        return true;
      },
    });
    expect(cancelled.messages.some(m => m.content.includes('Goal cancelled by agent'))).toBe(true);

    // Max rounds exhausted
    const maxRoundsCase = makeAgentContext();
    const roundsRun = vi.fn(async () => {
      maxRoundsCase.llmMessages.current.push({ role: 'assistant', content: 'still going' });
      return true;
    });
    await runGoalImpl(maxRoundsCase.ctx, 'Long task', { maxRounds: 2 }, {
      delayMs: 0,
      runTurnFn: roundsRun,
    });
    expect(roundsRun).toHaveBeenCalledTimes(2);
    expect(maxRoundsCase.messages.some(m => m.content.includes('stopped after 2 rounds without reaching completion'))).toBe(true);

    // Cost cap hit between rounds
    const costCase = makeAgentContext();
    let calls = 0;
    await runGoalImpl(costCase.ctx, 'Expensive task', { maxRounds: 5, maxCost: 1.0 }, {
      delayMs: 0,
      runTurnFn: async () => {
        calls++;
        costCase.ledger.startIteration(calls);
        costCase.ledger.recordTokens(1000, 1000, 1.25);
        costCase.ledger.endIteration('success');
        costCase.llmMessages.current.push({ role: 'assistant', content: 'working' });
        return true;
      },
    });
    expect(calls).toBe(1);
    expect(costCase.messages.some(m => m.content.includes('--max-cost'))).toBe(true);

    // Time cap hit before round 2
    const timeCase = makeAgentContext();
    let clock = 1000;
    await runGoalImpl(timeCase.ctx, 'Timed task', { maxRounds: 5, maxTime: 10 }, {
      delayMs: 0,
      now: () => clock,
      runTurnFn: async () => {
        clock += 15_000;
        timeCase.llmMessages.current.push({ role: 'assistant', content: 'working' });
        return true;
      },
    });
    expect(timeCase.messages.some(m => m.content.includes('--max-time'))).toBe(true);
  });
});

describe('headless `calliope goal` runner', () => {
  beforeEach(() => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-test-goal');
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test-goal');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it('runs multi-round headless goal with verification gate and emits done event', async () => {
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    let turn = 0;
    let verifyCount = 0;

    const runTurnFn = vi.fn(async (opts: TurnOptions): Promise<TurnResult> => {
      turn++;
      const reply = turn === 1
        ? 'Checked files, still fixing.'
        : `Done now ${GOAL_COMPLETE_MARKER}`;
      opts.messages.current.push({ role: 'assistant', content: reply });
      return {
        reason: 'completed',
        iterations: 2,
        totals: { inputTokens: 100, outputTokens: 50, cost: 0.01 },
      };
    });

    const verifyFn = vi.fn(async () => {
      verifyCount++;
      return verifyCount === 1
        ? { passed: false, exitCode: 1, output: 'test failed' }
        : { passed: true, exitCode: 0, output: 'all pass' };
    });

    const exitCode = await runHeadlessGoal({
      goal: 'Fix tests',
      provider: 'openai',
      model: 'gpt-5.4',
      maxRounds: 5,
      verify: 'npm test',
      outputMode: 'json',
    }, {
      runTurnFn,
      verifyFn,
      emitFn: (ev) => { events.push({ type: ev.type, data: ev.data }); },
    });

    expect(exitCode).toBe(0);
    expect(runTurnFn).toHaveBeenCalledTimes(3);
    expect(verifyFn).toHaveBeenCalledTimes(2);
    const done = events.find(e => e.type === 'done');
    expect(done?.data.reason).toBe('completed');
    expect(done?.data.rounds).toBe(3);
    expect(done?.data.iterations).toBe(6);
  });

  it('enforces --max-cost and returns CAP_EXIT_CODE (6)', async () => {
    const events: Array<{ type: string; kind?: string; data: Record<string, unknown> }> = [];
    const exitCode = await runHeadlessGoal({
      goal: 'Spend test',
      provider: 'openai',
      model: 'gpt-5.4',
      maxRounds: 5,
      maxCost: 0.5,
      outputMode: 'json',
    }, {
      runTurnFn: async (opts) => {
        opts.messages.current.push({ role: 'assistant', content: 'partial' });
        return {
          reason: 'completed',
          iterations: 1,
          totals: { inputTokens: 500, outputTokens: 200, cost: 0.6 },
        };
      },
      emitFn: (ev) => { events.push({ type: ev.type, kind: ev.kind, data: ev.data }); },
    });

    expect(exitCode).toBe(CAP_EXIT_CODE);
    expect(events.some(e => e.type === 'budget_exceeded' && e.kind === 'cost')).toBe(true);
  });

  it('parses CLI flags in runGoalCliCommand and rejects invalid usage cleanly', async () => {
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    const emitFn = (ev: { type: string; data: Record<string, unknown> }) => { events.push(ev); };

    const stopCode = await runGoalCliCommand(['stop', '--json'], { deps: { emitFn } });
    expect(stopCode).toBe(2);

    const badCost = await runGoalCliCommand(['--max-cost', '0', 'fix', '--json'], { deps: { emitFn } });
    expect(badCost).toBe(2);

    const okCode = await runGoalCliCommand(
      ['--provider', 'openai', '--model', 'gpt-5.4', '--max-rounds', '3', '--json', 'Finish the task'],
      {
        deps: {
          emitFn,
          runTurnFn: async (opts) => {
            opts.messages.current.push({ role: 'assistant', content: `All set ${GOAL_COMPLETE_MARKER}` });
            return { reason: 'completed', iterations: 1, totals: { inputTokens: 10, outputTokens: 10, cost: 0.001 } };
          },
        },
      },
    );
    expect(okCode).toBe(0);
  });

  it('waits on quota resets and retries the same round in headless mode', async () => {
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    const waited: number[] = [];
    let calls = 0;

    const exitCode = await runHeadlessGoal({
      goal: 'Multi-day migration',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      maxRounds: Infinity,
      outputMode: 'json',
    }, {
      waitFn: async (ms) => { waited.push(ms); },
      emitFn: (ev) => { events.push({ type: ev.type, data: ev.data }); },
      runTurnFn: async (opts) => {
        calls++;
        if (calls === 1) {
          const err = Object.assign(new Error('You have hit your 5-hour usage limit. Resets in 2 hours 30 minutes.'), {
            status: 429,
          });
          throw err;
        }
        // Ensure failed round did not leave duplicate user prompts in history.
        const userCount = opts.messages.current.filter(m => m.role === 'user').length;
        expect(userCount).toBe(1);
        // Anthropic headless runs must pass onToken so streaming lifts the 8,192 output cap.
        expect(typeof opts.onToken).toBe('function');
        opts.messages.current.push({ role: 'assistant', content: `Finished ${GOAL_COMPLETE_MARKER}` });
        return { reason: 'completed', iterations: 2, totals: { inputTokens: 200, outputTokens: 100, cost: 0.02 } };
      },
    });

    expect(exitCode).toBe(0);
    expect(calls).toBe(2);
    expect(waited).toEqual([2 * 3_600_000 + 30 * 60_000 + 2_000]);
    const waitEvent = events.find(e => e.type === 'status' && e.data.waiting === true);
    expect(waitEvent?.data.kind).toBe('quota');
    expect(waitEvent?.data.source).toBe('message');
  });
});

describe('goal recovery wait planning (quota resets, rate limits, transient errors)', () => {
  afterEach(() => {
    clearLiveRateLimits();
  });

  it('parses durations, timestamps, and formats multi-day waits', () => {
    expect(parseDurationMs('45s')).toBe(45_000);
    expect(parseDurationMs('2h15m30s')).toBe((2 * 3600 + 15 * 60 + 30) * 1000);
    expect(parseDurationMs('1 day 2 hours')).toBe((86_400 + 7200) * 1000);

    const nowMs = Date.parse('2026-12-11T12:00:00Z');
    expect(parseResetDelayMs('2026-12-11T17:00:00Z', nowMs)).toBe(5 * 3_600_000);
    expect(parseResetDelayMs(String(Math.floor(nowMs / 1000) + 120), nowMs)).toBe(120_000);
    expect(parseResetDelayMs('90', nowMs)).toBe(90_000);

    expect(formatWaitDuration(45_000)).toBe('45s');
    expect(formatWaitDuration(5 * 60_000)).toBe('5m');
    expect(formatWaitDuration(2 * 3_600_000 + 15 * 60_000)).toBe('2h 15m');
    expect(formatWaitDuration(27 * 3_600_000)).toBe('1d 3h');
  });

  it('extracts reset times from headers, live quota windows, prose, and falls back to backoff', () => {
    const nowMs = Date.parse('2026-12-11T12:00:00Z');

    // Header ISO timestamp
    const headerErr = Object.assign(new Error('429 Too Many Requests'), {
      status: 429,
      headers: { 'anthropic-ratelimit-tokens-reset': '2026-12-11T12:10:00Z' },
    });
    const headerPlan = planGoalRecoveryWait(headerErr, 1, { provider: 'anthropic', nowMs });
    expect(headerPlan).toMatchObject({ kind: 'rate_limit', source: 'header', delayMs: 10 * 60_000 + 2_000 });

    // Live rate-limit headers captured passively by Calliope
    recordRateLimitHeaders('anthropic', { 'retry-after': '180' }, 429);
    const livePlan = planGoalRecoveryWait(new Error('HTTP 429 rate limit'), 1, { provider: 'anthropic', nowMs });
    expect(livePlan).toMatchObject({ kind: 'rate_limit', source: 'header', delayMs: 180_000 + 2_000 });
    clearLiveRateLimits();

    // Error message ISO reset timestamp
    const isoErr = new Error('Weekly usage limit exceeded. Quota resets at 2026-12-12T12:00:00Z.');
    const isoPlan = planGoalRecoveryWait(isoErr, 1, { nowMs });
    expect(isoPlan).toMatchObject({ kind: 'quota', source: 'message', delayMs: 86_400_000 + 2_000 });

    // Quota backoff progression when no hint is provided
    expect(planGoalRecoveryWait(new Error('Quota exhausted'), 1, { nowMs })?.delayMs).toBe(5 * 60_000);
    expect(planGoalRecoveryWait(new Error('Quota exhausted'), 2, { nowMs })?.delayMs).toBe(10 * 60_000);
    expect(planGoalRecoveryWait(new Error('Quota exhausted'), 4, { nowMs })?.delayMs).toBe(30 * 60_000);
    expect(planGoalRecoveryWait(new Error('Quota exhausted'), 9, { nowMs })?.delayMs).toBe(30 * 60_000);

    // Server overload (529) & StreamInterruptedError are recoverable
    expect(planGoalRecoveryWait(Object.assign(new Error('Overloaded'), { status: 529 }), 1, { nowMs })?.kind).toBe('server');
    expect(planGoalRecoveryWait(new StreamInterruptedError(), 1, { nowMs })?.kind).toBe('network');

    // Terminal auth and policy refusals return null (do NOT wait)
    expect(planGoalRecoveryWait(Object.assign(new Error('401 Invalid API key'), { status: 401 }), 1, { nowMs })).toBeNull();
    expect(planGoalRecoveryWait(new ProviderRefusalError(), 1, { nowMs })).toBeNull();
  });

  it('pauses on quota reset in REPL runGoalImpl, resumes same round, and respects --max-time', async () => {
    const { ctx, messages, llmMessages } = makeAgentContext();
    const waited: number[] = [];
    let attempts = 0;

    await runGoalImpl(ctx, 'Overnight refactor', { maxRounds: Infinity }, {
      delayMs: 0,
      waitFn: async (ms) => { waited.push(ms); },
      runTurnFn: async (roundCtx) => {
        attempts++;
        if (attempts === 1) {
          llmMessages.current.push({ role: 'user', content: 'round 1 prompt' });
          roundCtx.onTurnError?.(Object.assign(new Error('Usage limit reached. Try again in 30m.'), { status: 429 }));
          return false;
        }
        llmMessages.current.push({ role: 'assistant', content: `Done! ${GOAL_COMPLETE_MARKER}` });
        return true;
      },
    });

    expect(attempts).toBe(2);
    expect(waited).toEqual([30 * 60_000 + 2_000]);
    expect(messages.some(m => m.content.includes('Paused (quota/usage limit reached'))).toBe(true);
    expect(messages.some(m => m.content.includes('Goal completed in 1 round'))).toBe(true);

    // If wait would exceed --max-time, stops cleanly without sleeping.
    const timed = makeAgentContext();
    const timedWaits: number[] = [];
    await runGoalImpl(timed.ctx, 'Short window', { maxRounds: Infinity, maxTime: 60 }, {
      delayMs: 0,
      now: () => 1_000_000,
      waitFn: async (ms) => { timedWaits.push(ms); },
      runTurnFn: async (roundCtx) => {
        roundCtx.onTurnError?.(new Error('Usage limit reached. Resets in 2 hours.'));
        return false;
      },
    });
    expect(timedWaits).toEqual([]);
    expect(timed.messages.some(m => m.content.includes('would exceed --max-time'))).toBe(true);
  });

  it('waits in cancellable chunks via waitForGoalRecovery', async () => {
    const controller = new AbortController();
    controller.abort();
    await waitForGoalRecovery(50, controller.signal);
    await waitForGoalRecovery(5);
  });

  it('covers headless goal cancellation, max_rounds, max_time, non-completed reason, and text mode', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-test-goal');
    const events: Array<{ type: string; kind?: string; data: Record<string, unknown> }> = [];
    const emitFn = (ev: { type: string; kind?: string; data: Record<string, unknown> }) => { events.push(ev); };

    // Agent emits GOAL_CANCELLED -> exit 130
    const cancelCode = await runHeadlessGoal({
      goal: 'Cancel test',
      provider: 'openai',
      model: 'gpt-5.4',
      maxRounds: 3,
      outputMode: 'json',
    }, {
      emitFn,
      runTurnFn: async (opts) => {
        opts.messages.current.push({ role: 'assistant', content: `Stopping ${GOAL_CANCELLED_MARKER}` });
        return { reason: 'completed', iterations: 1, totals: { inputTokens: 10, outputTokens: 5, cost: 0.001 } };
      },
    });
    expect(cancelCode).toBe(130);

    // Exhaust maxRounds -> exit 4
    const maxRoundsCode = await runHeadlessGoal({
      goal: 'Never finishes',
      provider: 'openai',
      model: 'gpt-5.4',
      maxRounds: 2,
      outputMode: 'json',
    }, {
      emitFn,
      runTurnFn: async (opts) => {
        opts.messages.current.push({ role: 'assistant', content: 'still working' });
        return { reason: 'completed', iterations: 1, totals: { inputTokens: 10, outputTokens: 5, cost: 0.001 } };
      },
    });
    expect(maxRoundsCode).toBe(4);

    // Wait exceeding maxTime -> exit CAP_EXIT_CODE (6)
    let clock = 1_000_000;
    const timeCapCode = await runHeadlessGoal({
      goal: 'Tight deadline',
      provider: 'openai',
      model: 'gpt-5.4',
      maxRounds: 5,
      maxTime: 30,
      outputMode: 'json',
    }, {
      emitFn,
      now: () => clock,
      waitFn: async () => {},
      runTurnFn: async () => {
        throw Object.assign(new Error('Usage limit reached. Resets in 2 hours.'), { status: 429 });
      },
    });
    expect(timeCapCode).toBe(CAP_EXIT_CODE);

    // Turn ends with non-completed reason (length) -> exit 4
    const lengthCode = await runHeadlessGoal({
      goal: 'Length limit',
      provider: 'openai',
      model: 'gpt-5.4',
      maxRounds: 2,
      outputMode: 'json',
    }, {
      emitFn,
      runTurnFn: async () => ({
        reason: 'length',
        iterations: 1,
        totals: { inputTokens: 10, outputTokens: 5, cost: 0.001 },
      }),
    });
    expect(lengthCode).toBe(4);

    // Terminal error in runTurnFn -> exit 1
    const terminalCode = await runHeadlessGoal({
      goal: 'Auth error',
      provider: 'openai',
      model: 'gpt-5.4',
      maxRounds: 2,
      outputMode: 'json',
    }, {
      emitFn,
      runTurnFn: async () => {
        throw Object.assign(new Error('401 Invalid API key'), { status: 401 });
      },
    });
    expect(terminalCode).toBe(1);

    // Invalid --reasoning-effort / invalid --provider in runGoalCliCommand -> exit 2
    expect(await runGoalCliCommand(['--reasoning-effort', 'bogus', 'fix', '--json'], { deps: { emitFn } })).toBe(2);
    expect(await runGoalCliCommand(['--provider', 'not-a-provider', 'fix', '--json'], { deps: { emitFn } })).toBe(2);
    vi.unstubAllEnvs();
  });
});
