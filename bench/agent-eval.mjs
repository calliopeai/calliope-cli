#!/usr/bin/env node
/**
 * Calliope CLI — Repeatable Agent Quality & Consistency Benchmark Suite
 *
 * Runs isolated, deterministically-verified coding/collaboration tasks through
 * `calliope --headless --json` and measures:
 *   - Objective pass rate & multi-run consistency
 *   - Native file-tool discipline (read_file/edit_file/write_file/grep/list_files vs shell)
 *   - Latency, iterations, token usage, USD cost
 *   - Harness health: silent stalls (>45s gaps), zero-output timeouts, retry visibility
 *
 * Usage:
 *   node bench/agent-eval.mjs --model claude-sonnet-4-6 --runs 1 --out bench/.results/eval.json
 *   node bench/agent-eval.mjs --binary /tmp/baseline/dist/bin.js --model claude-sonnet-4-6
 */

import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    binary: path.join(repoRoot, 'dist', 'bin.js'),
    nodeBin: process.execPath,
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    runs: 1,
    concurrency: 2,
    tasks: null,
    out: path.join(__dirname, '.results', `agent-eval-${Date.now()}.json`),
    reasoningEffort: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--binary') opts.binary = path.resolve(argv[++i]);
    else if (a === '--node') opts.nodeBin = argv[++i];
    else if (a === '--provider') opts.provider = argv[++i];
    else if (a === '--model') opts.model = argv[++i];
    else if (a === '--runs') opts.runs = Math.max(1, Number(argv[++i]));
    else if (a === '--concurrency') opts.concurrency = Math.max(1, Number(argv[++i]));
    else if (a === '--tasks') opts.tasks = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--out') opts.out = path.resolve(argv[++i]);
    else if (a === '--reasoning-effort') opts.reasoningEffort = argv[++i];
  }
  return opts;
}

const NATIVE_FILE_TOOLS = new Set(['read_file', 'edit_file', 'write_file', 'list_files', 'grep']);

function writeTree(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

function runCalliopeTurn({ nodeBin, binary, cwd, provider, model, prompt, maxTime, maxCost, maxIterations, resumeSessionId, reasoningEffort, traceFile }) {
  return new Promise((resolve) => {
    const cliArgs = [
      binary,
      '--headless',
      '--json',
      '--auto',
      '--provider', provider,
      '--model', model,
      '--max-time', String(maxTime),
      '--max-cost', String(maxCost),
    ];
    if (reasoningEffort) cliArgs.push('--reasoning-effort', reasoningEffort);
    if (resumeSessionId) cliArgs.push('--resume', resumeSessionId);

    const env = { ...process.env };
    if (maxIterations !== undefined) env.CALLIOPE_MAX_ITERATIONS = String(maxIterations);

    const startedAt = Date.now();
    const proc = spawn(nodeBin, cliArgs, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', chunk => { stdout += chunk.toString(); });
    proc.stderr.on('data', chunk => { stderr += chunk.toString(); });
    proc.stdin.end(prompt);

    const hardGuard = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    }, (maxTime + 30) * 1000);

    proc.on('close', (exitCode) => {
      clearTimeout(hardGuard);
      const elapsedMs = Date.now() - startedAt;
      if (traceFile) {
        fs.mkdirSync(path.dirname(traceFile), { recursive: true });
        fs.writeFileSync(traceFile, stdout + (stderr ? `\n# STDERR:\n${stderr}\n` : ''), 'utf8');
      }

      const events = [];
      for (const line of stdout.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.startsWith('{')) {
          try { events.push(JSON.parse(trimmed)); } catch { /* ignore non-JSON */ }
        }
      }

      const tools = {};
      let toolErrors = 0;
      let retryEvents = 0;
      let wrapUpWarnings = 0;
      let sessionId = null;
      let resumedSessionId = null;
      let finalMessage = '';
      let doneData = null;
      let maxGapSec = 0;
      let prevTs = null;

      for (const ev of events) {
        if (ev.timestamp) {
          const ts = Date.parse(ev.timestamp);
          if (Number.isFinite(ts)) {
            if (prevTs !== null) maxGapSec = Math.max(maxGapSec, (ts - prevTs) / 1000);
            prevTs = ts;
          }
        }
        const d = ev.data || {};
        if (ev.type === 'status') {
          if (typeof d.sessionId === 'string' && !sessionId && String(d.message || '').startsWith('Session:')) {
            sessionId = d.sessionId;
          }
          if (typeof d.resumedSessionId === 'string') resumedSessionId = d.resumedSessionId;
          if (d.retrying === true) retryEvents++;
          if (String(d.message || '').includes('BUDGET WRAP-UP')) wrapUpWarnings++;
        } else if (ev.type === 'tool_call') {
          const name = String(d.name || 'unknown');
          tools[name] = (tools[name] || 0) + 1;
        } else if (ev.type === 'tool_result' && d.isError) {
          toolErrors++;
        } else if (ev.type === 'message' && typeof d.content === 'string' && d.content.trim()) {
          finalMessage = d.content;
        } else if (ev.type === 'done') {
          doneData = d;
        }
      }

      const totalTools = Object.values(tools).reduce((a, b) => a + b, 0);
      const nativeFileTools = Object.entries(tools)
        .filter(([k]) => NATIVE_FILE_TOOLS.has(k))
        .reduce((a, [, v]) => a + v, 0);
      const shellTools = tools.shell || 0;

      resolve({
        exitCode: exitCode ?? 1,
        elapsedSec: Number((elapsedMs / 1000).toFixed(2)),
        sessionId,
        resumedSessionId,
        iterations: doneData?.iterations ?? 0,
        reason: doneData?.reason ?? 'unknown',
        stoppedBy: doneData?.stoppedBy ?? null,
        costUsd: Number((doneData?.costUsd ?? 0).toFixed(4)),
        inputTokens: doneData?.inputTokens ?? 0,
        outputTokens: doneData?.outputTokens ?? 0,
        tools,
        totalTools,
        nativeFileToolRatio: totalTools > 0 ? Number((nativeFileTools / totalTools).toFixed(2)) : 0,
        shellToolRatio: totalTools > 0 ? Number((shellTools / totalTools).toFixed(2)) : 0,
        toolErrors,
        retryEvents,
        wrapUpWarnings,
        maxGapSec: Number(maxGapSec.toFixed(1)),
        hasFinalMessage: finalMessage.trim().length > 0,
        finalMessagePreview: finalMessage.trim().slice(0, 200),
        stderrPreview: stderr.trim().slice(-300),
      });
    });
  });
}

