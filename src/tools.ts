/**
 * Calliope CLI - Tools
 *
 * Tool definitions and execution for the agent.
 */

import { permissionReason } from './runtime/types.js';
import { cancellable, isCancellation, throwIfCancelled } from './cancellation.js';
import { bindProcessCancellation, detachedProcess } from './process-cancellation.js';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { StringDecoder } from 'string_decoder';
import type { PolicyEventPayload } from './runlog.js';
import type { Tool, ToolCall, ToolResult } from './types.js';
import * as sandbox from './sandbox/index.js';
import { scopeManager, validatePath as scopeValidatePath, isInScope, getScopeSummary } from './scope.js';
import { getPluginTools, isPluginTool, executePluginTool } from './plugins.js';
import { getHeadlessMcpTools, isHeadlessMcpTool, executeHeadlessMcpTool } from './ide-mcp-bridge.js';
import config from './config.js';
import { generateDiff as generateFileDiff } from './diff.js';
import { fleetActive, fleetMirrorToolCall } from './fleet.js';
import { computeAnchorHash, anchorHashFooter } from './local-model.js';
import { executeShellSession, type ShellSessionArgs } from './tools/shell-session.js';
import { ALLOWED_ASSISTANT_SLASH_COMMANDS, runAssistantSlashCommand } from './cli-command-bridge.js';

/**
 * Available tools for the agent
 */
export const TOOLS: Tool[] = [
  {
    name: 'shell',
    description: 'Run a shell command (builds, tests, git, programs). Prefer read_file/edit_file/write_file/list_files/grep for file work. Use timeout_ms (up to 600000) for slow commands and redirect stdio (</dev/null >/dev/null 2>&1 &) for background jobs.',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'The shell command to execute',
        },
        timeout_ms: {
          type: 'number',
          description: 'Timeout in ms (default 120000, max 600000).',
        },
      },
      required: ['command'],
    },
  },
  {
    name: 'shell_session',
    description: 'Manage persistent stateful shell or background process sessions (interactive REPLs, gdb, background servers, or non-blocking long builds). Actions: start, write, read, kill, list.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'write', 'read', 'kill', 'list'],
          description: 'Session action to perform.',
        },
        session_id: {
          type: 'string',
          description: 'Session ID returned by action="start" (required for write, read, kill).',
        },
        command: {
          type: 'string',
          description: 'Optional command to launch for action="start" (defaults to an interactive shell).',
        },
        input: {
          type: 'string',
          description: 'Text to send to stdin for action="write".',
        },
        append_newline: {
          type: 'boolean',
          description: 'Append newline on action="write" (default true).',
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory for action="start" (within workspace scope).',
        },
        wait_ms: {
          type: 'number',
          description: 'Milliseconds to wait for output to settle (default 500, max 30000).',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'read_file',
    description: 'Read a text file (start_line/end_line) or image (png/jpg/gif/webp). Prefer this over shell cat/sed.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Path to file',
        },
        start_line: {
          type: 'number',
          description: 'Start line (1-based)',
        },
        end_line: {
          type: 'number',
          description: 'End line (inclusive)',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: 'Write content to a file (creates or overwrites)',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'The path to the file to write',
        },
        content: {
          type: 'string',
          description: 'The content to write to the file',
        },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'list_files',
    description: 'List files in a directory',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'The directory path to list (default: current directory)',
        },
        recursive: {
          type: 'boolean',
          description: 'Whether to list recursively (default: false)',
        },
      },
    },
  },
  {
    name: 'think',
    // Wording matters: asking the model to "write out your reasoning" trips the
    // reasoning_extraction refusal classifier on Claude Fable 5.1, so this is
    // framed as a side-effect-free planning scratchpad.
    description: 'Scratchpad for planning a multi-step task. Use it to jot down a plan or intermediate notes before acting; it has no side effects.',
    parameters: {
      type: 'object',
      properties: {
        thought: {
          type: 'string',
          description: 'Plan or working notes',
        },
      },
      required: ['thought'],
    },
  },
  {
    name: 'ask_question',
    description: 'Ask the user a clarifying question. Use in plan mode to gather requirements before finalizing a plan. Can present multiple choice options or ask freeform questions.',
    parameters: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: 'The question to ask the user',
        },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of choices. If provided, displayed as numbered options. Omit for freeform questions.',
        },
        context: {
          type: 'string',
          description: 'Optional context explaining why this question matters for the plan',
        },
      },
      required: ['question'],
    },
  },
  {
    name: 'create_plan',
    description: 'Create a structured execution plan. Use this in plan mode or when the user explicitly asks for a plan before execution.',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Brief title for the plan',
        },
        steps: {
          type: 'array',
          items: { type: 'string' },
          description: 'Ordered list of steps to execute',
        },
        reasoning: {
          type: 'string',
          description: 'Brief explanation of the approach',
        },
      },
      required: ['title', 'steps'],
    },
  },
  {
    name: 'execute_code',
    description: 'Execute code in a sandboxed environment. Supports Python, Node.js, and shell scripts.',
    parameters: {
      type: 'object',
      properties: {
        language: {
          type: 'string',
          description: 'The programming language: python, node, bash',
          enum: ['python', 'node', 'bash'],
        },
        code: {
          type: 'string',
          description: 'The code to execute',
        },
      },
      required: ['language', 'code'],
    },
  },
  {
    name: 'web_search',
    description: 'Search the web for information. Returns a summary of top results.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'The search query',
        },
        num_results: {
          type: 'number',
          description: 'Number of results to return (default: 5, max: 10)',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'git',
    description: 'Execute git commands safely. Supports common git operations.',
    parameters: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          description: 'Git operation: status, diff, log, branch, add, commit, push, pull, stash',
          enum: ['status', 'diff', 'log', 'branch', 'add', 'commit', 'push', 'pull', 'stash'],
        },
        args: {
          type: 'string',
          description: 'Additional arguments for the git command',
        },
      },
      required: ['operation'],
    },
  },
  {
    name: 'edit_file',
    description: 'Edit a file by replacing an exact string. Prefer over write_file; pass edits[] for atomic multi-hunk edits.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'The path to the file to edit',
        },
        old_string: {
          type: 'string',
          description: 'The exact string to find and replace',
        },
        new_string: {
          type: 'string',
          description: 'The string to replace old_string with',
        },
        replace_all: {
          type: 'boolean',
          description: 'If true, replace all occurrences. If false (default), fails when multiple matches exist.',
        },
        edits: {
          type: 'array',
          description: 'Atomic list of { old_string, new_string, replace_all? } edits',
          items: {
            type: 'object',
            properties: {
              old_string: { type: 'string' },
              new_string: { type: 'string' },
              replace_all: { type: 'boolean' },
            },
            required: ['old_string', 'new_string'],
          },
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'glob',
    description: 'Find files matching a glob pattern (e.g. **/*.ts, src/**/*.json). Returns paths relative to cwd, sorted.',
    parameters: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'Glob pattern to match files against (e.g. **/*.ts, src/**/*.json)',
        },
        cwd: {
          type: 'string',
          description: 'Directory to search in (default: current working directory)',
        },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'grep',
    description: 'Search file contents for a pattern. Returns matching lines with file path and line number.',
    parameters: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'The regex or literal string pattern to search for',
        },
        path: {
          type: 'string',
          description: 'Directory or file to search in (default: ".")',
        },
        glob: {
          type: 'string',
          description: 'Filter files by glob pattern (e.g. "*.ts")',
        },
        case_insensitive: {
          type: 'boolean',
          description: 'If true, perform case-insensitive matching',
        },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'configure',
    description: 'Read, set, or list Calliope configuration options. Also supports action "discover" to search live models across configured providers by fuzzy name and action "panel" to build a multi-model agent panel orchestration plan.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: 'Action: "get", "set" (including routing.*), "list", "discover", or "panel"',
          enum: ['get', 'set', 'list', 'discover', 'panel'],
        },
        key: {
          type: 'string',
          description: 'Config key name for get/set actions (supports defaultProvider, defaultModel, routing.enabled, routing.preferredProviders)',
        },
        value: {
          type: 'string',
          description: 'New value to set (for set action). Use "true"/"false" for booleans, numbers as strings, comma-separated lists for arrays.',
        },
        category: {
          type: 'string',
          description: 'Category to list options for (for list action): providers, layouts, all',
          enum: ['providers', 'layouts', 'all'],
        },
        query: {
          type: 'string',
          description: 'Fuzzy model or provider search query for discover action',
        },
        models: {
          type: 'array',
          description: 'Requested model names or aliases for panel action',
          items: { type: 'string' },
        },
        goal: {
          type: 'string',
          description: 'Objective or topic for the multi-model agent panel (for panel action)',
        },
        mode: {
          type: 'string',
          description: 'Panel execution mode (for panel action): review, plan, or work',
          enum: ['review', 'plan', 'work'],
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'run_cli_command',
    description: `Execute an allowlisted Calliope CLI slash command on the user's behalf when they ask in natural language (e.g. turning the last response into a goal, switching provider/model/mode, filing a bug report, checking cost/status, managing MCP/skills). Allowed commands: ${ALLOWED_ASSISTANT_SLASH_COMMANDS.join(', ')}. Respects active confirmation/permission settings.`,
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Full slash command to execute, e.g. \'/goal --last "skip step 4"\', \'/provider openai\', \'/bug --crash --telemetry standard\', \'/cost\'',
        },
      },
      required: ['command'],
    },
  },
  {
    name: 'mermaid',
    description: 'Generate a Mermaid diagram. The output can be rendered as a visual graph.',
    parameters: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          description: 'Diagram type: flowchart, sequence, class, state, er, gantt, pie',
          enum: ['flowchart', 'sequence', 'class', 'state', 'er', 'gantt', 'pie'],
        },
        content: {
          type: 'string',
          description: 'The Mermaid diagram content (without the diagram type declaration)',
        },
        title: {
          type: 'string',
          description: 'Optional title for the diagram',
        },
      },
      required: ['type', 'content'],
    },
  },
];

/**
 * Get all available tools
 */
export function getTools(): Tool[] {
  const pluginTools = getPluginTools();
  const mcpTools = getHeadlessMcpTools();
  return [...TOOLS, ...pluginTools, ...mcpTools];
}

/**
 * Validate path is within allowed directory (prevent path traversal)
 */
