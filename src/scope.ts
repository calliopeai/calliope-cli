import { AsyncLocalStorage } from 'node:async_hooks';
/**
 * Calliope CLI - Scope Management
 *
 * Manages allowed directories for file operations.
 * Provides guardrails to prevent the agent from accessing unauthorized paths.
 */

import * as path from 'path';
import * as fs from 'fs';

// ============================================================================
// Types
// ============================================================================

export interface ScopeConfig {
  /** Base directories the agent can access */
  allowedDirs: string[];
  /** Whether to allow access to home directory */
  allowHome: boolean;
  /** Whether to allow access to /tmp */
  allowTmp: boolean;
  /** Directories explicitly denied (takes precedence) */
  deniedDirs: string[];
  /** File patterns to deny (e.g., '.env', '*.key') */
  deniedPatterns: string[];
}

export interface ScopeValidationResult {
  allowed: boolean;
  reason?: string;
  suggestedAction?: string;
}

// ============================================================================
// Default Configuration
// ============================================================================

const DEFAULT_DENIED_PATTERNS = [
  '.env',
  '.env.local',
  '.env.development',
  '.env.production',
  '.env.*',
  '.envrc',
  'secrets.*',
  '*.pem',
  '*.key',
  '*.secret',
  '*.secrets',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'credentials',
  'credentials.*',
  '.npmrc',
  '.pypirc',
];

// ============================================================================
// Scope Manager
// ============================================================================

function dirPrefix(dir: string): string {
  return dir.endsWith(path.sep) ? dir : dir + path.sep;
}

export class ScopeManager {
  private config: ScopeConfig;
  private homeDir: string;
  private tmpDir: string;

  constructor() {
    this.homeDir = process.env.HOME || process.env.USERPROFILE || '/tmp';
    this.tmpDir = '/tmp';
    this.config = {
      allowedDirs: [process.cwd()],
      allowHome: false,
      allowTmp: false,
      deniedDirs: [],
      deniedPatterns: [...DEFAULT_DENIED_PATTERNS],
    };
    this.applyEnvScope();
  }

  /**
   * Apply operator-supplied `CALLIOPE_SCOPE` directories (comma-separated, e.g.
   * `CALLIOPE_SCOPE=/` or `CALLIOPE_SCOPE=/tmp,/etc` inside sandboxed containers).
   * Project `.env` files cannot set this key (`src/env-files.ts` allowlist), and
   * denied patterns / protected CLI state directories remain enforced.
   */
  private applyEnvScope(): void {
    const raw = process.env.CALLIOPE_SCOPE?.trim();
    if (!raw) return;
    for (const entry of raw.split(',').map(part => part.trim()).filter(Boolean)) {
      this.addDirectory(entry);
    }
  }

  snapshot(): ScopeConfig { return structuredClone(this.config); }
  restore(config: ScopeConfig): void { this.config = structuredClone(config); }

  /**
   * Reset scope to just the current working directory.
   * Also resets denied dirs to defaults. Call between agent operations
   * to prevent scope leakage across sessions.
   */
  reset(cwd: string = process.cwd()): void {
    this.config.allowedDirs = [path.resolve(cwd)];
    this.config.deniedDirs = [];
    this.config.deniedPatterns = [...DEFAULT_DENIED_PATTERNS];
    this.config.allowHome = false;
    this.config.allowTmp = false;
    this.applyEnvScope();
  }

  /**
   * Resolve a path to its canonical (symlink-free) form before scope checks (#139).
   *
   * - If the path exists, returns fs.realpathSync(path). On a realpath error for
   *   an existing path we fail closed by returning null.
   * - If the path does not yet exist (e.g. a write target), we canonicalize the
   *   nearest existing ancestor directory and re-append the remaining segments,
   *   so a write whose parent dir is a symlink out of scope is screened too.
   */
  canonicalize(absPath: string): string | null {
    let current = absPath;
    const tail: string[] = [];
    while (true) {
      try {
        // lstat distinguishes a missing path from an existing dangling symlink.
        // Reconstructing a dangling link as a normal new file would let a write
        // follow it outside scope after validation.
        fs.lstatSync(current);
        try { return path.join(fs.realpathSync(current), ...tail); }
        catch { return null; }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      }
      const parent = path.dirname(current);
      if (parent === current) return null;
      tail.unshift(path.basename(current));
      current = parent;
    }
  }

