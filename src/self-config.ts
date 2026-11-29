/**
 * Self-configuration and multi-model agent panel planning.
 *
 * Lets Calliope discover live models across all configured providers by fuzzy
 * name (e.g. "neon", "astra", "sonnet"), configure routing settings, and build
 * ready-to-review orchestration plans for multi-model agent panels without
 * hardcoding any model IDs.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as config from './config.js';
import { getAvailableModels, type ModelInfo } from './model-detection.js';
import type { LLMProvider } from './types.js';
import type { ProjectPlan, AgentContract, ProjectTask } from './orchestration/types.js';

export interface DiscoveredModelMatch {
  provider: Exclude<LLMProvider, 'auto'>;
  model: ModelInfo;
  score: number;
}

export interface PanelMemberResolution {
  query: string;
  match?: DiscoveredModelMatch;
  alternatives: DiscoveredModelMatch[];
}

export interface PanelBuildResult {
  ok: boolean;
  planPath?: string;
  plan?: ProjectPlan;
  resolved: PanelMemberResolution[];
  configuredProviders: string[];
  message: string;
}

function normalizeTokens(value: string): string[] {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
}

/** Score how well a discovered model matches a user's fuzzy query (higher = better). */
export function scoreModelMatch(provider: string, model: ModelInfo, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;

  // Support explicit "provider:model" or "provider/model" syntax
  const colonIdx = q.indexOf(':');
  if (colonIdx > 0) {
    const reqProvider = q.slice(0, colonIdx).trim();
    const reqModel = q.slice(colonIdx + 1).trim();
    if (provider.toLowerCase() !== reqProvider) return 0;
    return reqModel ? scoreModelMatch(provider, model, reqModel) + 20 : 100;
  }

  const idLower = model.id.toLowerCase();
  const nameLower = (model.name || '').toLowerCase();

  if (idLower === q || nameLower === q) return 100;
  if (idLower.endsWith(`/${q}`) || idLower.endsWith(`-${q}`)) return 90;

  const qTokens = normalizeTokens(q);
  const idTokens = new Set(normalizeTokens(model.id));
  const nameTokens = new Set(normalizeTokens(model.name || ''));
  const providerLower = provider.toLowerCase();

  // All query tokens match exact tokens in id, name, or provider
  if (qTokens.length > 0 && qTokens.every(t => idTokens.has(t) || nameTokens.has(t) || providerLower === t)) {
    return 80 + qTokens.length * 2;
  }

  if (idLower.includes(q) || nameLower.includes(q)) return 65;

  // Partial token overlap
  let matched = 0;
  for (const t of qTokens) {
    if (idLower.includes(t) || nameLower.includes(t) || providerLower.includes(t)) matched++;
  }
  if (matched === qTokens.length && matched > 0) return 55;
  if (matched > 0) return Math.round((matched / qTokens.length) * 35);

  return 0;
}

/**
 * Discover models across all currently configured providers in parallel and
 * optionally filter/rank them against a fuzzy query (e.g. "neon", "astra").
 */
export async function discoverModelsAcrossProviders(
  query?: string,
  signal?: AbortSignal,
): Promise<{ matches: DiscoveredModelMatch[]; configuredProviders: Exclude<LLMProvider, 'auto'>[] }> {
  const configured = config.getConfiguredProviders().filter((p): p is Exclude<LLMProvider, 'auto'> => p !== 'auto');
  const settled = await Promise.allSettled(
    configured.map(async provider => {
      const models = await getAvailableModels(provider, { quiet: true, cache: 'live', signal });
      return { provider, models };
    }),
  );

  const matches: DiscoveredModelMatch[] = [];
  for (const entry of settled) {
    if (entry.status !== 'fulfilled') continue;
    const { provider, models } = entry.value;
    for (const model of models) {
      const score = query ? scoreModelMatch(provider, model, query) : 1;
      if (score > 0) matches.push({ provider, model, score });
    }
  }

  matches.sort((a, b) => b.score - a.score || a.provider.localeCompare(b.provider) || a.model.id.localeCompare(b.model.id));
  return { matches, configuredProviders: configured };
}

function slugify(value: string, fallback: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return slug || fallback;
}

/**
 * Resolve requested model names/aliases against live provider discovery and build
 * a validated, ready-to-prepare orchestration ProjectPlan for a multi-model panel.
 */
