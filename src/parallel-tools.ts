/**
 * Calliope CLI - Parallel Tool Execution
 *
 * Execute independent tools concurrently for better performance.
 */

import type { ToolCall } from './types.js';

// ============================================================================
// Types
// ============================================================================

export interface ToolDependency {
  name: string;
  dependsOn: string[];  // Tool names this tool depends on
  outputs: string[];    // What this tool produces
}

/** Value an executor callback returns: the tool output plus its tool-level error flag */
export interface ExecutorResult {
  result: string;
  isError?: boolean;
}

export interface ToolResult {
  toolCall: ToolCall;
  result: string;
  duration: number;
  /** Tool-level failure (executor returned isError) distinct from a thrown exception */
  isError?: boolean;
  /** Thrown exception / timeout while running the executor */
  error?: string;
}

export interface ParallelExecutionPlan {
  stages: ToolCall[][];  // Each stage can run in parallel
  dependencies: Map<string, string[]>;
}

// ============================================================================
// Tool Dependencies
// ============================================================================

// Known tool dependencies
const READ_ONLY_TOOLS = new Set([
  'read_file', 'list_files', 'glob', 'grep', 'think', 'web_search',
  'brain_search', 'brain_entity', 'check_agent',
]);

const MUTATING_FILE_TOOLS = new Set(['write_file', 'edit_file']);

const TOOL_DEPENDENCIES: Record<string, ToolDependency> = {
  read_file: { name: 'read_file', dependsOn: [], outputs: ['file_read'] },
  write_file: { name: 'write_file', dependsOn: [], outputs: ['file_modified'] },
  edit_file: { name: 'edit_file', dependsOn: [], outputs: ['file_modified'] },
  list_files: { name: 'list_files', dependsOn: [], outputs: ['file_list'] },
  glob: { name: 'glob', dependsOn: [], outputs: ['file_list'] },
  grep: { name: 'grep', dependsOn: [], outputs: ['search_results'] },
  shell: { name: 'shell', dependsOn: ['file_modified'], outputs: ['shell_output', 'file_modified'] },
  shell_session: { name: 'shell_session', dependsOn: ['file_modified'], outputs: ['shell_output', 'file_modified'] },
  think: { name: 'think', dependsOn: [], outputs: ['thought'] },
  execute_code: { name: 'execute_code', dependsOn: ['file_modified'], outputs: ['code_output'] },
  web_search: { name: 'web_search', dependsOn: [], outputs: ['search_results'] },
  git: { name: 'git', dependsOn: ['file_modified'], outputs: ['git_output', 'file_modified'] },
  brain_search: { name: 'brain_search', dependsOn: [], outputs: ['search_results'] },
  brain_entity: { name: 'brain_entity', dependsOn: [], outputs: ['search_results'] },
  mermaid: { name: 'mermaid', dependsOn: [], outputs: ['diagram'] },
  configure: { name: 'configure', dependsOn: [], outputs: ['config_modified'] },
  ask_question: { name: 'ask_question', dependsOn: [], outputs: ['user_input'] },
  create_plan: { name: 'create_plan', dependsOn: [], outputs: ['plan'] },
  spawn_agent: { name: 'spawn_agent', dependsOn: [], outputs: ['agent_id'] },
  check_agent: { name: 'check_agent', dependsOn: ['agent_id'], outputs: ['agent_status'] },
  cancel_agent: { name: 'cancel_agent', dependsOn: ['agent_id'], outputs: ['agent_status'] },
};

// ============================================================================
// Dependency Analysis
// ============================================================================

/**
 * Analyze tool calls for dependencies
 */
