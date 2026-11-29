/**
 * Git Status Detection
 *
 * Provides cached git branch and status info for status bar display.
 * Results are cached for 5 seconds to avoid spamming git on every render.
 */

import { execSync, execFile } from 'child_process';

// ============================================================================
// Types
// ============================================================================

export interface GitStatusInfo {
  branch: string | null;
  dirty: boolean;
  ahead: number;
  behind: number;
}

// ============================================================================
// Cache
// ============================================================================

const CACHE_TTL_MS = 5000;

let cachedStatus: GitStatusInfo | null = null;
let cacheTimestamp = 0;
let cachedCwd: string | undefined;

function isCacheValid(cwd?: string): boolean {
  return (
    cachedStatus !== null &&
    cachedCwd === cwd &&
    Date.now() - cacheTimestamp < CACHE_TTL_MS
  );
}

function updateCache(status: GitStatusInfo, cwd?: string): void {
  cachedStatus = status;
  cachedCwd = cwd;
  cacheTimestamp = Date.now();
}

// ============================================================================
// Git Commands
// ============================================================================

/**
 * Get the current git branch name.
 * Returns null if not in a git repo or git is unavailable.
 */
export function getGitBranch(cwd?: string): string | null {
  return getGitStatus(cwd).branch;
}

function parseGitStatusOutput(output: string): GitStatusInfo {
  const result: GitStatusInfo = {
    branch: null,
    dirty: false,
    ahead: 0,
    behind: 0,
  };
  const lines = output.trim().split('\n');

  // First line is branch info: ## branch...origin/branch [ahead N, behind N]
  if (lines.length > 0 && lines[0]!.startsWith('## ')) {
    const branchLine = lines[0]!.slice(3);

    // Parse branch name (before "..." or end of string)
    const dotIndex = branchLine.indexOf('...');
    const bracketIndex = branchLine.indexOf(' [');
    if (dotIndex !== -1) {
      result.branch = branchLine.slice(0, dotIndex);
    } else if (bracketIndex !== -1) {
      result.branch = branchLine.slice(0, bracketIndex);
    } else {
      result.branch = branchLine.trim();
    }

    // Handle detached HEAD
    if (result.branch.startsWith('HEAD (no branch)') || result.branch === 'No commits yet on') {
      result.branch = null;
    }

    // Parse ahead/behind
    const abMatch = branchLine.match(/\[(?:ahead (\d+))?(?:, )?(?:behind (\d+))?\]/);
    if (abMatch) {
      result.ahead = abMatch[1] ? parseInt(abMatch[1], 10) : 0;
      result.behind = abMatch[2] ? parseInt(abMatch[2], 10) : 0;
    }
  }

  // Any non-header lines mean dirty working tree
  result.dirty = lines.length > 1 && lines.slice(1).some(l => l.trim().length > 0);
  return result;
}

const EMPTY_GIT_STATUS: GitStatusInfo = { branch: null, dirty: false, ahead: 0, behind: 0 };
let refreshInFlight = false;

/**
 * Non-blocking git status for UI render paths (stale-while-revalidate).
 * Never calls execSync on the event loop; triggers an async background refresh when stale.
 */
export function getGitStatusNonBlocking(cwd?: string, onUpdate?: (status: GitStatusInfo) => void): GitStatusInfo {
  if (isCacheValid(cwd)) {
    return cachedStatus!;
  }
  if (!refreshInFlight) {
    refreshInFlight = true;
    execFile(
      'git',
      ['status', '--porcelain', '--branch'],
      { cwd: cwd || process.cwd(), encoding: 'utf-8', timeout: 2000 },
      (err, stdout) => {
        refreshInFlight = false;
        const parsed = err ? { ...EMPTY_GIT_STATUS } : parseGitStatusOutput(stdout);
        updateCache(parsed, cwd);
        onUpdate?.(parsed);
      },
    );
  }
  return cachedStatus && cachedCwd === cwd ? cachedStatus : EMPTY_GIT_STATUS;
}

/**
 * Get full git status: branch, dirty state, ahead/behind counts.
 * Results are cached for 5 seconds.
 * When `options.nonBlocking` is true (e.g., UI render paths), never calls execSync:
 * returns cached/empty status immediately and triggers an async background refresh.
 */
export function getGitStatus(cwd?: string, options?: { nonBlocking?: boolean }): GitStatusInfo {
  if (options?.nonBlocking) {
    return getGitStatusNonBlocking(cwd);
  }
  if (isCacheValid(cwd)) {
    return cachedStatus!;
  }

  let result: GitStatusInfo = { ...EMPTY_GIT_STATUS };

  try {
    const output = execSync('git status --porcelain --branch', {
      cwd: cwd || process.cwd(),
      encoding: 'utf-8',
      timeout: 2000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    result = parseGitStatusOutput(output);
  } catch {
    // Not in a git repo, git not installed, or timeout — return defaults
  }

  updateCache(result, cwd);
  return result;
}