export async function buildAgentPanelPlan(options: {
  goal: string;
  models: string[];
  cwd: string;
  mode?: 'review' | 'plan' | 'work';
  signal?: AbortSignal;
}): Promise<PanelBuildResult> {
  const { goal, models, cwd, mode = 'review', signal } = options;
  const cleanedModels = models.map(m => m.trim()).filter(Boolean);
  if (cleanedModels.length === 0) {
    return { ok: false, resolved: [], configuredProviders: [], message: 'At least one model name or alias is required to build an agent panel.' };
  }

  const { matches: allCatalog, configuredProviders } = await discoverModelsAcrossProviders(undefined, signal);
  const resolved: PanelMemberResolution[] = cleanedModels.map(query => {
    const scored = allCatalog
      .map(entry => ({ ...entry, score: scoreModelMatch(entry.provider, entry.model, query) }))
      .filter(entry => entry.score >= 50)
      .sort((a, b) => b.score - a.score || a.provider.localeCompare(b.provider) || a.model.id.localeCompare(b.model.id));
    return {
      query,
      match: scored[0],
      alternatives: scored.slice(1, 4),
    };
  });

  const missing = resolved.filter(r => !r.match);
  if (missing.length > 0) {
    const lines: string[] = [
      `Could not resolve ${missing.length} requested panel model(s) from currently configured providers (${configuredProviders.join(', ') || 'none'}):`,
    ];
    for (const r of resolved) {
      if (r.match) {
        lines.push(`  ✓ "${r.query}" -> ${r.match.provider}:${r.match.model.id}`);
      } else {
        lines.push(`  ✗ "${r.query}" -> no live match found`);
      }
    }
    lines.push(
      '',
      'To make these models available, configure the corresponding provider key (e.g. GOOGLE_API_KEY / GEMINI_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY, or OPENROUTER_API_KEY) via /provider or environment variables, then re-run.',
    );
    return { ok: false, resolved, configuredProviders, message: lines.join('\n') };
  }

  const panelSlug = slugify(goal, 'panel');
  const planId = `panel-${panelSlug}-${Date.now().toString(36)}`;
  const readTools = ['read_file', 'list_files', 'glob', 'grep', 'think'];
  const panelTools = mode === 'work' ? [...readTools, 'edit_file', 'write_file'] : readTools;
  const workspacePaths = [{ path: '.', access: (mode === 'work' ? 'write' : 'read') as 'read' | 'write' }];

  const coordinatorPref = {
    provider: resolved[0]!.match!.provider,
    model: resolved[0]!.match!.model.id,
  };

  const coordinator: AgentContract = {
    id: 'coordinator',
    parentId: null,
    role: 'panel-coordinator',
    objective: `Coordinate the multi-model panel and synthesize a final recommendation for: ${goal}`,
    inputs: [{ id: 'goal', kind: 'text', value: goal }],
    allowedTools: readTools,
    allowedPaths: [{ path: '.', access: 'read' }],
    preference: coordinatorPref,
    tokenBudget: 120000,
    costBudgetUsd: 2.0,
    timeBudgetMs: 600000,
    maxChildDepth: 1,
    maxChildCount: resolved.length,
    acceptanceCriteria: ['Synthesize findings, agreements, and disagreements across all panelists.'],
    escalationPolicy: { onFailure: 'human', maxRetries: 1 },
  };

  const agents: AgentContract[] = [coordinator];
  const tasks: ProjectTask[] = [];
  const panelTaskIds: string[] = [];

  for (let i = 0; i < resolved.length; i++) {
    const member = resolved[i]!;
    const match = member.match!;
    const agentId = `panelist-${i + 1}-${slugify(member.query, `m${i + 1}`)}`.slice(0, 40);
    const taskId = `task-${i + 1}-${slugify(member.query, `m${i + 1}`)}`.slice(0, 40);
    panelTaskIds.push(taskId);

    agents.push({
      id: agentId,
      parentId: 'coordinator',
      role: `panelist:${member.query}`,
      objective: `Independently evaluate and propose concrete recommendations for: ${goal}`,
      inputs: [{ id: 'goal', kind: 'text', value: goal }],
      allowedTools: panelTools,
      allowedPaths: workspacePaths,
      preference: { provider: match.provider, model: match.model.id },
      tokenBudget: 80000,
      costBudgetUsd: 1.5,
      timeBudgetMs: 300000,
      maxChildDepth: 0,
      maxChildCount: 0,
      acceptanceCriteria: [`Deliver an independent analysis from ${match.provider}:${match.model.id}.`],
      escalationPolicy: { onFailure: 'parent', maxRetries: 1 },
    });

    tasks.push({
      id: taskId,
      agentId,
      objective: `Provide an independent ${mode} perspective on: ${goal}`,
      inputs: [{ id: 'goal', kind: 'text', value: goal }],
      outputs: [{ id: `report-${i + 1}`, kind: 'report', description: `Panelist report from ${match.provider}:${match.model.id}` }],
      dependencies: [],
      acceptanceCriteria: ['Include concrete findings, trade-offs, and prioritized recommendations.'],
    });
  }

  tasks.push({
    id: 'task-synthesize',
    agentId: 'coordinator',
    objective: `Synthesize all panelist reports into a single consensus recommendation and highlight disagreements for: ${goal}`,
    inputs: panelTaskIds.map(dep => ({ id: dep, kind: 'artifact' as const, value: dep })),
    outputs: [{ id: 'panel-synthesis', kind: 'decision', description: 'Final synthesized panel recommendation' }],
    dependencies: panelTaskIds,
    acceptanceCriteria: ['Compare all panelist positions and produce a clear action plan.'],
  });

  const plan: ProjectPlan = {
    version: 1,
    id: planId,
    goal,
    workspace: {
      id: path.basename(cwd) || 'workspace',
      root: '.',
      allowedTools: panelTools,
      allowedPaths: workspacePaths,
    },
    limits: {
      maxAgents: agents.length,
      maxTasks: tasks.length,
      maxDepth: 2,
      maxConcurrent: Math.min(resolved.length, 4),
      tokenBudget: 120000 + resolved.length * 80000,
      costBudgetUsd: Number((2.0 + resolved.length * 1.5).toFixed(2)),
      timeBudgetMs: 900000,
    },
    agents,
    tasks,
  };

  const panelsDir = path.join(cwd, '.calliope', 'panels');
  fs.mkdirSync(panelsDir, { recursive: true });
  const relPlanPath = path.join('.calliope', 'panels', `${planId}.json`);
  const absPlanPath = path.join(cwd, relPlanPath);
  fs.writeFileSync(absPlanPath, JSON.stringify(plan, null, 2) + '\n', 'utf-8');

  const rosterLines = resolved.map((r, idx) =>
    `  ${idx + 1}. "${r.query}" -> ${r.match!.provider}:${r.match!.model.id} (${r.match!.model.name || r.match!.model.id})`
  );
  const message = [
    `Configured ${resolved.length}-model agent panel (${mode} mode):`,
    ...rosterLines,
    '',
    `Saved orchestration plan: ${relPlanPath}`,
    'Next steps to review and run:',
    `  1. /run prepare ${relPlanPath}`,
    '  2. /run approve <run-id>',
    '  3. /run execute <run-id>',
  ].join('\n');

  return { ok: true, planPath: relPlanPath, plan, resolved, configuredProviders, message };
}

