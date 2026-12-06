/**
 * Regression tests for TUI Information Architecture, live command palette,
 * keyboard shortcuts, and friendliness pass (#580).
 */

import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { render } from 'ink-testing-library';
import { formatHelp, HELP_TOPICS, suggestSimilarCommands } from '../src/ui/help.js';
import {
  COMMAND_DESCRIPTIONS,
  getLiveSlashSuggestions,
  SLASH_COMMANDS,
} from '../src/ui/completions.js';
import { KeybindingsModal } from '../src/ui/modals/setup.js';
import { ChatInput } from '../src/ui/chat-input.js';
import { InputRegion } from '../src/ui/regions/input-region.js';
import { StatusBar } from '../src/ui/status-bar.js';
import { renderBootFooter } from '../src/ui/boot-splash.js';
import { TOOL_ICONS as STYLE_TOOL_ICONS, STATUS_ICONS } from '../src/styles.js';
import { TOOL_ICONS as MSG_TOOL_ICONS } from '../src/ui/messages.js';
import { executeTool } from '../src/tools.js';
import { addToScope, removeFromScope } from '../src/scope.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const h = React.createElement;
const tick = () => new Promise(resolve => setTimeout(resolve, 25));

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

describe('formatHelp IA & topic drill-down (#580)', () => {
  it('renders task-oriented overview with key sections and deep-dive pointer', () => {
    const out = formatHelp();
    expect(out).toContain('Everyday');
    expect(out).toContain('Modes & Safety');
    expect(out).toContain('Sessions & History');
    expect(out).toContain('Agents & Orchestration');
    expect(out).toContain('/agents fanout');
    expect(out).toContain('/panel');
    expect(out).toContain('/help <topic>');
    expect(out).not.toContain('/fleet');
  });

  it('includes Fleet section only when fleetEnabled is true', () => {
    const out = formatHelp(undefined, { fleetEnabled: true });
    expect(out).toContain('/fleet');
  });

  it('supports every documented topic and common aliases', () => {
    for (const topic of HELP_TOPICS) {
      const out = formatHelp(topic);
      expect(out).not.toContain('Unknown help topic');
      expect(out.length).toBeGreaterThan(80);
    }
    expect(formatHelp('keys')).toBe(formatHelp('shortcuts'));
    expect(formatHelp('fanout')).toBe(formatHelp('agents'));
    expect(formatHelp('permissions')).toBe(formatHelp('safety'));
    expect(formatHelp('shortcuts')).toContain('#message');
    expect(formatHelp('shortcuts')).not.toContain('!message');
  });

  it('returns a friendly message listing valid topics for unknown topic names', () => {
    const out = formatHelp('nonexistent-topic');
    expect(out).toContain('Unknown help topic');
    expect(out).toContain('shortcuts');
    expect(out).toContain('agents');
  });
});

describe('suggestSimilarCommands fuzzy recovery (#580)', () => {
  it('suggests closest command for typos', () => {
    expect(suggestSimilarCommands('/mdoel', SLASH_COMMANDS)).toContain('/model');
    expect(suggestSimilarCommands('/stauts', SLASH_COMMANDS)).toContain('/status');
    expect(suggestSimilarCommands('/prvider', SLASH_COMMANDS)).toContain('/provider');
  });

  it('redirects common v2/intuitive aliases to their v3 equivalents', () => {
    expect(suggestSimilarCommands('/keys', SLASH_COMMANDS)).toEqual(['/help shortcuts']);
    expect(suggestSimilarCommands('/fanout', SLASH_COMMANDS)).toEqual(['/agents fanout']);
    expect(suggestSimilarCommands('/work', SLASH_COMMANDS)).toEqual(['/mode work']);
    expect(suggestSimilarCommands('/models', SLASH_COMMANDS)).toEqual(['/model list']);
  });

  it('returns empty array for completely unrelated gibberish', () => {
    expect(suggestSimilarCommands('/zzzzzzzzzz', SLASH_COMMANDS)).toEqual([]);
  });
});

describe('getLiveSlashSuggestions & COMMAND_DESCRIPTIONS (#580)', () => {
  const baseCtx = {
    hasGitRepo: true,
    contextPercentage: 25,
    currentMode: 'work' as const,
    recentCommands: [],
    isProcessing: false,
  };

  it('shows curated everyday commands on bare / and prioritizes /compact when context > 70%', () => {
    const normal = getLiveSlashSuggestions('/', baseCtx);
    expect(normal).toContain('/help');
    expect(normal).toContain('/mode');
    expect(normal).toContain('/agents fanout');

    const highCtx = getLiveSlashSuggestions('/', { ...baseCtx, contextPercentage: 85 });
    expect(highCtx[0]).toBe('/compact');
  });

  it('filters root commands and subcommands as the user types', () => {
    const mo = getLiveSlashSuggestions('/mo', baseCtx);
    expect(mo).toContain('/mode');
    expect(mo).toContain('/model');

    const helpTopics = getLiveSlashSuggestions('/help ', baseCtx);
    expect(helpTopics).toContain('/help modes');
    expect(helpTopics).toContain('/help shortcuts');

    const modeSubs = getLiveSlashSuggestions('/mode auto', baseCtx);
    expect(modeSubs).toContain('/mode auto');
    expect(modeSubs).toContain('/mode auto-safe');
  });

  it('provides concise descriptions for common commands', () => {
    expect(COMMAND_DESCRIPTIONS['/help']).toBeTruthy();
    expect(COMMAND_DESCRIPTIONS['/agents fanout']).toBeTruthy();
    expect(COMMAND_DESCRIPTIONS['/mode auto-safe']).toBeTruthy();
  });
});

