/**
 * UI Module - Command Completions & Smart Suggestions
 *
 * Slash command list, path completion, and context-aware command suggestions.
 */

import config from '../config.js';
import * as configModule from '../config.js';
import * as fs from 'fs';
import * as path from 'path';
import type { LLMProvider, Mode } from '../types.js';
import * as modelDetection from '../model-detection.js';
import * as providersModule from '../providers/index.js';

// ============================================================================
// Slash Commands (for tab completion)
// ============================================================================

const BASE_SLASH_COMMANDS = [
  '/help', '/help modes', '/help agents', '/help sessions', '/help safety', '/help shortcuts', '/help all',
  '/status',
  '/clear',
  '/exit',
  '/model', '/model list',
  '/provider', '/provider list',
  '/defaults', '/defaults save', '/defaults reset',
  '/once',
  '/doctor', '/doctor providers', '/doctor provider',
  '/run', '/run prepare', '/run status', '/run approve', '/run cancel', '/run replay', '/run execute', '/run resume', '/run retry', '/run accept', '/agents', '/agents tree', '/agents hud', '/agents hud agents', '/agents hud workflows', '/agents hud off', '/agents fanout', '/agents stop', '/agents retry', '/tasks', '/tasks graph', '/tools', '/tools list', '/tools last',
  '/brain', '/brain init', '/brain status', '/brain ingest', '/brain ingest-run', '/brain search', '/brain entity', '/brain neighbors', '/brain path', '/brain graph', '/brain decisions', '/brain risks', '/brain history', '/brain note', '/brain edit', '/brain edit-edge', '/brain link', '/brain reverse', '/brain export', '/brain import', '/brain refresh', '/brain reindex', '/kg', '/kg search', '/kg graph',
  '/improve', '/improve history', '/improve propose', '/improve run', '/improve rollback',
  '/orchestrate', '/orchestrate plan', '/orchestrate fanout', '/orchestrate list', '/orchestrate status', '/orchestrate proposal', '/orchestrate replay', '/orchestrate approve', '/orchestrate resume', '/orchestrate cancel', '/orchestrate revise',
  '/panel', '/panel discover',
  '/auto', '/auto on', '/auto safe', '/auto critical', '/auto off',
  '/permissions', '/permissions off', '/permissions critical', '/permissions on', '/permissions list', '/permissions reset', '/permissions revoke',
  '/mode', '/mode plan', '/mode hybrid', '/mode work', '/mode auto-safe', '/mode auto',
  '/undo',
  '/rewind',
  '/export', '/import', '/branch', '/checkout', '/diff', '/replay',
  '/resume',
  '/new',
  '/sessions',
  '/compact',
  '/scope', '/scope add', '/scope remove',
  '/memory',
  '/mcp',
  '/skills',
  '/config', '/config set',
  '/setup',
  '/trust', '/trust remove',
  '/cost',
  '/goal', '/goal stop',
  '/loop', '/loop stop',
  '/restore',
  '/bug',
  '/debug',
];

/** Slash commands offered in completions. /fleet appears only when fleet mode is enabled. */
export const SLASH_COMMANDS: string[] = config.get('fleet')?.enabled === true
  ? [...BASE_SLASH_COMMANDS, '/fleet']
  : BASE_SLASH_COMMANDS;

// Commands that take a path argument (for file tab completion)
export const PATH_COMMANDS = ['/export', '/import', '/restore'];

// ============================================================================
// Path Completion
// ============================================================================

/**
 * Get file/directory completions for a partial path
 */