/**
 * Update a nested `routing.*` setting safely via conversation.
 */
export function setRoutingConfigKey(subkey: string, rawValue: string): string {
  const existing = config.get('routing');
  const current: NonNullable<config.CalliopeConfig['routing']> = {
    enabled: existing?.enabled ?? false,
    costSensitivity: existing?.costSensitivity ?? 0.3,
    ...existing,
  };
  if (subkey === 'enabled') {
    if (rawValue !== 'true' && rawValue !== 'false') {
      throw new Error('routing.enabled must be "true" or "false"');
    }
    current.enabled = rawValue === 'true';
  } else if (subkey === 'costSensitivity') {
    const num = Number(rawValue);
    if (!Number.isFinite(num) || num < 0 || num > 1) {
      throw new Error('routing.costSensitivity must be a number between 0 and 1');
    }
    current.costSensitivity = num;
  } else if (subkey === 'preferredProviders' || subkey === 'providerPool') {
    const valid = new Set<string>(config.getProviderNames());
    const list = rawValue.split(',').map(s => s.trim()).filter(Boolean);
    const invalid = list.filter(p => !valid.has(p));
    if (invalid.length > 0) {
      throw new Error(`Unknown provider(s) for routing.${subkey}: ${invalid.join(', ')}`);
    }
    current[subkey] = list as Exclude<LLMProvider, 'auto'>[];
  } else {
    throw new Error(`Unsupported routing setting: routing.${subkey}`);
  }
  config.set('routing', current);
  return `Set routing.${subkey} = ${JSON.stringify(current[subkey as keyof typeof current])}`;
}