describe('KeybindingsModal (#580)', () => {
  it('displays accurate v3 shortcuts (#message, not !message) and closes on any key', async () => {
    const onClose = vi.fn();
    const { lastFrame, stdin, unmount } = render(h(KeybindingsModal, { onClose }));
    const frame = stripAnsi(lastFrame() ?? '');
    expect(frame).toContain('#message');
    expect(frame).not.toContain('!message');
    expect(frame).not.toContain('/flush');
    expect(frame).toContain('/agents fanout');

    stdin.write(' ');
    await tick();
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();
  });
});

describe('ChatInput placeholder, live / palette, StatusBar & boot footer (#580)', () => {
  it('shows a subtle placeholder when idle and empty, and shows command description for slash suggestions', () => {
    const empty = render(h(ChatInput, {
      value: '',
      onChange: () => {},
      onSubmit: () => {},
      onEscape: () => {},
      onCycleMode: () => {},
      disabled: false,
      isProcessing: false,
    }));
    expect(stripAnsi(empty.lastFrame() ?? '')).toContain('Ask anything');
    empty.unmount();

    const withSlash = render(h(ChatInput, {
      value: '/mo',
      onChange: () => {},
      onSubmit: () => {},
      onEscape: () => {},
      onCycleMode: () => {},
      disabled: false,
      isProcessing: false,
      suggestions: ['/mode', '/model'],
    }));
    const slashFrame = stripAnsi(withSlash.lastFrame() ?? '');
    expect(slashFrame).toContain('/mode');
    expect(slashFrame).toContain(COMMAND_DESCRIPTIONS['/mode']!);
    withSlash.unmount();
  });

  it('InputRegion surfaces live slash suggestions as the user types /', async () => {
    const inst = render(h(InputRegion, {
      onSubmitMessage: () => {},
      disabled: false,
      isProcessing: false,
      queuedCount: 0,
      queuedMessages: [],
      editingQueueIndex: null,
      onQueueMessage: () => {},
      onEditQueuedMessage: () => {},
      onSetEditingQueueIndex: () => {},
      onDirectSend: () => {},
      onEscape: () => {},
      onExit: () => {},
      onCycleMode: () => {},
      currentMode: 'work',
      contextPercentage: 10,
      cwd: process.cwd(),
    }));
    inst.stdin.write('/mo');
    await tick();
    const frame = stripAnsi(inst.lastFrame() ?? '');
    expect(frame).toContain('/mode');
    expect(frame).toContain('/model');
    inst.unmount();
  });

  it('StatusBar formats context limits consistently with formatTokenCount (1.0M instead of 1000.0K)', () => {
    const inst = render(h(StatusBar, {
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      stats: { inputTokens: 84200, outputTokens: 6200, cost: 0.18, cachedTokens: 60000 },
      mode: 'work',
      contextTokens: 84200,
      confirmMode: false,
      confirmCritical: false,
      breakerHealth: 'ok',
      smartRouteActive: true,
      width: 120,
    }));
    const frame = stripAnsi(inst.lastFrame() ?? '');
    expect(frame).toContain('84.2k/');
    expect(frame).not.toContain('1000.0K');
    expect(frame).toContain('SMART');
    inst.unmount();
  });

  it('boot splash footer advertises Ctrl+C exit instead of Esc exit', () => {
    const footer = renderBootFooter({
      version: '3.15.0',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      width: 110,
      depth: 'none',
    }).join('\n');
    expect(footer).toContain('Ctrl+C exit');
    expect(footer).not.toContain('Esc exit');
  });

  it('uses plain typographic formatting (no color emojis) in list_files and tool/status icons', async () => {
    const emojiRe = /[\u{1F300}-\u{1FAFF}]/u;
    for (const icon of [...Object.values(STYLE_TOOL_ICONS), ...Object.values(MSG_TOOL_ICONS), ...Object.values(STATUS_ICONS)]) {
      expect(icon).not.toMatch(emojiRe);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calliope-list-files-'));
    addToScope(tmpDir);
    try {
      fs.mkdirSync(path.join(tmpDir, 'subdir'));
      fs.writeFileSync(path.join(tmpDir, 'notes.txt'), 'hi');
      const res = await executeTool(
        { id: 't1', name: 'list_files', arguments: { path: tmpDir } },
        tmpDir,
      );
      expect(res.result).toContain('subdir/');
      expect(res.result).toContain('notes.txt');
      expect(res.result).not.toMatch(emojiRe);
    } finally {
      removeFromScope(tmpDir);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
