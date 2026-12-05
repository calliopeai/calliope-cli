/**
 * Tests for Wave A: Action-First `work` Mode & Risk Classification Fixes
 */

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { assessShellRisk, assessToolRisk, detectComplexity } from '../src/risk.js';
import { getSystemPrompt, type LLMProvider, type Message as LLMMessage, type Mode, type ToolCall } from '../src/types.js';
import { TOOLS } from '../src/tools.js';
import { scopeManager } from '../src/scope.js';

const runTurnMock = vi.fn();

vi.mock('../src/config.js', () => ({
  getProviderCred: vi.fn(() => ({})),
  default: {},
  get: vi.fn((key: string) => {
    if (key === 'maxIterations') return 3;
    if (key === 'audit') return { enabled: false };
    return undefined;
  }),
  getConfig: vi.fn(() => ({})),
}));

vi.mock('../src/hooks.js', () => ({
  checkHooksAllow: vi.fn(async () => ({ allowed: true })),
  executeHooks: vi.fn(async () => undefined),
  loadHooks: vi.fn(() => []),
}));

vi.mock('../src/policy.js', () => ({
  isPolicyEnabled: vi.fn(() => false),
  evaluatePolicy: vi.fn(),
}));

vi.mock('../src/sandbox/index.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/sandbox/index.js')>(),
  getSandboxMode: vi.fn(() => 'off'),
  isDockerAvailable: vi.fn(() => false),
  isNativeSandboxAvailable: vi.fn(() => false),
}));

vi.mock('../src/storage.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/storage.js')>(),
  saveMessageHistory: vi.fn(),
  recordCost: vi.fn(),
}));

vi.mock('../src/runtime/index.js', () => ({
  runTurn: (...args: unknown[]) => runTurnMock(...args),
}));

const { resolvePermission } = await import('../src/runtime/permissions.js');
const { runAgentImpl, _resetModeTracking } = await import('../src/ui/agent.js');
import type { AgentContext } from '../src/ui/agent.js';

