import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzePlan, MAX_CONCURRENT } from '../src/orchestration/validation.js';
import { validateGoalLimits } from '../src/goals/validation.js';
import { goalSupervisionFlags } from '../src/goals/supervised-cli.js';
import { evaluateTierAutoApproval } from '../src/goals/tier-approval.js';
import { runGoalCommand, GoalStore } from '../src/goals/index.js';
import { POD_ISOLATION_IMAGE, isPodIsolationImage, validateIsolation } from '../src/isolation/contracts.js';
import { assertLocalIsolationImage, runIsolatedCommand } from '../src/isolation/process.js';
import { toyPlan } from './helpers/orchestration-plan.js';

describe('Phase 0 goal concurrency ceilings, pod isolation, and tier auto-approval', () => {
  const savedPodEnv = process.env.CALLIOPE_POD_ISOLATION;
  const savedKube = process.env.KUBERNETES_SERVICE_HOST;
  const savedTask = process.env.ASTROLIFT_TASK_ID;
  const savedSandbox = process.env.IS_SANDBOX;
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'calliope-phase0-')));
  });

  afterEach(() => {
    if (savedPodEnv === undefined) delete process.env.CALLIOPE_POD_ISOLATION;
    else process.env.CALLIOPE_POD_ISOLATION = savedPodEnv;
    if (savedKube === undefined) delete process.env.KUBERNETES_SERVICE_HOST;
    else process.env.KUBERNETES_SERVICE_HOST = savedKube;
    if (savedTask === undefined) delete process.env.ASTROLIFT_TASK_ID;
    else process.env.ASTROLIFT_TASK_ID = savedTask;
    if (savedSandbox === undefined) delete process.env.IS_SANDBOX;
    else process.env.IS_SANDBOX = savedSandbox;
    rmSync(root, { recursive: true, force: true });
  });

  it('lifts maxConcurrent ceiling from 16 to 64 across plans and goals', () => {
    expect(MAX_CONCURRENT).toBe(64);
    const plan = toyPlan();
    plan.limits.maxConcurrent = 48;
    expect(analyzePlan(plan).plan.limits.maxConcurrent).toBe(48);

    plan.limits.maxConcurrent = 65;
    expect(() => analyzePlan(plan)).toThrow(/Invalid orchestration limit/);

    const limits = validateGoalLimits({
      tokenBudget: 100000,
      costBudgetNanos: 1_000_000_000,
      timeBudgetMs: 60000,
      planningTokens: 10000,
      planningCostNanos: 100_000_000,
      planningTimeMs: 15000,
      maxOutputTokens: 1000,
      maxAgents: 64,
      maxTasks: 128,
      maxDepth: 2,
      maxConcurrent: 64,
    });
    expect(limits.maxConcurrent).toBe(64);
  });

  it('accepts --isolation-backend pod and runs isolated verification commands without Docker-in-Docker', async () => {
    const sup = goalSupervisionFlags({ supervise: true, 'isolation-backend': 'pod' });
    expect(sup?.image).toBe(POD_ISOLATION_IMAGE);
    expect(isPodIsolationImage(sup!.image)).toBe(true);
    expect(() => validateIsolation({ version: 1, image: POD_ISOLATION_IMAGE })).not.toThrow();

    expect(() =>
      goalSupervisionFlags({
        supervise: true,
        'isolation-backend': 'pod',
        'isolation-image': 'sha256:' + 'a'.repeat(64),
      }),
    ).toThrow(/cannot be combined/);

    expect(() =>
      goalSupervisionFlags({ supervise: true, 'isolation-backend': 'vm' }),
    ).toThrow(/must be docker or pod/);

    // Fail-closed outside a container/pod unless CALLIOPE_POD_ISOLATION=1 is explicitly set.
    delete process.env.CALLIOPE_POD_ISOLATION;
    delete process.env.KUBERNETES_SERVICE_HOST;
    delete process.env.ASTROLIFT_TASK_ID;
    delete process.env.IS_SANDBOX;
    await expect(assertLocalIsolationImage(POD_ISOLATION_IMAGE)).rejects.toThrow(/Pod isolation/);

    // Succeeds inside pod sandbox context and executes verification commands in the mounted worktree.
    process.env.CALLIOPE_POD_ISOLATION = '1';
    await expect(assertLocalIsolationImage(POD_ISOLATION_IMAGE)).resolves.toBeUndefined();

    writeFileSync(join(root, 'hello.txt'), 'factory-ok\n');
    const evidence = await runIsolatedCommand(
      POD_ISOLATION_IMAGE,
      { artifactId: 'check-1', argv: ['cat', 'hello.txt'], timeoutMs: 5000 },
      [{ source: root, target: '/project' }],
    );
    expect(evidence.outcome).toBe('passed');
    expect(evidence.exitCode).toBe(0);
    expect(evidence.stdout.trim()).toBe('factory-ok');
    expect(evidence.cleanupConfirmed).toBe(true);
    expect(evidence.image).toBe(POD_ISOLATION_IMAGE);
  });

  it('deterministically gates --auto-approve-tier routine|standard and holds protected paths', () => {
    const routinePlan = toyPlan();
    routinePlan.workspace.allowedPaths = [{ path: 'src/utils', access: 'write' }];
    for (const agent of routinePlan.agents) {
      agent.allowedPaths = [{ path: 'src/utils', access: 'write' }];
    }
    for (const task of routinePlan.tasks) {
      for (const output of task.outputs) {
        if (output.path) output.path = 'src/utils/' + output.id + '.txt';
      }
    }
    routinePlan.limits.maxDepth = 1;

    expect(evaluateTierAutoApproval(routinePlan, 'routine').eligible).toBe(true);
    expect(evaluateTierAutoApproval(routinePlan, 'standard').eligible).toBe(true);

    // Whole-repo wildcard write ('.') is always held for human approval.
    const wildcardPlan = toyPlan();
    expect(evaluateTierAutoApproval(wildcardPlan, 'routine').eligible).toBe(false);
    expect(evaluateTierAutoApproval(wildcardPlan, 'standard').reason).toMatch(/protected\/high-risk/);

    // Protected workflow path is always held.
    const workflowPlan = structuredClone(routinePlan);
    workflowPlan.workspace.allowedPaths = [{ path: '.github/workflows/ci.yml', access: 'write' }];
    expect(evaluateTierAutoApproval(workflowPlan, 'standard').eligible).toBe(false);
    expect(evaluateTierAutoApproval(workflowPlan, 'standard').reason).toMatch(/\.github/);

    // Uncontained shell tool is held even on standard tier.
    const shellPlan = structuredClone(routinePlan);
    shellPlan.workspace.allowedTools = [...shellPlan.workspace.allowedTools, 'shell'];
    expect(evaluateTierAutoApproval(shellPlan, 'standard').eligible).toBe(false);
    expect(evaluateTierAutoApproval(shellPlan, 'standard').reason).toMatch(/Uncontained shell/);

    // Deep delegation fails routine tier but passes standard tier.
    const deepPlan = structuredClone(routinePlan);
    deepPlan.limits.maxDepth = 3;
    expect(evaluateTierAutoApproval(deepPlan, 'routine').eligible).toBe(false);
    expect(evaluateTierAutoApproval(deepPlan, 'standard').eligible).toBe(true);
  });

  it('rejects unknown --auto-approve-tier values via runGoalCommand with exit code 2', async () => {
    const out: string[] = [];
    const goals = new GoalStore(join(root, 'goals'));
    const code = await runGoalCommand(
      ['--auto-approve-tier', 'yolo', 'Update helper', '--json'],
      { cwd: root, goals, write: line => out.push(line) },
    );
    expect(code).toBe(2);
    expect(JSON.parse(out.at(-1)!).error.message).toMatch(/--auto-approve-tier must be one of routine, standard/);
  });
});
