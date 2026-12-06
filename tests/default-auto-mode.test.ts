/**
 * Regression tests for default auto mode and uncapped agent loop defaults.
 *
 * Covers:
 * - CLI flag resolution (`resolveSkipPermissions`): auto by default, `--confirm` / `--no-auto` opt-out, last-flag-wins
 * - Default interactive controller state: starts in auto mode (`mode: 'work'`, `confirmMode: false`), executes tools
 *   without approval prompts or complexity warnings, while still enforcing scope/plan-mode denials
 * - Atomic `Shift+Tab` mode cycling (`auto -> plan -> hybrid -> work -> auto`) and `resetSession()` restoration
 * - Uncapped loop invariants: `maxIterations` defaults to `0` (`Infinity`), `circuitBreakersEnabled` defaults to `false`,
 *   and multi-iteration tool loops run without artificial caps
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { render } from 'ink-testing-library';
import { mkdtempSync, realpathSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as config from '../src/config.js';
import { clearModelCache } from '../src/model-detection.js';
import { resolveIterationLimit } from '../src/iteration-limit.js';
import { useChatController, type ChatController } from '../src/ui/state/use-chat-controller.js';
import { useLoopState, type LoopStateHook } from '../src/ui/state/use-loop-state.js';
import { _resetModeTracking } from '../src/ui/agent.js';
import { resolvePermission } from '../src/runtime/permissions.js';
import { scopeManager } from '../src/scope.js';
import { resetRunLogs } from '../src/runlog.js';
import type { ToolCall } from '../src/types.js';

vi.stubEnv('CALLIOPE_NO_AUTORUN', '1');
const { resolveSkipPermissions, resolvePermissionMode, parsePermissionModeValue } = await import('../src/bin.js');

describe('resolvePermissionMode and resolveSkipPermissions CLI flag defaults', () => {
  it('defaults to auto mode (skipPermissions = true) with no flags', () => {
    expect(resolvePermissionMode([])).toBe('auto');
    expect(resolvePermissionMode(['fix the bug'])).toBe('auto');
    expect(resolveSkipPermissions([])).toBe(true);
    expect(resolveSkipPermissions(['fix the bug'])).toBe(true);
  });

  it('keeps --auto, -g, and --god-mode enabled', () => {
    expect(resolvePermissionMode(['--auto'])).toBe('auto');
    expect(resolvePermissionMode(['-g'])).toBe('auto');
    expect(resolvePermissionMode(['--god-mode'])).toBe('auto');
    expect(resolveSkipPermissions(['--auto'])).toBe(true);
    expect(resolveSkipPermissions(['-g'])).toBe(true);
    expect(resolveSkipPermissions(['--god-mode'])).toBe(true);
  });

  it('selects auto-safe with --auto-safe or --confirm-critical', () => {
    expect(resolvePermissionMode(['--auto-safe'])).toBe('auto-safe');
    expect(resolvePermissionMode(['--confirm-critical'])).toBe('auto-safe');
    expect(resolveSkipPermissions(['--auto-safe'])).toBe(true);
    expect(resolveSkipPermissions(['--confirm-critical'])).toBe(true);
  });

  it('opts into confirmation prompts with --confirm or --no-auto', () => {
    expect(resolvePermissionMode(['--confirm'])).toBe('confirm');
    expect(resolvePermissionMode(['--no-auto'])).toBe('confirm');
    expect(resolveSkipPermissions(['--confirm'])).toBe(false);
    expect(resolveSkipPermissions(['--no-auto'])).toBe(false);
  });

  it('honors the last mode flag when conflicting flags are passed', () => {
    expect(resolvePermissionMode(['--no-auto', '--auto'])).toBe('auto');
    expect(resolvePermissionMode(['--confirm', '-g'])).toBe('auto');
    expect(resolvePermissionMode(['--auto', '--confirm'])).toBe('confirm');
    expect(resolvePermissionMode(['--god-mode', '--no-auto'])).toBe('confirm');
    expect(resolvePermissionMode(['--auto', '--auto-safe'])).toBe('auto-safe');
    expect(resolvePermissionMode(['--confirm', '--confirm-critical'])).toBe('auto-safe');
    expect(resolvePermissionMode(['--auto-safe', '--auto'])).toBe('auto');
    expect(resolvePermissionMode(['--auto-safe', '--allow-critical'])).toBe('auto');
    expect(resolvePermissionMode(['--confirm-critical', '--allow-critical'])).toBe('auto');
    expect(resolvePermissionMode(['--confirm-critical', '--confirm'])).toBe('confirm');
  });

  it('applies precedence: CLI flags > CALLIOPE_PERMISSION_MODE > config.permissionMode > auto', () => {
    expect(resolvePermissionMode([], { env: {}, configDefault: 'auto-safe' })).toBe('auto-safe');
    expect(resolvePermissionMode([], { env: {}, configDefault: 'confirm' })).toBe('confirm');
    expect(resolvePermissionMode([], { env: { CALLIOPE_PERMISSION_MODE: 'auto-safe' }, configDefault: 'auto' })).toBe('auto-safe');
    expect(resolvePermissionMode([], { env: { CALLIOPE_PERMISSION_MODE: 'confirm-critical' }, configDefault: 'auto' })).toBe('auto-safe');
    expect(resolvePermissionMode([], { env: { CALLIOPE_PERMISSION_MODE: 'no-auto' }, configDefault: 'auto' })).toBe('confirm');
    expect(resolvePermissionMode(['--allow-critical'], { env: { CALLIOPE_PERMISSION_MODE: 'auto-safe' }, configDefault: 'confirm' })).toBe('auto');
    expect(resolvePermissionMode(['--confirm'], { env: { CALLIOPE_PERMISSION_MODE: 'auto' }, configDefault: 'auto' })).toBe('confirm');
  });

  it('fails closed on invalid CALLIOPE_PERMISSION_MODE values', () => {
    expect(() => parsePermissionModeValue('invalid-mode')).toThrow(/Invalid CALLIOPE_PERMISSION_MODE/);
    expect(() => resolvePermissionMode([], { env: { CALLIOPE_PERMISSION_MODE: 'bogus' } })).toThrow(/Invalid CALLIOPE_PERMISSION_MODE/);
  });

  it('persists permissionMode in config and survives migrateV3()', () => {
    config.resetConfig();
    expect(config.get('permissionMode')).toBe('auto');
    config.set('permissionMode', 'auto-safe');
    expect(config.get('permissionMode')).toBe('auto-safe');
    config.migrateV3();
    expect(config.get('permissionMode')).toBe('auto-safe');
    expect(() => config.set('permissionMode', 'invalid' as unknown as 'auto')).toThrow(/permissionMode must be/);
    config.resetConfig();
  });
});

describe('resolvePermission confirmation="critical" tier', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = realpathSync(mkdtempSync(join(tmpdir(), 'calliope-critical-tier-')));
    scopeManager.reset(cwd);
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('allows none, low, medium, and high risk operations without prompting while confirming critical', async () => {
    const approve = vi.fn(async () => 'allow' as const);
    const mediumEdit: ToolCall = { id: 'c1', name: 'edit_file', arguments: { path: 'index.ts', old_string: 'a', new_string: 'b' } };
    const highCertWrite: ToolCall = { id: 'c2', name: 'write_file', arguments: { path: 'asked.crt', content: 'CERT' } };
    const highRm: ToolCall = { id: 'c3', name: 'shell', arguments: { command: 'rm old.txt' } };
    const highGitPush: ToolCall = { id: 'c4', name: 'git', arguments: { operation: 'push', args: 'origin main' } };

    expect((await resolvePermission(mediumEdit, { cwd, mode: 'work', confirmation: 'critical', approve })).decision).toBe('allow');
    expect((await resolvePermission(highCertWrite, { cwd, mode: 'work', confirmation: 'critical', approve })).decision).toBe('allow');
    expect((await resolvePermission(highRm, { cwd, mode: 'work', confirmation: 'critical', approve })).decision).toBe('allow');
    expect((await resolvePermission(highGitPush, { cwd, mode: 'work', confirmation: 'critical', approve })).decision).toBe('allow');
    expect(approve).not.toHaveBeenCalled();

    const criticalForcePush: ToolCall = { id: 'c5', name: 'git', arguments: { operation: 'push', args: '--force origin main' } };
    const criticalFilterRepo: ToolCall = { id: 'c5b', name: 'shell', arguments: { command: 'git filter-repo --path secrets.txt --invert-paths' } };
    const criticalRmRf: ToolCall = { id: 'c6', name: 'shell', arguments: { command: 'rm -rf ./dist' } };
    const criticalChained: ToolCall = { id: 'c7', name: 'shell', arguments: { command: 'echo ok && git reset --hard HEAD~1' } };

    // Fails closed with confirm when no approve callback is supplied (e.g. headless --auto-safe)
    expect((await resolvePermission(criticalForcePush, { cwd, mode: 'work', confirmation: 'critical' })).decision).toBe('confirm');
    expect((await resolvePermission(criticalFilterRepo, { cwd, mode: 'work', confirmation: 'critical' })).decision).toBe('confirm');
    expect((await resolvePermission(criticalRmRf, { cwd, mode: 'work', confirmation: 'critical' })).decision).toBe('confirm');
    expect((await resolvePermission(criticalChained, { cwd, mode: 'work', confirmation: 'critical' })).decision).toBe('confirm');

    // Allows when explicitly approved, denies when rejected
    expect((await resolvePermission(criticalForcePush, { cwd, mode: 'work', confirmation: 'critical', approve })).decision).toBe('allow');
    expect(approve).toHaveBeenCalledTimes(1);

    const reject = vi.fn(async () => 'reject' as const);
    expect((await resolvePermission(criticalChained, { cwd, mode: 'work', confirmation: 'critical', approve: reject })).decision).toBe('deny');
    expect(reject).toHaveBeenCalledTimes(1);
  });
});

describe('uncapped loop defaults', () => {
  beforeEach(() => {
    config.resetConfig();
  });

  afterEach(() => {
    config.resetConfig();
  });

  it('keeps maxIterations unlimited (0 -> Infinity) and circuit breakers disabled by default', () => {
    expect(config.get('maxIterations')).toBe(0);
    expect(resolveIterationLimit(config.get('maxIterations'))).toBe(Infinity);
    expect(config.get('circuitBreakersEnabled')).toBe(false);
  });

  it('initializes useLoopState with Infinity loopMaxIterations by default', () => {
    let loop!: LoopStateHook;
    function LoopHarness() { loop = useLoopState(); return null; }
    const { unmount } = render(React.createElement(LoopHarness));
    try {
      expect(loop.loopMaxIterations).toBe(Infinity);
    } finally {
      unmount();
    }
  });
});

describe('default interactive auto mode and uncapped multi-iteration turns', () => {
  let root: string;
  let controller: ChatController;
  let unmount: (() => void) | undefined;
  let toolIterationsTarget = 1;
  let callsIssued = 0;
  let targetPath = 'auto-default.txt';
  let customToolCall: { name: string; arguments: Record<string, unknown> } | null = null;

  const json = (value: unknown) =>
    new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

  function DefaultHarness() {
    controller = useChatController();
    return null;
  }

  function AutoSafeHarness() {
    controller = useChatController(undefined, true, true);
    return null;
  }

  function ConfirmHarness() {
    controller = useChatController(undefined, false);
    return null;
  }

  async function mount(Harness: () => null = DefaultHarness) {
    const previous = controller;
    unmount = render(React.createElement(Harness)).unmount;
    await vi.waitFor(() => {
      expect(controller).not.toBe(previous);
      expect(controller.status.model).toBeTruthy();
    });
  }

  beforeEach(() => {
    config.resetConfig();
    clearModelCache();
    resetRunLogs();
    _resetModeTracking();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'calliope-default-auto-')));
    toolIterationsTarget = 1;
    callsIssued = 0;
    targetPath = 'auto-default.txt';
    customToolCall = null;
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    for (const provider of config.getProviderNames()) {
      const vars = config.getProviderEnvVars(provider);
      for (const name of [vars.apiKey, vars.baseUrl]) if (name) vi.stubEnv(name, '');
    }
    vi.stubEnv('CALLIOPE_PROVIDER', '');
    vi.stubEnv('CALLIOPE_MODEL', '');
    config.setProviderCred('deepseek', { apiKey: 'fake', baseUrl: 'https://deepseek.invalid/v1' });
    config.set('defaultProvider', 'deepseek');
    config.set('defaultModel', 'deepseek-live');
    config.set('autoUpgrade', false);
    // Intentionally leave maxIterations at default (0 = unlimited) and circuitBreakersEnabled at default (false)
    vi.stubGlobal('fetch', vi.fn(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/models') {
        return json({ data: [{ id: 'deepseek-live', capabilities: { tools: true, streaming: true } }] });
      }
      expect(url.pathname).toBe('/v1/chat/completions');
      if (callsIssued < toolIterationsTarget) {
        callsIssued++;
        const toolName = customToolCall?.name ?? 'write_file';
        const toolArgs = customToolCall?.arguments ?? { path: targetPath, content: `step-${callsIssued}` };
        const chunks = [{
          id: `toy-${callsIssued}`,
          model: 'deepseek-live',
          choices: [{
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: [{
                index: 0,
                id: `tool-${callsIssued}`,
                type: 'function',
                function: {
                  name: toolName,
                  arguments: JSON.stringify(toolArgs),
                },
              }],
            },
            finish_reason: 'tool_calls',
          }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        }];
        return new Response(
          chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }
      const chunks = [
        { id: 'toy-done', model: 'deepseek-live', choices: [{ index: 0, delta: { role: 'assistant', content: 'All steps done.' }, finish_reason: null }] },
        { id: 'toy-done', model: 'deepseek-live', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } },
      ];
      return new Response(
        chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }));
  });

  afterEach(() => {
    unmount?.();
    unmount = undefined;
    config.resetConfig();
    clearModelCache();
    resetRunLogs();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('starts in auto mode by default and executes tool calls without confirmation or complexity prompts', async () => {
    await mount();
    expect(controller.status.confirmMode).toBe(false);
    expect(controller.input.currentMode).toBe('work');

    // Even a prompt with sweeping keywords executes directly in default auto mode (no complexity-warning modal)
    await controller.input.onSubmitMessage('rewrite the entire codebase and write the file');
    expect(controller.modal.modalMode).toBe('none');
    expect(controller.modal.pendingApproval).toBeNull();
    expect(readFileSync(join(root, 'auto-default.txt'), 'utf8')).toBe('step-1');
  });

  it('still enforces security boundaries (scope denial) and plan mode denial in default auto mode', async () => {
    targetPath = '../outside-scope.txt';
    await mount();
    await controller.input.onSubmitMessage('Write outside project scope');
    expect(controller.modal.pendingApproval).toBeNull();
    expect(existsSync(join(root, '..', 'outside-scope.txt'))).toBe(false);
    expect(controller.transcript.messages.some(m => m.type === 'tool' && m.content.includes('outside'))).toBe(true);

    // Switching to plan mode denies mutating tools even after starting in auto mode
    targetPath = 'blocked-in-plan.txt';
    callsIssued = 0;
    await controller.input.onSubmitMessage('/mode plan');
    await vi.waitFor(() => {
      expect(controller.input.currentMode).toBe('plan');
      expect(controller.status.confirmMode).toBe(true);
    });
    await controller.input.onSubmitMessage('Try writing in plan mode');
    expect(existsSync(join(root, 'blocked-in-plan.txt'))).toBe(false);
  });

  it('cycles Shift+Tab across auto -> plan -> hybrid -> work -> auto-safe -> auto and restores default on resetSession()', async () => {
    await mount();
    expect(controller.status.confirmMode).toBe(false);
    expect(controller.status.confirmCritical).toBe(false);
    expect(controller.input.currentMode).toBe('work');

    controller.input.onCycleMode();
    await vi.waitFor(() => {
      expect(controller.input.currentMode).toBe('plan');
      expect(controller.status.confirmMode).toBe(true);
      expect(controller.status.confirmCritical).toBe(false);
    });

    controller.input.onCycleMode();
    await vi.waitFor(() => {
      expect(controller.input.currentMode).toBe('hybrid');
      expect(controller.status.confirmMode).toBe(true);
      expect(controller.status.confirmCritical).toBe(false);
    });

    controller.input.onCycleMode();
    await vi.waitFor(() => {
      expect(controller.input.currentMode).toBe('work');
      expect(controller.status.confirmMode).toBe(true);
      expect(controller.status.confirmCritical).toBe(false);
    });

    controller.input.onCycleMode();
    await vi.waitFor(() => {
      expect(controller.input.currentMode).toBe('work');
      expect(controller.status.confirmMode).toBe(false);
      expect(controller.status.confirmCritical).toBe(true);
    });

    controller.input.onCycleMode();
    await vi.waitFor(() => {
      expect(controller.input.currentMode).toBe('work');
      expect(controller.status.confirmMode).toBe(false);
      expect(controller.status.confirmCritical).toBe(false);
    });

    // Switch away then verify resetSession restores default auto mode
    await controller.input.onSubmitMessage('/mode plan');
    await vi.waitFor(() => expect(controller.input.currentMode).toBe('plan'));
    controller.resetSession();
    await vi.waitFor(() => {
      expect(controller.input.currentMode).toBe('work');
      expect(controller.status.confirmMode).toBe(false);
      expect(controller.status.confirmCritical).toBe(false);
    });
  });

  it('supports auto-safe mode via startup flag and slash commands (runs non-critical freely, prompts on critical)', async () => {
    await mount(AutoSafeHarness);
    expect(controller.input.currentMode).toBe('work');
    expect(controller.status.confirmMode).toBe(false);
    expect(controller.status.confirmCritical).toBe(true);

    // High-risk file write (.crt) executes automatically without prompting in auto-safe mode
    targetPath = 'asked.crt';
    await controller.input.onSubmitMessage('Write asked.crt in auto-safe');
    expect(controller.modal.pendingApproval).toBeNull();
    expect(readFileSync(join(root, 'asked.crt'), 'utf8')).toBe('step-1');

    // Critical operation (git push --force) opens the interactive approval modal
    callsIssued = 0;
    customToolCall = { name: 'git', arguments: { operation: 'push', args: '--force origin main' } };
    const criticalTurn = controller.input.onSubmitMessage('Force push');
    await vi.waitFor(() => expect(controller.modal.pendingApproval).toBeTruthy());
    controller.modal.onApprovalAnswer!(controller.modal.pendingApproval!.id, 'reject');
    await criticalTurn;
    expect(controller.transcript.messages.some(m => m.type === 'tool' && m.content.includes('Permission denied'))).toBe(true);

    // Switching via slash commands updates auto-safe cleanly and resetSession restores startup auto-safe
    await controller.input.onSubmitMessage('/auto on');
    await vi.waitFor(() => {
      expect(controller.status.confirmMode).toBe(false);
      expect(controller.status.confirmCritical).toBe(false);
    });
    await controller.input.onSubmitMessage('/auto safe');
    await vi.waitFor(() => {
      expect(controller.status.confirmMode).toBe(false);
      expect(controller.status.confirmCritical).toBe(true);
    });
    await controller.input.onSubmitMessage('/permissions on');
    await vi.waitFor(() => {
      expect(controller.status.confirmMode).toBe(true);
      expect(controller.status.confirmCritical).toBe(false);
    });
    await controller.input.onSubmitMessage('/permissions critical');
    await vi.waitFor(() => {
      expect(controller.status.confirmMode).toBe(false);
      expect(controller.status.confirmCritical).toBe(true);
    });
    await controller.input.onSubmitMessage('/mode auto');
    await vi.waitFor(() => expect(controller.status.confirmCritical).toBe(false));
    await controller.input.onSubmitMessage('/mode auto-safe');
    await vi.waitFor(() => expect(controller.status.confirmCritical).toBe(true));

    await controller.input.onSubmitMessage('/mode plan');
    await vi.waitFor(() => expect(controller.input.currentMode).toBe('plan'));
    controller.resetSession();
    await vi.waitFor(() => {
      expect(controller.input.currentMode).toBe('work');
      expect(controller.status.confirmMode).toBe(false);
      expect(controller.status.confirmCritical).toBe(true);
    });
  });

  it('supports opting out into confirmation mode (skipPermissions = false)', async () => {
    await mount(ConfirmHarness);
    expect(controller.input.currentMode).toBe('hybrid');
    expect(controller.status.confirmMode).toBe(true);

    const pending = controller.input.onSubmitMessage('Write with confirmation');
    await vi.waitFor(() => expect(controller.modal.pendingApproval).toBeTruthy());
    controller.modal.onApprovalAnswer!(controller.modal.pendingApproval!.id, 'reject');
    await pending;
    expect(existsSync(join(root, 'auto-default.txt'))).toBe(false);
  });

  it('runs multi-iteration tool loops in default auto mode without imposing an iteration cap', async () => {
    toolIterationsTarget = 12;
    await mount();
    await controller.input.onSubmitMessage('Run 12 sequential tool steps');
    expect(callsIssued).toBe(12);
    expect(readFileSync(join(root, 'auto-default.txt'), 'utf8')).toBe('step-12');
    expect(controller.transcript.messages.some(m => m.content.includes('iterations limit'))).toBe(false);
    expect(controller.transcript.messages.some(m => m.content.includes('Circuit breaker tripped'))).toBe(false);
  });
});
