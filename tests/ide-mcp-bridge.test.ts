import * as fs from 'node:fs';
import { createServer } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import {
  initHeadlessMcpBridge,
  getHeadlessMcpTools,
  isHeadlessMcpTool,
  executeHeadlessMcpTool,
  isLoopbackHttpUrl,
  resetHeadlessMcpBridge,
} from '../src/ide-mcp-bridge.js';

describe('ide-mcp-bridge', () => {
  afterEach(() => {
    resetHeadlessMcpBridge();
  });

  it('accepts only loopback HTTP(S) URLs for CALLIOPE_IDE_MCP_URL', () => {
    expect(isLoopbackHttpUrl('http://127.0.0.1:43210/mcp')).toBe(true);
    expect(isLoopbackHttpUrl('http://localhost:43210/mcp')).toBe(true);
    expect(isLoopbackHttpUrl('http://169.254.169.254/latest')).toBe(false);
    expect(isLoopbackHttpUrl('https://evil.example/mcp')).toBe(false);
    expect(isLoopbackHttpUrl('file:///etc/passwd')).toBe(false);
  });

  it('auto-connects to loopback IDE MCP bridge with Bearer token and executes tools', async () => {
    const token = 'test-secret-token-123';
    const server = createServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params?: Record<string, unknown> };
      res.writeHead(200, { 'content-type': 'application/json' });
      if (body.method === 'tools/list') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'vscode_get_diagnostics',
                  description: 'Query live LSP diagnostics',
                  inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
                },
              ],
            },
          })
        );
        return;
      }
      if (body.method === 'tools/call') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [{ type: 'text', text: `called:${String(body.params?.name)}` }],
            },
          })
        );
      }
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-mcp-'));

    try {
      const count = await initHeadlessMcpBridge(tmp, {
        homeDir: tmp,
        env: {
          CALLIOPE_IDE_MCP_URL: `http://127.0.0.1:${port}/mcp`,
          CALLIOPE_IDE_MCP_TOKEN: token,
        },
      });
      expect(count).toBe(1);
      expect(isHeadlessMcpTool('vscode_get_diagnostics')).toBe(true);
      expect(getHeadlessMcpTools().map((t) => t.name)).toEqual(['vscode_get_diagnostics']);

      const res = await executeHeadlessMcpTool({
        id: 'tc-1',
        name: 'vscode_get_diagnostics',
        arguments: { path: 'src/app.ts' },
      });
      expect(res.isError).toBe(false);
      expect(res.result).toBe('called:vscode_get_diagnostics');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
