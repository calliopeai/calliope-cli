import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { classifyError } from '../src/errors.js';
import { executeTool, TOOLS } from '../src/tools.js';
import { resetScope } from '../src/scope.js';
import { getSystemPrompt } from '../src/types.js';
import { parseHeadlessResume } from '../src/headless.js';

describe('harness consistency upgrades', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calliope-consistency-'));
    resetScope(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    resetScope(process.cwd());
  });

  describe('error classification & retry-after headers', () => {
    it('extracts retry-after seconds from Fetch Headers on 429 errors', () => {
      const err = Object.assign(new Error('429 rate limit exceeded'), {
        status: 429,
        headers: new Headers({ 'retry-after': '4' }),
      });
      const classified = classifyError(err);
      expect(classified.category).toBe('rate_limit');
      expect(classified.retryable).toBe(true);
      expect(classified.retryAfterMs).toBe(4000);
    });

    it('extracts retry-after-ms from plain header objects on 429 errors', () => {
      const err = Object.assign(new Error('429 Too Many Requests'), {
        status: 429,
        headers: { 'Retry-After-Ms': '1750' },
      });
      const classified = classifyError(err);
      expect(classified.category).toBe('rate_limit');
      expect(classified.retryAfterMs).toBe(1750);
    });

    it('classifies HTTP 529 overloaded_error as retryable server error', () => {
      const err = Object.assign(new Error('529 {"type":"overloaded_error","message":"Overloaded"}'), {
        status: 529,
        headers: new Headers({ 'retry-after': '3' }),
      });
      const classified = classifyError(err);
      expect(classified.category).toBe('server');
      expect(classified.retryable).toBe(true);
      expect(classified.retryAfterMs).toBe(3000);
    });
  });

  describe('shell background process handling', () => {
    it('does not hang until timeout when a backgrounded process inherits stdout/stderr', async () => {
      const started = Date.now();
      const res = await executeTool(
        {
          id: 'call-bg',
          name: 'shell',
          arguments: {
            command: '(sleep 6) &\necho BG_STARTED',
            timeout_ms: 8000,
          },
        },
        tmpDir,
      );
      const elapsed = Date.now() - started;
      expect(res.isError).toBeFalsy();
      expect(res.result).toContain('BG_STARTED');
      expect(elapsed).toBeLessThan(3500);
    });

    it('closes stdin (immediate EOF) and sets non-interactive env defaults to prevent apt/git hangs', async () => {
      const started = Date.now();
      const res = await executeTool(
        {
          id: 'call-noninteractive',
          name: 'shell',
          arguments: {
            command: 'read -r line || true; echo "DF=$DEBIAN_FRONTEND GIT=$GIT_TERMINAL_PROMPT PIP=$PIP_NO_INPUT LINE=$line"',
            timeout_ms: 5000,
          },
        },
        tmpDir,
      );
      const elapsed = Date.now() - started;
      expect(res.isError).toBeFalsy();
      expect(res.result).toContain('DF=noninteractive GIT=0 PIP=1 LINE=');
      expect(elapsed).toBeLessThan(2500);
    });
  });

  describe('parseHeadlessResume', () => {
    it('parses --resume <id> and --resume=<id>', () => {
      expect(parseHeadlessResume(['--headless', '--resume', 'session_123'])).toBe('session_123');
      expect(parseHeadlessResume(['--headless', '--resume=session_456'])).toBe('session_456');
      expect(parseHeadlessResume(['--headless', '--json'])).toBeUndefined();
    });

    it('throws on missing value or duplicate --resume', () => {
      expect(() => parseHeadlessResume(['--resume'])).toThrow(/requires a session ID/);
      expect(() => parseHeadlessResume(['--resume', '--json'])).toThrow(/requires a session ID/);
      expect(() => parseHeadlessResume(['--resume', 'a', '--resume', 'b'])).toThrow(/only once/);
    });
  });

  describe('tool guidance & prompt ergonomics', () => {
    it('steers models toward native file tools instead of shell for reading/editing', () => {
      const shellTool = TOOLS.find(t => t.name === 'shell');
      const readTool = TOOLS.find(t => t.name === 'read_file');
      expect(shellTool?.description).toContain('Prefer read_file');
      expect(shellTool?.description).not.toContain('file operations');
      expect(readTool?.description).toContain('Prefer this over shell');

      const prompt = getSystemPrompt();
      expect(prompt).toContain('Prefer read_file, edit_file');
      expect(prompt).toContain('rm -rf node_modules');
    });
  });

  describe('atomic multi-hunk edit_file (edits[])', () => {
    it('applies multiple non-overlapping edits atomically and preserves literal $ patterns', async () => {
      const p = path.join(tmpDir, 'multi.ts');
      fs.writeFileSync(p, 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
      const res = await executeTool(
        {
          id: 'multi-ok',
          name: 'edit_file',
          arguments: {
            path: 'multi.ts',
            edits: [
              { old_string: 'const a = 1;', new_string: 'const a = "$1";' },
              { old_string: 'const c = 3;', new_string: 'const c = "$&";' },
            ],
          },
        },
        tmpDir,
      );
      expect(res.isError).toBeFalsy();
      expect(res.result).toContain('2 replacements across 2 edits');
      expect(fs.readFileSync(p, 'utf8')).toBe('const a = "$1";\nconst b = 2;\nconst c = "$&";\n');
    });

    it('aborts atomically without touching disk when any hunk fails or overlaps', async () => {
      const p = path.join(tmpDir, 'atomic.ts');
      const original = 'alpha\nbeta\ngamma\n';
      fs.writeFileSync(p, original);

      const miss = await executeTool(
        {
          id: 'multi-miss',
          name: 'edit_file',
          arguments: {
            path: 'atomic.ts',
            edits: [
              { old_string: 'alpha', new_string: 'ALPHA' },
              { old_string: 'does-not-exist', new_string: 'X' },
            ],
          },
        },
        tmpDir,
      );
      expect(miss.isError).toBe(true);
      expect(miss.result).toContain('Atomic edit_file aborted');
      expect(fs.readFileSync(p, 'utf8')).toBe(original);

      const overlap = await executeTool(
        {
          id: 'multi-overlap',
          name: 'edit_file',
          arguments: {
            path: 'atomic.ts',
            edits: [
              { old_string: 'alpha\nbeta', new_string: 'X' },
              { old_string: 'beta\ngamma', new_string: 'Y' },
            ],
          },
        },
        tmpDir,
      );
      expect(overlap.isError).toBe(true);
      expect(overlap.result).toContain('overlap');
      expect(fs.readFileSync(p, 'utf8')).toBe(original);
    });
  });
});
