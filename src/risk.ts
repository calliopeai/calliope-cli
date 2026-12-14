/**
 * Calliope CLI - Risk Assessment
 *
 * Evaluates the risk level of tool operations and shell commands.
 */

import type { RiskLevel, RiskAssessment, ToolCall } from './types.js';

/**
 * Shell command patterns by risk level
 */
const SHELL_PATTERNS: Record<RiskLevel, RegExp[]> = {
  none: [], // Shell commands are never 'none' risk
  
  low: [
    /^cd(\s|$)/,
    /^ls(\s|$)/,
    /^cat\s/,
    /^head\s/,
    /^tail\s/,
    /^grep\s/,
    /^rg(\s|$)/,
    /^fd(\s|$)/,
    /^awk\s/,
    /^sed\s/,
    /^pwd$/,
    /^echo\s/,
    /^wc\s/,
    /^sort\s/,
    /^uniq\s/,
    /^diff\s/,
    /^which\s/,
    /^whoami$/,
    /^date$/,
    /^cal(\s|$)/,
    /^git\s+status/,
    /^git\s+log/,
    /^git\s+diff/,
    /^git\s+branch/,
    /^git\s+show/,
    /^git\s+remote\s+-v/,
    /^npm\s+list/,
    /^npm\s+view/,
    /^npm\s+search/,
    /^node\s+--version/,
    /^npm\s+--version/,
    /^tsc\s+--version/,
    /^python\s+--version/,
    /^env$/,
    /^printenv/,
  ],
  
  medium: [
    /^git\s+add/,
    /^git\s+commit/,
    /^git\s+checkout/,
    /^git\s+branch\s+-[dD]/,
    /^git\s+stash/,
    /^git\s+merge/,
    /^git\s+rebase/,
    /^npm\s+install/,
    /^npm\s+i(\s|$)/,
    /^npm\s+update/,
    /^npm\s+ci/,
    /^npm\s+test(\s|$)/,
    /^npm\s+run(\s|$)/,
    /^pnpm\s+install/,
    /^pnpm\s+test(\s|$)/,
    /^pnpm\s+run(\s|$)/,
    /^yarn(\s+install)?/,
    /^yarn\s+test(\s|$)/,
    /^yarn\s+run(\s|$)/,
    /^vitest(\s|$)/,
    /^jest(\s|$)/,
    /^pytest(\s|$)/,
    /^cargo\s+(test|build|check)(\s|$)/,
    /^go\s+(test|build)(\s|$)/,
    /^make(\s|$)/,
    /^find(\s|$)/,
    /^sed\s+-i/,
    /^pip\s+install/,
    /^mkdir\s/,
    /^touch\s/,
    /^cp\s/,
    /^tsc(\s|$)/,
    /^npx\s/,
    /^node\s/,
    /^python\s/,
  ],
  
  high: [
    /^rm\s/,
    /^rmdir\s/,
    /^mv\s/,
    /^find\s.*\s-delete(\s|$)/,
    /^find\s.*\s-exec\s/,
    /^find\s.*\s-execdir\s/,
    /^shred(\s|$)/,
    /^truncate(\s|$)/,
    /^chmod\s/,
    /^chown\s/,
    /^git\s+push/,
    /^git\s+reset/,
    /^git\s+revert/,
    /^git\s+clean/,
    /^git\s+fetch.*--prune/,
    /^npm\s+publish/,
    /^npm\s+unpublish/,
    /^npm\s+deprecate/,
    /^npm\s+link/,
    /^npm\s+uninstall/,
    /^pip\s+uninstall/,
    /^docker\s+rm/,
    /^docker\s+rmi/,
    /^docker\s+stop/,
    /^docker\s+kill/,
    /^kill\s/,
    /^pkill\s/,
    /^killall\s/,
    // Output redirection to a file (> truncate or >> append). Harmless fd
    // duplication (e.g. 2>&1) and /dev/null sinks do not escalate to high;
    // critical >/dev/* device writes are checked earlier.
    /\d?>>?\s*(?!&\d+(?:\s|$|[;&|]))(?!\/dev\/null(?:\s|$|[;&|]))\S/,
  ],
  
  critical: [
    /^sudo\s/,
    /^su\s/,
    /^rm\s+-rf/,
    /^rm\s+-fr/,
    /^rm\s+.*-rf/,
    /^rm\s+.*-fr/,
    /^rm\s+-r\s+\//,
    /^chmod\s+777/,
    /^chmod\s+-R/,
    /^chown\s+-R/,
    /^dd\s/,
    /^mkfs/,
    /^fdisk/,
    /^parted/,
    /^format/,
    />\s*\/dev\/(?!null(?:\s|$|[;&|]))/,
    /^git\s+push.*--force/,
    /^git\s+push.*-f/,
    /^git\s+reset\s+--hard/,
    /^git\s+filter-(?:branch|repo)(\s|$)/,
    /^npm\s+exec/,
    /^eval\s/,
    /\|\s*sh(\s|$)/,
    /\|\s*bash(\s|$)/,
    /curl.*\|\s*(sh|bash)/,
    /wget.*\|\s*(sh|bash)/,
  ],
};

