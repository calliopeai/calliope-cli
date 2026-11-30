import { describe, expect, it, vi } from 'vitest';
import { TurnController } from '../src/turn-controller.js';
import { CircuitBreaker } from '../src/circuit-breaker/index.js';
import { RuntimeControl, type ControlReceipt } from '../src/runtime/control.js';
import { isModalRenderable } from '../src/ui/state/use-modal-state.js';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('TurnController state machine', () => {
  it('closes the replace() TOCTOU window against concurrent run() calls', async () => {
    const controller = new TurnController();
    const firstStarted = deferred();
    const firstCleanup = deferred();
    const events: string[] = [];

    const first = controller.run(async signal => {
      events.push('first:start');
      firstStarted.resolve();
      await new Promise<void>(resolve => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      await firstCleanup.promise;
      events.push('first:done');
    });

    await firstStarted.promise;
    expect(controller.busy).toBe(true);

    // Start replace() while first is still running
    const replacement = controller.replace(async () => {
      events.push('replacement:start');
      await Promise.resolve();
      events.push('replacement:done');
    });

    // Concurrent run() during replacing wait must be rejected
    await expect(controller.run(async () => {
      events.push('intruder:1');
    })).rejects.toThrow('A turn is already running');

    // Release first turn cleanup and race another run() in the handoff microtask
    firstCleanup.resolve();
    const handoffIntruder = first.then(() => {
      expect(controller.busy).toBe(true);
      return controller.run(async () => {
        events.push('intruder:2');
      });
    });

    await expect(handoffIntruder).rejects.toThrow('A turn is already running');
    await replacement;

    expect(controller.busy).toBe(false);
    expect(events).toEqual(['first:start', 'first:done', 'replacement:start', 'replacement:done']);
  });

  it('cancelling during replace() leaves controller idle without starting replacement work', async () => {
    const controller = new TurnController();
    const firstStarted = deferred();
    const firstCleanup = deferred();
    let replacementRan = false;

    const first = controller.run(async signal => {
      firstStarted.resolve();
      await new Promise<void>(resolve => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      await firstCleanup.promise;
    });

    await firstStarted.promise;
    const replacement = controller.replace(async () => {
      replacementRan = true;
    });

    controller.cancel();
    firstCleanup.resolve();
    await first;
    await replacement;

    expect(replacementRan).toBe(false);
    expect(controller.busy).toBe(false);
  });

  it('supersedes an earlier replace() with a later replace() cleanly', async () => {
    const controller = new TurnController();
    const firstStarted = deferred();
    const firstCleanup = deferred();
    const ran: string[] = [];

    const first = controller.run(async signal => {
      firstStarted.resolve();
      await new Promise<void>(resolve => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      await firstCleanup.promise;
    });

    await firstStarted.promise;
    const r1 = controller.replace(async () => { ran.push('r1'); });
    const r2 = controller.replace(async () => { ran.push('r2'); });

    firstCleanup.resolve();
    await Promise.all([first, r1, r2]);

    expect(ran).toEqual(['r2']);
    expect(controller.busy).toBe(false);
  });
});

describe('CircuitBreaker lifecycle state machine', () => {
  it('recovers half-open -> closed after 2 consecutive healthy checks and restores normal thresholds', () => {
    const breaker = new CircuitBreaker({
      breakers: {
        'repeated-failure': { maxConsecutiveErrors: 2 },
        'cost-runaway': { maxSessionCost: 5, maxCostPerMinute: 1, windowSizeMs: 60_000 },
        'infinite-loop': { maxIdenticalInWindow: 3, windowSize: 6, detectOscillation: true },
        'token-burn': { maxTokensPerIteration: 200_000, maxTotalTokens: 5_000_000 },
        'stall': { maxIdleIterations: 5 },
        'wall-clock': { maxSessionDurationMs: 0, maxIterationDurationMs: 600_000 },
      },
    });

    // Trip repeated-failure (closed -> open)
    expect(breaker.check({ iteration: 1, error: 'e1' }).tripped).toBe(false);
    expect(breaker.check({ iteration: 2, error: 'e2' })).toMatchObject({ tripped: true, breaker: 'repeated-failure' });
    expect(breaker.getHealth()).toBe('tripped');

    // Already open: does not double-trip, surfaces openBreakers
    const whileOpen = breaker.check({ iteration: 3, error: 'e3' });
    expect(whileOpen.tripped).toBe(false);
    expect(whileOpen.openBreakers).toEqual(['repeated-failure']);

    // Resume (open -> half-open)
    breaker.resume('repeated-failure');
    expect(breaker.getHealth()).toBe('warning');
    expect(breaker.getStatus().find(s => s.type === 'repeated-failure')?.state).toBe('half-open');

    // 1st healthy check: remains half-open
    expect(breaker.check({ iteration: 4, content: 'recovered step 1' }).tripped).toBe(false);
    expect(breaker.getStatus().find(s => s.type === 'repeated-failure')?.state).toBe('half-open');
    expect(breaker.getHealth()).toBe('warning');

    // 2nd consecutive healthy check: recovers to closed
    expect(breaker.check({ iteration: 5, content: 'recovered step 2' }).tripped).toBe(false);
    expect(breaker.getStatus().find(s => s.type === 'repeated-failure')?.state).toBe('closed');
    expect(breaker.getHealth()).toBe('ok');

    // Normal threshold (2 errors, not half-open 3) is restored
    expect(breaker.check({ iteration: 6, error: 'e6' }).tripped).toBe(false);
    expect(breaker.check({ iteration: 7, error: 'e7' })).toMatchObject({ tripped: true, breaker: 'repeated-failure' });
  });

  it('reset("cost-runaway") clears totalCost so it does not immediately re-trip', () => {
    const breaker = new CircuitBreaker({
      breakers: {
        'repeated-failure': { maxConsecutiveErrors: 3 },
        'cost-runaway': { maxSessionCost: 1.0, maxCostPerMinute: 10.0, windowSizeMs: 60_000 },
        'infinite-loop': { maxIdenticalInWindow: 3, windowSize: 6, detectOscillation: true },
        'token-burn': { maxTokensPerIteration: 200_000, maxTotalTokens: 5_000_000 },
        'stall': { maxIdleIterations: 5 },
        'wall-clock': { maxSessionDurationMs: 0, maxIterationDurationMs: 600_000 },
      },
    });

    const tripped = breaker.check({ iteration: 1, cost: 1.2, content: 'expensive' });
    expect(tripped).toMatchObject({ tripped: true, breaker: 'cost-runaway' });
    expect(breaker.getTrackingStats().totalCost).toBeCloseTo(1.2);

    breaker.reset('cost-runaway');
    expect(breaker.getTrackingStats().totalCost).toBe(0);
    expect(breaker.getStatus().find(s => s.type === 'cost-runaway')?.state).toBe('closed');

    // Next small-cost iteration must not immediately re-trip
    const next = breaker.check({ iteration: 2, cost: 0.1, content: 'cheap' });
    expect(next.tripped).toBe(false);
    expect(breaker.getTrackingStats().totalCost).toBeCloseTo(0.1);
  });
});

describe('RuntimeControl phase invariants', () => {
  const sessionId = 'session-invariants';
  const checksum = 'b'.repeat(64);

  function makeBoundary(overrides: Partial<Parameters<RuntimeControl['boundary']>[0]> = {}) {
    let revision = 0;
    return {
      sessionId,
      checkpoint: vi.fn(async () => ({ revision: `rev-${++revision}`, checksum })),
      validate: vi.fn(async () => {}),
      steer: vi.fn(),
      committed: vi.fn(async (_receipt: ControlReceipt) => {}),
      ...overrides,
    };
  }

  it('does not enter pausing before bind(), then transitions pausing -> paused -> resuming -> running', async () => {
    const control = new RuntimeControl();
    const pausePromise = control.pause('pre-bind-pause');

    // Pre-bind pause stays in running phase until bound
    expect(control.state.phase).toBe('running');
    expect(() => control.pause('second-pause')).toThrow('another pause');

    control.bind(sessionId);
    expect(control.state.phase).toBe('pausing');

    const validateGate = deferred();
    const validateEntered = deferred();
    const b = makeBoundary({
      validate: vi.fn(async () => {
        validateEntered.resolve();
        await validateGate.promise;
      }),
    });

    const running = control.boundary(b, false);
    const pausedReceipt = await pausePromise;
    expect(control.state.phase).toBe('paused');

    const resumePromise = control.resume(pausedReceipt);
    // Resume transitions cleanly into 'resuming' while boundary validates/commits
    expect(control.state.phase).toBe('resuming');
    await validateEntered.promise;
    expect(control.state.phase).toBe('resuming');

    validateGate.resolve();
    const resumedReceipt = await resumePromise;
    await running;

    expect(resumedReceipt.kind).toBe('resumed');
    expect(control.state.phase).toBe('running');
  });

  it('refuses new pause requests on an unbound restored RuntimeControl until bind()', async () => {
    const initial = new RuntimeControl();
    initial.bind(sessionId);
    const b = makeBoundary();
    const p = initial.pause('p1');
    const run = initial.boundary(b, false);
    const paused = await p;
    const resumed = await (async () => {
      const r = initial.resume(paused);
      await run;
      return r;
    })();

    const restored = RuntimeControl.fromCheckpoint({
      version: 1,
      sessionId,
      checkpoint: initial.state.checkpoint!,
      phase: 'running',
      pauses: [{ paused, resumed }],
      steering: [],
    });

    // Replay of historical pause ID still resolves idempotently
    await expect(restored.pause('p1')).resolves.toEqual(paused);
    // New pause before bind() is refused consistently with steer()
    expect(() => restored.pause('new-before-bind')).toThrow('another pause');
    expect(restored.state.phase).toBe('running');

    restored.bind(sessionId);
    const nextPause = restored.pause('after-bind');
    expect(restored.state.phase).toBe('pausing');
    restored.stop(new Error('done'));
    await expect(nextPause).rejects.toThrow('done');
  });
});

describe('UI modal renderability guard', () => {
  const emptyState = {
    modalMode: 'none' as const,
    toolOutput: null,
    availableModels: [],
    latestVersion: null,
    previousSession: null,
    pendingComplexPrompt: null,
    providerEntries: [],
    pendingSetupProvider: null,
  };

  it('returns false when modalMode is set without its required payload', () => {
    expect(isModalRenderable(emptyState)).toBe(false);
    expect(isModalRenderable({ ...emptyState, modalMode: 'model' })).toBe(false);
    expect(isModalRenderable({ ...emptyState, modalMode: 'upgrade' })).toBe(false);
    expect(isModalRenderable({ ...emptyState, modalMode: 'session-resume' })).toBe(false);
    expect(isModalRenderable({ ...emptyState, modalMode: 'complexity-warning' })).toBe(false);
    expect(isModalRenderable({ ...emptyState, modalMode: 'provider' })).toBe(false);
    expect(isModalRenderable({ ...emptyState, modalMode: 'api-key-setup' })).toBe(false);
    expect(isModalRenderable({ ...emptyState, modalMode: 'tool-output' })).toBe(false);
  });

  it('returns true for payload-less modals and modals with their required payload', () => {
    expect(isModalRenderable({ ...emptyState, modalMode: 'keys' })).toBe(true);
    expect(isModalRenderable({ ...emptyState, modalMode: 'sessions' })).toBe(true);
    expect(isModalRenderable({ ...emptyState, modalMode: 'upgrade', latestVersion: '2.0.0' })).toBe(true);
  });
});