export function analyzeDependencies(toolCalls: ToolCall[]): ParallelExecutionPlan {
  const dependencies = new Map<string, string[]>();
  const stages: ToolCall[][] = [];

  // Build dependency graph
  for (let i = 0; i < toolCalls.length; i++) {
    const call = toolCalls[i]!;
    const deps: string[] = [];

    // Check if this tool depends on outputs from previous tools
    for (let j = 0; j < i; j++) {
      const prevCall = toolCalls[j]!;

      if (hasDependency(call, prevCall)) {
        deps.push(prevCall.id);
      }
    }

    dependencies.set(call.id, deps);
  }

  // Group into stages based on dependencies
  const executed = new Set<string>();
  const remaining = new Set(toolCalls.map(c => c.id));

  while (remaining.size > 0) {
    const stage: ToolCall[] = [];

    for (const call of toolCalls) {
      if (!remaining.has(call.id)) continue;

      const deps = dependencies.get(call.id) || [];
      const allDepsExecuted = deps.every(d => executed.has(d));

      if (allDepsExecuted) {
        stage.push(call);
      }
    }

    if (stage.length === 0) {
      // Circular dependency or stuck - add remaining sequentially
      for (const call of toolCalls) {
        if (remaining.has(call.id)) {
          stages.push([call]);
          remaining.delete(call.id);
          executed.add(call.id);
        }
      }
      break;
    }

    stages.push(stage);
    for (const call of stage) {
      remaining.delete(call.id);
      executed.add(call.id);
    }
  }

  return { stages, dependencies };
}

function normalizeToolPath(args: Record<string, unknown>): string | undefined {
  const raw = typeof args.path === 'string' ? args.path : typeof args.file_path === 'string' ? args.file_path : undefined;
  if (!raw) return undefined;
  return raw.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '');
}

/**
 * Check if one tool call depends on another
 */
function hasDependency(current: ToolCall, previous: ToolCall): boolean {
  const currentDef = TOOL_DEPENDENCIES[current.name];
  const prevDef = TOOL_DEPENDENCIES[previous.name];

  if (!currentDef || !prevDef) {
    // Unknown tools - assume sequential dependency
    return true;
  }

  // Two pure read-only tools never conflict with each other
  if (READ_ONLY_TOOLS.has(current.name) && READ_ONLY_TOOLS.has(previous.name)) {
    return false;
  }

  // Check output/input matching
  for (const output of prevDef.outputs) {
    if (currentDef.dependsOn.includes(output)) {
      return true;
    }
  }

  // Shell/git/configure mutations act as barriers for subsequent reads/writes
  if ((previous.name === 'shell' || previous.name === 'git' || previous.name === 'configure') &&
      (MUTATING_FILE_TOOLS.has(current.name) || READ_ONLY_TOOLS.has(current.name))) {
    return true;
  }

  // Check normalized file path dependencies (read-after-write, write-after-read, write-after-write on same path)
  const currentPath = normalizeToolPath(current.arguments as Record<string, unknown>);
  const prevPath = normalizeToolPath(previous.arguments as Record<string, unknown>);
  if (currentPath && prevPath && currentPath === prevPath) {
    return true;
  }

  // Directory listing/search after a file mutation depends on the mutation
  if ((current.name === 'list_files' || current.name === 'glob' || current.name === 'grep') &&
      MUTATING_FILE_TOOLS.has(previous.name)) {
    return true;
  }

  return false;
}

// ============================================================================
// Parallel Execution
// ============================================================================

/** Default timeout for parallel stage execution (5 minutes) */
const DEFAULT_STAGE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Create a timeout promise that rejects after specified ms
 */
function createTimeout<T>(ms: number, message: string): Promise<T> {
  return new Promise((_, reject) => {
    setTimeout(() => reject(new Error(message)), ms);
  });
}

/**
 * Execute tools in parallel stages with timeout protection
 */