  /**
   * Add a directory to the allowed scope
   */
  addDirectory(dirPath: string): { success: boolean; message: string } {
    const absPath = path.resolve(dirPath);

    if (!fs.existsSync(absPath)) {
      return { success: false, message: `Directory does not exist: ${absPath}` };
    }

    if (!fs.statSync(absPath).isDirectory()) {
      return { success: false, message: `Not a directory: ${absPath}` };
    }

    if (this.config.allowedDirs.includes(absPath)) {
      return { success: false, message: `Already in scope: ${absPath}` };
    }

    for (const allowed of this.config.allowedDirs) {
      if (absPath.startsWith(dirPrefix(allowed)) || absPath === allowed) {
        return { success: false, message: `Already covered by: ${allowed}` };
      }
    }

    this.config.allowedDirs.push(absPath);
    return { success: true, message: `Added to scope: ${absPath}` };
  }

  /**
   * Remove a directory from scope
   */
  removeDirectory(dirPath: string): { success: boolean; message: string } {
    const absPath = path.resolve(dirPath);
    const index = this.config.allowedDirs.indexOf(absPath);

    if (index === -1) {
      return { success: false, message: `Not in scope: ${absPath}` };
    }

    if (this.config.allowedDirs.length === 1) {
      return { success: false, message: `Cannot remove last allowed directory` };
    }

    this.config.allowedDirs.splice(index, 1);
    return { success: true, message: `Removed from scope: ${absPath}` };
  }

  /**
   * Check if a path is within scope
   */
  isInScope(filePath: string, baseCwd?: string): ScopeValidationResult {
    const cwd = baseCwd || process.cwd();
    const lexicalPath = path.isAbsolute(filePath)
      ? path.resolve(filePath)
      : path.resolve(cwd, filePath);

    // Resolve symlinks before any scope/denylist check so an in-scope symlink
    // cannot point at an out-of-scope target (#139). Fail closed on null.
    const canonical = this.canonicalize(lexicalPath);
    if (canonical === null) {
      return {
        allowed: false,
        reason: `Path could not be resolved (possible symlink/realpath failure)`,
      };
    }
    const absPath = canonical;

    // Check denied patterns against BOTH the lexical name and the canonical
    // (symlink-resolved) target name, so a benignly-named symlink pointing at a
    // secret (e.g. notes.txt -> ~/.ssh/id_rsa) is still blocked (#139).
    const namesToScreen = new Set<string>([
      path.basename(lexicalPath),
      path.basename(absPath),
    ]);
    for (const pattern of this.config.deniedPatterns) {
      for (const name of namesToScreen) {
        if (this.matchesPattern(name, pattern)) {
          return {
            allowed: false,
            reason: `File matches denied pattern: ${pattern}`,
            suggestedAction: 'This file type is blocked for security reasons.',
          };
        }
      }
    }

    // Check denied directories. Compare against the canonical form too, since
    // absPath was symlink-resolved above and the stored dir may be lexical (#139).
    for (const denied of this.config.deniedDirs) {
      const canonicalDenied = this.canonicalize(denied) ?? denied;
      if (
        absPath.startsWith(denied + path.sep) || absPath === denied ||
        absPath.startsWith(canonicalDenied + path.sep) || absPath === canonicalDenied
      ) {
        return {
          allowed: false,
          reason: `Path is in denied directory: ${denied}`,
        };
      }
    }

    // Check allowed directories. Compare against the canonical form of each
    // allowed dir as well, so symlinked roots (e.g. macOS /var/folders tmp
    // dirs) still match after the target was symlink-resolved above (#139).
    for (const allowed of this.config.allowedDirs) {
      const canonicalAllowed = this.canonicalize(allowed) ?? allowed;
      if (
        absPath.startsWith(dirPrefix(allowed)) || absPath === allowed ||
        absPath.startsWith(dirPrefix(canonicalAllowed)) || absPath === canonicalAllowed
      ) {
        return { allowed: true };
      }
    }

    // Check home directory
    if (this.config.allowHome && absPath.startsWith(this.homeDir + path.sep)) {
      return { allowed: true };
    }

    // Check tmp directory
    if (this.config.allowTmp && absPath.startsWith(this.tmpDir + path.sep)) {
      return { allowed: true };
    }

    return {
      allowed: false,
      reason: `Path is outside allowed scope`,
      suggestedAction: `Use /scope add "${path.dirname(absPath)}" to add this directory to scope`,
    };
  }

  /**
   * Validate a path and throw if not allowed
   */
  validatePath(filePath: string, cwd: string): string {
    const absPath = path.isAbsolute(filePath)
      ? path.resolve(filePath)
      : path.resolve(cwd, filePath);

    const result = this.isInScope(absPath, cwd);

    if (!result.allowed) {
      let errorMsg = `Access denied: ${filePath} is outside allowed scope.`;
      if (result.suggestedAction) {
        errorMsg += `\n${result.suggestedAction}`;
      }
      throw new Error(errorMsg);
    }

    return absPath;
  }

