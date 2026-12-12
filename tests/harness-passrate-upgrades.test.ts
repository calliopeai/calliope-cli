import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { executeTool, TOOLS } from '../src/tools.js';
import { resetScope } from '../src/scope.js';
import { toOpenAIMessages } from '../src/providers/openai.js';
import { getSystemPrompt } from '../src/types.js';

describe('harness pass-rate upgrades', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calliope-harness-upgrades-'));
    resetScope(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    resetScope(process.cwd());
    vi.unstubAllEnvs();
  });

  it('exposes shell timeout_ms and read_file line-range/image schema', () => {
    const shellTool = TOOLS.find(t => t.name === 'shell');
    expect(shellTool?.parameters.properties).toHaveProperty('timeout_ms');

    const readTool = TOOLS.find(t => t.name === 'read_file');
    expect(readTool?.parameters.properties).toHaveProperty('start_line');
    expect(readTool?.parameters.properties).toHaveProperty('end_line');
    expect(readTool?.description).toContain('png');
  });

  it('reads PNG images as multimodal tool_result content blocks', async () => {
    // 1x1 transparent PNG
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
      'base64',
    );
    const imgPath = path.join(tmpDir, 'board.png');
    fs.writeFileSync(imgPath, pngBytes);

    const res = await executeTool(
      { id: 'call-img', name: 'read_file', arguments: { path: 'board.png' } },
      tmpDir,
    );
    expect(res.isError).toBeFalsy();
    expect(res.result).toContain('[image: board.png (image/png');
    expect(Array.isArray(res.content)).toBe(true);
    const blocks = res.content as Array<{ type: string; mediaType?: string; data?: string }>;
    expect(blocks[0]?.type).toBe('text');
    expect(blocks[1]).toMatchObject({
      type: 'image',
      mediaType: 'image/png',
      data: pngBytes.toString('base64'),
    });

    // OpenAI chat-completions serializer keeps text summary without dumping base64.
    const oai = toOpenAIMessages([
      { role: 'tool', toolCallId: 'call-img', content: res.content! },
    ]);
    expect(oai[0]?.content).toContain('[image: board.png');
    expect(String(oai[0]?.content)).not.toContain('iVBORw0KGgo');
  });

  it('supports start_line and end_line slicing in read_file', async () => {
    const textPath = path.join(tmpDir, 'lines.txt');
    fs.writeFileSync(textPath, ['L1', 'L2', 'L3', 'L4', 'L5'].join('\n'));

    const res = await executeTool(
      { id: 'call-slice', name: 'read_file', arguments: { path: 'lines.txt', start_line: 2, end_line: 4 } },
      tmpDir,
    );
    expect(res.isError).toBeFalsy();
    expect(res.result).toContain('lines 2-4 of 5');
    expect(res.result).toContain('L2\nL3\nL4');
    expect(res.result).not.toContain('L1');
    expect(res.result).not.toContain('L5');
  });

  it('preserves head and tail on large shell output so trailing errors stay visible', async () => {
    const res = await executeTool(
      {
        id: 'call-big',
        name: 'shell',
        arguments: {
          command: `node -e "console.log('HEAD_MARKER'); console.log('x'.repeat(40000)); console.log('TAIL_ERROR_MARKER');"`,
          timeout_ms: 15000,
        },
      },
      tmpDir,
    );
    expect(res.isError).toBeFalsy();
    expect(res.result).toContain('HEAD_MARKER');
    expect(res.result).toContain('TAIL_ERROR_MARKER');
    expect(res.result).toContain('chars omitted');
  });

  it('honors per-call shell timeout_ms', async () => {
    const started = Date.now();
    const res = await executeTool(
      {
        id: 'call-timeout',
        name: 'shell',
        arguments: { command: 'sleep 5', timeout_ms: 1000 },
      },
      tmpDir,
    );
    const elapsed = Date.now() - started;
    // Must terminate well before the 5s sleep finishes (both Seatbelt and unsandboxed paths).
    expect(elapsed).toBeLessThan(3500);
    expect(res.isError === true || /timed out|exit code/i.test(res.result)).toBe(true);
  });

  it('includes verification and exact-path discipline in cloud system prompt', () => {
    const prompt = getSystemPrompt();
    expect(prompt).toContain('exact file paths');
    expect(prompt).toContain('timeout_ms');
    expect(prompt).toContain('edge cases');
  });

  it('preserves literal $&, $1, $$ replacement patterns in edit_file', async () => {
    const scriptPath = path.join(tmpDir, 'script.sh');
    fs.writeFileSync(scriptPath, 'echo PLACEHOLDER\n');
    const res = await executeTool(
      {
        id: 'call-dollar',
        name: 'edit_file',
        arguments: {
          path: 'script.sh',
          old_string: 'PLACEHOLDER',
          new_string: '"$1" "$$" "$&" "$`"',
        },
      },
      tmpDir,
    );
    expect(res.isError).toBeFalsy();
    expect(fs.readFileSync(scriptPath, 'utf-8')).toBe('echo "$1" "$$" "$&" "$`"\n');
  });

  it('reports occurrence line numbers and closest lines on edit_file mismatch', async () => {
    const filePath = path.join(tmpDir, 'multi.txt');
    fs.writeFileSync(filePath, 'alpha\n  beta target\ngamma\n  beta target\n');

    const dup = await executeTool(
      {
        id: 'call-dup',
        name: 'edit_file',
        arguments: { path: 'multi.txt', old_string: 'beta target', new_string: 'replaced' },
      },
      tmpDir,
    );
    expect(dup.isError).toBe(true);
    expect(dup.result).toContain('at lines 2, 4');

    const miss = await executeTool(
      {
        id: 'call-miss',
        name: 'edit_file',
        arguments: { path: 'multi.txt', old_string: '    beta target\nnonexistent', new_string: 'x' },
      },
      tmpDir,
    );
    expect(miss.isError).toBe(true);
    expect(miss.result).toContain('Closest matching lines');
    expect(miss.result).toContain('2:   beta target');
  });

  it('truncates huge unsliced read_file responses to head and tail with line-slice guidance', async () => {
    const bigPath = path.join(tmpDir, 'huge.log');
    fs.writeFileSync(bigPath, `START_LOG\n${'A'.repeat(100_000)}\nEND_LOG\n`);
    const res = await executeTool(
      {
        id: 'call-huge-read',
        name: 'read_file',
        arguments: { path: 'huge.log' },
      },
      tmpDir,
    );
    expect(res.isError).toBeFalsy();
    expect(res.result).toContain('START_LOG');
    expect(res.result).toContain('END_LOG');
    expect(res.result).toContain('start_line and end_line');
  });
});