function validatePath(filePath: string, cwd: string): string {
  // Check raw input for null bytes before any resolution (path injection attack)
  if (filePath.includes('\0')) {
    throw new Error(`Invalid path: contains null bytes`);
  }

  // Check raw input for path traversal attempts before resolution.
  // The scope manager is the single source of truth — no /tmp escape hatch (#139).
  if (filePath.includes('..')) {
    const resolved = path.resolve(cwd, filePath);
    const normalizedCwd = path.resolve(cwd);
    if (!resolved.startsWith(normalizedCwd + path.sep) && resolved !== normalizedCwd) {
      throw new Error(`Path traversal detected: ${filePath} resolves outside allowed scope`);
    }
  }

  // Block tool access to the CLI's own state directory (~/.calliope-cli):
  // hooks, plugins, skills, trust, and MCP server configs there are a
  // code-execution / trust foothold if the agent can plant or read them (#141).
  const cliStateDir = path.join(os.homedir(), '.calliope-cli');
  const absResolved = path.resolve(cwd, filePath);
  const canonical = scopeManager.canonicalize(absResolved);
  const canonicalState = scopeManager.canonicalize(cliStateDir) ?? cliStateDir;
  if (absResolved === cliStateDir || absResolved.startsWith(cliStateDir + path.sep) ||
    canonical && (canonical === canonicalState || canonical.startsWith(canonicalState + path.sep))) {
    throw new Error(`Refusing tool access inside the Calliope state directory (${cliStateDir}); hooks/plugins/skills/trust there are protected`);
  }

  // Primary validation via scope manager
  const validated = scopeValidatePath(filePath, cwd);

  return validated;
}

/**
 * A filesystem delegate that routes file reads/writes for the file tools
 * (read_file / write_file / edit_file) through an external owner of the file
 * rather than local disk. The marquee use is an ACP session preferring the
 * editor's (possibly unsaved) buffers over what is on disk.
 *
 * Only the methods present are delegated; a missing method falls back to local
 * fs, so a client that advertises only reads (or only writes) still works. The
 * `absPath` passed in is already scope-validated and absolute.
 */
export interface FsDelegate {
  readTextFile?(absPath: string): Promise<string>;
  writeTextFile?(absPath: string, content: string): Promise<void>;
  listFiles?(absPath:string,recursive:boolean):Promise<string>;
}

/**
 * Options that vary tool execution by the active backend without threading
 * provider identity through every call. `appendAnchorHash` makes read_file emit
 * the current content hash (local backends only) so the model can echo it back
 * on a subsequent anchored edit_file (feature 4). `fs` routes file ops through a
 * delegate (feature: ACP client-side filesystem).
 */
export interface ExecuteToolOptions {
  artifact?: import('./orchestration/artifact-host.js').BoundArtifactTool;
  /** Only supplied by a reviewed execution guard; absent for ordinary sessions. */
  brain?: import('./brain/tools.js').BrainToolContext;
  authority?: (call:ToolCall,cwd:string)=>string|undefined;
  auditPermission?: (event: PolicyEventPayload) => void;
  signal?: AbortSignal;
  appendAnchorHash?: boolean;
  fs?: FsDelegate;
}

/** Non-mutating checks shared by permission resolution and the execution boundary. */
export function checkToolBoundary(call: ToolCall, cwd: string): { layer: 'scope' | 'sandbox' | 'blocklist'; reason: string } | undefined {
  const args = call.arguments;
  if (['read_file', 'write_file', 'edit_file', 'list_files', 'glob', 'grep'].includes(call.name)) {
    const target = typeof args.path === 'string' ? args.path : ['list_files', 'glob', 'grep'].includes(call.name) ? '.' : undefined;
    if (target) {
      try { validatePath(target, cwd); }
      catch (error) { return { layer: 'scope', reason: `Error: ${error instanceof Error ? error.message : String(error)}` }; }
    }
  }
  if (call.name === 'shell' && typeof args.command === 'string') {
    const blocked = matchesBlocklist(args.command);
    if (blocked) return { layer: 'blocklist', reason: `Command blocked: matches forbidden pattern ${blocked}` };
    const scopeError = validateShellPaths(args.command, cwd);
    if (scopeError) return { layer: 'scope', reason: scopeError };
  }
  if (['shell', 'git', 'execute_code'].includes(call.name)) {
    const mode = sandbox.getSandboxMode();
    if (mode === 'docker' && !sandbox.isDockerAvailable()) return { layer: 'sandbox', reason: 'Docker is not available; sandboxMode=docker requires Docker.' };
    if (mode === 'native' && !sandbox.isNativeSandboxAvailable()) return { layer: 'sandbox', reason: 'Native sandbox required (sandboxMode=native) but not available on this platform.' };
  }
  return undefined;
}

/**
 * Execute a tool call
 */