  /**
   * Get list of allowed directories
   */
  getAllowedDirs(): string[] {
    return [...this.config.allowedDirs];
  }

  /**
   * Get scope summary for display
   */
  getScopeSummary(): string {
    const lines = ['Current Scope:'];
    
    for (const dir of this.config.allowedDirs) {
      const isCwd = dir === path.resolve(process.cwd());
      lines.push(`  ${isCwd ? '→' : '•'} ${dir}${isCwd ? ' (cwd)' : ''}`);
    }

    if (this.config.allowHome) {
      lines.push(`  • ${this.homeDir} (home)`);
    }
    if (this.config.allowTmp) {
      lines.push(`  • ${this.tmpDir} (tmp)`);
    }

    lines.push('');
    lines.push(`Denied patterns: ${this.config.deniedPatterns.length} file types blocked`);

    return lines.join('\n');
  }

  /**
   * Get detailed scope info
   */
  getScopeDetails(): string {
    const lines = ['Scope Configuration:', ''];
    
    lines.push('Allowed Directories:');
    for (const dir of this.config.allowedDirs) {
      lines.push(`  ✓ ${dir}`);
    }

    lines.push('');
    lines.push('Settings:');
    lines.push(`  Allow home (~): ${this.config.allowHome ? 'Yes' : 'No'}`);
    lines.push(`  Allow /tmp: ${this.config.allowTmp ? 'Yes' : 'No'}`);

    lines.push('');
    lines.push('Denied Patterns (sensitive files):');
    for (const pattern of this.config.deniedPatterns.slice(0, 10)) {
      lines.push(`  ✗ ${pattern}`);
    }
    if (this.config.deniedPatterns.length > 10) {
      lines.push(`  ... and ${this.config.deniedPatterns.length - 10} more`);
    }

    return lines.join('\n');
  }

  /**
   * Simple pattern matching for filenames
   * Supports wildcards: * matches any characters
   */
  private matchesPattern(fileName: string, pattern: string): boolean {
    // Exact match
    if (fileName === pattern) {
      return true;
    }
    
    // Pattern with wildcards
    if (pattern.includes('*')) {
      // Convert glob to regex: escape dots, convert * to .*
      const regexStr = pattern
        .replace(/\./g, '\\.')
        .replace(/\*/g, '.*');
      const regex = new RegExp(`^${regexStr}$`);
      return regex.test(fileName);
    }
    
    return false;
  }
}

// ============================================================================
// Singleton Instance
// ============================================================================

const scopeContext = new AsyncLocalStorage<ScopeManager>();
const defaultScope = new ScopeManager();
// Existing tool/sandbox imports keep their API while resolving the active turn's
// scope. AsyncLocalStorage prevents concurrent editor sessions sharing grants.
export const scopeManager = new Proxy(defaultScope, {
  get(target, key) {
    const active = scopeContext.getStore() ?? target;
    const value = Reflect.get(active, key);
    return typeof value === 'function' ? value.bind(active) : value;
  },
});

export function withScope<T>(cwd: string, operation: () => T, inherit = false): T {
  const manager = new ScopeManager();
  manager.reset(cwd);
  const inherited = scopeManager.snapshot();
  // Grants belong to their original project, including when a TUI resumes a
  // session whose project differs from the process working directory.
  if (inherit && path.resolve(inherited.allowedDirs[0] ?? '') === path.resolve(cwd)) manager.restore(inherited);
  return scopeContext.run(manager, operation);
}

// ============================================================================
// Convenience Functions
// ============================================================================

export function addToScope(dirPath: string): { success: boolean; message: string } {
  return scopeManager.addDirectory(dirPath);
}

export function removeFromScope(dirPath: string): { success: boolean; message: string } {
  return scopeManager.removeDirectory(dirPath);
}

export function isInScope(filePath: string, cwd?: string): boolean {
  return scopeManager.isInScope(filePath, cwd).allowed;
}

export function validatePath(filePath: string, cwd: string): string {
  return scopeManager.validatePath(filePath, cwd);
}

export function getScopeSummary(): string {
  return scopeManager.getScopeSummary();
}

export function getScopeDetails(): string {
  return scopeManager.getScopeDetails();
}

export function resetScope(cwd?: string): void {
  scopeManager.reset(cwd);
}

export function getAllowedDirs(): string[] {
  return scopeManager.getAllowedDirs();
}
