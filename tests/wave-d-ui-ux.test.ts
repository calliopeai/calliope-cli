/**
 * Wave D UI/UX tests:
 *  - Track D3: `@file` fuzzy mention autocomplete (`extractAtMention`,
 *    `getWorkspaceFileMentions`, and `InputRegion` Tab completion)
 *  - Track D2: Compact collapsible tool-burst summaries (`summarizeToolBurst`,
 *    `groupTranscriptMessages`, and `MessageItem` pill rendering)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import React from 'react';
import { render } from 'ink-testing-library';

import {
  extractAtMention,
  getWorkspaceFileMentions,
  clearWorkspaceFileCache,
} from '../src/ui/completions.js';
import { InputRegion } from '../src/ui/regions/input-region.js';
import {
  summarizeToolBurst,
  groupTranscriptMessages,
  TOOL_BURST_PREFIX,
} from '../src/ui/regions/transcript-region.js';
import { MessageItem } from '../src/ui/messages.js';
import type { UIMessage } from '../src/ui/types.js';

const h = React.createElement;
const tick = () => new Promise(resolve => setTimeout(resolve, 25));

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

describe('Track D3: extractAtMention', () => {
  it('extracts start-of-line @mention', () => {
    expect(extractAtMention('@foo')).toEqual({ start: 0, query: 'foo' });
    expect(extractAtMention('@')).toEqual({ start: 0, query: '' });
  });

  it('extracts mid-line @mention after whitespace', () => {
    expect(extractAtMention('check @boot')).toEqual({ start: 6, query: 'boot' });
    expect(extractAtMention('inspect @src/ui/boot')).toEqual({ start: 8, query: 'src/ui/boot' });
    expect(extractAtMention('compare @a.ts @b.ts')).toEqual({ start: 14, query: 'b.ts' });
  });

  it('ignores email addresses and completed tokens with trailing whitespace', () => {
    expect(extractAtMention('user@example.com')).toBeNull();
    expect(extractAtMention('email user@example.com')).toBeNull();
    expect(extractAtMention('check @boot ')).toBeNull();
    expect(extractAtMention('hello world')).toBeNull();
    expect(extractAtMention('')).toBeNull();
  });
});

describe('Track D3: getWorkspaceFileMentions', () => {
  let tmpDir: string;

  beforeEach(() => {
    clearWorkspaceFileCache();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calliope-mentions-'));
    const mkFile = (rel: string) => {
      const full = path.join(tmpDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, '// fixture\n', 'utf-8');
    };
    mkFile('src/ui/boot-splash.ts');
    mkFile('src/ui/my-boot-helper.ts');
    mkFile('src/boot/index.ts');
    mkFile('src/utils/path-builder.ts');
    mkFile('README.md');
    // Ignored directories
    mkFile('node_modules/boot-pkg/index.js');
    mkFile('.git/boot-ref');
    mkFile('dist/boot-splash.js');
    mkFile('coverage/boot.html');
  });

  afterEach(() => {
    clearWorkspaceFileCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ranks basename prefix matches before basename substring and full-path matches', () => {
    const results = getWorkspaceFileMentions('boot', tmpDir);
    expect(results).toEqual([
      '@src/ui/boot-splash.ts',
      '@src/ui/my-boot-helper.ts',
      '@src/boot/index.ts',
    ]);
  });

  it('skips node_modules, .git, dist, and coverage directories', () => {
    const results = getWorkspaceFileMentions('boot', tmpDir, 20);
    for (const item of results) {
      expect(item).not.toContain('node_modules');
      expect(item).not.toContain('.git');
      expect(item).not.toContain('dist/');
      expect(item).not.toContain('coverage/');
    }
  });

  it('supports path-segment fuzzy subsequence matching', () => {
    const results = getWorkspaceFileMentions('uibspl', tmpDir);
    expect(results).toContain('@src/ui/boot-splash.ts');
  });

  it('caches workspace file list per cwd for 5 seconds', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const first = getWorkspaceFileMentions('zyxwv', tmpDir);
      expect(first).toEqual([]);

      // Add a new file on disk; within the 5s TTL it should not appear yet
      fs.writeFileSync(path.join(tmpDir, 'src/zyxwv-file.ts'), 'export {};\n', 'utf-8');
      vi.advanceTimersByTime(2000);
      expect(getWorkspaceFileMentions('zyxwv', tmpDir)).toEqual([]);

      // After TTL expires, rescan picks it up
      vi.advanceTimersByTime(4000);
      expect(getWorkspaceFileMentions('zyxwv', tmpDir)).toEqual(['@src/zyxwv-file.ts']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('wires @file suggestions and Tab completion in InputRegion', async () => {
    const noop = () => {};
    const { stdin, lastFrame, unmount } = render(h(InputRegion, {
      onSubmitMessage: noop,
      disabled: false,
      isProcessing: false,
      queuedCount: 0,
      queuedMessages: [],
      editingQueueIndex: null,
      onQueueMessage: noop,
      onEditQueuedMessage: noop,
      onSetEditingQueueIndex: noop,
      onDirectSend: noop,
      onEscape: noop,
      onExit: noop,
      onCycleMode: noop,
      currentMode: 'hybrid',
      contextPercentage: 10,
      cwd: tmpDir,
    }));

    await tick();
    for (const ch of 'check @boot') {
      stdin.write(ch);
      await tick();
    }

    const withSuggestions = stripAnsi(lastFrame() ?? '');
    expect(withSuggestions).toContain('@src/ui/boot-splash.ts');

    // Press Tab to complete top-ranked match into the prompt
    stdin.write('\t');
    await tick();

    const afterTab = stripAnsi(lastFrame() ?? '');
    expect(afterTab).toContain('check @src/ui/boot-splash.ts ');

    unmount();
  });
});

describe('Track D2: Compact collapsible tool-burst summaries', () => {
  const mkTool = (id: string, content: string, isError?: boolean): UIMessage => ({
    id,
    type: 'tool',
    content,
    isError,
  });

  it('summarizes 3 consecutive tool messages into a crisp 1-line label', () => {
    const burst: UIMessage[] = [
      mkTool('t1', '⚡ read_file: src/index.ts'),
      mkTool('t2', '⚡ grep: extractAtMention src/'),
      mkTool('t3', '⚡ shell: npm test'),
    ];
    expect(summarizeToolBurst(burst)).toBe('Tools (3): read_file · grep · shell');
  });

  it('collapses runs of 2+ consecutive completed tool messages when collapsed', () => {
    const messages: UIMessage[] = [
      { id: 'u1', type: 'user', content: 'check files' },
      mkTool('t1', '⚡ read_file: a.ts'),
      mkTool('t2', '⚡ grep: foo'),
      mkTool('t3', '⚡ shell: ls'),
      { id: 'a1', type: 'assistant', content: 'Done.' },
    ];

    const grouped = groupTranscriptMessages(messages, false);
    expect(grouped).toHaveLength(3);
    expect(grouped[0]).toBe(messages[0]);
    expect(grouped[1]!.type).toBe('tool');
    expect(grouped[1]!.content).toBe(`${TOOL_BURST_PREFIX}Tools (3): read_file · grep · shell`);
    expect(grouped[2]).toBe(messages[4]);
  });

  it('preserves single tool messages and error tool messages individually', () => {
    const messages: UIMessage[] = [
      mkTool('single', '⚡ read_file: only-one.ts'),
      { id: 'u2', type: 'user', content: 'next' },
      mkTool('t1', '⚡ read_file: a.ts'),
      mkTool('t2', '⚡ grep: b'),
      mkTool('err1', 'Error: ENOENT no such file', true),
      mkTool('t3', '⚡ shell: echo ok'),
    ];

    const grouped = groupTranscriptMessages(messages, false);
    // single (kept), u2, burst(t1, t2), err1 (kept), t3 (single after error, kept)
    expect(grouped).toHaveLength(5);
    expect(grouped[0]!.id).toBe('single');
    expect(grouped[2]!.content).toBe(`${TOOL_BURST_PREFIX}Tools (2): read_file · grep`);
    expect(grouped[3]!.id).toBe('err1');
    expect(grouped[4]!.id).toBe('t3');
  });

  it('returns the original array untouched when expanded is true', () => {
    const messages: UIMessage[] = [
      mkTool('t1', '⚡ read_file: a.ts'),
      mkTool('t2', '⚡ grep: b'),
    ];
    expect(groupTranscriptMessages(messages, true)).toBe(messages);
  });

  it('renders a collapsed tool-burst summary pill cleanly via MessageItem', () => {
    const collapsed = groupTranscriptMessages([
      mkTool('t1', '⚡ read_file: a.ts'),
      mkTool('t2', '⚡ grep: b'),
      mkTool('t3', '⚡ shell: c'),
    ], false);
    const { lastFrame, unmount } = render(h(MessageItem, { msg: collapsed[0]! }));
    const frame = stripAnsi(lastFrame() ?? '');
    expect(frame).toContain('▸ Tools (3): read_file · grep · shell');
    unmount();
  });
});