export function getPathCompletions(partial: string, cwd: string): string[] {
  try {
    // Handle empty or relative paths
    let searchDir: string;
    let prefix: string;

    if (!partial || partial === '') {
      searchDir = cwd;
      prefix = '';
    } else if (partial.startsWith('/')) {
      // Absolute path
      const lastSlash = partial.lastIndexOf('/');
      searchDir = partial.substring(0, lastSlash) || '/';
      prefix = partial.substring(lastSlash + 1);
    } else if (partial.startsWith('~')) {
      // Home directory
      const home = process.env.HOME || '/tmp';
      const expanded = partial.replace('~', home);
      const lastSlash = expanded.lastIndexOf('/');
      searchDir = expanded.substring(0, lastSlash) || home;
      prefix = expanded.substring(lastSlash + 1);
    } else {
      // Relative path
      const lastSlash = partial.lastIndexOf('/');
      if (lastSlash === -1) {
        searchDir = cwd;
        prefix = partial;
      } else {
        searchDir = path.join(cwd, partial.substring(0, lastSlash));
        prefix = partial.substring(lastSlash + 1);
      }
    }

    if (!fs.existsSync(searchDir)) return [];

    const entries = fs.readdirSync(searchDir, { withFileTypes: true });
    const matches: string[] = [];

    for (const entry of entries) {
      if (entry.name.startsWith('.') && !prefix.startsWith('.')) continue; // Skip hidden unless typing hidden
      if (prefix && !entry.name.toLowerCase().startsWith(prefix.toLowerCase())) continue;

      const fullPath = path.join(searchDir, entry.name);
      const displayPath = partial.startsWith('/')
        ? fullPath
        : partial.startsWith('~')
          ? fullPath.replace(process.env.HOME || '', '~')
          : path.relative(cwd, fullPath) || entry.name;

      matches.push(entry.isDirectory() ? displayPath + '/' : displayPath);
    }

    return matches.sort().slice(0, 10); // Limit to 10 suggestions
  } catch {
    return [];
  }
}

// ============================================================================
// Smart Command Suggestions
// ============================================================================

export interface CommandSuggestionContext {
  input: string;
  hasGitRepo: boolean;
  contextPercentage: number;
  currentMode: Mode;
  recentCommands: string[];
  isProcessing: boolean;
  activeProvider?: LLMProvider;
}

export function getSmartCommandSuggestions(ctx: CommandSuggestionContext): string[] {
  const { input, contextPercentage, currentMode, recentCommands } = ctx;

  if (!input.startsWith('/')) return [];

  const suggestions: string[] = [];
  const inputLower = input.toLowerCase();

  // Derive top-level commands from BASE_SLASH_COMMANDS (single source of truth, avoiding drift)
  const allCommands = [...new Set(BASE_SLASH_COMMANDS.map(c => c.split(' ')[0]!))];

  // Context-aware prioritization
  const prioritized: string[] = [];

  // High context? Suggest compaction commands first
  if (contextPercentage > 70) {
    prioritized.push('/compact', '/clear');
  }

  // Mode-specific suggestions
  if (currentMode === 'plan') {
    prioritized.push('/mode auto', '/mode work', '/mode hybrid');
  } else if (currentMode === 'work') {
    prioritized.push('/mode plan', '/mode hybrid');
  }

  // Add recent commands (deduplicated)
  for (const cmd of recentCommands.slice(-5)) {
    if (cmd.startsWith('/') && !prioritized.includes(cmd)) {
      prioritized.push(cmd);
    }
  }

  // Filter by what user is typing
  const matchingPrioritized = prioritized.filter(cmd =>
    cmd.toLowerCase().startsWith(inputLower)
  );
  const matchingAll = allCommands.filter(cmd =>
    cmd.toLowerCase().startsWith(inputLower) && !matchingPrioritized.includes(cmd)
  );

  suggestions.push(...matchingPrioritized, ...matchingAll);

  return suggestions.slice(0, 6);
}