export async function executeTool(
  toolCall: ToolCall,
  cwd: string,
  timeout = 120000,
  onOutput?: (chunk: string) => void,
  options?: ExecuteToolOptions
): Promise<ToolResult> {
  const signal = options?.signal;
  throwIfCancelled(signal);
  if (onOutput && signal) {
    const output = onOutput;
    onOutput = chunk => { if (!signal.aborted) output(chunk); };
  }
  // A cancelled editor read must not be followed by a write using a late reply.
  const delegate = options?.fs;
  if (delegate && signal) {
    options = { ...options, fs: {
      readTextFile: delegate.readTextFile ? async file => {
        throwIfCancelled(signal);
        return cancellable(delegate.readTextFile!(file), signal);
      } : undefined,
      writeTextFile: delegate.writeTextFile ? async (file, content) => {
        throwIfCancelled(signal);
        return cancellable(delegate.writeTextFile!(file, content), signal);
      } : undefined,
      listFiles: delegate.listFiles ? async (file,recursive) => {
        throwIfCancelled(signal);return cancellable(delegate.listFiles!(file,recursive),signal);
      } : undefined,
    } };
  }
  const { id, name, arguments: args } = toolCall;
  const authority = options?.authority?.(toolCall,cwd);
  if (authority) {
    options?.auditPermission?.({tool:name,toolCallId:id,decision:'deny',source:'scope',reason:authority,durationMs:0});
    return {toolCallId:id,result:permissionReason('scope',authority),isError:true};
  }
  const boundary = checkToolBoundary(toolCall, cwd);
  if (boundary) {
    const reason = permissionReason(boundary.layer, boundary.reason);
    options?.auditPermission?.({ tool: name, toolCallId: id, decision: 'deny', source: boundary.layer, reason, durationMs: 0 });
    return { toolCallId: id, result: reason, isError: true };
  }

  // Mirror tool call to the fleet channel
  if (!options?.authority && fleetActive()) {
    await fleetMirrorToolCall(name, args);
  }

  throwIfCancelled(signal);
  if(name==='artifact') {
    if(!options?.artifact||!options.authority)return {toolCallId:id,result:'Artifact tools require a reviewed native host binding.',isError:true};
    return options.artifact.execute(toolCall,signal,timeout);
  }
  if (name === 'brain_search' || name === 'brain_entity') {
    if (!options?.brain || !options.authority) return {toolCallId:id,result:'Project knowledge retrieval requires an explicit reviewed agent tool grant.',isError:true};
    const {queryBrainTool} = await import('./brain/tool-query.js');
    try { return {toolCallId:id,result:await queryBrainTool(toolCall,cwd,options.brain,signal)}; }
    catch(error) {
      throwIfCancelled(signal); if(isCancellation(error))throw error;
      const {BrainError}=await import('./brain/types.js');
      return {toolCallId:id,result:error instanceof BrainError?JSON.stringify({version:1,type:'project-knowledge',error:{code:error.code,message:error.message}}):'Project knowledge retrieval failed; inspect the local audit and source permissions.',isError:true};
    }
  }
  // Handle plugin tools
  if (isPluginTool(name)) {
    return cancellable(executePluginTool(toolCall, cwd), signal);
  }
  // Handle IDE host & user HTTP MCP tools
  if (isHeadlessMcpTool(name)) {
    return cancellable(executeHeadlessMcpTool(toolCall, signal, timeout), signal);
  }

  try {
    let result: string;

    switch (name) {
      case 'shell': {
        if (typeof args.command !== 'string') {
          return { toolCallId: id, result: 'Error: command must be a string', isError: true };
        }
        const requestedTimeout = typeof args.timeout_ms === 'number' && Number.isFinite(args.timeout_ms) && args.timeout_ms > 0
          ? Math.min(Math.max(Math.round(args.timeout_ms), 1000), 600_000)
          : timeout;
        result = await executeShell(args.command, cwd, requestedTimeout, onOutput, signal);
        break;
      }

      case 'shell_session': {
        const sessionCwd = typeof args.cwd === 'string' && args.cwd.trim()
          ? validatePath(args.cwd, cwd)
          : cwd;
        const sessionRes = await executeShellSession(args as unknown as ShellSessionArgs, sessionCwd, signal);
        if (sessionRes.isError) {
          return { toolCallId: id, result: sessionRes.result, isError: true };
        }
        result = sessionRes.result;
        break;
      }

      case 'read_file': {
        if (typeof args.path !== 'string') {
          return { toolCallId: id, result: 'Error: path must be a string', isError: true };
        }
        const imageMediaType = getImageMediaType(args.path);
        if (imageMediaType && !options?.fs?.readTextFile) {
          const imagePayload = readImageFile(args.path, cwd, imageMediaType);
          return {
            toolCallId: id,
            result: imagePayload.summary,
            content: [
              { type: 'text', text: imagePayload.summary },
              { type: 'image', mediaType: imageMediaType, data: imagePayload.base64 },
            ],
          };
        }
        const startLine = typeof args.start_line === 'number' && Number.isFinite(args.start_line) ? Math.floor(args.start_line) : undefined;
        const endLine = typeof args.end_line === 'number' && Number.isFinite(args.end_line) ? Math.floor(args.end_line) : undefined;
        result = await readFile(args.path, cwd, options?.appendAnchorHash === true, options?.fs, startLine, endLine);
        break;
      }

      case 'write_file': {
        if (typeof args.path !== 'string') {
          return { toolCallId: id, result: 'Error: path must be a string', isError: true };
        }
        if (typeof args.content !== 'string') {
          return { toolCallId: id, result: 'Error: content must be a string', isError: true };
        }
        result = await writeFile(args.path, args.content, cwd, options?.fs);
        break;
      }

      case 'list_files': {
        const listPath = args.path !== undefined && typeof args.path !== 'string' ? undefined : args.path as string | undefined;
        const recursive = typeof args.recursive === 'boolean' ? args.recursive : false;
        result = options?.fs?.listFiles ? await options.fs.listFiles(validatePath(listPath || '.',cwd),recursive) : await listFiles(listPath, recursive, cwd);
        break;
      }

      case 'think': {
        if (typeof args.thought !== 'string') {
          return { toolCallId: id, result: 'Error: thought must be a string', isError: true };
        }
        result = 'Thought recorded.';
        break;
      }

      case 'ask_question': {
        if (typeof args.question !== 'string') {
          return { toolCallId: id, result: 'Error: question must be a string', isError: true };
        }
        // The actual question display is handled by the UI layer (agent.ts)
        // This just returns a placeholder that gets replaced with the user's answer
        const options = Array.isArray(args.options) ? args.options as string[] : undefined;
        const contextNote = typeof args.context === 'string' ? args.context : undefined;
        let questionDisplay = args.question;
        if (contextNote) questionDisplay += `\n  Context: ${contextNote}`;
        if (options) questionDisplay += '\n' + options.map((o: string, i: number) => `  ${i + 1}. ${o}`).join('\n');
        result = `QUESTION:${questionDisplay}`;
        break;
      }

      case 'create_plan': {
        if (typeof args.title !== 'string') {
          return { toolCallId: id, result: 'Error: title must be a string', isError: true };
        }
        if (!Array.isArray(args.steps) || args.steps.length === 0) {
          return { toolCallId: id, result: 'Error: steps must be a non-empty array of strings', isError: true };
        }
        const planTitle = args.title;
        const planSteps = args.steps as string[];
        const planReasoning = typeof args.reasoning === 'string' ? args.reasoning : undefined;
        let planDisplay = `PLAN:${planTitle}\n`;
        if (planReasoning) planDisplay += `Approach: ${planReasoning}\n`;
        planDisplay += '\n' + planSteps.map((s: string, i: number) => `  ${i + 1}. [ ] ${s}`).join('\n');
        result = planDisplay;
        break;
      }

      case 'execute_code': {
        if (typeof args.language !== 'string' || !['python', 'node', 'bash'].includes(args.language)) {
          return { toolCallId: id, result: 'Error: language must be python, node, or bash', isError: true };
        }
        if (typeof args.code !== 'string') {
          return { toolCallId: id, result: 'Error: code must be a string', isError: true };
        }
        result = await executeCode(args.language as 'python' | 'node' | 'bash', args.code, cwd, timeout, signal);
        break;
      }

      case 'web_search': {
        if (typeof args.query !== 'string' || args.query.trim().length === 0) {
          return { toolCallId: id, result: 'Error: query must be a non-empty string', isError: true };
        }
        const numResults = typeof args.num_results === 'number'
          ? Math.min(10, Math.max(1, args.num_results))
          : 5;
        result = await webSearch(args.query, numResults);
        break;
      }

      case 'git': {
        if (typeof args.operation !== 'string') {
          return { toolCallId: id, result: 'Error: operation must be a string', isError: true };
        }
        const gitArgs = typeof args.args === 'string' ? args.args : '';
        result = await executeGit(args.operation, gitArgs, cwd, signal);
        break;
      }

      case 'configure': {
        const action = args.action as string;
        if (!action || !['get', 'set', 'list', 'discover', 'panel'].includes(action)) {
          return { toolCallId: id, result: 'Error: action must be "get", "set", "list", "discover", or "panel"', isError: true };
        }

        if (action === 'discover') {
          const { discoverModelsAcrossProviders } = await import('./self-config.js');
          const query = typeof args.query === 'string' ? args.query : undefined;
          const { matches, configuredProviders } = await discoverModelsAcrossProviders(query, signal);
          if (matches.length === 0) {
            result = query
              ? `No live models matched "${query}" across configured providers (${configuredProviders.join(', ') || 'none'}).`
              : `No live models discovered across configured providers (${configuredProviders.join(', ') || 'none'}).`;
          } else {
            const top = matches.slice(0, 20);
            result = [
              `Discovered ${matches.length} matching model(s) across [${configuredProviders.join(', ')}]${query ? ` for "${query}"` : ''}:`,
              ...top.map(m => `  - ${m.provider}:${m.model.id}${m.model.name && m.model.name !== m.model.id ? ` (${m.model.name})` : ''}${m.model.contextLength ? ` · ${Math.round(m.model.contextLength / 1000)}K ctx` : ''}`),
              ...(matches.length > top.length ? [`  ... (${matches.length - top.length} more)`] : []),
            ].join('\n');
          }
          break;
        }

        if (action === 'panel') {
          const { buildAgentPanelPlan } = await import('./self-config.js');
          const rawModels = Array.isArray(args.models) ? args.models.map(String) : [];
          const goal = typeof args.goal === 'string' && args.goal.trim() ? args.goal.trim() : 'Evaluate and advise on the requested task';
          const panelMode = args.mode === 'plan' || args.mode === 'work' ? args.mode : 'review';
          const built = await buildAgentPanelPlan({ goal, models: rawModels, cwd, mode: panelMode, signal });
          if (!built.ok) {
            return { toolCallId: id, result: built.message, isError: true };
          }
          result = built.message;
          break;
        }

        if (action === 'list') {
          const category = (args.category as string) || 'all';
          const sections: string[] = [];

          if (category === 'providers' || category === 'all') {
            const providers = ['google', 'openai', 'xai', 'anthropic', 'ollama', 'bedrock', 'cerebras', 'deepseek', 'fireworks', 'groq', 'huggingface', 'mistral', 'openai-compat', 'openrouter', 'together', 'auto'];
            const current = config.get('defaultProvider');
            sections.push('PROVIDERS (defaultProvider):\n' + providers.map(p =>
              `  ${p === current ? '→ ' : '  '}${p}`
            ).join('\n'));
          }
          if (category === 'all') {
            // Also show current key settings
            const currentSettings = [
              `diffStyle: ${config.get('diffStyle')}`,
              `sandboxMode: ${config.get('sandboxMode')}`,
              `collapseTools: ${config.get('collapseTools')}`,
              `toolDisplayLimit: ${config.get('toolDisplayLimit')}`,
              `maxIterations: ${config.get('maxIterations')}`,
              `sessionLogLimit: ${config.get('sessionLogLimit')}`,
              `routing.enabled: ${config.get('routing')?.enabled ?? false}`,
              `defaultModel: ${config.get('defaultModel') || '(auto)'}`,
            ];
            sections.push('CURRENT SETTINGS:\n' + currentSettings.map(s => `  ${s}`).join('\n'));
          }

          result = sections.join('\n\n');
          break;
        }

        if (action === 'get') {
          const key = args.key as string;
          if (!key) {
            return { toolCallId: id, result: 'Error: key is required for get action', isError: true };
          }
          const val = config.get(key as keyof import('./config.js').CalliopeConfig);
          result = `${key} = ${JSON.stringify(val)}`;
          break;
        }

        // action === 'set'
        const key = args.key as string;
        const rawValue = args.value as string;
        if (!key) {
          return { toolCallId: id, result: 'Error: key is required for set action', isError: true };
        }
        if (rawValue === undefined || rawValue === null) {
          return { toolCallId: id, result: 'Error: value is required for set action', isError: true };
        }

        // Allow routing.* nested settings through conversation
        if (key.startsWith('routing.')) {
          try {
            const { setRoutingConfigKey } = await import('./self-config.js');
            result = setRoutingConfigKey(key.slice('routing.'.length), String(rawValue));
          } catch (err) {
            return { toolCallId: id, result: `Error setting ${key}: ${err instanceof Error ? err.message : String(err)}`, isError: true };
          }
          break;
        }

        // Only allow setting safe keys through conversation (allowlist)
        const SAFE_CONFIG_KEYS = new Set([
          'defaultProvider', 'defaultModel', 'maxIterations', 'maxIterationTime',
          'autoSaveHistory', 'autoUpgrade',
          'collapseTools', 'toolDisplayLimit', 'diffStyle',
          'circuitBreakersEnabled', 'sandboxMode',
          'sessionLogLimit',
        ]);
        if (!SAFE_CONFIG_KEYS.has(key)) {
          return { toolCallId: id, result: `Error: "${key}" cannot be set through conversation. Use /keys command, environment variables, or edit the config file directly.`, isError: true };
        }

        // Parse the value to the correct type
        let parsedValue: unknown = rawValue;
        if (rawValue === 'true') parsedValue = true;
        else if (rawValue === 'false') parsedValue = false;
        else if (/^\d+(\.\d+)?$/.test(rawValue)) parsedValue = Number(rawValue);

        try {
          // Generic config set
          config.set(key as keyof import('./config.js').CalliopeConfig, parsedValue as never);
          result = `Set ${key} = ${JSON.stringify(parsedValue)}`;
        } catch (err) {
          return { toolCallId: id, result: `Error setting ${key}: ${err instanceof Error ? err.message : String(err)}`, isError: true };
        }
        break;
      }

      case 'run_cli_command': {
        if (typeof args.command !== 'string') {
          return { toolCallId: id, result: 'Error: command must be a string', isError: true };
        }
        const outcome = await runAssistantSlashCommand(args.command);
        if (!outcome.ok) {
          return { toolCallId: id, result: outcome.output, isError: true };
        }
        result = outcome.output;
        break;
      }

      case 'mermaid': {
        const diagramType = typeof args.type === 'string' ? args.type : 'flowchart';
        if (typeof args.content !== 'string') {
          return { toolCallId: id, result: 'Error: content must be a string', isError: true };
        }
        const title = typeof args.title === 'string' ? args.title : undefined;
        result = generateMermaidDiagram(diagramType, args.content, title);
        break;
      }

      case 'edit_file': {
        if (typeof args.path !== 'string') {
          return { toolCallId: id, result: 'Error: path must be a string', isError: true };
        }
        // anchor_hash is optional and accepted from any caller; it is only
        // advertised in the simplified local schema (feature 4).
        const anchorHash = typeof args.anchor_hash === 'string' ? args.anchor_hash : undefined;
        if (Array.isArray(args.edits)) {
          if (args.edits.length === 0) {
            return { toolCallId: id, result: 'Error: edits array must contain at least one edit', isError: true };
          }
          const hunks: Array<{ oldString: string; newString: string; replaceAll: boolean }> = [];
          for (let i = 0; i < args.edits.length; i++) {
            const item = args.edits[i] as Record<string, unknown> | undefined;
            if (!item || typeof item.old_string !== 'string' || typeof item.new_string !== 'string') {
              return { toolCallId: id, result: `Error: edits[${i}] must have string old_string and new_string`, isError: true };
            }
            hunks.push({ oldString: item.old_string, newString: item.new_string, replaceAll: item.replace_all === true });
          }
          result = await editFileBatch(args.path, hunks, cwd, anchorHash, options?.fs);
          break;
        }
        if (typeof args.old_string !== 'string') {
          return { toolCallId: id, result: 'Error: old_string must be a string (or provide edits[])', isError: true };
        }
        if (typeof args.new_string !== 'string') {
          return { toolCallId: id, result: 'Error: new_string must be a string (or provide edits[])', isError: true };
        }
        const replaceAll = args.replace_all === true;
        result = await editFile(args.path, args.old_string, args.new_string, replaceAll, cwd, anchorHash, options?.fs);
        break;
      }

      case 'glob': {
        if (typeof args.pattern !== 'string') {
          return { toolCallId: id, result: 'Error: pattern must be a string', isError: true };
        }
        const globCwd = typeof args.cwd === 'string' ? args.cwd : cwd;
        result = await globFiles(args.pattern, globCwd, signal);
        break;
      }

      case 'grep': {
        if (typeof args.pattern !== 'string') {
          return { toolCallId: id, result: 'Error: pattern must be a string', isError: true };
        }
        const grepPath = typeof args.path === 'string' ? args.path : '.';
        const grepGlob = typeof args.glob === 'string' ? args.glob : undefined;
        const caseInsensitive = args.case_insensitive === true;
        result = await grepFiles(args.pattern, grepPath, cwd, grepGlob, caseInsensitive, signal);
        break;
      }

      default:
        return { toolCallId: id, result: `Unknown tool: ${name}`, isError: true };
    }

    throwIfCancelled(signal);
    // Generate human-friendly display summary for large results (#25) without splitting MB strings
    let displayResult: string | undefined;
    let newlineCount = 0;
    let fifthNewlineIdx = -1;
    let pos = -1;
    while ((pos = result.indexOf('\n', pos + 1)) !== -1) {
      newlineCount++;
      if (newlineCount === 5) fifthNewlineIdx = pos;
    }
    const totalLines = newlineCount + 1;
    if (totalLines > 10 && fifthNewlineIdx !== -1) {
      displayResult = `${result.slice(0, fifthNewlineIdx)}\n... (${totalLines - 5} more lines)`;
    }

    return { toolCallId: id, result, displayResult };
  } catch (error) {
    throwIfCancelled(signal);
    if (isCancellation(error)) throw error;
    const msg = error instanceof Error ? error.message : String(error);
    return { toolCallId: id, result: `Error: ${msg}`, isError: true };
  }
}