describe('Wave A: tool & shell risk classification', () => {
  it('classifies read-only and harmless tools as none/low without confirmation', () => {
    const cases: Array<[string, Record<string, unknown>, 'none' | 'low']> = [
      ['glob', { pattern: 'src/**/*.ts' }, 'none'],
      ['grep', { pattern: 'assessToolRisk' }, 'none'],
      ['mermaid', { code: 'graph TD; A-->B' }, 'none'],
      ['ask_question', { question: 'Proceed?' }, 'none'],
      ['create_plan', { title: 'Plan', steps: ['a'] }, 'none'],
      ['web_search', { query: 'vitest' }, 'medium'],
      ['git', { operation: 'status' }, 'low'],
      ['git', { operation: 'diff' }, 'low'],
      ['git', { operation: 'log', args: '-n 5' }, 'low'],
      ['git', { operation: 'branch' }, 'low'],
      ['configure', { action: 'get', key: 'mode' }, 'none'],
      ['configure', { action: 'list' }, 'none'],
      ['configure', { action: 'discover', query: 'claude' }, 'none'],
    ];

    for (const [name, args, expectedLevel] of cases) {
      const result = assessToolRisk({ id: `call-${name}`, name, arguments: args });
      expect(result.level, `${name} ${JSON.stringify(args)}`).toBe(expectedLevel);
      expect(result.requiresConfirmation).toBe(false);
    }
  });

  it('classifies git and configure mutations accurately', () => {
    expect(assessToolRisk({ id: 'g1', name: 'git', arguments: { operation: 'add', args: '.' } }).level).toBe('medium');
    expect(assessToolRisk({ id: 'g2', name: 'git', arguments: { operation: 'commit', args: '-m test' } }).level).toBe('medium');
    expect(assessToolRisk({ id: 'g3', name: 'git', arguments: { operation: 'stash' } }).level).toBe('medium');
    expect(assessToolRisk({ id: 'g4', name: 'git', arguments: { operation: 'pull' } }).level).toBe('medium');

    const push = assessToolRisk({ id: 'g5', name: 'git', arguments: { operation: 'push' } });
    expect(push.level).toBe('high');
    expect(push.requiresConfirmation).toBe(true);

    const forcePush = assessToolRisk({ id: 'g6', name: 'git', arguments: { operation: 'push', args: '--force origin main' } });
    expect(forcePush.level).toBe('critical');
    expect(forcePush.requiresConfirmation).toBe(true);

    const shortForcePush = assessToolRisk({ id: 'g7', name: 'git', arguments: { operation: 'push', args: '-f origin main' } });
    expect(shortForcePush.level).toBe('critical');
    expect(shortForcePush.requiresConfirmation).toBe(true);

    expect(assessToolRisk({ id: 'c1', name: 'configure', arguments: { action: 'set', key: 'mode', value: 'work' } }).level).toBe('medium');
    expect(assessToolRisk({ id: 'c2', name: 'configure', arguments: { action: 'panel', models: ['a', 'b'] } }).level).toBe('medium');
  });

  it('applies sensitive-path and sensitive-extension checks to edit_file', () => {
    const normal = assessToolRisk({
      id: 'e1',
      name: 'edit_file',
      arguments: { path: 'src/risk.ts', old_string: 'a', new_string: 'b' },
    });
    expect(normal.level).toBe('medium');
    expect(normal.requiresConfirmation).toBe(false);

    const envFile = assessToolRisk({
      id: 'e2',
      name: 'edit_file',
      arguments: { path: '.env', old_string: 'A=1', new_string: 'A=2' },
    });
    expect(envFile.level).toBe('high');
    expect(envFile.requiresConfirmation).toBe(true);

    const etcFile = assessToolRisk({
      id: 'e3',
      name: 'edit_file',
      arguments: { path: '/etc/hosts', old_string: 'a', new_string: 'b' },
    });
    expect(etcFile.level).toBe('critical');
    expect(etcFile.requiresConfirmation).toBe(true);
  });

  it('classifies common read-only and local dev/test shell commands as low/medium', () => {
    for (const cmd of ['rg assessToolRisk src/', 'fd .ts src/', 'sed -n 1,5p src/risk.ts', 'awk "{print $1}" file.txt']) {
      const r = assessShellRisk(cmd);
      expect(r.level, cmd).toBe('low');
      expect(r.requiresConfirmation, cmd).toBe(false);
    }

    for (const cmd of [
      'npm test',
      'npm run build',
      'pnpm test',
      'pnpm run lint',
      'yarn test',
      'yarn run typecheck',
      'vitest run tests/risk.test.ts',
      'jest --watchAll=false',
      'pytest -q',
      'cargo test',
      'cargo build',
      'cargo check',
      'go test ./...',
      'go build ./...',
      'make test',
      'find . -name "*.ts"',
    ]) {
      const r = assessShellRisk(cmd);
      expect(r.level, cmd).toBe('medium');
      expect(r.requiresConfirmation, cmd).toBe(false);
    }
  });

  it('does not escalate harmless 2>&1 and /dev/null redirects to high/critical', () => {
    expect(assessShellRisk('npm test 2>&1').level).toBe('medium');
    expect(assessShellRisk('npm test 2>&1').requiresConfirmation).toBe(false);
    expect(assessShellRisk('vitest run 2>&1 | head -20').level).toBe('medium');
    expect(assessShellRisk('grep foo src/risk.ts 2>/dev/null').level).toBe('low');
    expect(assessShellRisk('ls -la >/dev/null 2>&1').level).toBe('low');
    expect(assessShellRisk('npm run build > /dev/null').level).toBe('medium');

    // Real file redirects and non-null /dev/ writes still escalate
    expect(assessShellRisk('npm test > out.log').level).toBe('high');
    expect(assessShellRisk('npm test 2>&1 > out.log').level).toBe('high');
    expect(assessShellRisk('echo x >> out.log').level).toBe('high');
    expect(assessShellRisk('echo x > /dev/sda').level).toBe('critical');
  });

  it('keeps sweeping keywords in detectComplexity while allowing routine coding requests', () => {
    expect(detectComplexity('delete all temporary files').isComplex).toBe(true);
    expect(detectComplexity('rewrite the entire codebase').isComplex).toBe(true);
    expect(detectComplexity('fix this typo in src/risk.ts').isComplex).toBe(false);
    expect(detectComplexity('handle empty arrays in parser').isComplex).toBe(false);
  });
});

