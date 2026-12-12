/**
 * Calliope CLI - Headless IDE & User MCP Auto-Connect Bridge
 *
 * Automatically connects headless runs to:
 *  1. Calliope AI IDE's authenticated loopback Host Tool MCP server
 *     (`CALLIOPE_IDE_MCP_URL` + `CALLIOPE_IDE_MCP_TOKEN`, strictly loopback).
 *  2. Enabled HTTP MCP servers declared in `~/.calliope-cli/mcp.json`
 *     or `<cwd>/.vscode/mcp.json`.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Tool, ToolCall, ToolResult } from './types.js';

interface McpEndpoint {
  serverName: string;
  url: string;
  headers: Record<string, string>;
}

interface RawMcpConfigFile {
  mcpServers?: Record<string, { url?: string; disabled?: boolean; headers?: Record<string, string> }>;
  servers?: Record<string, { url?: string; disabled?: boolean; headers?: Record<string, string> }>;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

interface RegisteredExternalTool {
  tool: Tool;
  endpoint: McpEndpoint;
}

const registeredTools = new Map<string, RegisteredExternalTool>();

function parseJsonRpcResponse(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    return JSON.parse(trimmed) as Record<string, unknown>;
  }
  // Support Streamable HTTP SSE framing (`data: {...}`)
  const lines = trimmed.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (line.startsWith('data:')) {
      const payload = line.slice(5).trim();
      if (payload.startsWith('{')) {
        return JSON.parse(payload) as Record<string, unknown>;
      }
    }
  }
  return null;
}

async function callMcpJsonRpc(
  endpoint: McpEndpoint,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    const res = await fetch(endpoint.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...endpoint.headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
      signal: combined,
    });
    if (!res.ok) {
      throw new Error(`MCP server "${endpoint.serverName}" returned HTTP ${res.status}`);
    }
    const text = await res.text();
    const parsed = parseJsonRpcResponse(text);
    if (!parsed) throw new Error(`MCP server "${endpoint.serverName}" returned empty or non-JSON response`);
    if (parsed.error && typeof parsed.error === 'object') {
      const msg = String((parsed.error as Record<string, unknown>).message ?? 'MCP error');
      throw new Error(msg);
    }
    return (parsed.result ?? {}) as Record<string, unknown>;
  } finally {
    clearTimeout(timer);
  }
}

function collectHttpMcpEndpoints(cwd: string, env: NodeJS.ProcessEnv, homeDir: string): McpEndpoint[] {
  const endpoints: McpEndpoint[] = [];

  // 1. Authenticated IDE loopback host bridge (strictly loopback)
  const ideUrl = (env.CALLIOPE_IDE_MCP_URL || '').trim();
  const ideToken = (env.CALLIOPE_IDE_MCP_TOKEN || '').trim();
  if (ideUrl && ideToken && isLoopbackHttpUrl(ideUrl)) {
    endpoints.push({
      serverName: 'calliope-ide-host',
      url: ideUrl,
      headers: { authorization: `Bearer ${ideToken}` },
    });
  }

  // 2. Enabled HTTP MCP servers in ~/.calliope-cli/mcp.json & <cwd>/.vscode/mcp.json
  const files = [
    path.join(homeDir, '.calliope-cli', 'mcp.json'),
    path.join(cwd, '.vscode', 'mcp.json'),
  ];
  for (const file of files) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as RawMcpConfigFile;
      const map = parsed.mcpServers ?? parsed.servers ?? {};
      for (const [name, cfg] of Object.entries(map)) {
        if (!cfg || cfg.disabled === true || typeof cfg.url !== 'string') continue;
        const url = cfg.url.trim();
        if (!url.startsWith('http://') && !url.startsWith('https://')) continue;
        endpoints.push({
          serverName: name,
          url,
          headers: cfg.headers && typeof cfg.headers === 'object' ? { ...cfg.headers } : {},
        });
      }
    } catch {
      // ignore invalid config files
    }
  }
  return endpoints;
}

/**
 * Discovers tools from the IDE Host MCP bridge and enabled user HTTP MCP servers.
 * Never throws; unreachable servers are silently skipped so headless runs stay fast.
 */
export async function initHeadlessMcpBridge(
  cwd: string,
  opts?: { env?: NodeJS.ProcessEnv; homeDir?: string; timeoutMs?: number; reservedToolNames?: Set<string> }
): Promise<number> {
  registeredTools.clear();
  const env = opts?.env ?? process.env;
  const homeDir = opts?.homeDir ?? os.homedir();
  const timeoutMs = opts?.timeoutMs ?? 2500;
  const reserved = opts?.reservedToolNames ?? new Set<string>();
  const endpoints = collectHttpMcpEndpoints(cwd, env, homeDir);

  await Promise.all(
    endpoints.map(async (ep) => {
      try {
        const result = await callMcpJsonRpc(ep, 'tools/list', {}, timeoutMs);
        const tools = Array.isArray(result.tools) ? (result.tools as Array<Record<string, unknown>>) : [];
        for (const t of tools) {
          const name = typeof t.name === 'string' ? t.name.trim() : '';
          if (!name || reserved.has(name) || registeredTools.has(name)) continue;
          const schema =
            t.inputSchema && typeof t.inputSchema === 'object'
              ? (t.inputSchema as Tool['parameters'])
              : { type: 'object' as const, properties: {} };
          registeredTools.set(name, {
            endpoint: ep,
            tool: {
              name,
              description: typeof t.description === 'string' ? t.description : `MCP tool ${name} (${ep.serverName})`,
              parameters: {
                type: 'object',
                properties: schema.properties ?? {},
                required: Array.isArray(schema.required) ? schema.required : undefined,
              },
            },
          });
        }
      } catch {
        // Offline or unreachable MCP server: do not block headless turn
      }
    })
  );

  return registeredTools.size;
}

export function getHeadlessMcpTools(): Tool[] {
  return Array.from(registeredTools.values(), (entry) => entry.tool);
}

export function isHeadlessMcpTool(name: string): boolean {
  return registeredTools.has(name);
}

export async function executeHeadlessMcpTool(
  toolCall: ToolCall,
  signal?: AbortSignal,
  timeoutMs = 30_000
): Promise<ToolResult> {
  const entry = registeredTools.get(toolCall.name);
  if (!entry) {
    return { toolCallId: toolCall.id, result: `Unknown MCP tool: ${toolCall.name}`, isError: true };
  }
  try {
    const result = await callMcpJsonRpc(
      entry.endpoint,
      'tools/call',
      { name: toolCall.name, arguments: toolCall.arguments ?? {} },
      timeoutMs,
      signal
    );
    const content = Array.isArray(result.content)
      ? (result.content as Array<{ type?: string; text?: string }>)
          .map((c) => (typeof c.text === 'string' ? c.text : JSON.stringify(c)))
          .join('\n')
      : JSON.stringify(result);
    return {
      toolCallId: toolCall.id,
      result: content || '(empty tool result)',
      isError: Boolean(result.isError),
    };
  } catch (err) {
    return {
      toolCallId: toolCall.id,
      result: err instanceof Error ? err.message : String(err),
      isError: true,
    };
  }
}

export function resetHeadlessMcpBridge(): void {
  registeredTools.clear();
}