/**
 * Commands that are blocked outright (not just flagged as risky).
 * These are destructive system-level commands that should never be run by an agent.
 *
 * Patterns are tested against the normalized command (see normalizeCommand())
 * to defeat common bypass techniques like quoting, env prefixes, and subshells.
 *
 * SECURITY NOTE (#132): This denylist is ADVISORY / defense-in-depth only. It is
 * fundamentally unwinnable to perfectly screen an arbitrary `bash -c` string, so
 * treat this as a best-effort tripwire, NOT a security boundary. The real control
 * is the native sandbox (see src/sandbox/native.ts); when no sandbox is available
 * the shell tool fails closed (see shouldUseNativeSandbox / executeShell).
 */
const BLOCKED_COMMANDS = [
  /^sudo\s/,
  /^su\s/,
  /^rm\s+-rf\s+\//,      // rm -rf /
  /^rm\s+-fr\s+\//,
  /^rm\s+-rf\s+~/,       // rm -rf ~
  /^rm\s+-fr\s+~/,
  /^dd\s+.*of=\/dev\//,  // dd to block devices
  /^mkfs/,
  /^fdisk/,
  /^parted/,
  /^format/,
  />\s*\/dev\/(?!null(?:\s|$|[;&|]))/, // redirect to devices (allow /dev/null)
  /^chmod\s+-R\s+777/,
  /^curl.*\|\s*(sh|bash)/, // pipe to shell
  /^wget.*\|\s*(sh|bash)/,
  /\|\s*sh(\s|;|$)/,      // pipe to sh (anywhere, not just end)
  /\|\s*bash(\s|;|$)/,    // pipe to bash (anywhere, not just end)
  /\|\s*zsh(\s|;|$)/,     // pipe to zsh
  /bash\s+<\(/,           // process substitution: bash <(...)
  /sh\s+<\(/,             // process substitution: sh <(...)
  /zsh\s+<\(/,            // process substitution: zsh <(...)
];

/**
 * Normalize a shell command to defeat common blocklist bypass techniques (#60).
 *
 * Handles:
 * - Leading env-var assignments: \`VAR=1 sudo ...\` -> \`sudo ...\`
 * - Subshell wrapping: \`(sudo rm ...)\` -> \`sudo rm ...\`
 * - Quote insertion: \`'su'do\` or \`"su"do\` -> \`sudo\`
 * - Backslash escaping: \`su\do\` -> \`sudo\`
 *
 * The result is used only for blocklist matching; the original command is still
 * passed to the shell for execution.
 */
function normalizeCommand(command: string): string {
  let cmd = command.trim();

  // Strip leading subshell / group wrappers: ( ... ), { ... }
  while (
    (cmd.startsWith('(') && cmd.endsWith(')')) ||
    (cmd.startsWith('{') && cmd.endsWith('}'))
  ) {
    cmd = cmd.slice(1, -1).trim();
  }

  // Strip leading env-var assignments: FOO=bar BAZ="qux" command ...
  cmd = cmd.replace(/^(\s*[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '');

  // Remove inserted quotes that break up words: 'su'do -> sudo, "su"do -> sudo
  cmd = cmd.replace(/['"]/g, '');

  // Remove backslash escapes: su\do -> sudo
  cmd = cmd.replace(/\\(.)/g, '$1');

  return cmd.trim();
}

/**
 * Split a shell command into sub-commands on every separator so anchored deny
 * patterns (^sudo, ^su, ^rm -rf /, ...) are tested at the start of each fragment.
 *
 * Process two-char operators (&&, ||) before single & / | so the singles do not
 * shred the two-char operators they are part of. Newline is also a separator.
 * normalizeCommand() strips quotes for matching, so quoted separators are
 * intentionally not special-cased here (advisory blocklist, #132).
 */
function splitSubCommands(command: string): string[] {
  return command
    // two-char logical operators first
    .split(/\s*(?:&&|\|\|)\s*/)
    // then single separators: ; & | and newline (also a trailing & background)
    .flatMap((part) => part.split(/\s*[;&|\n]\s*/));
}

/**
 * Check a command (and all sub-commands separated by ; && || & | or newline)
 * against the blocklist. Returns the matching pattern source string, or null if
 * allowed.
 */
function matchesBlocklist(command: string): string | null {
  // Split on command separators to check each sub-command
  const subCommands = splitSubCommands(command);

  for (const sub of subCommands) {
    const normalized = normalizeCommand(sub);
    for (const pattern of BLOCKED_COMMANDS) {
      if (pattern.test(normalized)) {
        return pattern.source;
      }
    }
  }

  // Also test the full normalized command (for patterns that span separators, like pipes)
  const fullNormalized = normalizeCommand(command);
  for (const pattern of BLOCKED_COMMANDS) {
    if (pattern.test(fullNormalized)) {
      return pattern.source;
    }
  }

  return null;
}

/**
 * Extract file paths from a shell command for scope validation (#63).
 *
 * Looks for common file-access commands (cat, cp, mv, head, tail, etc.) and
 * extracts the path arguments. Only absolute paths and paths starting with ~/
 * are extracted, since relative paths are within the cwd which is already in scope.
 *
 * Returns an array of extracted paths (may be empty).
 */
function extractFilePathsFromCommand(command: string): string[] {
  const paths: string[] = [];

  // Commands that read or write files, followed by path arguments
  const fileCommands = [
    'cat', 'head', 'tail', 'less', 'more', 'cp', 'mv', 'rm',
    'tee', 'touch', 'chmod', 'chown', 'ln', 'readlink',
    'source', '\\.',
  ];

  const cmdPattern = new RegExp(
    '(?:^|[;&|]\\s*)(?:' + fileCommands.join('|') + ')\\s+' +
    '(?:-[^\\s]*\\s+)*' +
    '((?:\\/|~\\/)[^\\s;|&>]+)',
    'g'
  );

  let match;
  while ((match = cmdPattern.exec(command)) !== null) {
    let p = match[1]!;
    if (p.startsWith('~/')) {
      p = path.join(process.env.HOME || '/tmp', p.slice(2));
    }
    p = p.replace(/['"]+$/, '');
    paths.push(p);
  }

  // Also catch redirection targets: > /path, >> /path (allow harmless /dev/null sink)
  const redirectPattern = />{1,2}\s*((?:\/|~\/)[^\s;|&]+)/g;
  while ((match = redirectPattern.exec(command)) !== null) {
    let p = match[1]!;
    if (p.startsWith('~/')) {
      p = path.join(process.env.HOME || '/tmp', p.slice(2));
    }
    p = p.replace(/['"]+$/, '');
    if (p === '/dev/null') continue;
    paths.push(p);
  }

  return paths;
}

/**
 * Validate that a shell command does not access files outside scope (#63).
 * Returns an error message if a path violation is found, or null if ok.
 */
function validateShellPaths(command: string, cwd: string): string | null {
  const extractedPaths = extractFilePathsFromCommand(command);
  for (const p of extractedPaths) {
    const allowed = isInScope(p, cwd);
    if (!allowed) {
      return 'Shell command blocked: "' + p + '" is outside allowed scope. Use /scope add to expand scope.';
    }
  }
  return null;
}

/**
 * Execute a shell command
 */
function truncateShellOutput(text: string, maxHead = 8_000, maxTail = 20_000): { text: string; truncated: boolean } {
  const maxTotal = maxHead + maxTail;
  if (text.length <= maxTotal) return { text, truncated: false };
  const head = text.slice(0, maxHead);
  const tail = text.slice(-maxTail);
  const omitted = text.length - maxHead - maxTail;
  return {
    text: `${head}\n\n[... ${omitted} chars omitted; showing first ${head.length} and last ${tail.length} chars ...]\n\n${tail}`,
    truncated: true,
  };
}

async function executeShell(command: string, cwd: string, timeout: number, onOutput?: (chunk: string) => void, signal?: AbortSignal): Promise<string> {
  throwIfCancelled(signal);
  // Check against blocked command patterns using normalized matching (#60)
  const blocked = matchesBlocklist(command);
  if (blocked) {
    return `Error: Command blocked for safety. Pattern "${blocked}" is not allowed.`;
  }

  // Check file paths in shell commands against scope (#63)
  const scopeError = validateShellPaths(command, cwd);
  if (scopeError) {
    return `Error: ${scopeError}`;
  }

  if (sandbox.getSandboxMode() === 'docker') {
    const result = await sandbox.executeInSandbox('bash', `cd /project\n${command}`, {
      timeout, mountWorkdir: true, readOnly: true,
    }, cwd, signal);
    throwIfCancelled(signal);
    const output = result.stdout + (result.stderr ? `\nstderr: ${result.stderr}` : '');
    return result.success ? output || '(no output)' : `Exit code ${result.exitCode}\n${output}`;
  }

  // Check if native sandbox should be used
  const sandboxDecision = sandbox.shouldUseNativeSandbox();

  if (sandboxDecision === 'require' && !sandbox.isNativeSandboxAvailable()) {
    return 'Error: Native sandbox required (sandboxMode=native) but not available on this platform.';
  }

  // 'auto' is best-effort: when no native backend exists (e.g. Linux/Windows
  // without Seatbelt/Landlock) the command runs unsandboxed rather than failing,
  // so shell execution keeps working on every platform. Users who require
  // enforcement set sandboxMode=native (fail-closed above) or sandboxMode=docker.
  // The sandbox hardening (#133 — network off by default, restricted reads)
  // still applies whenever a sandbox IS active ('use'/'require'/docker).

  if (sandboxDecision === 'use' || sandboxDecision === 'require') {
    // Network is OFF by default; opt in via CALLIOPE_SHELL_NETWORK=1 (#133).
    const networkEnabled = process.env.CALLIOPE_SHELL_NETWORK === '1';
    const result = await sandbox.executeInNativeSandbox(command, cwd, {
      signal,
      timeout,
      networkEnabled,
    });

    // Shell tool output is transparent — same format as unsandboxed execution
    const rawOutput = result.stdout + (result.stderr ? `\nstderr: ${result.stderr}` : '');
    const bounded = truncateShellOutput(rawOutput);
    let output = bounded.text;
    if (bounded.truncated) {
      output += '\n\n[Output truncated to head+tail. Use head/tail/grep to inspect specific sections.]';
    }

    if (result.exitCode !== 0) {
      const offlineHint = !networkEnabled && /ENOTFOUND|EAI_AGAIN|Could not resolve host|Temporary failure in name resolution|network is unreachable|listen EPERM|connect EPERM|EPERM.*(?:127\.0\.0\.1|localhost|::1)/i.test(rawOutput)
        ? '\n\n[Note: Shell network and socket access is disabled in sandbox mode (set CALLIOPE_SHELL_NETWORK=1 to enable). Do not retry socket bind/network install loops or run rm -rf node_modules; test in-process or mock network calls instead.]'
        : '';
      return `Exit code ${result.exitCode}\n${output}${offlineHint}`;
    }
    return output || '(no output)';
  }

  // Fallback: unsandboxed execution
  // Keep head + tail when output is large so failure tracebacks at the end are
  // never lost while preventing huge compiler logs from bloating context.
  const MAX_HEAD_CHARS = 8_000;
  const MAX_TAIL_CHARS = 20_000;
  const MAX_OUTPUT_SIZE = MAX_HEAD_CHARS + MAX_TAIL_CHARS;

  const makeBoundedBuffer = () => {
    let head = '';
    let tail = '';
    let totalChars = 0;
    let truncated = false;
    return {
      append(chunk: string) {
        totalChars += chunk.length;
        if (!truncated) {
          if (head.length + chunk.length <= MAX_OUTPUT_SIZE) {
            head += chunk;
            return;
          }
          const combined = head + chunk;
          head = combined.slice(0, MAX_HEAD_CHARS);
          tail = combined.slice(-MAX_TAIL_CHARS);
          truncated = true;
        } else {
          tail = (tail + chunk).slice(-MAX_TAIL_CHARS);
        }
      },
      render() {
        if (!truncated) return head;
        const omitted = Math.max(0, totalChars - head.length - tail.length);
        return `${head}\n\n[... ${omitted} chars omitted; showing first ${head.length} and last ${tail.length} chars ...]\n\n${tail}`;
      },
      isTruncated() { return truncated; },
    };
  };

  return new Promise((resolve, reject) => {
    const proc = spawn('bash', ['-c', command], {
      cwd,
      detached: detachedProcess,
      // Prevent interactive prompts (apt/tzdata debconf, git credential prompts, pip)
      // from hanging until timeout when no TTY is attached.
      env: {
        DEBIAN_FRONTEND: 'noninteractive',
        GIT_TERMINAL_PROMPT: '0',
        PIP_NO_INPUT: '1',
        ...process.env,
        TERM: 'dumb',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stopped = bindProcessCancellation(proc, signal);
    const stdoutBuf = makeBoundedBuffer();
    const stderrBuf = makeBoundedBuffer();

    proc.stdout.on('data', (data) => {
      const chunk = data.toString();
      if (onOutput) onOutput(chunk);
      stdoutBuf.append(chunk);
    });

    proc.stderr.on('data', (data) => {
      const chunk = data.toString();
      if (onOutput) onOutput(chunk);
      stderrBuf.append(chunk);
    });

    let settled = false;
    let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = async (code: number | null, detachedBg = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      if (!detachedBg) {
        await stopped;
      } else {
        proc.stdout?.removeAllListeners('data');
        proc.stderr?.removeAllListeners('data');
        proc.stdout?.destroy();
        proc.stderr?.destroy();
        proc.unref?.();
      }
      const stdout = stdoutBuf.render();
      const stderr = stderrBuf.render();
      let output = stdout + (stderr ? `\nstderr: ${stderr}` : '');

      if (stdoutBuf.isTruncated() || stderrBuf.isTruncated()) {
        output += '\n\n[Output truncated to head+tail. Use head/tail/grep to inspect specific sections.]';
      }
      if (detachedBg) {
        output += '\n\n[Note: Shell exited while a background process kept stdout/stderr open. For background jobs, redirect stdio (</dev/null >/dev/null 2>&1 &).]';
      }

      if (code !== 0 && code !== null) {
        resolve(`Exit code ${code}\n${output}`);
      } else {
        resolve(output || '(no output)');
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      const sendSignal = (sig: NodeJS.Signals) => {
        try {
          if (detachedProcess && proc.pid) process.kill(-proc.pid, sig);
          else proc.kill(sig);
        } catch {
          try { proc.kill(sig); } catch { /* already dead */ }
        }
      };
      sendSignal('SIGTERM');
      let finishedReject = false;
      const finalizeReject = () => {
        if (finishedReject) return;
        finishedReject = true;
        clearTimeout(killTimer);
        clearTimeout(reapTimer);
        const partialOut = stdoutBuf.render().slice(-4000);
        const partialErr = stderrBuf.render().slice(-2000);
        const partialParts: string[] = [];
        if (partialOut.trim()) partialParts.push(`Partial stdout (tail):\n${partialOut}`);
        if (partialErr.trim()) partialParts.push(`Partial stderr (tail):\n${partialErr}`);
        const partialSuffix = partialParts.length ? `\n\n${partialParts.join('\n\n')}` : '';
        reject(new Error(`Command timed out after ${Math.round(timeout / 1000)}s (pass shell timeout_ms up to 600000 for longer commands; if building/installing, use a higher timeout_ms and parallel jobs)${partialSuffix}`));
      };
      proc.once('close', finalizeReject);
      const killTimer = setTimeout(() => {
        sendSignal('SIGKILL');
      }, 2000);
      // Guarantee rejection after SIGKILL even if a grandchild holds stdio open,
      // while giving dpkg/compilers time to be reaped before returning control.
      const reapTimer = setTimeout(finalizeReject, 2300);
    }, timeout);

    proc.on('exit', (code) => {
      if (settled) return;
      // If a backgrounded grandchild keeps stdout/stderr open, 'close' won't fire
      // until that grandchild exits. Allow a brief drain window, then resolve cleanly.
      exitDrainTimer = setTimeout(() => { void finish(code, true); }, 300);
      exitDrainTimer.unref?.();
    });

    proc.on('close', (code) => {
      void finish(code, false);
    });

    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      reject(err);
    });
  });
}

/**
 * Read a file
 *
 * When `appendAnchorHash` is set (local backends only), the current content hash
 * is appended so the model can echo it back on a subsequent anchored edit_file
 * (stale-view protection, feature 4).
 */
type SupportedImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

const IMAGE_EXT_TO_MEDIA: Record<string, SupportedImageMediaType> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

const MAX_IMAGE_READ_BYTES = 5 * 1024 * 1024;

function getImageMediaType(filePath: string): SupportedImageMediaType | undefined {
  return IMAGE_EXT_TO_MEDIA[path.extname(filePath).toLowerCase()];
}

function readImageFile(
  filePath: string,
  cwd: string,
  mediaType: SupportedImageMediaType,
): { summary: string; base64: string } {
  const absPath = validatePath(filePath, cwd);
  if (!fs.existsSync(absPath)) {
    throw new Error(`File not found: ${absPath}`);
  }
  const stats = fs.statSync(absPath);
  if (stats.isDirectory()) {
    throw new Error(`Path is a directory: ${absPath}`);
  }
  if (stats.size > MAX_IMAGE_READ_BYTES) {
    throw new Error(`Image file too large (${Math.round(stats.size / 1024)}KB). Max 5MB.`);
  }
  const base64 = fs.readFileSync(absPath).toString('base64');
  const kb = Math.max(1, Math.round(stats.size / 1024));
  return {
    summary: `[image: ${filePath} (${mediaType}, ${kb}KB)]`,
    base64,
  };
}

async function readFile(
  filePath: string,
  cwd: string,
  appendAnchorHash = false,
  fsDelegate?: FsDelegate,
  startLine?: number,
  endLine?: number,
): Promise<string> {
  const absPath = validatePath(filePath, cwd);

  let content: string;
  if (fsDelegate?.readTextFile) {
    // Client-side fs (e.g. an ACP editor buffer that may hold unsaved changes).
    // The client owns existence/size; a missing file surfaces as a thrown error
    // that executeTool turns into a normal tool error.
    content = await fsDelegate.readTextFile(absPath);
  } else {
    if (!fs.existsSync(absPath)) {
      throw new Error(`File not found: ${absPath}`);
    }

    const stats = fs.statSync(absPath);
    if (stats.isDirectory()) {
      throw new Error(`Path is a directory: ${absPath}`);
    }

    // Check file size (limit to 1MB)
    if (stats.size > 1024 * 1024) {
      throw new Error(`File too large (${Math.round(stats.size / 1024)}KB). Max 1MB.`);
    }

    content = fs.readFileSync(absPath, 'utf-8');
  }

  const lines = content.split('\n');
  const totalLines = lines.length;
  if (startLine !== undefined || endLine !== undefined) {
    const from = Math.max(1, startLine ?? 1);
    const to = Math.min(totalLines, endLine ?? totalLines);
    const sliced = from <= to ? lines.slice(from - 1, to).join('\n') : '';
    const header = `[file: ${filePath} — lines ${from}-${to} of ${totalLines}]\n${'─'.repeat(40)}`;
    const footer = appendAnchorHash ? anchorHashFooter(computeAnchorHash(content)) : '';
    return `${header}\n${sliced}${footer}`;
  }

  // Inline file preview header (#119). The header carries the line count;
  // the full content follows once — no preview/footer, those duplicated the
  // first 20 lines on every read and cost ~20% extra tokens on short files.
  const header = `[file: ${filePath} \u2014 ${totalLines} line${totalLines !== 1 ? 's' : ''}]\n${'─'.repeat(40)}`;
  const footer = appendAnchorHash ? anchorHashFooter(computeAnchorHash(content)) : '';

  const MAX_FULL_READ_CHARS = 80_000;
  if (content.length > MAX_FULL_READ_CHARS) {
    const head = content.slice(0, 30_000);
    const tail = content.slice(-15_000);
    const omitted = content.length - head.length - tail.length;
    return `${header}\n${head}\n\n[... ${omitted} chars omitted from ${totalLines}-line file; pass start_line and end_line to read specific sections ...]\n\n${tail}${footer}`;
  }

  return `${header}\n${content}${footer}`;
}

/**
 * Generate a simple line-diff between old and new content
 */
function generateDiff(oldContent: string, newContent: string, maxLines = 20): string {
  const oldLines = oldContent.split('\n');
  const newLines = newContent.split('\n');

  const diff: string[] = [];
  const maxIdx = Math.max(oldLines.length, newLines.length);

  // Track statistics
  let additions = 0;
  let deletions = 0;
  let changesShown = 0;
  let contextLines = 0;
  const contextWindow = 3;

  // Compute line number width
  const lineNumWidth = Math.max(4, maxIdx.toString().length);
  const padNum = (n: number | string) => String(n).padStart(lineNumWidth, ' ');

  for (let i = 0; i < maxIdx; i++) {
    const oldLine = oldLines[i];
    const newLine = newLines[i];
    const lineNum = i + 1;

    if (oldLine === newLine) {
      // Same line - show as context if near a change
      if (contextLines > 0) {
        diff.push(`${padNum(lineNum)}    ${newLine || ''}`);
        contextLines--;
      }
    } else {
      // Change detected
      changesShown++;
      if (changesShown > maxLines) {
        diff.push('  ... (more changes truncated)');
        break;
      }

      // Add separator for new change region
      if (contextLines === 0 && diff.length > 0) {
        diff.push('');
      }

      if (oldLine !== undefined && i < oldLines.length) {
        diff.push(`${padNum(lineNum)} -  ${oldLine}`);
        deletions++;
      }
      if (newLine !== undefined && i < newLines.length) {
        diff.push(`${padNum(lineNum)} +  ${newLine}`);
        additions++;
      }

      contextLines = contextWindow;
    }
  }

  // Add summary header
  const summary = additions > 0 && deletions > 0
    ? `Modified ${additions + deletions} lines`
    : additions > 0
      ? `Added ${additions} line${additions !== 1 ? 's' : ''}`
      : `Removed ${deletions} line${deletions !== 1 ? 's' : ''}`;

  return `⎿  ${summary}\n${diff.join('\n')}`;
}

/**
 * Write a file
 */
async function writeFile(filePath: string, content: string, cwd: string, fsDelegate?: FsDelegate): Promise<string> {
  const absPath = validatePath(filePath, cwd);

  // Read existing content for diff
  let oldContent = '';
  let isNewFile = true;

  if (fsDelegate?.writeTextFile) {
    // Client-side fs: read the current buffer for the diff (absent = new file),
    // then write through the client instead of touching local disk.
    if (fsDelegate.readTextFile) {
      try {
        oldContent = await fsDelegate.readTextFile(absPath);
        isNewFile = false;
      } catch {
        oldContent = '';
        isNewFile = true;
      }
    }
    await fsDelegate.writeTextFile(absPath, content);
  } else {
    // Create directory if needed
    const dir = path.dirname(absPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    if (fs.existsSync(absPath)) {
      try {
        const stats = fs.statSync(absPath);
        if (!stats.isDirectory() && stats.size < 100 * 1024) {
          oldContent = fs.readFileSync(absPath, 'utf-8');
          isNewFile = false;
        }
      } catch {
        // Ignore errors reading old content
      }
    }

    fs.writeFileSync(absPath, content);
  }

  // Generate diff output (#119)
  const DIFF_CAP = 50;
  const header = `[wrote: ${filePath}]\n${'─'.repeat(Math.min(filePath.length + 9, 60))}`;
  if (isNewFile) {
    const allLines = content.split('\n');
    const previewLines = allLines.slice(0, DIFF_CAP);
    const diffLines = previewLines.map(l => `+${l}`);
    const more = allLines.length > DIFF_CAP ? `\n... (${allLines.length - DIFF_CAP} more lines)` : '';
    return `${header}\n[new file: ${filePath}]\n--- /dev/null\n+++ b/${filePath}\n${diffLines.join('\n')}${more}`;
  } else {
    const fileDiff = generateFileDiff(oldContent, content, filePath);
    const diffParts: string[] = [
      `--- a/${filePath}`,
      `+++ b/${filePath}`,
    ];
    const diffLines = fileDiff.lines.filter(l => l.type !== 'header');
    let lineCount = 0;
    let truncated = false;
    for (const line of diffLines) {
      if (line.type === 'context') continue; // skip context for compact output
      if (lineCount >= DIFF_CAP) { truncated = true; break; }
      const prefix = line.type === 'add' ? '+' : '-';
      diffParts.push(`${prefix}${line.content}`);
      lineCount++;
    }
    if (truncated) diffParts.push(`... (diff truncated at ${DIFF_CAP} lines)`);
    if (lineCount === 0) {
      return `File unchanged: ${filePath}`;
    }
    return `${header}\n${diffParts.join('\n')}`;
  }
}

/**
 * List files in a directory
 */
async function listFiles(dirPath: string | undefined, recursive: boolean | undefined, cwd: string): Promise<string> {
  const absPath = dirPath ? validatePath(dirPath, cwd) : cwd;

  if (!fs.existsSync(absPath)) {
    throw new Error(`Directory not found: ${absPath}`);
  }

  const stats = fs.statSync(absPath);
  if (!stats.isDirectory()) {
    throw new Error(`Not a directory: ${absPath}`);
  }

  if (recursive) {
    return listFilesRecursive(absPath, '', 0);
  }

  const entries = fs.readdirSync(absPath, { withFileTypes: true });
  const lines: string[] = [];

  for (const entry of entries.slice(0, 100)) {
    lines.push(entry.isDirectory() ? `${entry.name}/` : entry.name);
  }

  if (entries.length > 100) {
    lines.push(`... and ${entries.length - 100} more`);
  }

  return lines.join('\n') || '(empty directory)';
}

/**
 * List files recursively
 */
function listFilesRecursive(dir: string, prefix: string, depth: number): string {
  if (depth > 5) return `${prefix}(max depth reached)`;

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const lines: string[] = [];

  for (const entry of entries.slice(0, 50)) {
    if (entry.name.startsWith('.')) continue; // Skip hidden files
    if (entry.isDirectory() && WALK_IGNORED_DIRS.has(entry.name)) continue;

    const entryPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      lines.push(`${prefix}${entry.name}/`);
      lines.push(listFilesRecursive(entryPath, prefix + '  ', depth + 1));
    } else {
      lines.push(`${prefix}${entry.name}`);
    }
  }

  if (entries.length > 50) {
    lines.push(`${prefix}... and ${entries.length - 50} more`);
  }

  return lines.join('\n');
}

/**
 * Execute code in a sandboxed environment.
 *
 * Sandbox selection order based on sandboxMode config:
 *  - 'docker': Docker only (existing behaviour)
 *  - 'native': native OS sandbox only
 *  - 'auto':   Docker first, then native sandbox, then unsandboxed
 *  - 'off':    no sandboxing
 */
async function executeCode(
  language: 'python' | 'node' | 'bash',
  code: string,
  cwd: string,
  timeout: number,
  signal?: AbortSignal
): Promise<string> {
  throwIfCancelled(signal);
  const sandboxLang = language === 'node' ? 'node' : language;

  // Determine execution strategy from sandboxMode config
  const strategy = sandbox.selectCodeSandbox();

  if (strategy === 'docker') {
    // Docker sandbox path (existing behaviour)
    const result = await sandbox.executeInSandbox(sandboxLang as sandbox.Language, code, {
      timeout,
      mountWorkdir: true,
      readOnly: true,
    }, cwd, signal);

    const sandboxIndicator = result.sandboxed ? '[sandboxed:docker]' : '[unsandboxed]';
    const statusIndicator = result.success ? 'ok' : 'err';
    let output = `${sandboxIndicator} ${statusIndicator} [${language}]\n`;
    if (result.stdout) output += `Output:\n${result.stdout}\n`;
    if (result.stderr) output += `Errors:\n${result.stderr}\n`;
    if (!result.success && !result.stdout && !result.stderr) output += `Exit code: ${result.exitCode}\n`;
    output += `Duration: ${result.duration}ms`;
    return output;
  }

  if (strategy === 'native') {
    // Native OS sandbox path — write code to temp file and execute
    const fs = await import('fs');
    const os = await import('os');
    const pathMod = await import('path');
    const tempDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'calliope-native-'));
    const ext = language === 'python' ? 'py' : language === 'node' ? 'js' : 'sh';
    const codePath = pathMod.join(tempDir, `code.${ext}`);
    fs.writeFileSync(codePath, code);

    const cmd = language === 'python' ? `python3 "${codePath}"`
      : language === 'node' ? `node "${codePath}"`
      : `bash "${codePath}"`;

    const startTime = Date.now();
    const result = await sandbox.executeInNativeSandbox(cmd, cwd, {
      signal,
      timeout,
      readOnlyPaths: [tempDir],
    }).finally(() => {
      try { fs.rmSync(tempDir, { recursive: true }); } catch { /* ignore */ }
    });

    const duration = Date.now() - startTime;
    const sandboxIndicator = result.sandboxed ? `[sandboxed:${result.backend}]` : '[unsandboxed]';
    const statusIndicator = result.exitCode === 0 ? 'ok' : 'err';
    let output = `${sandboxIndicator} ${statusIndicator} [${language}]\n`;
    if (result.stdout) output += `Output:\n${result.stdout}\n`;
    if (result.stderr) output += `Errors:\n${result.stderr}\n`;
    if (result.exitCode !== 0 && !result.stdout && !result.stderr) output += `Exit code: ${result.exitCode}\n`;
    output += `Duration: ${duration}ms`;
    return output;
  }

  // Unsandboxed fallback (mode === 'off' or nothing available)
  const result = await sandbox.executeUnsafe(sandboxLang as sandbox.Language, code, timeout, signal);

  const statusIndicator = result.success ? 'ok' : 'err';
  let output = `[unsandboxed] ${statusIndicator} [${language}]\n`;
  if (result.stdout) output += `Output:\n${result.stdout}\n`;
  if (result.stderr) output += `Errors:\n${result.stderr}\n`;
  if (!result.success && !result.stdout && !result.stderr) output += `Exit code: ${result.exitCode}\n`;
  output += `Duration: ${result.duration}ms`;
  return output;
}

/**
 * Search the web using DuckDuckGo
 */
async function webSearch(query: string, numResults: number): Promise<string> {
  try {
    // Use DuckDuckGo HTML search (no API key needed)
    const encodedQuery = encodeURIComponent(query);
    const url = `https://html.duckduckgo.com/html/?q=${encodedQuery}`;

    const https = await import('https');

    return new Promise((resolve) => {
      const req = https.get(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; Calliope/1.0)',
        },
      }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          // Parse results from HTML
          const results: string[] = [];
          const linkRegex = /<a[^>]*class="result__a"[^>]*href="([^"]*)"[^>]*>([^<]*)/g;
          const snippetRegex = /<a[^>]*class="result__snippet"[^>]*>([^<]*)/g;

          let match;
          let snippetMatch;
          let i = 0;

          while ((match = linkRegex.exec(data)) !== null && i < numResults) {
            const href = match[1];
            const title = match[2]!.replace(/&amp;/g, '&').replace(/&#x27;/g, "'");

            // Get corresponding snippet
            snippetMatch = snippetRegex.exec(data);
            const snippet = snippetMatch
              ? snippetMatch[1]!.replace(/&amp;/g, '&').replace(/&#x27;/g, "'").substring(0, 150)
              : '';

            results.push(`${i + 1}. ${title}\n   ${snippet}\n   ${href}\n`);
            i++;
          }

          if (results.length === 0) {
            resolve(`No results found for: ${query}`);
          } else {
            resolve(`Web search results for "${query}":\n\n${results.join('\n')}`);
          }
        });
      });

      req.on('error', (err) => {
        resolve(`Search error: ${err.message}`);
      });

      req.setTimeout(10000, () => {
        req.destroy();
        resolve('Search timed out');
      });
    });
  } catch (err) {
    return `Search error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/**
 * Execute git commands safely
 */
// Tokenize git args supporting simple shell-style quoting so commit messages
// like  -m "fix: thing"  parse into two tokens.
function parseGitArgs(args: string): string[] {
  const tokens: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\S+)/g;
  let m;
  while ((m = re.exec(args)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]!);
  }
  return tokens;
}

// Single-quote each token so the final string is safe to pass through bash -c
// (what executeShell does). A single quote inside a single-quoted string is
// escaped as  '\''  .
function shellEscape(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

// Git-specific flags that cause arbitrary command execution even when passed
// without a shell (e.g. over SSH via upload-pack/receive-pack). Blocklisted
// because the shell-metachar strip used before did not catch them.
const DANGEROUS_GIT_FLAG_RE = /^(--upload-pack|--receive-pack|--exec|--config-env)(=|$)/;

async function executeGit(operation: string, args: string, cwd: string, signal?: AbortSignal): Promise<string> {
  const allowedOps = ['status', 'diff', 'log', 'branch', 'add', 'commit', 'push', 'pull', 'stash'];

  if (!allowedOps.includes(operation)) {
    return `Error: Unknown git operation: ${operation}. Allowed: ${allowedOps.join(', ')}`;
  }

  const tokens = parseGitArgs(args);
  for (const tok of tokens) {
    if (DANGEROUS_GIT_FLAG_RE.test(tok)) {
      return `Error: git flag "${tok.split('=')[0]}" is not allowed (RCE risk)`;
    }
    // ext:: remote protocol runs an arbitrary command on the client side.
    if (tok.startsWith('ext::')) {
      return 'Error: git "ext::" remote protocol is not allowed (RCE risk)';
    }
  }

  const quoted = tokens.map(shellEscape).join(' ');

  let command: string;
  switch (operation) {
    case 'status':
      command = 'git status --short';
      break;
    case 'diff':
      command = `git diff ${quoted}`.trim();
      break;
    case 'log':
      command = `git log --oneline -20 ${quoted}`.trim();
      break;
    case 'branch':
      command = `git branch ${quoted}`.trim();
      break;
    case 'add':
      command = tokens.length ? `git add ${quoted}` : 'git add .';
      break;
    case 'commit':
      if (!tokens.includes('-m')) {
        return 'Error: commit requires -m "message"';
      }
      command = `git commit ${quoted}`.trim();
      break;
    case 'push':
      command = `git push ${quoted}`.trim();
      break;
    case 'pull':
      command = `git pull ${quoted}`.trim();
      break;
    case 'stash':
      command = `git stash ${quoted}`.trim();
      break;
    default:
      return `Unknown operation: ${operation}`;
  }

  return executeShell(command, cwd, 30000, undefined, signal);
}

/**
 * Generate a Mermaid diagram
 */
function generateMermaidDiagram(type: string, content: string, title?: string): string {
  const header = title ? `---\ntitle: ${title}\n---\n` : '';

  // Map type to Mermaid syntax
  const typeMap: Record<string, string> = {
    'flowchart': 'flowchart TD',
    'sequence': 'sequenceDiagram',
    'class': 'classDiagram',
    'state': 'stateDiagram-v2',
    'er': 'erDiagram',
    'gantt': 'gantt',
    'pie': 'pie',
  };

  const diagramType = typeMap[type] || 'flowchart TD';

  const diagram = `\`\`\`mermaid
${header}${diagramType}
${content}
\`\`\``;

  return `MERMAID_DIAGRAM:\n${diagram}\n\nTo view this diagram, paste the mermaid code into https://mermaid.live or a markdown viewer that supports Mermaid.`;
}

/**
 * Edit a file by replacing an exact string (in-place edit).
 * Supports single-occurrence enforcement or replace_all mode.
 */
async function editFile(
  filePath: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
  cwd: string,
  anchorHash?: string,
  fsDelegate?: FsDelegate,
): Promise<string> {
  const absPath = validatePath(filePath, cwd);

  let content: string;
  if (fsDelegate?.readTextFile) {
    // Client-side fs: edit against the editor's current buffer, not disk.
    content = await fsDelegate.readTextFile(absPath);
  } else {
    if (!fs.existsSync(absPath)) {
      throw new Error(`File not found: ${absPath}`);
    }

    const stats = fs.statSync(absPath);
    if (stats.isDirectory()) {
      throw new Error(`Path is a directory: ${absPath}`);
    }

    content = fs.readFileSync(absPath, 'utf-8');
  }

  // Persist the edited content through the delegate when available, else disk.
  const writeUpdated = async (updated: string): Promise<void> => {
    if (fsDelegate?.writeTextFile) {
      await fsDelegate.writeTextFile(absPath, updated);
    } else {
      fs.writeFileSync(absPath, updated);
    }
  };

  // Stale-view protection (feature 4): if the caller supplied an anchor_hash, it
  // must match the file's current content. A mismatch means the model is acting
  // on an out-of-date view — fail loudly and tell it to re-read. Absent hash =
  // no check (inert for cloud providers, which never see the param).
  if (anchorHash !== undefined) {
    const currentHash = computeAnchorHash(content);
    if (anchorHash !== currentHash) {
      throw new Error(
        `anchor_hash mismatch: file has changed since you read it (you sent "${anchorHash}", current is "${currentHash}"). Re-read ${filePath} before editing.`,
      );
    }
  }

  // Helper to build a compact edit diff from old_string/new_string (#119)
  const buildEditDiff = (oldStr: string, newStr: string, fPath: string, count: number): string => {
    const DIFF_CAP = 50;
    const label = count === 1 ? '1 occurrence' : `${count} occurrences`;
    const header = `[edited: ${fPath} — replaced ${label}]\n${'─'.repeat(Math.min(fPath.length + 10, 60))}`;
    const oldLines = oldStr.split('\n');
    const newLines = newStr.split('\n');
    const diffParts: string[] = [
      `--- a/${fPath}`,
      `+++ b/${fPath}`,
    ];
    let lineCount = 0;
    let truncated = false;
    for (const line of oldLines) {
      if (lineCount >= DIFF_CAP) { truncated = true; break; }
      diffParts.push(`-${line}`);
      lineCount++;
    }
    if (!truncated) {
      for (const line of newLines) {
        if (lineCount >= DIFF_CAP) { truncated = true; break; }
        diffParts.push(`+${line}`);
        lineCount++;
      }
    }
    if (truncated) diffParts.push(`... (diff truncated at ${DIFF_CAP} lines)`);
    return `${header}\n${diffParts.join('\n')}`;
  };

  const findOccurrenceLines = (text: string, needle: string): number[] => {
    if (!needle) return [];
    const lines: number[] = [];
    let pos = 0;
    while ((pos = text.indexOf(needle, pos)) !== -1) {
      let lineNo = 1;
      for (let i = 0; i < pos; i++) {
        if (text.charCodeAt(i) === 10) lineNo++;
      }
      lines.push(lineNo);
      pos += needle.length;
      if (lines.length >= 10) break;
    }
    return lines;
  };

  const diagnoseNotFound = (text: string, needle: string): string => {
    const firstNonEmpty = needle.split('\n').map(l => l.trim()).find(l => l.length > 0);
    if (!firstNonEmpty) return '';
    const fileLines = text.split('\n');
    const matches: string[] = [];
    for (let i = 0; i < fileLines.length; i++) {
      if (fileLines[i]!.trim().includes(firstNonEmpty)) {
        const start = Math.max(0, i - 1);
        const end = Math.min(fileLines.length, i + 2);
        const snippet = fileLines.slice(start, end).map((l, idx) => `  ${start + idx + 1}: ${l}`).join('\n');
        matches.push(snippet);
        if (matches.length >= 2) break;
      }
    }
    if (matches.length === 0) return '';
    return `\nClosest matching lines in ${filePath} (check indentation/whitespace or re-read):\n${matches.join('\n  ---\n')}`;
  };

  if (replaceAll) {
    const count = (content.split(oldString).length - 1);
    if (count === 0) {
      throw new Error(`old_string not found in file: ${absPath}${diagnoseNotFound(content, oldString)}`);
    }
    // Callback form avoids JS String.prototype.replace interpreting $&, $1, $$ in newString.
    const updated = content.replaceAll(oldString, () => newString);
    await writeUpdated(updated);
    return buildEditDiff(oldString, newString, filePath, count);
  }

  // Count occurrences
  const occurrences = content.split(oldString).length - 1;
  if (occurrences === 0) {
    throw new Error(`old_string not found in file: ${absPath}${diagnoseNotFound(content, oldString)}`);
  }
  if (occurrences > 1) {
    const matchLines = findOccurrenceLines(content, oldString);
    const lineNote = matchLines.length ? ` (at lines ${matchLines.join(', ')})` : '';
    throw new Error(
      `old_string matches ${occurrences} occurrences${lineNote} — use replace_all: true or make it more specific`,
    );
  }

  // Callback form avoids JS String.prototype.replace interpreting $&, $1, $$ in newString.
  const updated = content.replace(oldString, () => newString);
  await writeUpdated(updated);
  return buildEditDiff(oldString, newString, filePath, 1);
}

/**
 * Apply multiple non-overlapping exact-string replacements to a file atomically.
 * Validates every hunk against the original content before modifying disk.
 */
async function editFileBatch(
  filePath: string,
  hunks: Array<{ oldString: string; newString: string; replaceAll: boolean }>,
  cwd: string,
  anchorHash?: string,
  fsDelegate?: FsDelegate,
): Promise<string> {
  const absPath = validatePath(filePath, cwd);

  let content: string;
  if (fsDelegate?.readTextFile) {
    content = await fsDelegate.readTextFile(absPath);
  } else {
    if (!fs.existsSync(absPath)) throw new Error(`File not found: ${absPath}`);
    const stats = fs.statSync(absPath);
    if (stats.isDirectory()) throw new Error(`Path is a directory: ${absPath}`);
    content = fs.readFileSync(absPath, 'utf-8');
  }

  if (anchorHash !== undefined) {
    const currentHash = computeAnchorHash(content);
    if (anchorHash !== currentHash) {
      throw new Error(
        `anchor_hash mismatch: file has changed since you read it (you sent "${anchorHash}", current is "${currentHash}"). Re-read ${filePath} before editing.`,
      );
    }
  }

  const lineOf = (pos: number): number => {
    let lineNo = 1;
    for (let i = 0; i < pos; i++) {
      if (content.charCodeAt(i) === 10) lineNo++;
    }
    return lineNo;
  };

  const diagnose = (needle: string): string => {
    const first = needle.split('\n').map(l => l.trim()).find(l => l.length > 0);
    if (!first) return '';
    const fileLines = content.split('\n');
    for (let i = 0; i < fileLines.length; i++) {
      if (fileLines[i]!.trim().includes(first)) {
        const start = Math.max(0, i - 1);
        const end = Math.min(fileLines.length, i + 2);
        return ` (closest: lines ${start + 1}-${end}: ${fileLines.slice(start, end).map(l => l.trim()).join(' | ')})`;
      }
    }
    return '';
  };

  interface Span { start: number; end: number; newString: string; hunkIndex: number }
  const spans: Span[] = [];
  const errors: string[] = [];

  for (let i = 0; i < hunks.length; i++) {
    const { oldString, newString, replaceAll } = hunks[i]!;
    if (!oldString) {
      errors.push(`edits[${i}]: old_string must not be empty`);
      continue;
    }
    const positions: number[] = [];
    let pos = 0;
    while ((pos = content.indexOf(oldString, pos)) !== -1) {
      positions.push(pos);
      pos += oldString.length;
    }
    if (positions.length === 0) {
      errors.push(`edits[${i}]: old_string not found${diagnose(oldString)}`);
    } else if (positions.length > 1 && !replaceAll) {
      const lines = positions.slice(0, 10).map(lineOf);
      errors.push(`edits[${i}]: matches ${positions.length} occurrences (at lines ${lines.join(', ')}) — use replace_all: true or make old_string more specific`);
    } else {
      for (const p of positions) {
        spans.push({ start: p, end: p + oldString.length, newString, hunkIndex: i });
      }
    }
  }

  // Sort spans by start ascending and check for overlaps
  spans.sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i]!.start < spans[i - 1]!.end) {
      errors.push(`edits[${spans[i - 1]!.hunkIndex}] and edits[${spans[i]!.hunkIndex}] overlap; combine them into one edit`);
    }
  }

  if (errors.length > 0) {
    throw new Error(`Atomic edit_file aborted (no changes written to ${filePath}):\n- ${errors.join('\n- ')}`);
  }

  // Apply from back to front so earlier offsets remain exact (and never interpret $&, $1, $$)
  let updated = content;
  for (let i = spans.length - 1; i >= 0; i--) {
    const s = spans[i]!;
    updated = updated.slice(0, s.start) + s.newString + updated.slice(s.end);
  }

  if (fsDelegate?.writeTextFile) {
    await fsDelegate.writeTextFile(absPath, updated);
  } else {
    fs.writeFileSync(absPath, updated);
  }

  const label = spans.length === 1 ? '1 replacement' : `${spans.length} replacements across ${hunks.length} edit${hunks.length === 1 ? '' : 's'}`;
  return `[edited: ${filePath} — applied ${label}]`;
}

/**
 * Convert a glob pattern to a RegExp.
 * Supports: *, **, ?, {a,b} syntax.
 */
function globToRegex(pattern: string): RegExp {
  let regexStr = '';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // ** matches any path segment including slashes
        regexStr += '.*';
        i += 2;
        // Consume optional trailing slash
        if (pattern[i] === '/') i++;
      } else {
        // * matches anything except /
        regexStr += '[^/]*';
        i++;
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
      i++;
    } else if (ch === '{') {
      // {a,b,c} → (a|b|c)
      const end = pattern.indexOf('}', i);
      if (end === -1) {
        regexStr += '\\{';
        i++;
      } else {
        const options = pattern.slice(i + 1, end).split(',').map(s => s.replace(/[.+^$[\]\\(){}|]/g, '\\$&'));
        regexStr += `(?:${options.join('|')})`;
        i = end + 1;
      }
    } else if ('.+^$[]\\(){}|'.includes(ch)) {
      regexStr += '\\' + ch;
      i++;
    } else {
      regexStr += ch;
      i++;
    }
  }
  return new RegExp(`^${regexStr}$`);
}