describe('Wave A: permission resolution for PLAN_TOOLS and work mode risk confirmation', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'calliope-plan-tools-')));
    scopeManager.reset(cwd);
  });

  afterEach(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('permits glob and grep in plan mode while still denying mutating tools', async () => {
    const globCall: ToolCall = { id: 'p1', name: 'glob', arguments: { pattern: '**/*.ts' } };
    const grepCall: ToolCall = { id: 'p2', name: 'grep', arguments: { pattern: 'foo' } };
    const editCall: ToolCall = { id: 'p3', name: 'edit_file', arguments: { path: 'a.ts', old_string: 'x', new_string: 'y' } };

    expect((await resolvePermission(globCall, { cwd, mode: 'plan', confirmation: 'interactive' })).decision).toBe('allow');
    expect((await resolvePermission(grepCall, { cwd, mode: 'plan', confirmation: 'interactive' })).decision).toBe('allow');
    expect((await resolvePermission(editCall, { cwd, mode: 'plan', confirmation: 'interactive' })).decision).toBe('deny');
  });

  it('allows none/low/medium tools under risk confirmation while still confirming high/critical', async () => {
    const approve = vi.fn(async () => 'allow' as const);
    const mediumEdit: ToolCall = { id: 'w1', name: 'edit_file', arguments: { path: 'index.ts', old_string: 'a', new_string: 'b' } };
    const mediumTest: ToolCall = { id: 'w2', name: 'shell', arguments: { command: 'npm test 2>&1' } };
    const highRm: ToolCall = { id: 'w3', name: 'shell', arguments: { command: 'rm old.txt' } };
    const highGitPush: ToolCall = { id: 'w4', name: 'git', arguments: { operation: 'push', args: 'origin main' } };
    const criticalForcePush: ToolCall = { id: 'w5', name: 'git', arguments: { operation: 'push', args: '--force origin main' } };

    expect((await resolvePermission(mediumEdit, { cwd, mode: 'work', confirmation: 'risk', approve })).decision).toBe('allow');
    expect((await resolvePermission(mediumTest, { cwd, mode: 'work', confirmation: 'risk', approve })).decision).toBe('allow');
    expect(approve).not.toHaveBeenCalled();

    expect((await resolvePermission(highRm, { cwd, mode: 'work', confirmation: 'risk' })).decision).toBe('confirm');
    expect((await resolvePermission(highGitPush, { cwd, mode: 'work', confirmation: 'risk' })).decision).toBe('confirm');
    expect((await resolvePermission(criticalForcePush, { cwd, mode: 'work', confirmation: 'risk' })).decision).toBe('confirm');

    expect((await resolvePermission(highRm, { cwd, mode: 'work', confirmation: 'risk', approve })).decision).toBe('allow');
    expect(approve).toHaveBeenCalledTimes(1);
  });
});