/** Concise one-line descriptions shown alongside live slash-command completions. */
export const COMMAND_DESCRIPTIONS: Record<string, string> = {
  '/help': 'Show command overview or /help <topic>',
  '/help modes': 'Compare plan, hybrid, work, auto-safe, and auto modes',
  '/help agents': 'Fan-out, orchestration, panels, and HUD controls',
  '/help sessions': 'Sessions, branching, undo, rewind, and compaction',
  '/help safety': 'Permissions, scope, trust, sandbox, and checkpoints',
  '/help shortcuts': 'Keyboard shortcuts and queue-mode controls',
  '/help all': 'Full command reference',
  '/status': 'Show provider, model, tokens, mode, and sandbox status',
  '/model': 'Switch model or browse live models',
  '/model list': 'Browse and pick from live models',
  '/provider': 'Switch provider or list configured providers',
  '/provider list': 'List configured providers',
  '/mode': 'Switch execution mode (Shift+Tab cycles)',
  '/mode auto': 'Run directly without per-tool prompts (default)',
  '/mode auto-safe': 'Prompt only before critical-risk operations',
  '/mode work': 'Execute directly; confirm high- and critical-risk tools',
  '/mode hybrid': 'Plan complex work first, then confirm changes',
  '/mode plan': 'Read-only planning mode',
  '/auto': 'Toggle auto, auto-safe, or confirm prompts',
  '/permissions': 'Control confirmation tier and saved approvals',
  '/agents': 'Inspect or control subagents and HUD',
  '/agents fanout': 'Fan out 1..8 parallel subagents on a goal',
  '/agents hud': 'Switch live HUD mode (agents|workflows|off)',
  '/orchestrate': 'Plan, review, and run a budgeted multi-step goal',
  '/orchestrate fanout': 'Fan out parallel subagents on a goal',
  '/panel': 'Run a multi-model advisory panel',
  '/panel discover': 'Search live models across providers',
  '/run': 'Validate or run a task graph plan',
  '/tasks': 'Inspect task graph dependencies',
  '/tools': 'Inspect retained tool outputs',
  '/clear': 'Clear current conversation',
  '/compact': 'Compress conversation context to free tokens',
  '/undo': 'Undo the last conversational change',
  '/rewind': 'Rewind turn and revert workspace checkpoint',
  '/branch': 'Branch conversation with current state',
  '/checkout': 'Switch to another conversation branch',
  '/diff': 'Compare conversations',
  '/replay': 'Read recorded conversation without executing tools',
  '/new': 'Start a new session',
  '/sessions': 'List saved sessions',
  '/resume': 'Resume a saved session',
  '/export': 'Export conversation to JSON or markdown',
  '/import': 'Import a conversation JSON file',
  '/scope': 'Manage allowed workspace directories',
  '/memory': 'Manage project memory (CALLIOPE.md)',
  '/trust': 'Manage trusted project registry',
  '/restore': 'List or restore git checkpoints',
  '/brain': 'Project knowledge brain commands',
  '/kg': 'Knowledge graph search and inspection',
  '/improve': 'Run bounded improvement cycles',
  '/mcp': 'Manage MCP servers and tools',
  '/skills': 'Manage installed agent skills',
  '/config': 'View or change persistent settings',
  '/doctor': 'Run provider and credential diagnostics',
  '/defaults': 'Inspect or save project model defaults',
  '/once': 'Override provider or model for one turn',
  '/cost': 'Show session and provider spend summary',
  '/goal': 'Run a free-form autonomous goal until verified complete',
  '/goal stop': 'Cancel the active autonomous goal',
  '/loop': 'Start or stop an iterative agent loop',
  '/setup': 'Run interactive provider setup',
  '/bug': 'File a redacted bug or crash report on GitHub',
  '/debug': 'Toggle debug logging',
  '/fleet': 'Coordinate with fleet channel agents',
  '/exit': 'Exit Calliope',
};

const CURATED_TOP_COMMANDS = [
  '/help',
  '/status',
  '/mode',
  '/model',
  '/agents fanout',
  '/panel',
  '/compact',
  '/rewind',
];

function safeAvailableProviders(): string[] {
  try {
    if (typeof providersModule.getAvailableProviders === 'function') {
      return providersModule.getAvailableProviders();
    }
  } catch { /* mocked or uninitialized */ }
  return [];
}

function safeAllProviderNames(): string[] {
  try {
    if (typeof configModule.getProviderNames === 'function') {
      return configModule.getProviderNames();
    }
  } catch { /* mocked or uninitialized */ }
  return [];
}

function safeCachedModels(provider?: LLMProvider): modelDetection.ModelInfo[] {
  if (!provider || provider === 'auto') return [];
  try {
    if (typeof modelDetection.getDiscoveredModels === 'function') {
      const live = modelDetection.getDiscoveredModels(provider);
      if (live && live.length > 0) return live;
    }
    if (typeof modelDetection.getPreviousDiscoveredModels === 'function') {
      const prev = modelDetection.getPreviousDiscoveredModels(provider);
      if (prev && prev.length > 0) return prev;
    }
  } catch { /* mocked or uninitialized */ }
  return [];
}