/**
 * Recursively walk a directory and collect all file paths relative to the base.
 */
// Directories that are almost always noise when searching a project tree.
// Keeping this list small and hardcoded (rather than parsing .gitignore) avoids
// both performance cliffs on large monorepos and accidental scans of vendored
// secrets in node_modules. Users who need to search these can use the shell tool.
const WALK_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
  'target',   // rust
  '.gradle',
  '.idea',
  '.vscode',
]);

/** Maximum directory recursion depth before walkDir stops descending (#154). */
const WALK_MAX_DEPTH = 40;
/** Maximum number of entries walkDir will collect before it stops (#154). */
const WALK_MAX_ENTRIES = 100000;

/**
 * Recursively collect file paths under `dir` (relative to `base`).
 *
 * Hardened (#154): bounded recursion depth, a per-walk Set of visited real
 * directory paths to guard against directory cycles (bind mounts / hardlinks /
 * any future symlink-follow), and a cap on the total number of collected
 * entries. `depth` and `visited` are internal accumulators.
 */
async function walkDir(
  dir: string,
  base: string,
  results: string[],
  signal?: AbortSignal,
  depth: number = 0,
  visited: Set<string> = new Set(),
): Promise<void> {
  throwIfCancelled(signal);
  if (depth > WALK_MAX_DEPTH) return;
  if (results.length >= WALK_MAX_ENTRIES) return;

  // Guard against directory cycles by tracking canonical (real) paths.
  let realDir: string;
  try {
    realDir = await fs.promises.realpath(dir);
  } catch {
    return;
  }
  if (visited.has(realDir)) return;
  visited.add(realDir);

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    throwIfCancelled(signal);
    if (results.length >= WALK_MAX_ENTRIES) return;
    if (entry.isDirectory() && WALK_IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    const relPath = path.relative(base, fullPath);
    if (entry.isDirectory()) {
      await walkDir(fullPath, base, results, signal, depth + 1, visited);
    } else {
      results.push(relPath);
    }
  }
}