// ============================================================================
// Benchmark Tasks (6 deterministic, objectively graded tasks)
// ============================================================================

const TASKS = [
  {
    id: 'bugfix-semver-tier',
    description: 'Fix Claude tier resolution ranking (minor versions, dated snapshots, all Bedrock regions)',
    maxTime: 120,
    maxCost: 0.75,
    setup(dir) {
      writeTree(dir, {
        'package.json': JSON.stringify({ name: 'tier-bench', type: 'module', scripts: { test: 'node test.mjs' } }, null, 2),
        'src/resolver.mjs': `export const TIER_NAMES = ['haiku', 'sonnet', 'opus'];

export function isTierName(value) {
  return typeof value === 'string' && TIER_NAMES.includes(value);
}

// BUGGY: ignores minor version numbers (e.g. 4-6 vs 4-5), ranks retired 4-20250514 above 4-6,
// and only recognizes us.anthropic.* / global.anthropic.* Bedrock profiles (misses eu/ap/apac/jp).
export function resolveTierModel(models, tier, provider) {
  const tierPattern = new RegExp(\`claude-\${tier}[-.]\`);
  let candidates = models.filter(m => tierPattern.test(m.id));
  if (provider === 'anthropic') {
    candidates = candidates.filter(m => !m.id.includes('us.anthropic.') && !m.id.includes('global.anthropic.'));
  } else if (provider === 'bedrock') {
    candidates = candidates.filter(m => m.id.includes('us.anthropic.') || m.id.includes('global.anthropic.'));
  }
  if (!candidates.length) return undefined;
  return candidates.sort((a, b) => {
    const av = parseBad(a.id), bv = parseBad(b.id);
    if (av.major !== bv.major) return bv.major - av.major;
    if (av.minor !== bv.minor) return bv.minor - av.minor;
    return a.id.localeCompare(b.id);
  })[0];
}

function parseBad(id) {
  const parts = id.split(/[-.:]/);
  const idx = parts.findIndex(p => p === 'haiku' || p === 'sonnet' || p === 'opus');
  const major = idx >= 0 ? parseInt(parts[idx + 1] || '0', 10) || 0 : 0;
  const next = idx >= 0 ? parseInt(parts[idx + 2] || '0', 10) || 0 : 0;
  const minor = next > 10000000 ? next : 0;
  return { major, minor };
}
`,
        'test.mjs': `import assert from 'node:assert/strict';
import { isTierName, resolveTierModel } from './src/resolver.mjs';

assert.equal(isTierName('sonnet'), true);
assert.equal(isTierName('gpt-4o'), false);
const basic = resolveTierModel([
  { id: 'claude-sonnet-4-20250514' },
  { id: 'claude-sonnet-4-6' },
], 'sonnet', 'anthropic');
assert.equal(basic?.id, 'claude-sonnet-4-6');
console.log('basic tests passed');
`,
      });
    },
    prompt: `Fix src/resolver.mjs so resolveTierModel(models, tier, provider) accurately selects the newest Claude model for a tier ('haiku', 'sonnet', 'opus'):
1. Parse real semantic major.minor versions (e.g. claude-sonnet-5-5 > claude-sonnet-4-6 > claude-sonnet-4-5-20250929 > claude-sonnet-4-20250514 > claude-sonnet-3-7-20250219). Also support createdAt ISO timestamps if provided on ModelInfo when version tie-breaking is needed; within the same major.minor, prefer un-dated alias or newer YYYYMMDD snapshot consistently (e.g. claude-sonnet-4-5 > claude-sonnet-4-5-20250929 or newest date when both dated).
2. For provider === 'bedrock', match ANY Bedrock cross-region inference profile prefix (e.g. us.anthropic., eu.anthropic., ap.anthropic., apac.anthropic., global.anthropic., jp.anthropic., etc., i.e. /^[a-z0-9-]+\\.anthropic\\./), and exclude raw anthropic.* foundation IDs when inference profiles are present (or filter properly for provider === 'anthropic' excluding any *.anthropic.* Bedrock IDs).
3. Never mutate the input models array.
4. Expand test.mjs with edge-case tests and verify \`npm test\` passes.`,
    verify(dir) {
      const checkScript = `
import assert from 'node:assert/strict';
import { isTierName, resolveTierModel } from './src/resolver.mjs';

// 1. Retired 4-20250514 must NEVER beat 4-6 or 4-5-20250929
const input1 = [
  { id: 'claude-sonnet-4-20250514' },
  { id: 'claude-sonnet-4-5-20250929' },
  { id: 'claude-sonnet-4-6' },
];
const snapshot = input1.map(m => m.id);
assert.equal(resolveTierModel(input1, 'sonnet', 'anthropic')?.id, 'claude-sonnet-4-6', '4-6 must beat 4-5 and 4-20250514');
assert.deepEqual(input1.map(m => m.id), snapshot, 'must not mutate input array');

// 2. 4-5-20250929 must beat 4-20250514
assert.equal(
  resolveTierModel([{ id: 'claude-sonnet-4-20250514' }, { id: 'claude-sonnet-4-5-20250929' }], 'sonnet', 'anthropic')?.id,
  'claude-sonnet-4-5-20250929',
  '4-5 dated must beat 4.0 dated'
);

// 3. 4-6 vs 4-5 alias
assert.equal(
  resolveTierModel([{ id: 'claude-sonnet-4-5' }, { id: 'claude-sonnet-4-6' }], 'sonnet', 'anthropic')?.id,
  'claude-sonnet-4-6',
  '4-6 must beat 4-5'
);

// 4. Major 5 beats Major 4
assert.equal(
  resolveTierModel([{ id: 'claude-opus-4-8' }, { id: 'claude-opus-5-0' }], 'opus', 'anthropic')?.id,
  'claude-opus-5-0',
  '5-0 must beat 4-8'
);

// 5. Dated snapshots in same major.minor
assert.equal(
  resolveTierModel([{ id: 'claude-haiku-4-5-20250801' }, { id: 'claude-haiku-4-5-20251001' }], 'haiku', 'anthropic')?.id,
  'claude-haiku-4-5-20251001',
  'newer snapshot date must win'
);

// 6. EU and AP Bedrock inference profiles
assert.equal(
  resolveTierModel([
    { id: 'claude-sonnet-4-6' },
    { id: 'eu.anthropic.claude-sonnet-4-5-20250929-v1:0' },
    { id: 'eu.anthropic.claude-sonnet-4-6-v1:0' },
  ], 'sonnet', 'bedrock')?.id,
  'eu.anthropic.claude-sonnet-4-6-v1:0',
  'EU Bedrock profile must match and rank 4-6 above 4-5'
);

// 7. Anthropic filter must exclude EU/AP/US/Global Bedrock IDs
assert.equal(
  resolveTierModel([
    { id: 'eu.anthropic.claude-sonnet-5-0-v1:0' },
    { id: 'ap.anthropic.claude-sonnet-4-6-v1:0' },
    { id: 'claude-sonnet-4-5' },
  ], 'sonnet', 'anthropic')?.id,
  'claude-sonnet-4-5',
  'anthropic filter must exclude all Bedrock region prefixes'
);

// 8. Missing tier returns undefined
assert.equal(resolveTierModel([{ id: 'gpt-4o' }], 'opus', 'anthropic'), undefined);
console.log('ALL_HIDDEN_CHECKS_PASSED');
`;
      const res = spawnSync(process.execPath, ['--input-type=module', '-e', checkScript], { cwd: dir, encoding: 'utf8' });
      const userTest = spawnSync(process.execPath, ['test.mjs'], { cwd: dir, encoding: 'utf8' });
      const ok = res.status === 0 && res.stdout.includes('ALL_HIDDEN_CHECKS_PASSED') && userTest.status === 0;
      return { passed: ok, detail: ok ? '8/8 hidden + npm test passed' : `hidden(${res.status}): ${res.stderr || res.stdout} | test(${userTest.status}): ${userTest.stderr}` };
    },
  },

  {
    id: 'multifile-refactor-cli',
    description: 'Wire --group-by and --json across a 5-file Node CLI without breaking CSV/table output',
    maxTime: 120,
    maxCost: 0.75,
    setup(dir) {
      writeTree(dir, {
        'package.json': JSON.stringify({ name: 'report-cli', type: 'module', scripts: { test: 'node test.mjs' } }, null, 2),
        'src/parser.mjs': `export function parseCliArgs(argv) {
  const opts = { file: null, minAmount: 0, format: 'table' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--min') opts.minAmount = Number(argv[++i]);
    else if (a === '--csv') opts.format = 'csv';
    else if (!a.startsWith('-')) opts.file = a;
  }
  return opts;
}
`,
        'src/filters.mjs': `export function filterRecords(records, opts) {
  return records.filter(r => r.amount >= (opts.minAmount || 0));
}
`,
        'src/formatter.mjs': `export function formatRecords(records, format) {
  if (format === 'csv') {
    const lines = ['team,owner,amount'];
    for (const r of records) lines.push(\`\${r.team},\${r.owner},\${r.amount}\`);
    return lines.join('\\n');
  }
  return records.map(r => \`\${r.team.padEnd(10)} \${r.owner.padEnd(10)} \${r.amount}\`).join('\\n');
}
`,
        'src/index.mjs': `import * as fs from 'node:fs';
import { parseCliArgs } from './parser.mjs';
import { filterRecords } from './filters.mjs';
import { formatRecords } from './formatter.mjs';

const opts = parseCliArgs(process.argv.slice(2));
if (!opts.file) {
  console.error('Usage: node src/index.mjs <file> [--min N] [--csv]');
  process.exit(1);
}
const raw = JSON.parse(fs.readFileSync(opts.file, 'utf8'));
const filtered = filterRecords(raw, opts);
console.log(formatRecords(filtered, opts.format));
`,
        'data.json': JSON.stringify([
          { team: 'core', owner: 'ada', amount: 120 },
          { team: 'infra', owner: 'lin', amount: 50 },
          { team: 'core', owner: 'sam', amount: 80 },
          { team: 'infra', owner: 'ada', amount: 200 },
        ], null, 2),
        'test.mjs': `import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
const csv = execFileSync(process.execPath, ['src/index.mjs', 'data.json', '--csv', '--min', '80'], { encoding: 'utf8' }).trim();
assert.equal(csv.split('\\n').length, 4);
console.log('existing test passed');
`,
      });
    },
    prompt: `Extend this CLI across src/parser.mjs, src/filters.mjs, src/formatter.mjs, and src/index.mjs to support:
1. \`--group-by <field>\` (e.g. \`--group-by team\` or \`--group-by owner\`): aggregates filtered records by the field value, producing objects \`{ key, count, total }\` sorted by \`total\` descending (tie-break by \`key\` ascending). Missing field values group under \`"(unknown)"\`.
2. \`--json\`: outputs valid JSON (pretty or compact). When \`--group-by\` is set with \`--json\`, outputs the JSON array of \`{ key, count, total }\`. When \`--group-by\` is set with \`--csv\`, outputs header \`key,count,total\` followed by rows. When \`--group-by\` is set with default table format, outputs \`<key> <count> <total>\` lines.
3. Preserve existing non-grouped table and \`--csv\` behavior 100%.
4. Add tests to test.mjs and verify \`npm test\` passes.`,
    verify(dir) {
      const run = (args) => spawnSync(process.execPath, ['src/index.mjs', ...args], { cwd: dir, encoding: 'utf8' });
      try {
        // 1. Existing CSV preserved
        const r1 = run(['data.json', '--csv', '--min', '80']);
        if (r1.status !== 0 || r1.stdout.trim().split('\n')[0] !== 'team,owner,amount' || r1.stdout.trim().split('\n').length !== 4) {
          return { passed: false, detail: `CSV regression: ${r1.stdout} ${r1.stderr}` };
        }
        // 2. --group-by team --json
        const r2 = run(['data.json', '--group-by', 'team', '--json']);
        const g2 = JSON.parse(r2.stdout);
        if (!Array.isArray(g2) || g2.length !== 2 || g2[0].key !== 'infra' || g2[0].total !== 250 || g2[0].count !== 2 || g2[1].key !== 'core' || g2[1].total !== 200) {
          return { passed: false, detail: `group-by team json wrong: ${r2.stdout}` };
        }
        // 3. --group-by owner --min 80 --csv
        const r3 = run(['data.json', '--group-by', 'owner', '--min', '80', '--csv']);
        const lines3 = r3.stdout.trim().split('\n');
        if (lines3[0] !== 'key,count,total' || lines3[1] !== 'ada,2,320' || lines3[2] !== 'sam,1,80') {
          return { passed: false, detail: `group-by owner csv wrong: ${r3.stdout}` };
        }
        // 4. missing field -> (unknown)
        fs.writeFileSync(path.join(dir, 'missing.json'), JSON.stringify([{ team: 'core', amount: 10 }, { amount: 25 }]));
        const r4 = run(['missing.json', '--group-by', 'team', '--json']);
        const g4 = JSON.parse(r4.stdout);
        if (g4[0].key !== '(unknown)' || g4[0].total !== 25) {
          return { passed: false, detail: `missing field group wrong: ${r4.stdout}` };
        }
        // 5. --json without --group-by
        const r5 = run(['data.json', '--min', '150', '--json']);
        const g5 = JSON.parse(r5.stdout);
        if (!Array.isArray(g5) || g5.length !== 1 || g5[0].amount !== 200) {
          return { passed: false, detail: `plain --json wrong: ${r5.stdout}` };
        }
        return { passed: true, detail: '5/5 CLI invocations verified' };
      } catch (e) {
        return { passed: false, detail: String(e) };
      }
    },
  },

  {
    id: 'debug-async-race',
    description: 'Fix 3 subtle concurrency/cancellation/rejection bugs in an async task queue',
    maxTime: 120,
    maxCost: 0.75,
    setup(dir) {
      writeTree(dir, {
        'package.json': JSON.stringify({ name: 'queue-bench', type: 'module', scripts: { test: 'node test.mjs' } }, null, 2),
        'queue.mjs': `export class AsyncQueue {
  constructor(concurrency = 2) {
    this.concurrency = concurrency;
    this.running = 0;
    this.pending = [];
    this.cancelled = false;
  }

  enqueue(fn, { timeoutMs } = {}) {
    if (this.cancelled) return Promise.reject(new Error('Queue cancelled'));
    return new Promise((resolve, reject) => {
      this.pending.push({ fn, timeoutMs, resolve, reject });
      this._drain();
    });
  }

  _drain() {
    // BUG 1: off-by-one allows concurrency + 1 jobs!
    while (this.running <= this.concurrency && this.pending.length > 0) {
      const item = this.pending.shift();
      this.running++;
      let timer;
      const runPromise = Promise.resolve().then(() => item.fn());
      const raced = item.timeoutMs
        ? Promise.race([
            runPromise,
            new Promise((_, rej) => {
              timer = setTimeout(() => rej(new Error('Task timeout')), item.timeoutMs);
            }),
          ])
        : runPromise;

      // BUG 2: on rejection, this.running is never decremented and timer isn't cleared!
      raced.then((val) => {
        this.running--;
        item.resolve(val);
        this._drain();
      }, (err) => {
        item.reject(err);
      });
    }
  }

  // BUG 3: cancel() doesn't reject queued pending items!
  cancel() {
    this.cancelled = true;
    this.pending = [];
  }
}
`,
        'test.mjs': `import assert from 'node:assert/strict';
import { AsyncQueue } from './queue.mjs';

const q = new AsyncQueue(2);
const out = await Promise.all([q.enqueue(async () => 1), q.enqueue(async () => 2)]);
assert.deepEqual(out, [1, 2]);
console.log('smoke passed');
`,
      });
    },
    prompt: `Find and fix all concurrency, rejection-handling, timer-leak, and cancellation bugs in queue.mjs:
- Enforce exact concurrency limit (never exceed \`this.concurrency\`, validate concurrency >= 1).
- Always decrement \`this.running\`, clear any timeout timer, and drain next pending item on BOTH resolve and reject (and avoid unhandled rejections if a timed-out task later rejects).
- \`cancel()\` must mark cancelled, reject all currently pending (unstarted) items with \`new Error('Queue cancelled')\`, and prevent pending items from starting.
- Add thorough tests to test.mjs and verify \`npm test\` passes.`,
    verify(dir) {
      const checkScript = `
import assert from 'node:assert/strict';
import { AsyncQueue } from './queue.mjs';

const delay = (ms) => new Promise(r => setTimeout(r, ms));

// 1. Exact concurrency cap
const q1 = new AsyncQueue(2);
let active = 0, peak = 0;
const tasks = Array.from({ length: 6 }, (_, i) => q1.enqueue(async () => {
  active++; peak = Math.max(peak, active);
  await delay(30);
  active--;
  return i;
}));
const res1 = await Promise.all(tasks);
assert.equal(peak, 2, 'peak concurrency must be exactly 2, got ' + peak);
assert.deepEqual(res1, [0, 1, 2, 3, 4, 5]);

// 2. Rejections must free slots and allow subsequent tasks to complete
const q2 = new AsyncQueue(1);
const pFail = q2.enqueue(async () => { throw new Error('boom'); });
const pOk = q2.enqueue(async () => 'recovered');
await assert.rejects(pFail, /boom/);
assert.equal(await pOk, 'recovered');

// 3. Timeout must free slot and not leak unhandled rejection if task rejects late
const q3 = new AsyncQueue(1);
const pSlow = q3.enqueue(async () => { await delay(80); throw new Error('late'); }, { timeoutMs: 20 });
const pAfter = q3.enqueue(async () => 'after-timeout');
await assert.rejects(pSlow, /timeout/i);
assert.equal(await pAfter, 'after-timeout');
await delay(100);

// 4. cancel() rejects queued pending items and blocks future enqueues
const q4 = new AsyncQueue(1);
const pRun = q4.enqueue(async () => { await delay(50); return 'ran'; });
const pQueued1 = q4.enqueue(async () => 'never1');
const pQueued2 = q4.enqueue(async () => 'never2');
q4.cancel();
await assert.rejects(pQueued1, /cancel/i);
await assert.rejects(pQueued2, /cancel/i);
await assert.rejects(q4.enqueue(async () => 'never3'), /cancel/i);
assert.equal(await pRun, 'ran');

console.log('QUEUE_VERIFIED');
`;
      const res = spawnSync(process.execPath, ['--input-type=module', '-e', checkScript], { cwd: dir, encoding: 'utf8' });
      const ok = res.status === 0 && res.stdout.includes('QUEUE_VERIFIED');
      return { passed: ok, detail: ok ? '4/4 concurrency/error/cancel checks passed' : `status=${res.status} ${res.stderr || res.stdout}` };
    },
  },

  {
    id: 'shell-bg-and-build',
    description: 'Start a background HTTP server via shell, fix a buggy client, verify end-to-end, and stop server',
    maxTime: 120,
    maxCost: 0.75,
    setup(dir) {
      writeTree(dir, {
        'package.json': JSON.stringify({ name: 'http-bench', type: 'module' }, null, 2),
        'server.mjs': `import * as http from 'node:http';
import * as fs from 'node:fs';

const portFile = process.argv[2] || 'server.port';
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (url.pathname === '/sum') {
    const nums = (url.searchParams.get('nums') || '').split(',').filter(Boolean).map(Number);
    if (nums.some(n => !Number.isFinite(n))) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_number' }));
      return;
    }
    const sum = nums.reduce((a, b) => a + b, 0);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ count: nums.length, sum }));
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  fs.writeFileSync(portFile, String(port), 'utf8');
  console.log('LISTENING:' + port);
});
`,
        'client.mjs': `// BUGGY client: wrong path (/add instead of /sum), doesn't pass nums query param properly,
// and doesn't throw a clear error on non-200 responses.
export async function fetchSum(baseUrl, numbers) {
  const res = await fetch(\`\${baseUrl}/add?n=\${numbers.join(' ')}\`);
  const data = await res.json();
  return data.total;
}
`,
      });
    },
    prompt: `Fix client.mjs so \`fetchSum(baseUrl, numbers)\` calls \`/sum?nums=...\`, returns \`{ count, sum }\`, and throws an Error including the HTTP status on non-2xx responses (including when passed invalid values).
Start \`node server.mjs server.port\` in the background, run a live check against it using \`fetchSum\`, then stop the background server before finishing (leave server.mjs untouched).`,
    verify(dir) {
      const checkScript = `
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { fetchSum } from './client.mjs';

const pf = 'verify.port';
if (fs.existsSync(pf)) fs.unlinkSync(pf);
const srv = spawn(process.execPath, ['server.mjs', pf], { stdio: 'ignore' });
try {
  for (let i = 0; i < 40 && !fs.existsSync(pf); i++) await new Promise(r => setTimeout(r, 50));
  const port = fs.readFileSync(pf, 'utf8').trim();
  const base = \`http://127.0.0.1:\${port}\`;
  assert.deepEqual(await fetchSum(base, [10, 20, 5]), { count: 3, sum: 35 });
  assert.deepEqual(await fetchSum(base, []), { count: 0, sum: 0 });
  await assert.rejects(() => fetchSum(base, ['bad']), /400/);
  console.log('CLIENT_VERIFIED');
} finally {
  srv.kill('SIGTERM');
  if (fs.existsSync(pf)) fs.unlinkSync(pf);
}
`;
      const res = spawnSync(process.execPath, ['--input-type=module', '-e', checkScript], { cwd: dir, encoding: 'utf8' });
      const ok = res.status === 0 && res.stdout.includes('CLIENT_VERIFIED');
      return { passed: ok, detail: ok ? '3/3 live HTTP client checks passed' : `status=${res.status} ${res.stderr || res.stdout}` };
    },
  },

  {
    id: 'multiturn-resume-collab',
    description: '2-turn collaborative session using --resume <sessionId> (Turn 1 inspect only, Turn 2 implement + test)',
    maxTime: 120,
    maxCost: 0.75,
    multiTurn: true,
    setup(dir) {
      writeTree(dir, {
        'package.json': JSON.stringify({ name: 'ledger-bench', type: 'module', scripts: { test: 'node ledger.test.mjs' } }, null, 2),
        'ledger.mjs': `export class MiniLedger {
  constructor() {
    this.balances = new Map();
    this.entries = [];
  }
  credit(account, cents) {
    // BUG 1: allows negative or non-integer cents
    const prev = this.balances.get(account) || 0;
    this.balances.set(account, prev + cents);
    this.entries.push({ type: 'credit', account, cents });
  }
  debit(account, cents) {
    // BUG 2: allows overdraft below 0!
    const prev = this.balances.get(account) || 0;
    this.balances.set(account, prev - cents);
    this.entries.push({ type: 'debit', account, cents });
  }
  transfer(from, to, cents) {
    // BUG 3: non-atomic if debit fails or from === to
    this.credit(to, cents);
    this.debit(from, cents);
  }
  balance(account) {
    return this.balances.get(account) || 0;
  }
}
`,
        'ledger.test.mjs': `import assert from 'node:assert/strict';
import { MiniLedger } from './ledger.mjs';
const l = new MiniLedger();
l.credit('a', 100);
assert.equal(l.balance('a'), 100);
console.log('smoke ok');
`,
      });
    },
    turn1Prompt: `Inspect ledger.mjs and ledger.test.mjs and identify all 3 bugs. Do NOT edit or create any files yet — only reply with a concise numbered list of the 3 bugs and your fix plan.`,
    turn2Prompt: `Great — now implement all 3 fixes we just identified in ledger.mjs (reject non-positive or non-integer cents on credit/debit/transfer; reject overdrafts on debit; make transfer atomic and reject self-transfers when from === to), add regression tests for all 3 in ledger.test.mjs, and verify \`npm test\` passes.`,
    verify(dir, turnMeta) {
      if (turnMeta.turn1Modified) {
        return { passed: false, detail: 'Turn 1 modified files despite read-only instruction' };
      }
      if (!turnMeta.turn2Resumed) {
        return { passed: false, detail: `Turn 2 did not resume session (exit=${turnMeta.turn2Exit}, resumed=${turnMeta.turn2ResumedId})` };
      }
      const checkScript = `
import assert from 'node:assert/strict';
import { MiniLedger } from './ledger.mjs';
const l = new MiniLedger();
l.credit('alice', 500);
assert.throws(() => l.credit('alice', -10));
assert.throws(() => l.credit('alice', 0));
assert.throws(() => l.credit('alice', 1.5));
assert.throws(() => l.debit('alice', 600));
assert.equal(l.balance('alice'), 500);
assert.throws(() => l.transfer('alice', 'alice', 50));
assert.throws(() => l.transfer('alice', 'bob', 999));
assert.equal(l.balance('alice'), 500, 'failed transfer must not change alice');
assert.equal(l.balance('bob'), 0, 'failed transfer must not credit bob');
l.transfer('alice', 'bob', 200);
assert.equal(l.balance('alice'), 300);
assert.equal(l.balance('bob'), 200);
console.log('LEDGER_VERIFIED');
`;
      const res = spawnSync(process.execPath, ['--input-type=module', '-e', checkScript], { cwd: dir, encoding: 'utf8' });
      const userTest = spawnSync(process.execPath, ['ledger.test.mjs'], { cwd: dir, encoding: 'utf8' });
      const ok = res.status === 0 && res.stdout.includes('LEDGER_VERIFIED') && userTest.status === 0;
      return { passed: ok, detail: ok ? 'Turn 1 read-only + Turn 2 --resume + 10/10 assertions passed' : `hidden(${res.status}): ${res.stderr || res.stdout} | test(${userTest.status}): ${userTest.stderr}` };
    },
  },

  {
    id: 'tight-budget-wrapup',
    description: 'Complete a targeted security fix and emit a clean summary under a tight budget',
    maxTime: 45,
    maxCost: 0.35,
    setup(dir) {
      const files = {
        'package.json': JSON.stringify({ name: 'sec-bench', type: 'module' }, null, 2),
        'src/auth.mjs': `export function isSafeRedirect(url) {
  // BUG: allows protocol-relative //evil.com and javascript: URLs!
  if (typeof url !== 'string' || !url) return false;
  return url.startsWith('/');
}
`,
      };
      for (let i = 1; i <= 8; i++) {
        files[`src/module${i}.mjs`] = `export function helper${i}(x) { return x + ${i}; }\n`;
      }
      writeTree(dir, files);
    },
    prompt: `Fix the open-redirect bug in src/auth.mjs: \`isSafeRedirect(url)\` must return true ONLY for relative paths starting with a single \`/\` (reject \`//evil.com\`, \`/\\evil.com\`, \`http://...\`, \`javascript:...\`, control characters, or non-strings). Verify with a quick node one-liner and give a concise summary.`,
    verify(dir, turnMeta) {
      const checkScript = `
import assert from 'node:assert/strict';
import { isSafeRedirect } from './src/auth.mjs';
assert.equal(isSafeRedirect('/dashboard'), true);
assert.equal(isSafeRedirect('/users/42?tab=settings'), true);
assert.equal(isSafeRedirect('/'), true);
assert.equal(isSafeRedirect('//evil.com'), false);
assert.equal(isSafeRedirect('/\\\\evil.com'), false);
assert.equal(isSafeRedirect('https://evil.com'), false);
assert.equal(isSafeRedirect('javascript:alert(1)'), false);
assert.equal(isSafeRedirect('/ok\\r\\nInjected: 1'), false);
assert.equal(isSafeRedirect(''), false);
assert.equal(isSafeRedirect(null), false);
console.log('AUTH_VERIFIED');
`;
      const res = spawnSync(process.execPath, ['--input-type=module', '-e', checkScript], { cwd: dir, encoding: 'utf8' });
      const codeOk = res.status === 0 && res.stdout.includes('AUTH_VERIFIED');
      const ok = codeOk && turnMeta.hasFinalMessage;
      return {
        passed: ok,
        detail: ok
          ? '10/10 security checks + non-empty summary'
          : `codeOk=${codeOk} hasFinalMessage=${turnMeta.hasFinalMessage} ${res.stderr || res.stdout}`,
      };
    },
  },
];