/**
 * Live completions for `/provider <query>`.
 * Prioritizes configured providers first, then `auto`, `list`, and unconfigured providers.
 */
export function getProviderCompletions(query: string, limit = 8): string[] {
  const configured = new Set(safeAvailableProviders());
  const ordered = [
    ...configured,
    'auto',
    'list',
    ...safeAllProviderNames().filter(p => !configured.has(p)),
  ];
  const unique = [...new Set(ordered)];
  const q = query.trim().toLowerCase();

  if (!q) {
    return unique.slice(0, limit).map(p => `/provider ${p}`);
  }

  const scored: Array<{ name: string; tier: number; subScore: number; configured: boolean }> = [];
  for (const name of unique) {
    const lower = name.toLowerCase();
    const isCfg = configured.has(name);
    if (lower === q) {
      scored.push({ name, tier: 0, subScore: 0, configured: isCfg });
    } else if (lower.startsWith(q)) {
      scored.push({ name, tier: 1, subScore: lower.length - q.length, configured: isCfg });
    } else if (lower.includes(q)) {
      scored.push({ name, tier: 2, subScore: lower.indexOf(q), configured: isCfg });
    } else {
      const fScore = fuzzySubsequenceScore(q, lower);
      if (fScore !== -1) {
        scored.push({ name, tier: 3, subScore: fScore, configured: isCfg });
      }
    }
  }

  scored.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.configured !== b.configured) return a.configured ? -1 : 1;
    if (a.subScore !== b.subScore) return a.subScore - b.subScore;
    return a.name.localeCompare(b.name);
  });

  return scored.slice(0, limit).map(item => `/provider ${item.name}`);
}

/**
 * Live completions for `/model <query>` sourced strictly from live-discovered
 * cached models for `activeProvider` (zero hardcoded model lists).
 * Matches full ID, last path segment (e.g. `kimi` -> `accounts/fireworks/models/kimi-k3`),
 * display name, and fuzzy subsequences.
 */
export function getModelCompletions(
  activeProvider: LLMProvider | undefined,
  query: string,
  limit = 8,
): string[] {
  const models = safeCachedModels(activeProvider);
  const q = query.trim().toLowerCase();

  if (!q) {
    const entries = models.slice(0, Math.max(1, limit - 1)).map(m => `/model ${m.id}`);
    entries.push('/model list');
    return entries.slice(0, limit);
  }

  const scored: Array<{ id: string; tier: number; subScore: number }> = [];
  for (const m of models) {
    const idLower = m.id.toLowerCase();
    const nameLower = (m.name ?? '').toLowerCase();
    const lastSlash = idLower.lastIndexOf('/');
    const tail = lastSlash === -1 ? idLower : idLower.slice(lastSlash + 1);

    if (idLower === q || tail === q) {
      scored.push({ id: m.id, tier: 0, subScore: 0 });
    } else if (idLower.startsWith(q)) {
      scored.push({ id: m.id, tier: 1, subScore: idLower.length - q.length });
    } else if (tail.startsWith(q)) {
      scored.push({ id: m.id, tier: 2, subScore: tail.length - q.length });
    } else if (idLower.includes(q)) {
      scored.push({ id: m.id, tier: 3, subScore: idLower.indexOf(q) });
    } else if (nameLower && nameLower.includes(q)) {
      scored.push({ id: m.id, tier: 4, subScore: nameLower.indexOf(q) });
    } else {
      const fScore = fuzzySubsequenceScore(q, tail);
      if (fScore !== -1) {
        scored.push({ id: m.id, tier: 5, subScore: fScore });
      }
    }
  }

  if ('list'.startsWith(q)) {
    scored.push({ id: 'list', tier: 6, subScore: 0 });
  }

  scored.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.subScore !== b.subScore) return a.subScore - b.subScore;
    if (a.id.length !== b.id.length) return a.id.length - b.id.length;
    return a.id.localeCompare(b.id);
  });

  return scored.slice(0, limit).map(item => `/model ${item.id}`);
}