/**
 * Paths that elevate risk to critical
 */
const CRITICAL_PATHS = [
  '/etc',
  '/usr',
  '/var',
  '/sys',
  '/proc',
  '/boot',
  '/root',
  '/bin',
  '/sbin',
  '/lib',
  '/opt',
  '~/.ssh',
  '~/.gnupg',
  '~/.config',
];

const RISK_RANK: Record<RiskLevel, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

function normalizeShellSegment(segment: string): string {
  let cmd = segment.trim();
  while (cmd.startsWith('(') || cmd.startsWith('{')) {
    cmd = cmd.slice(1).trim();
  }
  while (cmd.endsWith(')') || cmd.endsWith('}')) {
    cmd = cmd.slice(0, -1).trim();
  }
  // Strip leading env-var assignments: FOO=bar BAZ="qux" command ...
  cmd = cmd.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, '');
  return cmd.trim();
}

/**
 * Quote-aware splitter for compound shell commands (&&, ||, ;, |, newline,
 * standalone background &). Preserves fd redirections like 2>&1 and &>.
 */
function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      current += ch;
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        current += command[++i]!;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      current += ch + command[++i]!;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    const next = command[i + 1];
    const prev = i > 0 ? command[i - 1] : '';
    if (ch === ';' || ch === '\n') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (current.trim()) segments.push(current.trim());
      current = '';
      i++;
      continue;
    }
    if (ch === '|') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    if (ch === '&' && prev !== '>' && prev !== '<' && next !== '>') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function checkCriticalShellPatterns(trimmed: string): RiskAssessment | null {
  for (const pattern of SHELL_PATTERNS.critical) {
    if (pattern.test(trimmed)) {
      return {
        level: 'critical',
        reason: 'Potentially destructive or system-altering command',
        requiresConfirmation: true,
      };
    }
  }

  for (const criticalPath of CRITICAL_PATHS) {
    const expandedPath = criticalPath.replace('~', process.env.HOME || '');
    if (trimmed.includes(expandedPath) || trimmed.includes(criticalPath)) {
      if (/\b(rm|mv|cp|chmod|chown|write|echo.*>)\b/.test(trimmed)) {
        return {
          level: 'critical',
          reason: `Operation targets sensitive path: ${criticalPath}`,
          requiresConfirmation: true,
        };
      }
    }
  }

  return null;
}

function assessSingleShellSegment(segment: string): RiskAssessment {
  const trimmed = normalizeShellSegment(segment);

  const critical = checkCriticalShellPatterns(trimmed);
  if (critical) return critical;

  // Check high risk
  for (const pattern of SHELL_PATTERNS.high) {
    if (pattern.test(trimmed)) {
      return {
        level: 'high',
        reason: 'Command modifies or deletes files/resources',
        requiresConfirmation: true,
      };
    }
  }

  // Check medium risk
  for (const pattern of SHELL_PATTERNS.medium) {
    if (pattern.test(trimmed)) {
      return {
        level: 'medium',
        reason: 'Command creates or modifies files',
        requiresConfirmation: false,
      };
    }
  }

  // Check low risk
  for (const pattern of SHELL_PATTERNS.low) {
    if (pattern.test(trimmed)) {
      return {
        level: 'low',
        reason: 'Read-only or informational command',
        requiresConfirmation: false,
      };
    }
  }

  // Default to high-with-confirmation for unknown commands (allowlist-by-default).
  // Anything not explicitly enumerated above could be destructive, so prompt
  // unless god mode is on.
  return {
    level: 'high',
    reason: 'Unknown command - requires confirmation',
    requiresConfirmation: true,
  };
}

/**
 * Assess risk level for a shell command (evaluates cross-separator critical
 * patterns on the full command and takes the maximum risk across compound
 * sub-commands).
 */