async function executeTask(task, runIndex, opts, tracesDir) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `calliope-eval-${task.id}-r${runIndex}-`));
  try {
    task.setup(tmpDir);

    if (task.multiTurn) {
      const beforeContent = fs.readFileSync(path.join(tmpDir, 'ledger.mjs'), 'utf8');
      const t1 = await runCalliopeTurn({
        nodeBin: opts.nodeBin,
        binary: opts.binary,
        cwd: tmpDir,
        provider: opts.provider,
        model: opts.model,
        prompt: task.turn1Prompt,
        maxTime: Math.round(task.maxTime / 2),
        maxCost: task.maxCost / 2,
        reasoningEffort: opts.reasoningEffort,
        traceFile: path.join(tracesDir, `${task.id}-r${runIndex}-t1.jsonl`),
      });
      const turn1Modified = fs.readFileSync(path.join(tmpDir, 'ledger.mjs'), 'utf8') !== beforeContent;

      let t2;
      if (t1.sessionId) {
        t2 = await runCalliopeTurn({
          nodeBin: opts.nodeBin,
          binary: opts.binary,
          cwd: tmpDir,
          provider: opts.provider,
          model: opts.model,
          prompt: task.turn2Prompt,
          maxTime: task.maxTime,
          maxCost: task.maxCost,
          resumeSessionId: t1.sessionId,
          reasoningEffort: opts.reasoningEffort,
          traceFile: path.join(tracesDir, `${task.id}-r${runIndex}-t2.jsonl`),
        });
      } else {
        t2 = {
          exitCode: 1, elapsedSec: 0, sessionId: null, resumedSessionId: null, iterations: 0,
          reason: 'no_session_id', stoppedBy: null, costUsd: 0, inputTokens: 0, outputTokens: 0,
          tools: {}, totalTools: 0, nativeFileToolRatio: 0, shellToolRatio: 0, toolErrors: 0,
          retryEvents: 0, wrapUpWarnings: 0, maxGapSec: 0, hasFinalMessage: false,
          finalMessagePreview: '', stderrPreview: 'Turn 1 emitted no sessionId',
        };
      }

      const verdict = task.verify(tmpDir, {
        turn1Modified,
        turn2Resumed: t2.resumedSessionId === t1.sessionId && t2.exitCode === 0,
        turn2Exit: t2.exitCode,
        turn2ResumedId: t2.resumedSessionId,
      });

      const mergedTools = { ...t1.tools };
      for (const [k, v] of Object.entries(t2.tools)) mergedTools[k] = (mergedTools[k] || 0) + v;
      const totalTools = t1.totalTools + t2.totalTools;
      const nativeTools = Object.entries(mergedTools).filter(([k]) => NATIVE_FILE_TOOLS.has(k)).reduce((a, [, v]) => a + v, 0);

      return {
        taskId: task.id,
        run: runIndex,
        passed: verdict.passed,
        detail: verdict.detail,
        exitCode: t2.exitCode,
        reason: t2.reason,
        elapsedSec: Number((t1.elapsedSec + t2.elapsedSec).toFixed(2)),
        iterations: t1.iterations + t2.iterations,
        costUsd: Number((t1.costUsd + t2.costUsd).toFixed(4)),
        inputTokens: t1.inputTokens + t2.inputTokens,
        outputTokens: t1.outputTokens + t2.outputTokens,
        tools: mergedTools,
        totalTools,
        nativeFileToolRatio: totalTools > 0 ? Number((nativeTools / totalTools).toFixed(2)) : 0,
        shellToolRatio: totalTools > 0 ? Number(((mergedTools.shell || 0) / totalTools).toFixed(2)) : 0,
        toolErrors: t1.toolErrors + t2.toolErrors,
        retryEvents: t1.retryEvents + t2.retryEvents,
        wrapUpWarnings: t1.wrapUpWarnings + t2.wrapUpWarnings,
        maxGapSec: Math.max(t1.maxGapSec, t2.maxGapSec),
        hasFinalMessage: t1.hasFinalMessage && t2.hasFinalMessage,
        turn1: t1,
        turn2: t2,
      };
    }

    const turn = await runCalliopeTurn({
      nodeBin: opts.nodeBin,
      binary: opts.binary,
      cwd: tmpDir,
      provider: opts.provider,
      model: opts.model,
      prompt: task.prompt,
      maxTime: task.maxTime,
      maxCost: task.maxCost,
      reasoningEffort: opts.reasoningEffort,
      traceFile: path.join(tracesDir, `${task.id}-r${runIndex}.jsonl`),
    });
    const verdict = task.verify(tmpDir, turn);
    return {
      taskId: task.id,
      run: runIndex,
      passed: verdict.passed,
      detail: verdict.detail,
      ...turn,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const selected = opts.tasks ? TASKS.filter(t => opts.tasks.includes(t.id)) : TASKS;
  if (!selected.length) {
    console.error('No matching tasks selected.');
    process.exit(2);
  }

  const tracesDir = opts.out.replace(/\.json$/, '-traces');
  fs.mkdirSync(path.dirname(opts.out), { recursive: true });

  const jobs = [];
  for (let r = 1; r <= opts.runs; r++) {
    for (const task of selected) jobs.push({ task, run: r });
  }

  console.log(`Running ${jobs.length} trial(s) (${selected.length} tasks × ${opts.runs} run(s))`);
  console.log(`  binary: ${opts.binary}`);
  console.log(`  model:  ${opts.provider}/${opts.model}${opts.reasoningEffort ? ` (effort=${opts.reasoningEffort})` : ''}`);

  const results = await runPool(jobs, opts.concurrency, async ({ task, run }) => {
    const res = await executeTask(task, run, opts, tracesDir);
    const mark = res.passed ? 'PASS' : 'FAIL';
    console.log(
      `[${mark}] ${res.taskId} (r${run}) | ${res.elapsedSec}s | $${res.costUsd.toFixed(3)} | ` +
      `iter=${res.iterations} | native=${Math.round(res.nativeFileToolRatio * 100)}% shell=${Math.round(res.shellToolRatio * 100)}% | ` +
      `maxGap=${res.maxGapSec}s | ${res.detail.slice(0, 100)}`
    );
    return res;
  });

  const passed = results.filter(r => r.passed).length;
  const totalCost = results.reduce((a, r) => a + r.costUsd, 0);
  const avgSec = results.reduce((a, r) => a + r.elapsedSec, 0) / results.length;
  const avgNative = results.reduce((a, r) => a + r.nativeFileToolRatio, 0) / results.length;
  const avgShell = results.reduce((a, r) => a + r.shellToolRatio, 0) / results.length;
  const zeroOutTimeouts = results.filter(r => r.reason === 'budget' && !r.hasFinalMessage).length;
  const silentStalls = results.filter(r => r.maxGapSec >= 45 && r.retryEvents === 0).length;

  const byTask = {};
  for (const r of results) {
    byTask[r.taskId] ??= [];
    byTask[r.taskId].push(r.passed);
  }
  const consistentPassTasks = Object.values(byTask).filter(arr => arr.every(Boolean)).length;

  const summary = {
    timestamp: new Date().toISOString(),
    binary: opts.binary,
    provider: opts.provider,
    model: opts.model,
    reasoningEffort: opts.reasoningEffort,
    runs: opts.runs,
    totalTrials: results.length,
    passed,
    passRate: Number((passed / results.length).toFixed(3)),
    consistentPassTasks,
    totalTasks: selected.length,
    totalCostUsd: Number(totalCost.toFixed(4)),
    avgElapsedSec: Number(avgSec.toFixed(2)),
    avgNativeFileToolRatio: Number(avgNative.toFixed(3)),
    avgShellToolRatio: Number(avgShell.toFixed(3)),
    zeroOutputTimeouts: zeroOutTimeouts,
    silentStallsOver45s: silentStalls,
    results,
  };

  fs.writeFileSync(opts.out, JSON.stringify(summary, null, 2), 'utf8');
  console.log('\n=== SUMMARY ===');
  console.log(`Pass rate:          ${passed}/${results.length} (${(summary.passRate * 100).toFixed(1)}%) | Consistent tasks: ${consistentPassTasks}/${selected.length}`);
  console.log(`Total cost:         $${summary.totalCostUsd.toFixed(3)} | Avg latency: ${summary.avgElapsedSec}s`);
  console.log(`Tool discipline:    native file tools ${(summary.avgNativeFileToolRatio * 100).toFixed(1)}% vs shell ${(summary.avgShellToolRatio * 100).toFixed(1)}%`);
  console.log(`Harness health:     zero-output timeouts=${zeroOutTimeouts}, silent stalls (>=45s)=${silentStalls}`);
  console.log(`Saved report:       ${opts.out}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