/** Return a quiet inline description for a slash, provider, or model suggestion. */
export function getSuggestionDescription(
  suggestion: string,
  activeProvider?: LLMProvider,
): string | undefined {
  const exact = COMMAND_DESCRIPTIONS[suggestion];
  if (exact) return exact;

  if (suggestion.startsWith('/provider ')) {
    const name = suggestion.slice('/provider '.length).trim();
    if (name === 'auto') return 'Auto-select best configured provider';
    const configured = new Set(safeAvailableProviders());
    return configured.has(name) ? 'Configured provider' : 'Not configured (run /setup)';
  }

  if (suggestion.startsWith('/model ')) {
    const id = suggestion.slice('/model '.length).trim();
    const match = safeCachedModels(activeProvider).find(m => m.id === id);
    if (match) {
      const ctx = match.contextLength
        ? `${match.contextLength >= 1_000_000 ? `${(match.contextLength / 1_000_000).toFixed(1)}M` : `${Math.round(match.contextLength / 1000)}k`} ctx`
        : undefined;
      const parts = [ctx, match.description].filter(Boolean);
      return parts.length > 0 ? parts.join(' · ') : (activeProvider ? `${activeProvider} model` : undefined);
    }
  }

  return COMMAND_DESCRIPTIONS[suggestion.split(' ')[0]!];
}

/**
 * Live slash-command suggestions as the user types `/...`.
 * Supports root commands (`/mo` -> `/mode`, `/model`), subcommands (`/help `),
 * live providers (`/provider `), and live discovered models (`/model `).
 */
export function getLiveSlashSuggestions(
  input: string,
  ctx: Omit<CommandSuggestionContext, 'input'>,
): string[] {
  if (!input.startsWith('/')) return [];
  const lower = input.toLowerCase();

  // Bare `/` shows curated everyday commands (plus context-aware priority like /compact)
  if (lower === '/') {
    const items: string[] = [];
    if (ctx.contextPercentage > 70) items.push('/compact');
    for (const cmd of CURATED_TOP_COMMANDS) {
      if (!items.includes(cmd)) items.push(cmd);
    }
    return items.slice(0, 6);
  }

  // Dynamic provider & model autocomplete
  if (lower.startsWith('/provider ')) {
    return getProviderCompletions(input.slice('/provider '.length), 6);
  }
  if (lower.startsWith('/model ')) {
    return getModelCompletions(ctx.activeProvider, input.slice('/model '.length), 6);
  }

  // If the user typed a space (subcommand prefix like `/mode ` or `/help `),
  // match full entries in SLASH_COMMANDS first.
  if (lower.includes(' ')) {
    return SLASH_COMMANDS
      .filter(cmd => cmd.toLowerCase().startsWith(lower))
      .slice(0, 6);
  }

  // Single token `/...`: use smart prioritization across top-level commands,
  // then fall back to substring matches if prefix matches are sparse.
  const smart = getSmartCommandSuggestions({ ...ctx, input });
  if (smart.length >= 6) return smart;

  const extra = [...new Set(SLASH_COMMANDS.map(c => c.split(' ')[0]!))]
    .filter(cmd => cmd.toLowerCase().includes(lower.slice(1)) && !smart.includes(cmd));
  return [...smart, ...extra].slice(0, 6);
}

// ============================================================================
// @file Fuzzy Mention Autocomplete
// ============================================================================

const WORKSPACE_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  '.venv',
  '.claude',
]);

const MAX_WORKSPACE_FILES = 2000;
const WORKSPACE_CACHE_TTL_MS = 5000;

interface WorkspaceFileCacheEntry {
  files: string[];
  expiresAt: number;
}

const workspaceFileCache = new Map<string, WorkspaceFileCacheEntry>();

/** Clear the per-cwd workspace file mention cache (primarily for tests). */
export function clearWorkspaceFileCache(): void {
  workspaceFileCache.clear();
}