export function assessShellRisk(command: string): RiskAssessment {
  const trimmed = command.trim();

  // Check full-command critical patterns first (catches cross-pipe patterns like curl ... | bash)
  const fullCritical = checkCriticalShellPatterns(trimmed);
  if (fullCritical) return fullCritical;

  const segments = splitShellSegments(trimmed)
    .map(normalizeShellSegment)
    .filter(Boolean);
  if (segments.length <= 1) {
    return assessSingleShellSegment(segments[0] ?? trimmed);
  }

  let highest = assessSingleShellSegment(segments[0]!);
  for (let i = 1; i < segments.length; i++) {
    const candidate = assessSingleShellSegment(segments[i]!);
    if (
      RISK_RANK[candidate.level] > RISK_RANK[highest.level] ||
      (RISK_RANK[candidate.level] === RISK_RANK[highest.level] &&
        candidate.requiresConfirmation &&
        !highest.requiresConfirmation)
    ) {
      highest = candidate;
    }
  }
  return highest;
}

/**
 * Base risk levels for each tool type
 */
const TOOL_BASE_RISK: Record<string, RiskLevel> = {
  think: 'none',
  read_file: 'none',
  brain_search: 'none',
  brain_entity: 'none',
  list_files: 'none',
  glob: 'none',
  grep: 'none',
  mermaid: 'none',
  ask_question: 'none',
  create_plan: 'none',
  web_search: 'medium',
  write_file: 'medium',
  edit_file: 'medium',
  shell: 'low', // Will be overridden by command analysis
};

/**
 * Assess risk level for a tool call
 */
export function assessToolRisk(toolCall: ToolCall): RiskAssessment {
  const { name, arguments: args } = toolCall;
  
  // Special handling for shell commands
  if (name === 'shell' && typeof args.command === 'string') {
    return assessShellRisk(args.command);
  }
  if (name === 'shell_session') {
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
    if (action === 'read' || action === 'list') {
      return { level: 'low', reason: `Read-only shell session operation: ${action}`, requiresConfirmation: false };
    }
    if (action === 'start' && typeof args.command === 'string' && args.command.trim()) {
      return assessShellRisk(args.command);
    }
    if (action === 'write' && typeof args.input === 'string' && args.input.trim()) {
      return assessShellRisk(args.input);
    }
    return { level: 'medium', reason: `Persistent shell session operation: ${action || 'unknown'}`, requiresConfirmation: true };
  }
  
  // Special handling for git tool - inspect operation and args
  if (name === 'git') {
    const operation = typeof args.operation === 'string' ? args.operation.trim().toLowerCase() : '';
    const extraArgs = typeof args.args === 'string' ? args.args : '';
    if (operation === 'status' || operation === 'diff' || operation === 'log' || operation === 'branch') {
      return {
        level: 'low',
        reason: `Read-only git operation: ${operation}`,
        requiresConfirmation: false,
      };
    }
    if (operation === 'filter-branch' || operation === 'filter-repo') {
      return {
        level: 'critical',
        reason: `Git history rewrite operation: ${operation}`,
        requiresConfirmation: true,
      };
    }
    if (operation === 'push') {
      if (/(?:^|\s)(--force|-f)(?:\s|$)/.test(extraArgs)) {
        return {
          level: 'critical',
          reason: 'Force push to git remote',
          requiresConfirmation: true,
        };
      }
      return {
        level: 'high',
        reason: 'Git push to remote',
        requiresConfirmation: true,
      };
    }
    if (operation === 'add' || operation === 'commit' || operation === 'stash' || operation === 'pull') {
      return {
        level: 'medium',
        reason: `Git workspace operation: ${operation}`,
        requiresConfirmation: false,
      };
    }
    return {
      level: 'medium',
      reason: operation ? `Git operation: ${operation}` : 'Git operation',
      requiresConfirmation: false,
    };
  }

  // Special handling for configure tool - inspect action
  if (name === 'configure') {
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
    if (action === 'get' || action === 'list' || action === 'discover') {
      return {
        level: 'none',
        reason: `Read-only configuration lookup: ${action}`,
        requiresConfirmation: false,
      };
    }
    if (action === 'set' || action === 'panel') {
      return {
        level: 'medium',
        reason: `Configuration update: ${action}`,
        requiresConfirmation: false,
      };
    }
    return {
      level: 'medium',
      reason: action ? `Configuration operation: ${action}` : 'Configuration operation',
      requiresConfirmation: false,
    };
  }

  // Special handling for write_file and edit_file - check the path
  if ((name === 'write_file' || name === 'edit_file') && typeof args.path === 'string') {
    const filePath = args.path;
    const verb = name === 'edit_file' ? 'Editing' : 'Writing to';
    
    // Check for critical paths
    for (const criticalPath of CRITICAL_PATHS) {
      const expandedPath = criticalPath.replace('~', process.env.HOME || '');
      if (filePath.startsWith(expandedPath) || filePath.startsWith(criticalPath)) {
        return {
          level: 'critical',
          reason: `${verb} sensitive path: ${criticalPath}`,
          requiresConfirmation: true,
        };
      }
    }
    
    // Check for sensitive file types
    if (/\.(env|pem|key|crt|ssh|gpg)$/i.test(filePath)) {
      return {
        level: 'high',
        reason: `${verb} sensitive file type`,
        requiresConfirmation: true,
      };
    }
    
    return {
      level: 'medium',
      reason: name === 'edit_file' ? 'File edit operation' : 'File write operation',
      requiresConfirmation: false,
    };
  }
  
  // Default risk based on tool type
  const baseRisk = TOOL_BASE_RISK[name] || 'medium';
  
  return {
    level: baseRisk,
    reason: getRiskReason(name, baseRisk),
    requiresConfirmation: baseRisk === 'high' || baseRisk === 'critical',
  };
}