/**
 * Find files matching a glob pattern.
 */
async function globFiles(pattern: string, searchCwd: string, signal?: AbortSignal): Promise<string> {
  throwIfCancelled(signal);
  const absCwd = path.isAbsolute(searchCwd)
    ? path.resolve(searchCwd)
    : path.resolve(searchCwd);

  let exists = false;
  try {
    exists = (await fs.promises.stat(absCwd)).isDirectory();
  } catch {
    exists = false;
  }
  if (!exists) {
    throw new Error(`Directory not found: ${absCwd}`);
  }

  const regex = globToRegex(pattern);

  const allFiles: string[] = [];
  await walkDir(absCwd, absCwd, allFiles, signal);
  throwIfCancelled(signal);

  // Normalize to forward slashes for matching (glob convention)
  const matched = allFiles
    .filter(f => regex.test(f.replace(/\\/g, '/')))
    .sort();

  if (matched.length === 0) {
    return `No files matched pattern: ${pattern}`;
  }

  const MAX_GLOB_RESULTS = 500;
  if (matched.length > MAX_GLOB_RESULTS) {
    return `${matched.slice(0, MAX_GLOB_RESULTS).join('\n')}\n... (${matched.length - MAX_GLOB_RESULTS} more files; narrow your pattern)`;
  }

  return matched.join('\n');
}

