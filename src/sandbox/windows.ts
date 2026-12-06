/**
 * Calliope CLI - Windows Native Process Containment (Job Objects) (#576)
 *
 * Uses Win32 Job Objects (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` + active process
 * limit) via PowerShell P/Invoke plus a sanitized environment and isolated temp
 * directory. Guarantees kernel-enforced process-tree termination on timeout,
 * cancellation, or parent exit so no descendant processes can be stranded.
 *
 * Note: For full filesystem and network isolation on Windows, use Docker
 * (`sandboxMode: 'docker'`).
 */

import { spawn, execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { throwIfCancelled } from '../cancellation.js';
import { bindProcessCancellation } from '../process-cancellation.js';
import type { NativeSandboxOptions, NativeSandboxResult } from './native.js';

const MAX_OUTPUT_SIZE = 10 * 1024 * 1024;
const TRUNCATION_WARNING = '\n\n[Output truncated at 10MB limit]';
const MAX_ACTIVE_PROCESSES = 64;

/** Env var name patterns stripped from sandboxed Windows child environments. */
const SECRET_ENV_PATTERNS = [
  /(?:^|_)(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY)(?:$|_)/i,
  /^(?:ANTHROPIC|OPENAI|GOOGLE|GEMINI|OPENROUTER|TOGETHER|GROQ|FIREWORKS|MISTRAL|DEEPSEEK|XAI|CEREBRAS|HUGGINGFACE|BEDROCK|AWS|GH|GITHUB|NPM)_/i,
];

/**
 * Return a sanitized copy of `env` suitable for a Windows sandboxed child:
 * strips provider/cloud/token secrets and redirects TEMP/TMP into `sandboxTmp`.
 */
export function sanitizeWindowsSandboxEnv(
  env: NodeJS.ProcessEnv,
  sandboxTmp: string,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (upper === 'TEMP' || upper === 'TMP' || upper === 'TERM') continue;
    if (SECRET_ENV_PATTERNS.some((pattern) => pattern.test(key))) continue;
    clean[key] = value;
  }
  clean.TEMP = sandboxTmp;
  clean.TMP = sandboxTmp;
  clean.TERM = 'dumb';
  return clean;
}

/**
 * Build the PowerShell script that creates a Win32 Job Object with
 * `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and `JOB_OBJECT_LIMIT_ACTIVE_PROCESS`,
 * spawns `cmd.exe /d /s /c <command>` inside it, and exits with the child's code.
 *
 * Both `command` and `cwd` are passed via Base64 so arbitrary quotes, newlines,
 * and metacharacters cannot inject into the PowerShell wrapper.
 */
export function buildWindowsJobScript(
  command: string,
  cwd: string,
  maxActiveProcesses: number = MAX_ACTIVE_PROCESSES,
): string {
  const cmdB64 = Buffer.from(command, 'utf8').toString('base64');
  const cwdB64 = Buffer.from(cwd, 'utf8').toString('base64');
  const procLimit = Math.max(2, Math.min(256, Math.floor(maxActiveProcesses)));

  return `
$ErrorActionPreference = 'Stop'
$cmd = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${cmdB64}'))
$workDir = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${cwdB64}'))

$code = @'
using System;
using System.Runtime.InteropServices;

public static class CalliopeWinJob {
  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public Int64 PerProcessUserTimeLimit;
    public Int64 PerJobUserTimeLimit;
    public UInt32 LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public UInt32 ActiveProcessLimit;
    public UIntPtr Affinity;
    public UInt32 PriorityClass;
    public UInt32 SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct IO_COUNTERS {
    public UInt64 ReadOperationCount;
    public UInt64 WriteOperationCount;
    public UInt64 OtherOperationCount;
    public UInt64 ReadTransferCount;
    public UInt64 WriteTransferCount;
    public UInt64 OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, UInt32 cbJobObjectInfoLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool TerminateJobObject(IntPtr hJob, UInt32 uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);

  public const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
  public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  public const int JobObjectExtendedLimitInformation = 9;
}
'@

if (-not ('CalliopeWinJob' -as [type])) {
  Add-Type -TypeDefinition $code -Language CSharp
}

$job = [CalliopeWinJob]::CreateJobObjectW([IntPtr]::Zero, $null)
if ($job -eq [IntPtr]::Zero) { throw "CreateJobObjectW failed" }

$info = New-Object CalliopeWinJob+JOBOBJECT_EXTENDED_LIMIT_INFORMATION
$info.BasicLimitInformation.LimitFlags = [CalliopeWinJob]::JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE -bor [CalliopeWinJob]::JOB_OBJECT_LIMIT_ACTIVE_PROCESS
$info.BasicLimitInformation.ActiveProcessLimit = [UInt32]${procLimit}
$size = [System.Runtime.InteropServices.Marshal]::SizeOf($info)
$ptr = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($size)
try {
  [System.Runtime.InteropServices.Marshal]::StructureToPtr($info, $ptr, $false)
  if (-not [CalliopeWinJob]::SetInformationJobObject($job, [CalliopeWinJob]::JobObjectExtendedLimitInformation, $ptr, [UInt32]$size)) {
    throw "SetInformationJobObject failed"
  }
} finally {
  [System.Runtime.InteropServices.Marshal]::FreeHGlobal($ptr)
}

$comspec = $env:ComSpec
if (-not $comspec) { $comspec = 'cmd.exe' }

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $comspec
$psi.Arguments = '/d /s /c "' + $cmd + '"'
$psi.WorkingDirectory = $workDir
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true

$proc = [System.Diagnostics.Process]::Start($psi)
if ($null -eq $proc) {
  [void][CalliopeWinJob]::CloseHandle($job)
  throw "Failed to start child process"
}

try {
  if (-not [CalliopeWinJob]::AssignProcessToJobObject($job, $proc.Handle)) {
    if (-not $proc.HasExited) {
      $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
      try { $proc.Kill() } catch {}
      throw "AssignProcessToJobObject failed (Win32 error $err)"
    }
  }
  $proc.WaitForExit()
  $exitCode = $proc.ExitCode
  [void][CalliopeWinJob]::TerminateJobObject($job, [UInt32]0)
  exit $exitCode
} finally {
  [void][CalliopeWinJob]::CloseHandle($job)
}
`.trim();
}