/**
 * Get a human-readable reason for the risk level
 */
function getRiskReason(toolName: string, level: RiskLevel): string {
  switch (toolName) {
    case 'think':
      return 'Pure reasoning, no side effects';
    case 'brain_search':
    case 'brain_entity':
      return 'Read-only project knowledge within reviewed source scope';
    case 'read_file':
      return 'Read-only file access';
    case 'list_files':
      return 'Read-only directory listing';
    case 'glob':
      return 'Read-only file pattern search';
    case 'grep':
      return 'Read-only content search';
    case 'mermaid':
      return 'Diagram rendering, no side effects';
    case 'ask_question':
      return 'User clarification prompt, no side effects';
    case 'create_plan':
      return 'Structured planning, no side effects';
    case 'web_search':
      return 'Read-only web search';
    case 'write_file':
      return 'File write operation';
    case 'edit_file':
      return 'File edit operation';
    case 'shell':
      return 'Shell command execution';
    case 'shell_session':
      return 'Persistent shell session execution';
    default:
      return `Tool operation: ${toolName}`;
  }
}

/**
 * Format risk level as a visual bar
 */
export function formatRiskBar(level: RiskLevel): string {
  const bars: Record<RiskLevel, string> = {
    none: '░░░░░',
    low: '█░░░░',
    medium: '███░░',
    high: '████░',
    critical: '█████',
  };
  return bars[level];
}

/**
 * Check if an operation requires confirmation regardless of mode
 */
export function requiresConfirmation(risk: RiskAssessment, godMode: boolean): boolean {
  // Critical operations ALWAYS require confirmation
  if (risk.level === 'critical') {
    return true;
  }
  
  // In god mode, skip confirmation for non-critical
  if (godMode) {
    return false;
  }
  
  // Otherwise, defer to the risk assessment
  return risk.requiresConfirmation;
}

/**
 * Complexity triggers for hybrid mode planning
 */
const COMPLEXITY_KEYWORDS = [
  'refactor',
  'rewrite',
  'migrate',
  'upgrade',
  'convert',
  'restructure',
  'reorganize',
  'overhaul',
  'replace all',
  'delete all',
  'remove all',
  'update all',
  'change all',
  'fix all',
  'across all',
  'entire codebase',
  'whole project',
  'every file',
  'drop table',
  'drop database',
];

const AMBIGUOUS_KEYWORDS = [
  'clean this',
  'make better',
];

/**
 * Detect if a user prompt suggests a complex operation
 * that should trigger planning in hybrid mode
 */
export function detectComplexity(prompt: string): {
  isComplex: boolean;
  reason?: string;
} {
  const lower = prompt.toLowerCase();
  
  // Check for complexity keywords
  for (const keyword of COMPLEXITY_KEYWORDS) {
    if (lower.includes(keyword)) {
      return {
        isComplex: true,
        reason: `Detected complex operation: "${keyword}"`,
      };
    }
  }
  
  // Check for ambiguous requests
  for (const keyword of AMBIGUOUS_KEYWORDS) {
    if (lower.includes(keyword)) {
      return {
        isComplex: true,
        reason: `Ambiguous request may need clarification: "${keyword}"`,
      };
    }
  }
  
  return { isComplex: false };
}