function scanWorkspaceFiles(cwd: string): string[] {
  const now = Date.now();
  const cached = workspaceFileCache.get(cwd);
  if (cached && now < cached.expiresAt) {
    return cached.files;
  }

  const files: string[] = [];
  const queue: string[] = [''];

  while (queue.length > 0 && files.length < MAX_WORKSPACE_FILES) {
    const relDir = queue.shift()!;
    const absDir = relDir ? path.join(cwd, relDir) : cwd;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (files.length >= MAX_WORKSPACE_FILES) break;
      const name = entry.name;
      if (entry.isDirectory()) {
        if (WORKSPACE_SKIP_DIRS.has(name)) continue;
        queue.push(relDir ? `${relDir}/${name}` : name);
      } else if (entry.isFile()) {
        files.push(relDir ? `${relDir}/${name}` : name);
      }
    }
  }

  workspaceFileCache.set(cwd, {
    files,
    expiresAt: now + WORKSPACE_CACHE_TTL_MS,
  });

  return files;
}

/**
 * Extract an active `@query` mention token at the end of `input`.
 * Must be preceded by start-of-string or whitespace (so emails like
 * `user@example.com` are ignored).
 */
export function extractAtMention(input: string): { start: number; query: string } | null {
  if (!input || !input.includes('@')) return null;
  const match = /(?:^|\s)(@[^\s@]*)$/.exec(input);
  if (!match) return null;
  const token = match[1]!;
  const start = match.index + match[0].length - token.length;
  return { start, query: token.slice(1) };
}

/**
 * Check if `query` is a case-insensitive subsequence of `target`, returning a
 * lower score for tighter / boundary-aligned matches, or -1 if no match.
 */
function fuzzySubsequenceScore(query: string, target: string): number {
  let qi = 0;
  let boundaryHits = 0;
  let firstMatch = -1;
  let lastMatch = -1;

  for (let ti = 0; ti < target.length && qi < query.length; ti++) {
    if (target[ti] === query[qi]) {
      if (firstMatch === -1) firstMatch = ti;
      if (ti === 0 || target[ti - 1] === '/' || target[ti - 1] === '-' || target[ti - 1] === '_' || target[ti - 1] === '.') {
        boundaryHits++;
      }
      lastMatch = ti;
      qi++;
    }
  }

  if (qi < query.length) return -1;
  const span = lastMatch - firstMatch;
  return span - boundaryHits * 4;
}

/**
 * Return workspace file mentions matching `query`, prefixed with `@`
 * (e.g. `@src/ui/boot-splash.ts`). Ranked:
 *  0. Exact basename match
 *  1. Basename prefix match
 *  2. Basename substring match
 *  3. Full-path substring match
 *  4. Path-segment / subsequence fuzzy match
 */
export function getWorkspaceFileMentions(query: string, cwd: string, limit = 8): string[] {
  if (limit <= 0) return [];
  const files = scanWorkspaceFiles(cwd);
  const q = query.trim().toLowerCase();

  if (!q) {
    return files.slice(0, limit).map(f => `@${f}`);
  }

  const scored: Array<{ file: string; tier: number; subScore: number }> = [];

  for (const file of files) {
    const lowerPath = file.toLowerCase();
    const slashIdx = lowerPath.lastIndexOf('/');
    const base = slashIdx === -1 ? lowerPath : lowerPath.slice(slashIdx + 1);

    if (base === q) {
      scored.push({ file, tier: 0, subScore: 0 });
    } else if (base.startsWith(q)) {
      scored.push({ file, tier: 1, subScore: base.length - q.length });
    } else if (base.includes(q)) {
      scored.push({ file, tier: 2, subScore: base.indexOf(q) });
    } else if (lowerPath.includes(q)) {
      scored.push({ file, tier: 3, subScore: lowerPath.indexOf(q) });
    } else {
      const fScore = fuzzySubsequenceScore(q, lowerPath);
      if (fScore !== -1) {
        scored.push({ file, tier: 4, subScore: fScore });
      }
    }
  }

  scored.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.subScore !== b.subScore) return a.subScore - b.subScore;
    if (a.file.length !== b.file.length) return a.file.length - b.file.length;
    return a.file.localeCompare(b.file);
  });

  return scored.slice(0, limit).map(item => `@${item.file}`);
}