describe('Wave A: work mode wiring & action-first directive in runAgentImpl', () => {
  let cwd: string;

  function makeCtx(overrides?: Partial<AgentContext>): AgentContext {
    const llmMessages: LLMMessage[] = [];
    return {
      provider: 'openai' as LLMProvider,
      model: 'gpt-4o',
      mode: 'work' as Mode,
      confirmMode: true,
      autoRoute: false,
      actualProvider: 'openai',
      actualModel: 'gpt-4o',
      stats: { messageCount: 0, inputTokens: 0, outputTokens: 0, cost: 0 },
      setStats: vi.fn(),
      setStreamingResponse: vi.fn(),
      setThinkingState: vi.fn(),
      setActivityState: vi.fn(),
      setContextTokens: vi.fn(),
      setIsProcessing: vi.fn(),
      setEditingQueueIndex: vi.fn(),
      setLoopIteration: vi.fn(),
      setLoopActive: vi.fn(),
      llmMessages: { current: llmMessages },
      loopCancelledRef: { current: false },
      sessionRef: { current: { id: 'session-work-test', projectPath: cwd } as AgentContext['sessionRef']['current'] },
      addMessage: vi.fn(),
      estimateContextTokens: vi.fn(() => 0),
      validateAndRepairMessages: vi.fn(() => true),
      debugLog: vi.fn(),
      ...overrides,
    } as unknown as AgentContext;
  }

  beforeEach(() => {
    cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'calliope-work-mode-')));
    scopeManager.reset(cwd);
    runTurnMock.mockReset();
    runTurnMock.mockResolvedValue({ reason: 'completed', iterations: 1 });
    _resetModeTracking();
  });

  afterEach(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('wires work mode to confirmation="risk", hybrid to "interactive", auto-safe to "critical", and auto to "none"', async () => {
    await runAgentImpl(makeCtx({ mode: 'work', confirmMode: true }), 'fix bug');
    expect(runTurnMock.mock.calls[0]?.[0]?.confirmation).toBe('risk');

    await runAgentImpl(makeCtx({ mode: 'hybrid', confirmMode: true }), 'fix bug');
    expect(runTurnMock.mock.calls[1]?.[0]?.confirmation).toBe('interactive');

    await runAgentImpl(makeCtx({ mode: 'work', confirmMode: false, confirmCritical: true }), 'fix bug');
    expect(runTurnMock.mock.calls[2]?.[0]?.confirmation).toBe('critical');

    await runAgentImpl(makeCtx({ mode: 'work', confirmMode: false, confirmCritical: false }), 'fix bug');
    expect(runTurnMock.mock.calls[3]?.[0]?.confirmation).toBe('none');
  });

  it('injects the transient action-first work mode directive without persisting it and skips it on plan-to-work handoff', async () => {
    const ctx = makeCtx({ mode: 'work' });
    await runAgentImpl(ctx, 'fix the bug');
    const prepare = runTurnMock.mock.calls[0]?.[0]?.prepare as (req: { messages: LLMMessage[] }, index: number) => Promise<{ messages: LLMMessage[] }>;
    const prepared = await prepare({ messages: [] }, 1);

    expect(prepared.messages.some(m => m.role === 'system' && typeof m.content === 'string' && m.content.includes('WORK mode: execute directly'))).toBe(true);
    expect(ctx.llmMessages.current.some(m => typeof m.content === 'string' && m.content.includes('WORK mode: execute directly'))).toBe(false);

    // Plan -> Work transition should use the handoff directive instead of the work directive
    await runAgentImpl(makeCtx({ mode: 'plan' }), 'make a plan');
    await runAgentImpl(makeCtx({ mode: 'work' }), 'go');
    const handoffPrepare = runTurnMock.mock.calls[2]?.[0]?.prepare as (req: { messages: LLMMessage[] }, index: number) => Promise<{ messages: LLMMessage[] }>;
    const handoffPrepared = await handoffPrepare({ messages: [] }, 1);
    expect(handoffPrepared.messages.some(m => m.role === 'system' && typeof m.content === 'string' && m.content.includes('switched from plan mode to work mode'))).toBe(true);
    expect(handoffPrepared.messages.some(m => m.role === 'system' && typeof m.content === 'string' && m.content.includes('WORK mode: execute directly'))).toBe(false);
  });

  it('scopes grounding rules and create_plan description for action-first execution', () => {
    const prompt = getSystemPrompt();
    expect(prompt).toContain('purely conversational');
    expect(prompt).toContain('actionable engineering tasks');

    const createPlan = TOOLS.find(t => t.name === 'create_plan');
    expect(createPlan?.description).toContain('plan mode or when the user explicitly asks for a plan');
  });
});
