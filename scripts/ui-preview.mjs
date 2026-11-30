#!/usr/bin/env node
/**
 * Local TUI Preview & ANSI Snapshot Generator for Calliope CLI.
 *
 * Renders real Ink UI components with deterministic fixtures (zero API keys,
 * zero network calls) so you can visually review TUI changes in your terminal,
 * generate a self-contained browser HTML gallery, or emit JSON snapshots for
 * Storybook / calliope-ux integration.
 *
 * Usage:
 *   npm run ui:preview                   # print all real Ink frames in terminal
 *   npm run ui:preview -- --html         # write interactive browser gallery to tmp/ui-preview.html
 *   npm run ui:preview -- --json         # write ANSI+HTML fixture JSON to tmp/ui-snapshots.json
 *   npm run ui:preview -- --width=100    # override terminal width (default: 100)
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { render } from 'ink-testing-library';

// Isolate preview from the user's real config store (safe in CI and sandboxes).
const previewConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calliope-ui-preview-'));
process.env.CALLIOPE_CONFIG_DIR = previewConfigDir;
process.on('exit', () => {
  try { fs.rmSync(previewConfigDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

// Ensure built dist exists (or tell the user)
const distWorkflow = path.join(repoRoot, 'dist', 'ui', 'regions', 'workflow-region.js');
const distStatusBar = path.join(repoRoot, 'dist', 'ui', 'status-bar.js');
const distComponents = path.join(repoRoot, 'dist', 'ui', 'components.js');
const distToolActivity = path.join(repoRoot, 'dist', 'ui', 'regions', 'tool-activity.js');
const distBootSplash = path.join(repoRoot, 'dist', 'ui', 'boot-splash.js');
const distTranscriptRegion = path.join(repoRoot, 'dist', 'ui', 'regions', 'transcript-region.js');
const distMessages = path.join(repoRoot, 'dist', 'ui', 'messages.js');
const distChatInput = path.join(repoRoot, 'dist', 'ui', 'chat-input.js');
const distCompletions = path.join(repoRoot, 'dist', 'ui', 'completions.js');

if (!fs.existsSync(distWorkflow)) {
  console.error('dist/ not built yet. Run `npm run build` first.');
  process.exit(1);
}

const { WorkflowRegion } = await import(distWorkflow);
const { StatusBar } = await import(distStatusBar);
const { ThinkingDisplay, StreamingIndicator, ProcessingIndicator } = await import(distComponents);
const { ToolActivity } = await import(distToolActivity);
const { renderBootSplashFrame, renderBootFooter } = await import(distBootSplash);
const { groupTranscriptMessages } = await import(distTranscriptRegion);
const { MessageItem } = await import(distMessages);
const { ChatInput } = await import(distChatInput);
const { getWorkspaceFileMentions } = await import(distCompletions);

const args = process.argv.slice(2);
const emitHtml = args.includes('--html');
const emitJson = args.includes('--json');
const widthArg = args.find(a => a.startsWith('--width='));
const defaultWidth = widthArg ? Math.max(40, parseInt(widthArg.split('=')[1], 10) || 100) : 100;

const h = React.createElement;

function renderFrame(element) {
  const inst = render(element);
  const frame = inst.lastFrame() ?? '';
  inst.unmount();
  inst.cleanup();
  return frame;
}

/** Minimal SGR ANSI-to-HTML converter (supports 16-color, 256-color, and 24-bit truecolor). */
function ansiToHtml(input) {
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const fgMap = {
    30: '#4b5563', 31: '#f87171', 32: '#4ade80', 33: '#facc15',
    34: '#60a5fa', 35: '#c084fc', 36: '#22d3ee', 37: '#e5e7eb',
    90: '#6b7280', 91: '#fca5a5', 92: '#86efac', 93: '#fde047',
    94: '#93c5fd', 95: '#d8b4fe', 96: '#67e8f9', 97: '#ffffff',
  };
  let out = '';
  let open = false;
  let fg = null;
  let bold = false;
  let dim = false;
  const parts = input.split(/(\x1b\[[0-9;]*m)/);
  for (const part of parts) {
    const m = /^\x1b\[([0-9;]*)m$/.exec(part);
    if (!m) {
      out += esc(part);
      continue;
    }
    const codes = (m[1] || '0').split(';').map(Number);
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (c === 0) { fg = null; bold = false; dim = false; }
      else if (c === 1) bold = true;
      else if (c === 2) dim = true;
      else if (c === 22) { bold = false; dim = false; }
      else if (c === 39) fg = null;
      else if (c === 38 && codes[i + 1] === 2 && i + 4 < codes.length) {
        fg = `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`;
        i += 4;
      } else if (c === 38 && codes[i + 1] === 5 && i + 2 < codes.length) {
        const n = codes[i + 2];
        if (n >= 16 && n <= 231) {
          const idx = n - 16;
          const r = Math.floor(idx / 36) * 51;
          const g = (Math.floor(idx / 6) % 6) * 51;
          const b = (idx % 6) * 51;
          fg = `rgb(${r},${g},${b})`;
        } else if (n >= 232) {
          const v = 8 + (n - 232) * 10;
          fg = `rgb(${v},${v},${v})`;
        }
        i += 2;
      } else if (fgMap[c]) {
        fg = fgMap[c];
      }
    }
    if (open) { out += '</span>'; open = false; }
    const styles = [];
    if (fg) styles.push(`color:${fg}`);
    if (bold) styles.push('font-weight:700');
    if (dim) styles.push('opacity:0.65');
    if (styles.length) {
      out += `<span style="${styles.join(';')}">`;
      open = true;
    }
  }
  if (open) out += '</span>';
  return out;
}

const sampleWorkflow = {
  id: 'run-panel-neon-astra-01',
  revision: 'rev-14',
  status: 'running',
  summary: 'Run panel-01 · running · 3/6 done · 1 review · accounted $0.0412/$2.0000 · Evaluate harness architecture',
  agents: [
    { id: 'panelist-1-neon', active: true, status: 'running', label: 'panelist-1-neon · panelist:neon · running · actual google:gemini-4-neon · task-1 1/2 · left $1.48, 72K tok · 0/1 done' },
    { id: 'panelist-2-astra', active: true, status: 'reviewing round 2', label: 'panelist-2-astra · panelist:astra · reviewing round 2 · actual anthropic:claude-astra-5 · task-2 1/2 · left $1.42, 68K tok · 0/1 done' },
    { id: 'worker-tests', active: false, status: 'completed', label: 'worker-tests · verifier · completed · actual openai:gpt-5 · task-3 1/2 · 1/1 done' },
    { id: 'worker-bench', active: false, status: 'failed', label: 'worker-bench · benchmarker · failed · actual bedrock:claude-sonnet · task-4 2/2 · 0/1 done' },
    { id: 'worker-docs', active: false, status: 'stopped', label: 'worker-docs · writer · stopped · choice google:gemini-2.5-pro · task-5 0/2 · 0/1 done' },
    { id: 'coordinator', active: false, status: 'coordinating', label: 'coordinator · panel-coordinator · coordinating · actual google:gemini-4-neon · 1/1 done' },
  ],
};

function renderBootBlock(width, progress = 1) {
  const splash = renderBootSplashFrame({ width, depth: 'truecolor' }, progress);
  const footer = renderBootFooter({
    version: '0.9.50',
    provider: 'google',
    model: 'gemini-4-neon',
    branch: 'main',
    width,
    depth: 'truecolor',
  });
  return [...splash, '', ...footer].join('\n');
}

const bootWideFrames = Array.from({ length: 16 }, (_, i) =>
  renderBootBlock(110, (i + 1) / 16)
);

const stories = [
  {
    id: 'boot-splash-wide',
    title: 'On-Boot Living-ASCII Splash — Wide (110 cols, Emblem + CALLIOPE AI™)',
    width: 110,
    frame: bootWideFrames[bootWideFrames.length - 1],
    frames: bootWideFrames,
  },
  {
    id: 'boot-splash-standard',
    title: 'On-Boot Living-ASCII Splash — Standard (84 cols, CALLIOPE AI™)',
    width: 84,
    frame: renderBootBlock(84, 1),
  },
  {
    id: 'boot-splash-narrow',
    title: 'On-Boot Living-ASCII Splash — Narrow (64 cols, Compact Badge)',
    width: 64,
    frame: renderBootBlock(64, 1),
  },
  {
    id: 'workflow-hud-agents',
    title: 'Orchestrator HUD — Active Subagents (agents mode)',
    width: defaultWidth,
    frame: renderFrame(h(WorkflowRegion, { workflows: [sampleWorkflow], mode: 'agents', width: defaultWidth })),
  },
  {
    id: 'workflow-hud-workflows',
    title: 'Orchestrator HUD — Compact Summary (workflows mode)',
    width: defaultWidth,
    frame: renderFrame(h(WorkflowRegion, { workflows: [sampleWorkflow], mode: 'workflows', width: defaultWidth })),
  },
  {
    id: 'status-bar-wide-cached',
    title: 'StatusBar — Wide (120 cols) with Prompt Cache Hit Badge',
    width: 120,
    frame: renderFrame(h(StatusBar, {
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      mode: 'work',
      stats: { inputTokens: 84200, outputTokens: 6150, cachedTokens: 62300, cost: 0.18, messageCount: 12 },
      contextTokens: 84200,
      breakerHealth: 'ok',
      smartRouteActive: true,
      confirmMode: true,
      width: 120,
    })),
  },
  {
    id: 'status-bar-narrow',
    title: 'StatusBar — Narrow (68 cols)',
    width: 68,
    frame: renderFrame(h(StatusBar, {
      provider: 'google',
      model: 'gemini-4-neon',
      mode: 'plan',
      stats: { inputTokens: 12400, outputTokens: 1850, cachedTokens: 8100, cost: 0.02, messageCount: 4 },
      contextTokens: 12400,
      breakerHealth: 'warning',
      smartRouteActive: false,
      confirmMode: false,
      width: 68,
    })),
  },
  {
    id: 'tool-activity-parallel',
    title: 'ToolActivity — Parallel Tools Running',
    width: defaultWidth,
    frame: renderFrame(h(ToolActivity, {
      activity: {
        action: 'Running tools',
        startTime: Date.now() - 4200,
        tools: [
          { id: 't1', name: 'grep', phase: 'running', startTime: Date.now() - 1200, detail: 'cache_control src/' },
          { id: 't2', name: 'read_file', phase: 'pending', startTime: Date.now() - 3000, detail: 'src/providers/google.ts' },
          { id: 't3', name: 'shell', phase: 'running', startTime: Date.now() - 4000, detail: 'npm run bench:cold -> median 89.1ms' },
        ],
      },
    })),
  },
  {
    id: 'thinking-and-streaming',
    title: 'ThinkingDisplay & ProcessingIndicator',
    width: defaultWidth,
    frame: [
      renderFrame(h(ThinkingDisplay, {
        state: { status: 'Analyzing architecture...', detail: 'Iteration 2/10', thinking: 'Checking parallel-tools dependency graph and cache breakpoints', iteration: 2, maxIterations: 10 },
      })),
      renderFrame(h(ProcessingIndicator, { label: 'Waiting for response' })),
      renderFrame(h(StreamingIndicator, { activity: { action: 'Streaming', target: 'gemini-4-neon', startTime: Date.now() - 2000 } })),
    ].join('\n'),
  },
  {
    id: 'tool-burst-and-at-mentions',
    title: 'Compact Tool-Burst Summary & @file Mention Autocomplete',
    width: defaultWidth,
    frame: (() => {
      const sampleTranscript = groupTranscriptMessages([
        { id: 'u1', type: 'user', content: 'Inspect the boot splash and completions' },
        { id: 't1', type: 'tool', content: '⚡ read_file: src/ui/boot-splash.ts' },
        { id: 't2', type: 'tool', content: '⚡ grep: extractAtMention src/ui/' },
        { id: 't3', type: 'tool', content: '⚡ shell: npx vitest run tests/wave-d-ui-ux.test.ts' },
        { id: 'a1', type: 'assistant', content: 'Both modules are wired and passing.' },
      ], false);
      const mentionSuggestions = getWorkspaceFileMentions('boot', repoRoot, 5);
      const noop = () => {};
      return [
        ...sampleTranscript.map(msg => renderFrame(h(MessageItem, { msg }))),
        renderFrame(h(ChatInput, {
          value: 'check @boot',
          onChange: noop,
          onSubmit: noop,
          onEscape: noop,
          onCycleMode: noop,
          disabled: true,
          cwd: repoRoot,
          suggestions: mentionSuggestions,
        })),
      ].join('\n');
    })(),
  },
];

if (emitJson) {
  const outDir = path.join(repoRoot, 'tmp');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, 'ui-snapshots.json');
  const payload = {
    generatedAt: new Date().toISOString(),
    stories: stories.map(s => ({ ...s, html: ansiToHtml(s.frame) })),
  };
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n', 'utf-8');
  console.log(`Wrote ${stories.length} UI snapshots to ${path.relative(repoRoot, outPath)}`);
} else if (emitHtml) {
  const outDir = path.join(repoRoot, 'tmp');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, 'ui-preview.html');
  const animMap = {};
  for (const s of stories) {
    if (s.frames) animMap[s.id] = s.frames.map(f => ansiToHtml(f));
  }
  const cards = stories.map(s => `
    <section class="card">
      <header>
        <h2>${s.title}</h2>
        <div class="actions">
          ${s.frames ? `<button class="replay" data-story="${s.id}">Replay Boot Animation</button>` : ''}
          <span class="badge">${s.width} cols</span>
        </div>
      </header>
      <pre class="term" id="term-${s.id}">${ansiToHtml(s.frame)}</pre>
      <textarea class="notes" placeholder="Review notes for ${s.id}..."></textarea>
    </section>
  `).join('\n');
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Calliope CLI — TUI Preview Gallery</title>
  <style>
    body { margin: 0; padding: 24px; background: #05070c; color: #e6e8ee; font-family: ui-sans-serif, system-ui, sans-serif; }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p.sub { margin: 0 0 24px; color: #7d8496; font-size: 13px; }
    .card { background: #0c1018; border: 1px solid #1b2334; border-radius: 10px; padding: 16px; margin-bottom: 18px; }
    .card header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; gap: 12px; }
    .card h2 { margin: 0; font-size: 14px; font-weight: 600; color: #e6e8ee; }
    .actions { display: flex; align-items: center; gap: 8px; }
    .replay { background: rgba(10, 240, 207, 0.12); color: #0af0cf; border: 1px solid rgba(10, 240, 207, 0.45); border-radius: 999px; padding: 3px 10px; font-size: 11px; cursor: pointer; font-family: inherit; }
    .replay:hover { background: rgba(10, 240, 207, 0.24); }
    .badge { font-size: 11px; color: #3abced; background: rgba(64, 134, 221, 0.18); padding: 2px 8px; border-radius: 999px; }
    pre.term { margin: 0 0 10px; padding: 14px; background: #05070c; border: 1px solid #1b2334; border-radius: 8px; overflow-x: auto; font-family: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; line-height: 1.35; }
    textarea.notes { width: 100%; box-sizing: border-box; min-height: 44px; background: #080b12; color: #e6e8ee; border: 1px solid #263047; border-radius: 6px; padding: 8px; font-size: 12px; }
  </style>
</head>
<body>
  <h1>Calliope CLI — TUI Preview Gallery</h1>
  <p class="sub">Rendered from live Ink components &amp; living-ASCII boot splash (no API keys required). Add review notes below each frame.</p>
  ${cards}
  <script>
    const ANIMS = ${JSON.stringify(animMap)};
    function play(id) {
      const frames = ANIMS[id];
      const el = document.getElementById('term-' + id);
      if (!frames || !el) return;
      let idx = 0;
      const timer = setInterval(() => {
        el.innerHTML = frames[idx++];
        if (idx >= frames.length) clearInterval(timer);
      }, 36);
    }
    document.querySelectorAll('button.replay').forEach(btn => {
      btn.addEventListener('click', () => play(btn.dataset.story));
    });
    // Auto-play the boot splash once on page load
    if (ANIMS['boot-splash-wide']) setTimeout(() => play('boot-splash-wide'), 200);
  </script>
</body>
</html>`;
  fs.writeFileSync(outPath, html, 'utf-8');
  console.log(`Wrote interactive TUI preview gallery to ${path.relative(repoRoot, outPath)}`);
} else {
  for (const s of stories) {
    console.log(`\n━━━ ${s.title} (${s.width} cols) ━━━`);
    console.log(s.frame);
  }
}