export async function executeParallel(
  toolCalls: ToolCall[],
  executor: (call: ToolCall) => Promise<string | ExecutorResult>,
  onProgress?: (completed: number, total: number, current: ToolCall) => void,
  stageTimeoutMs: number = DEFAULT_STAGE_TIMEOUT_MS
): Promise<ToolResult[]> {
  const plan = analyzeDependencies(toolCalls);
  const results: ToolResult[] = [];
  const total = toolCalls.length;

  for (const stage of plan.stages) {
    // Execute all tools in this stage concurrently
    const stagePromises = stage.map(async (call) => {
      const startTime = Date.now();

      try {
        // Derive progress from completed work, not a shared mutable counter,
        // to avoid an interleaving race across concurrent stage callbacks.
        onProgress?.(results.length, total, call);
        const raw = await executor(call);
        const { result, isError } = typeof raw === 'string' ? { result: raw, isError: undefined } : raw;

        return {
          toolCall: call,
          result,
          duration: Date.now() - startTime,
          isError,
        };
      } catch (error) {
        return {
          toolCall: call,
          result: '',
          duration: Date.now() - startTime,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    });

    // Execute with timeout protection
    try {
      const stageResults = await Promise.race([
        Promise.all(stagePromises),
        createTimeout<ToolResult[]>(stageTimeoutMs, `Stage execution timed out after ${stageTimeoutMs}ms`),
      ]);
      results.push(...stageResults);
    } catch (error) {
      // On timeout, mark remaining tools as timed out
      for (const call of stage) {
        if (!results.some(r => r.toolCall.id === call.id)) {
          results.push({
            toolCall: call,
            result: '',
            duration: stageTimeoutMs,
            error: `Execution timed out after ${stageTimeoutMs}ms`,
          });
        }
      }
    }
  }

  return results;
}

/**
 * Execute with concurrency limit
 */
export async function executeWithLimit(
  toolCalls: ToolCall[],
  executor: (call: ToolCall) => Promise<string>,
  concurrencyLimit: number = 5,
  onProgress?: (completed: number, total: number) => void
): Promise<ToolResult[]> {
  const results: ToolResult[] = [];
  let completed = 0;
  const total = toolCalls.length;

  // Simple concurrent execution with limit
  const executing: Promise<void>[] = [];
  const queue = [...toolCalls];

  const runNext = async (): Promise<void> => {
    if (queue.length === 0) return;

    const call = queue.shift()!;
    const startTime = Date.now();

    try {
      const result = await executor(call);
      results.push({
        toolCall: call,
        result,
        duration: Date.now() - startTime,
      });
    } catch (error) {
      results.push({
        toolCall: call,
        result: '',
        duration: Date.now() - startTime,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    completed++;
    onProgress?.(completed, total);

    // Start next if queue not empty
    if (queue.length > 0) {
      await runNext();
    }
  };

  // Start initial batch
  for (let i = 0; i < Math.min(concurrencyLimit, queue.length); i++) {
    executing.push(runNext());
  }

  await Promise.all(executing);

  // Sort results to match original order
  results.sort((a, b) => {
    const aIdx = toolCalls.findIndex(c => c.id === a.toolCall.id);
    const bIdx = toolCalls.findIndex(c => c.id === b.toolCall.id);
    return aIdx - bIdx;
  });

  return results;
}

// ============================================================================
// Utilities
// ============================================================================

/**
 * Check if tool calls can be parallelized
 */
export function canParallelize(toolCalls: ToolCall[]): boolean {
  if (toolCalls.length <= 1) return false;

  const plan = analyzeDependencies(toolCalls);

  // If any stage has more than one tool, we can parallelize
  return plan.stages.some(stage => stage.length > 1);
}

/**
 * Get parallelization stats
 */
export function getParallelizationStats(toolCalls: ToolCall[]): {
  totalTools: number;
  stages: number;
  maxParallel: number;
  speedupFactor: number;
} {
  const plan = analyzeDependencies(toolCalls);
  const maxParallel = Math.max(...plan.stages.map(s => s.length));

  return {
    totalTools: toolCalls.length,
    stages: plan.stages.length,
    maxParallel,
    speedupFactor: toolCalls.length / plan.stages.length,
  };
}

/**
 * Format execution plan for display
 */
export function formatPlan(plan: ParallelExecutionPlan): string {
  const lines: string[] = ['Execution Plan:', ''];

  plan.stages.forEach((stage, i) => {
    const parallel = stage.length > 1 ? ' (parallel)' : '';
    lines.push(`Stage ${i + 1}${parallel}:`);

    for (const call of stage) {
      const args = call.arguments as Record<string, unknown>;
      const preview = Object.entries(args)
        .slice(0, 2)
        .map(([k, v]) => `${k}=${String(v).slice(0, 20)}`)
        .join(', ');
      lines.push(`  - ${call.name}(${preview})`);
    }
  });

  return lines.join('\n');
}
