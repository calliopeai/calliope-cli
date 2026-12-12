/**
 * Tests for Windows native process containment (Job Objects) and process-tree
 * cancellation (#576).
 *
 * Cross-platform unit tests run on every OS; real Job Object execution tests
 * run on Windows (including the windows-2025 CI matrix job).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import {
  sanitizeWindowsSandboxEnv,
  buildWindowsJobScript,
  executeWithWindowsJob,
  isWindowsJobSandboxAvailable,
  resetWindowsDetectionCache,
} from '../src/sandbox/windows.js';
import { executeInNativeSandbox, getSandboxStatus, resetDetectionCache } from '../src/sandbox/native.js';
import { terminateProcessTree } from '../src/process-cancellation.js';

describe('sanitizeWindowsSandboxEnv', () => {
  it('strips provider, cloud, and secret env vars while preserving OS essentials', () => {
    const clean = sanitizeWindowsSandboxEnv(
      {
        PATH: 'C:\\Windows\\System32',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
        SystemRoot: 'C:\\Windows',
        USERPROFILE: 'C:\\Users\\dev',
        TEMP: 'C:\\Users\\dev\\AppData\\Local\\Temp',
        Tmp: 'C:\\Users\\dev\\AppData\\Local\\Temp',
        ANTHROPIC_API_KEY: 'sk-ant-secret',
        OPENAI_API_KEY: 'sk-openai-secret',
        AWS_SECRET_ACCESS_KEY: 'aws-secret',
        GH_TOKEN: 'ghp_secret',
        GITHUB_TOKEN: 'ghs_secret',
        MY_CUSTOM_PASSWORD: 'pw',
        DB_PRIVATE_KEY: 'priv',
        NPM_TOKEN: 'npm_secret',
        SAFE_APP_FLAG: '1',
      },
      'C:\\Temp\\calliope-sandbox-123',
    );

    expect(clean.PATH).toBe('C:\\Windows\\System32');
    expect(clean.ComSpec).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(clean.SystemRoot).toBe('C:\\Windows');
    expect(clean.USERPROFILE).toBe('C:\\Users\\dev');
    expect(clean.SAFE_APP_FLAG).toBe('1');
    expect(clean.TEMP).toBe('C:\\Temp\\calliope-sandbox-123');
    expect(clean.TMP).toBe('C:\\Temp\\calliope-sandbox-123');
    expect(clean.Tmp).toBeUndefined();
    expect(clean.TERM).toBe('dumb');

    expect(clean.ANTHROPIC_API_KEY).toBeUndefined();
    expect(clean.OPENAI_API_KEY).toBeUndefined();
    expect(clean.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(clean.GH_TOKEN).toBeUndefined();
    expect(clean.GITHUB_TOKEN).toBeUndefined();
    expect(clean.MY_CUSTOM_PASSWORD).toBeUndefined();
    expect(clean.DB_PRIVATE_KEY).toBeUndefined();
    expect(clean.NPM_TOKEN).toBeUndefined();
  });
});

describe('buildWindowsJobScript', () => {
  it('configures kill-on-close and active-process limits and Base64-encodes command and cwd', () => {
    const evilCommand = 'echo "hello"; $(Remove-Item -Recurse -Force C:\\); \'quoted\'';
    const cwd = 'C:\\Users\\test user\\repo';
    const script = buildWindowsJobScript(evilCommand, cwd, 32);

    expect(script).toContain('CreateJobObjectW');
    expect(script).toContain('JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE');
    expect(script).toContain('JOB_OBJECT_LIMIT_ACTIVE_PROCESS');
    expect(script).toContain('AssignProcessToJobObject');
    expect(script).toContain('TerminateJobObject');
    expect(script).toContain('[UInt32]32');

    // Command and cwd must only appear Base64-encoded so PowerShell metacharacters cannot inject
    expect(script).not.toContain('Remove-Item');
    expect(script).toContain(Buffer.from(evilCommand, 'utf8').toString('base64'));
    expect(script).toContain(Buffer.from(cwd, 'utf8').toString('base64'));
  });

  it('clamps active process limit into safe bounds [2, 256]', () => {
    expect(buildWindowsJobScript('echo hi', 'C:\\', 0)).toContain('[UInt32]2');
    expect(buildWindowsJobScript('echo hi', 'C:\\', 9999)).toContain('[UInt32]256');
  });
});

describe('terminateProcessTree', () => {
  it('invokes taskkill tree teardown on win32 SIGTERM and direct child.kill on SIGKILL', async () => {
    const kill = vi.fn();
    const fakeChild = { pid: 999999, kill } as unknown as ChildProcess;

    terminateProcessTree(fakeChild, 'SIGTERM', 'win32');
    // On non-Windows hosts taskkill does not exist; error listener falls back to child.kill
    if (process.platform !== 'win32') {
      await new Promise((r) => setTimeout(r, 30));
      expect(kill).toHaveBeenCalledWith('SIGTERM');
    }

    terminateProcessTree(fakeChild, 'SIGKILL', 'win32');
    expect(kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('falls back to child.kill when pid is missing', () => {
    const kill = vi.fn();
    const fakeChild = { pid: undefined, kill } as unknown as ChildProcess;
    terminateProcessTree(fakeChild, 'SIGTERM', 'linux');
    expect(kill).toHaveBeenCalledWith('SIGTERM');
  });
});

describe('executeWithWindowsJob cancellation guard', () => {
  it('rejects pre-cancelled calls immediately without spawning', () => {
    const controller = new AbortController();
    controller.abort();
    expect(() => executeWithWindowsJob('echo hi', os.tmpdir(), { signal: controller.signal })).toThrow(
      'Operation cancelled',
    );
  });
});

describe('isWindowsJobSandboxAvailable (host platform)', () => {
  beforeEach(() => {
    resetWindowsDetectionCache();
    resetDetectionCache();
  });

  it('returns false on non-Windows hosts and true on Windows with powershell.exe', () => {
    if (process.platform === 'win32') {
      expect(isWindowsJobSandboxAvailable()).toBe(true);
      const status = getSandboxStatus();
      expect(status.backend).toBe('windows-job');
      expect(status.available).toBe(true);
    } else {
      expect(isWindowsJobSandboxAvailable()).toBe(false);
    }
  });
});

describe.runIf(process.platform === 'win32')('Windows Job Object integration', () => {
  let tmpDir: string;

  beforeEach(() => {
    resetDetectionCache();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calliope-win-job-test-'));
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  });

  it('runs a command inside windows-job and captures stdout', async () => {
    const res = await executeInNativeSandbox('echo hello-win-job', tmpDir, { timeout: 30000 });
    expect(res.sandboxed).toBe(true);
    expect(res.backend).toBe('windows-job');
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('hello-win-job');
  }, 30000);

  it('propagates non-zero exit codes', async () => {
    const res = await executeInNativeSandbox('exit /b 42', tmpDir, { timeout: 30000 });
    expect(res.sandboxed).toBe(true);
    expect(res.backend).toBe('windows-job');
    expect(res.exitCode).toBe(42);
  }, 30000);

  it('strips secret environment variables from the sandboxed child', async () => {
    const prev = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-should-not-leak';
    try {
      const res = await executeInNativeSandbox(
        'if defined ANTHROPIC_API_KEY (echo LEAKED) else (echo CLEAN)',
        tmpDir,
        { timeout: 30000 },
      );
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain('CLEAN');
      expect(res.stdout).not.toContain('LEAKED');
    } finally {
      if (prev === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prev;
    }
  }, 30000);

  it('terminates on timeout with exitCode 124 without waiting for child sleep', async () => {
    const start = Date.now();
    const res = await executeInNativeSandbox('ping -n 30 127.0.0.1 >nul', tmpDir, { timeout: 2500 });
    expect(res.sandboxed).toBe(true);
    expect(res.backend).toBe('windows-job');
    expect(res.exitCode).toBe(124);
    expect(res.stderr).toContain('Execution timed out');
    expect(Date.now() - start).toBeLessThan(15000);
  }, 30000);

  it('cancels cleanly when AbortSignal fires without waiting for child sleep', async () => {
    const start = Date.now();
    const controller = new AbortController();
    const promise = executeInNativeSandbox('ping -n 30 127.0.0.1 >nul', tmpDir, {
      timeout: 30000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 1500);
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(Date.now() - start).toBeLessThan(15000);
  }, 30000);
});
