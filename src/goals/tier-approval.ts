import type { ProjectPlan } from '../orchestration/types.js';

export type AutoApproveTier = 'routine' | 'standard';
export const AUTO_APPROVE_TIERS: readonly AutoApproveTier[] = ['routine', 'standard'];

/** Protected path prefixes and filenames that always require human review regardless of tier. */
export const DEFAULT_PROTECTED_PATH_PREFIXES: readonly string[] = [
  '.github',
  '.git',
  'deploy',
  'infra',
  'terraform',
  'migrations',
];

export const DEFAULT_PROTECTED_FILENAMES: readonly string[] = [
  'FACTORY_PROGRAM.md',
  'factory.toml',
  'prices.toml',
  'Dockerfile',
  '.env',
  '.env.local',
  '.env.production',
];

export interface TierAutoApprovalDecision {
  eligible: boolean;
  tier: AutoApproveTier;
  reason: string;
}

function normalizePath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function touchesProtectedPath(rawPath: string, extraProtected: readonly string[]): string | undefined {
  const normalized = normalizePath(rawPath);
  if (normalized === '.' || normalized === '') return '.';
  const segments = normalized.split('/');
  const base = segments.at(-1) ?? normalized;

  for (const prefix of DEFAULT_PROTECTED_PATH_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(prefix + '/') || segments.includes(prefix)) {
      return prefix;
    }
  }
  for (const file of DEFAULT_PROTECTED_FILENAMES) {
    if (base === file || normalized === file) {
      return file;
    }
  }
  if (/secret|credential|auth|billing|payment/i.test(normalized)) {
    return 'sensitive-surface';
  }
  for (const rawRule of extraProtected) {
    const rule = normalizePath(rawRule);
    if (!rule) continue;
    if (normalized === rule || normalized.startsWith(rule + '/') || base === rule) {
      return rule;
    }
  }
  return undefined;
}

/**
 * Deterministically evaluate whether a proposed plan qualifies for policy-gated
 * headless auto-approval at `tier` ('routine' or 'standard'). Never invokes a model.
 * Any plan touching protected paths, whole-repo wildcards ('.'), or uncontained shell
 * authority is held at `review_required` for human review.
 */
export function evaluateTierAutoApproval(
  plan: ProjectPlan,
  tier: AutoApproveTier,
  extraProtected: readonly string[] = [],
): TierAutoApprovalDecision {
  const writePaths = new Set<string>();
  for (const grant of plan.workspace.allowedPaths) {
    if (grant.access === 'write') writePaths.add(grant.path);
  }
  for (const agent of plan.agents) {
    for (const grant of agent.allowedPaths) {
      if (grant.access === 'write') writePaths.add(grant.path);
    }
  }
  for (const task of plan.tasks) {
    for (const output of task.outputs) {
      if (output.path) writePaths.add(output.path);
    }
  }

  for (const writePath of writePaths) {
    const match = touchesProtectedPath(writePath, extraProtected);
    if (match) {
      return {
        eligible: false,
        tier,
        reason: `Write path "${writePath}" matches protected/high-risk rule "${match}"; human approval required.`,
      };
    }
  }

  const usesShell = plan.workspace.allowedTools.includes('shell')
    || plan.agents.some(agent => agent.allowedTools.includes('shell'));
  if (usesShell && !plan.workspace.isolation) {
    return {
      eligible: false,
      tier,
      reason: 'Uncontained shell authority requires isolated supervision or human approval.',
    };
  }

  if (tier === 'routine') {
    if (plan.tasks.length > 4) {
      return {
        eligible: false,
        tier,
        reason: `Routine tier allows at most 4 tasks (proposed ${plan.tasks.length}); use standard tier or human approval.`,
      };
    }
    if (plan.agents.length > 4) {
      return {
        eligible: false,
        tier,
        reason: `Routine tier allows at most 4 agents (proposed ${plan.agents.length}); use standard tier or human approval.`,
      };
    }
    if (plan.limits.maxDepth > 1) {
      return {
        eligible: false,
        tier,
        reason: `Routine tier allows maxDepth <= 1 (proposed ${plan.limits.maxDepth}); use standard tier or human approval.`,
      };
    }
  }

  return {
    eligible: true,
    tier,
    reason: `Plan satisfies ${tier} tier bounds (${plan.agents.length} agents, ${plan.tasks.length} tasks, no protected write paths).`,
  };
}