let _windowsJobAvailable: boolean | null = null;

/** Check whether Windows Job Object containment (via powershell.exe) is available. */
export function isWindowsJobSandboxAvailable(): boolean {
  if (_windowsJobAvailable !== null) return _windowsJobAvailable;
  if (os.platform() !== 'win32') {
    _windowsJobAvailable = false;
    return false;
  }
  try {
    execFileSync('where.exe', ['powershell.exe'], { stdio: 'pipe' });
    _windowsJobAvailable = true;
  } catch {
    _windowsJobAvailable = false;
  }
  return _windowsJobAvailable;
}

/** Reset cached Windows sandbox detection result (for tests). */
export function resetWindowsDetectionCache(): void {
  _windowsJobAvailable = null;
}

/** Execute a command inside a Windows Job Object with a sanitized environment and isolated temp dir. */
export function executeWithWindowsJob(
  command: string,
  cwd: string,
  options: NativeSandboxOptions = {},
): Promise<NativeSandboxResult> {
  throwIfCancelled(options.signal);
  const timeout = options.timeout || 60000;
  const sandboxTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'calliope-win-sandbox-'));
  const script = buildWindowsJobScript(command, cwd);
  const encodedScript = Buffer.from(script, 'utf16le').toString('base64');
  const env = sanitizeWindowsSandboxEnv(process.env, sandboxTmp);

  const cleanupTmp = () => {
    try { fs.rmSync(sandboxTmp, { recursive: true, force: true }); } catch { /* best-effort */ }
  };

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let stdoutTruncated = false;
    let stderrTruncated = false;

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedScript],
      {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );

    const stopped = bindProcessCancellation(child, options.signal);
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        try {
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
          killer.on('error', () => { /* best-effort */ });
        } catch { /* fallback below */ }
      }
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
    }, timeout);

    child.stdout.on('data', (data) => {
      if (!stdoutTruncated) {
        stdout += data.toString();
        if (stdout.length > MAX_OUTPUT_SIZE) {
          stdout = stdout.slice(0, MAX_OUTPUT_SIZE);
          stdoutTruncated = true;
        }
      }
    });

    child.stderr.on('data', (data) => {
      if (!stderrTruncated) {
        stderr += data.toString();
        if (stderr.length > MAX_OUTPUT_SIZE) {
          stderr = stderr.slice(0, MAX_OUTPUT_SIZE);
          stderrTruncated = true;
        }
      }
    });

    child.on('close', async (code) => {
      clearTimeout(timer);
      await stopped;
      cleanupTmp();

      if (stdoutTruncated) stdout += TRUNCATION_WARNING;
      if (stderrTruncated) stderr += TRUNCATION_WARNING;

      if (timedOut) {
        resolve({
          stdout,
          stderr: stderr + '\nExecution timed out',
          exitCode: 124,
          sandboxed: true,
          backend: 'windows-job',
        });
      } else {
        resolve({
          stdout,
          stderr,
          exitCode: code ?? 0,
          sandboxed: true,
          backend: 'windows-job',
        });
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      cleanupTmp();
      resolve({
        stdout: '',
        stderr: err.message,
        exitCode: 1,
        sandboxed: false,
        backend: 'none',
      });
    });
  });
}
