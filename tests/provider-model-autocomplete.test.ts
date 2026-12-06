/**
 * Tests for live `/provider` and `/model` autocomplete (typing + Tab completion).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { render } from 'ink-testing-library';

const mocks = vi.hoisted(() => ({
  availableProviders: ['google', 'openai', 'fireworks'] as string[],
  discoveredByProvider: {
    google: [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', contextLength: 1_000_000, description: 'Fast frontier model' },
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', contextLength: 1_000_000 },
    ],
    fireworks: [
      { id: 'accounts/fireworks/models/kimi-k3', name: 'Kimi K3', contextLength: 262_144 },
      { id: 'accounts/fireworks/routers/kimi-k3-fast', name: 'Kimi K3 Fast', contextLength: 262_144 },
      { id: 'accounts/fireworks/models/minimax-m3', name: 'MiniMax M3', contextLength: 200_000 },
    ],
    openai: [
      { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', contextLength: 400_000 },
    ],
  } as Record<string, Array<{ id: string; name?: string; contextLength?: number; description?: string }>>,
  getAvailableModels: vi.fn(async () => []),
}));

vi.mock('../src/providers/index.js', () => ({
  getAvailableProviders: () => mocks.availableProviders,
}));

vi.mock('../src/model-detection.js', () => ({
  getDiscoveredModels: (provider: string) => mocks.discoveredByProvider[provider],
  getPreviousDiscoveredModels: (provider: string) => mocks.discoveredByProvider[provider],
  getAvailableModels: mocks.getAvailableModels,
}));

import {
  getProviderCompletions,
  getModelCompletions,
  getLiveSlashSuggestions,
  getSuggestionDescription,
} from '../src/ui/completions.js';
import { InputRegion } from '../src/ui/regions/input-region.js';

const h = React.createElement;
const tick = () => new Promise(resolve => setTimeout(resolve, 25));

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

beforeEach(() => {
  mocks.getAvailableModels.mockClear();
});

describe('getProviderCompletions', () => {
  it('lists configured providers before unconfigured ones on empty query', () => {
    const items = getProviderCompletions('');
    expect(items.slice(0, 3)).toEqual(['/provider google', '/provider openai', '/provider fireworks']);
    expect(items).toContain('/provider auto');
    expect(items).toContain('/provider list');
  });

  it('filters providers by prefix and prioritizes configured matches', () => {
    expect(getProviderCompletions('go')[0]).toBe('/provider google');
    expect(getProviderCompletions('goo')).toEqual(['/provider google']);
    const oMatches = getProviderCompletions('o');
    expect(oMatches[0]).toBe('/provider openai');
    expect(oMatches).toContain('/provider openrouter');
  });
});

describe('getModelCompletions', () => {
  it('lists live discovered models for the active provider plus /model list on empty query', () => {
    const items = getModelCompletions('google', '');
    expect(items).toEqual(['/model gemini-4-neon', '/model gemini-2.5-pro', '/model list']);
  });

  it('matches last path segment on Fireworks-style IDs (kimi -> accounts/fireworks/.../kimi-k3)', () => {
    const items = getModelCompletions('fireworks', 'kimi');
    expect(items[0]).toBe('/model accounts/fireworks/models/kimi-k3');
    expect(items).toContain('/model accounts/fireworks/routers/kimi-k3-fast');
  });

  it('falls back cleanly to /model list when provider has no cached models yet', () => {
    expect(getModelCompletions('anthropic', '')).toEqual(['/model list']);
    expect(getModelCompletions('auto', '')).toEqual(['/model list']);
  });
});

describe('getLiveSlashSuggestions & getSuggestionDescription', () => {
  const baseCtx = {
    hasGitRepo: true,
    contextPercentage: 10,
    currentMode: 'work' as const,
    activeProvider: 'fireworks' as const,
    recentCommands: [],
    isProcessing: false,
  };

  it('routes /provider and /model inputs to live completions', () => {
    expect(getLiveSlashSuggestions('/provider fi', baseCtx)).toEqual(['/provider fireworks']);
    expect(getLiveSlashSuggestions('/model mini', baseCtx)).toEqual(['/model accounts/fireworks/models/minimax-m3']);
  });

  it('returns provider config state and model context metadata as inline descriptions', () => {
    expect(getSuggestionDescription('/provider google', 'google')).toBe('Configured provider');
    expect(getSuggestionDescription('/provider groq', 'google')).toContain('Not configured');
    expect(getSuggestionDescription('/model gemini-4-neon', 'google')).toContain('1.0M ctx');
    expect(getSuggestionDescription('/model gemini-4-neon', 'google')).toContain('Fast frontier model');
  });
});

describe('InputRegion interactive /provider and /model Tab completion', () => {
  it('completes /provider go -> /provider google and /model kimi -> Fireworks model ID on Tab', async () => {
    const submitted: string[] = [];
    const inst = render(h(InputRegion, {
      onSubmitMessage: (val: string) => submitted.push(val),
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
      activeProvider: 'fireworks',
      contextPercentage: 10,
      cwd: process.cwd(),
    }));

    // 1. Live provider suggestion + Tab completion
    inst.stdin.write('/provider go');
    await tick();
    expect(stripAnsi(inst.lastFrame() ?? '')).toContain('/provider google');
    inst.stdin.write('\t');
    await tick();
    inst.stdin.write('\r');
    await tick();
    expect(submitted[0]).toBe('/provider google');

    // 2. Live Fireworks model tail-segment suggestion + Tab completion
    inst.stdin.write('/model mini');
    await tick();
    expect(stripAnsi(inst.lastFrame() ?? '')).toContain('/model accounts/fireworks/models/minimax-m3');
    inst.stdin.write('\t');
    await tick();
    inst.stdin.write('\r');
    await tick();
    expect(submitted[1]).toBe('/model accounts/fireworks/models/minimax-m3');

    inst.unmount();
  });
});