/**
 * Scan a single file line-by-line and push matching lines into `results`,
 * without holding the entire file in memory (#154).
 *
 * Reads the file in fixed-size chunks, emits complete lines as they are found,
 * and stops as soon as `results` reaches `maxResults`.
 */
function grepFileStreaming(
  filePath: string,
  regex: RegExp,
  relPath: string,
  results: string[],
  maxResults: number,
): void {
  const CHUNK_SIZE = 64 * 1024;
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    return;
  }

  try {
    // StringDecoder buffers partial multi-byte UTF-8 sequences that straddle a
    // chunk boundary, so lines decode correctly across reads.
    const decoder = new StringDecoder('utf-8');
    const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
    let leftover = '';
    let lineNo = 0;
    let bytesRead: number;

    try {
      do {
        bytesRead = fs.readSync(fd, buffer, 0, CHUNK_SIZE, null);
        if (bytesRead <= 0) break;
        const text = leftover + decoder.write(buffer.subarray(0, bytesRead));
        const parts = text.split('\n');
        // The last element may be a partial line; carry it to the next chunk.
        leftover = parts.pop() ?? '';
        for (const line of parts) {
          lineNo++;
          if (regex.test(line)) {
            results.push(`${relPath}:${lineNo}: ${line}`);
            if (results.length >= maxResults) return;
          }
        }
      } while (bytesRead > 0);
    } catch {
      // Unreadable file (e.g. EISDIR, binary read error) — skip it, mirroring
      // the previous readFileSync try/catch behavior.
      return;
    }

    // Flush any bytes the decoder was still holding.
    leftover += decoder.end();

    // Final partial line (file not ending in newline).
    if (leftover.length > 0) {
      lineNo++;
      if (regex.test(leftover) && results.length < maxResults) {
        results.push(`${relPath}:${lineNo}: ${leftover}`);
      }
    }
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Search file contents using a regex pattern (or literal string fallback).
 */
async function grepFiles(
  pattern: string,
  searchPath: string,
  cwd: string,
  globPattern: string | undefined,
  caseInsensitive: boolean,
  signal?: AbortSignal,
): Promise<string> {
  throwIfCancelled(signal);
  // Resolve search path relative to cwd
  const absSearchPath = path.isAbsolute(searchPath)
    ? path.resolve(searchPath)
    : path.resolve(cwd, searchPath);

  // Validate access
  try {
    validatePath(absSearchPath, cwd);
  } catch {
    throw new Error(`Access denied: ${searchPath} is outside allowed scope`);
  }

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(absSearchPath);
  } catch {
    throw new Error(`Path not found: ${absSearchPath}`);
  }

  // Build the regex, fallback to literal if invalid
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, caseInsensitive ? 'i' : '');
  } catch {
    // Treat as literal string
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    regex = new RegExp(escaped, caseInsensitive ? 'i' : '');
  }

  // Collect files to search
  let filesToSearch: string[];
  if (stat.isFile()) {
    filesToSearch = [absSearchPath];
  } else {
    const all: string[] = [];
    await walkDir(absSearchPath, absSearchPath, all, signal);
    filesToSearch = all.map(f => path.join(absSearchPath, f));
  }

  // Apply glob filter if provided
  if (globPattern) {
    const globRegex = globToRegex(globPattern);
    filesToSearch = filesToSearch.filter(f => {
      const basename = path.basename(f);
      return globRegex.test(basename) || globRegex.test(f.replace(/\\/g, '/'));
    });
  }

  const results: string[] = [];
  const MAX_RESULTS = 200;

  for (let idx = 0; idx < filesToSearch.length; idx++) {
    throwIfCancelled(signal);
    if (results.length >= MAX_RESULTS) break;
    // Periodically yield to the event loop so UI rendering and Ctrl+C stay responsive
    if (idx > 0 && idx % 64 === 0) await new Promise<void>(r => setImmediate(r));
    const filePath = filesToSearch[idx]!;

    try {
      const fileStat = await fs.promises.stat(filePath);
      if (!fileStat.isFile()) continue; // skip dirs / symlinked dirs / sockets
      if (fileStat.size > 5 * 1024 * 1024) continue; // skip files > 5MB
    } catch {
      continue;
    }

    const relPath = path.relative(cwd, filePath);
    grepFileStreaming(filePath, regex, relPath, results, MAX_RESULTS);
  }

  if (results.length === 0) {
    return 'No matches found';
  }

  let output = results.join('\n');
  if (results.length >= MAX_RESULTS) {
    output += `\n(results truncated at ${MAX_RESULTS} matches)`;
  }
  return output;
}
