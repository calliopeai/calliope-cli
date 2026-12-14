import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as config from '../src/config.js';
import {
  clearModelCache,
  getModelInfo,
  isClaudeTier,
  matchesClaudeTier,
  normalizeClaudeTier,
  rankClaudeTierModels,
  resolveClaudeTierModel,
  type ModelInfo,
} from '../src/model-detection.js';
import { resolvePreferences } from '../src/preferences/resolve.js';
import { supportsAdaptiveThinking } from '../src/providers/anthropic.js';
import { selectRoute } from '../src/routing/select.js';
import { DEFAULT_MODELS } from '../src/types.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let tempDir: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'calliope-tier-'));
  savedEnv = {
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    AWS_REGION: process.env.AWS_REGION,
    CALLIOPE_MODEL: process.env.CALLIOPE_MODEL,
  };
  process.env.XDG_CONFIG_HOME = tempDir;
  process.env.AWS_ACCESS_KEY_ID = 'AKIAIOSFODNN7EXAMPLE';
  process.env.AWS_SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
  process.env.AWS_REGION = 'us-east-1';
  delete process.env.CALLIOPE_MODEL;
  config.resetConfig();
  clearModelCache();
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearModelCache();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  config.resetConfig();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('DEFAULT_MODELS tier defaults (#596)', () => {
  it('uses tier names instead of hardcoded or retired model IDs for anthropic, bedrock, and auto', () => {
    expect(DEFAULT_MODELS.anthropic).toBe('sonnet');
    expect(DEFAULT_MODELS.bedrock).toBe('sonnet');
    expect(DEFAULT_MODELS.auto).toBe('sonnet');
    expect(DEFAULT_MODELS.bedrock).not.toContain('20250514');
  });
});

describe('Claude tier helpers', () => {
  it('recognizes and normalizes haiku, sonnet, opus', () => {
    expect(isClaudeTier('haiku')).toBe(true);
    expect(isClaudeTier('sonnet')).toBe(true);
    expect(isClaudeTier('opus')).toBe(true);
    expect(normalizeClaudeTier('  SONNET ')).toBe('sonnet');
    expect(normalizeClaudeTier('Opus')).toBe('opus');
    expect(isClaudeTier('claude-sonnet-4-6')).toBe(false);
    expect(isClaudeTier('gpt-5')).toBe(false);
    expect(isClaudeTier('')).toBe(false);
    expect(isClaudeTier(undefined)).toBe(false);
  });

  it('ranks Anthropic models semantically newest-first without mutating input', () => {
    const models: ModelInfo[] = [
      { id: 'claude-3-5-sonnet-20241022' },
      { id: 'claude-sonnet-4-20250514' },
      { id: 'claude-sonnet-4-5-20250929' },
      { id: 'claude-sonnet-4-6-20260217' },
      { id: 'claude-sonnet-4-6' },
      { id: 'claude-sonnet-5' },
      { id: 'claude-sonnet-5-5' },
      { id: 'claude-3-7-sonnet-20250219' },
      { id: 'claude-opus-5' },
      { id: 'claude-haiku-4-5-20251001' },
      { id: 'claude-haiku-4-5' },
    ];
    const snapshot = models.map(m => m.id);

    expect(rankClaudeTierModels(models, 'sonnet', 'anthropic').map(m => m.id)).toEqual([
      'claude-sonnet-5-5',
      'claude-sonnet-5',
      'claude-sonnet-4-6',
      'claude-sonnet-4-6-20260217',
      'claude-sonnet-4-5-20250929',
      'claude-sonnet-4-20250514',
      'claude-3-7-sonnet-20250219',
      'claude-3-5-sonnet-20241022',
    ]);
    expect(resolveClaudeTierModel(models, 'haiku', 'anthropic')?.id).toBe('claude-haiku-4-5');
    expect(resolveClaudeTierModel(models, 'opus', 'anthropic')?.id).toBe('claude-opus-5');
    expect(models.map(m => m.id)).toEqual(snapshot);
  });

  it('ranks Bedrock cross-region inference profiles over foundation IDs and honors configured region', () => {
    const models: ModelInfo[] = [
      { id: 'anthropic.claude-sonnet-4-6-v1:0' },
      { id: 'eu.anthropic.claude-sonnet-4-6-v1:0' },
      { id: 'global.anthropic.claude-sonnet-4-6-v1:0' },
      { id: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0' },
      { id: 'us.anthropic.claude-sonnet-4-6-v1:0' },
      { id: 'apac.anthropic.claude-sonnet-4-6-v1:0' },
      { id: 'amazon.nova-pro-v1:0' },
    ];

    // Default us-east-1 prefers us. > global. > eu. > apac. > foundation
    expect(resolveClaudeTierModel(models, 'sonnet', 'bedrock')?.id).toBe('us.anthropic.claude-sonnet-4-6-v1:0');

    // eu-central-1 prefers eu. > global. > us.
    delete process.env.AWS_REGION;
    config.setProviderCred('bedrock', { region: 'eu-central-1' });
    expect(resolveClaudeTierModel(models, 'sonnet', 'bedrock')?.id).toBe('eu.anthropic.claude-sonnet-4-6-v1:0');

    // ap-northeast-1 prefers apac./ap. > jp. > global.
    config.setProviderCred('bedrock', { region: 'ap-northeast-1' });
    expect(resolveClaudeTierModel(models, 'sonnet', 'bedrock')?.id).toBe('apac.anthropic.claude-sonnet-4-6-v1:0');
  });

  it('matches Claude tier IDs on both Anthropic and Bedrock', () => {
    expect(matchesClaudeTier('claude-sonnet-4-6', 'sonnet', 'anthropic')).toBe(true);
    expect(matchesClaudeTier('claude-opus-5', 'sonnet', 'anthropic')).toBe(false);
    expect(matchesClaudeTier('us.anthropic.claude-haiku-4-5-20251001-v1:0', 'haiku', 'bedrock')).toBe(true);
    expect(matchesClaudeTier('global.anthropic.claude-opus-4-7-v1:0', 'opus', 'bedrock')).toBe(true);
    expect(matchesClaudeTier('amazon.nova-pro-v1:0', 'sonnet', 'bedrock')).toBe(false);
  });
});

describe('selectRoute tier resolution for Anthropic', () => {
  beforeEach(() => {
    config.setProviderCred('anthropic', { apiKey: 'test-anthropic-key' });
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/models')) {
        return json({
          data: [
            { id: 'claude-opus-4-7', created_at: '2026-04-01T00:00:00Z', max_input_tokens: 1000000, capabilities: { thinking: { supported: true, types: { adaptive: { supported: true } } } } },
            { id: 'claude-sonnet-4-6', created_at: '2026-03-01T00:00:00Z', max_input_tokens: 1000000, capabilities: { thinking: { supported: true, types: { adaptive: { supported: true } } } } },
            { id: 'claude-sonnet-4-5-20250929', created_at: '2025-09-29T00:00:00Z', max_input_tokens: 200000 },
            { id: 'claude-haiku-4-5-20251001', created_at: '2025-10-01T00:00:00Z', max_input_tokens: 200000, capabilities: { thinking: { supported: true, types: { adaptive: { supported: false } } } } },
          ],
        });
      }
      return json({ error: 'unexpected url ' + url }, 404);
    });
  });

  it('resolves --model sonnet, haiku, and opus to the newest live discovered model', async () => {
    const sonnet = await selectRoute({ provider: 'anthropic', model: 'sonnet' });
    expect(sonnet.status).toBe('selected');
    expect(sonnet.selected?.model).toBe('claude-sonnet-4-6');

    const haiku = await selectRoute({ provider: 'anthropic', model: 'haiku' });
    expect(haiku.status).toBe('selected');
    expect(haiku.selected?.model).toBe('claude-haiku-4-5-20251001');

    const opus = await selectRoute({ provider: 'anthropic', model: 'opus' });
    expect(opus.status).toBe('selected');
    expect(opus.selected?.model).toBe('claude-opus-4-7');
  });

  it('resolves CALLIOPE_MODEL=sonnet and config model: sonnet to the newest discovered model', async () => {
    const fromEnv = resolvePreferences(tempDir, { env: { CALLIOPE_PROVIDER: 'anthropic', CALLIOPE_MODEL: 'sonnet' } });
    expect(fromEnv.model).toBe('sonnet');
    const envRoute = await selectRoute({ provider: fromEnv.provider, model: fromEnv.model });
    expect(envRoute.selected?.model).toBe('claude-sonnet-4-6');

    config.setProviderCred('anthropic', { apiKey: 'test-anthropic-key', model: 'haiku' });
    const configRoute = await selectRoute({ provider: 'anthropic' });
    expect(configRoute.selected?.model).toBe('claude-haiku-4-5-20251001');
  });

  it('defaults to the newest discovered Sonnet when no model is set (even when Opus is newer)', async () => {
    const route = await selectRoute({ provider: 'anthropic' });
    expect(route.status).toBe('selected');
    expect(route.selected?.model).toBe('claude-sonnet-4-6');
  });

  it('preserves protocol-pinned history across multi-turn tier requests', async () => {
    const pinned = await selectRoute({
      provider: 'anthropic',
      model: 'sonnet',
      messages: [
        { role: 'user', content: 'first' },
        {
          role: 'assistant',
          content: 'done',
          providerMetadata: {
            anthropic: { thinkingBlocks: [] },
            calliopeRouting: { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' },
          },
        },
        { role: 'user', content: 'follow-up' },
      ],
    });
    expect(pinned.status).toBe('selected');
    expect(pinned.selected?.model).toBe('claude-sonnet-4-5-20250929');
  });

  it('supports getModelInfo and supportsAdaptiveThinking for tier names', async () => {
    await selectRoute({ provider: 'anthropic', model: 'sonnet' });
    expect(getModelInfo('anthropic', 'sonnet')?.id).toBe('claude-sonnet-4-6');
    expect(supportsAdaptiveThinking('sonnet')).toBe(true);
    expect(supportsAdaptiveThinking('opus')).toBe(true);
    expect(supportsAdaptiveThinking('haiku')).toBe(false);
  });

  it('excludes cleanly without dispatching literal tier name when discovery fails or tier is absent', async () => {
    vi.mocked(fetch).mockImplementationOnce(async () => json({
      data: [{ id: 'claude-haiku-4-5-20251001', created_at: '2025-10-01T00:00:00Z' }],
    }));
    const missing = await selectRoute({ provider: 'anthropic', model: 'opus' });
    expect(missing.status).toBe('unavailable');
    expect(missing.exclusions).toContainEqual({ provider: 'anthropic', model: 'opus', reason: 'tier-not-in-live-discovery' });

    clearModelCache('anthropic');
    vi.mocked(fetch).mockRejectedValueOnce(new Error('network down'));
    const offline = await selectRoute({ provider: 'anthropic', model: 'sonnet' });
    expect(offline.status).toBe('unavailable');
    expect(offline.exclusions).toContainEqual({ provider: 'anthropic', model: 'sonnet', reason: 'tier-discovery-unavailable' });
  });
});

describe('selectRoute tier resolution for Bedrock', () => {
  beforeEach(() => {
    config.set('providers', { ...config.get('providers'), bedrock: { region: 'us-east-1' } });
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/foundation-models')) {
        return json({
          modelSummaries: [
            { modelId: 'amazon.nova-pro-v1:0', modelName: 'Nova Pro', providerName: 'Amazon', inputModalities: ['TEXT'], outputModalities: ['TEXT'], responseStreamingSupported: true },
            { modelId: 'anthropic.claude-sonnet-4-5-20250929-v1:0', modelName: 'Claude Sonnet 4.5', providerName: 'Anthropic', inputModalities: ['TEXT'], outputModalities: ['TEXT'], responseStreamingSupported: true },
            { modelId: 'anthropic.claude-sonnet-4-6-v1:0', modelName: 'Claude Sonnet 4.6', providerName: 'Anthropic', inputModalities: ['TEXT'], outputModalities: ['TEXT'], responseStreamingSupported: true },
            { modelId: 'anthropic.claude-haiku-4-5-20251001-v1:0', modelName: 'Claude Haiku 4.5', providerName: 'Anthropic', inputModalities: ['TEXT'], outputModalities: ['TEXT'], responseStreamingSupported: true },
            { modelId: 'anthropic.claude-opus-4-6-v1:0', modelName: 'Claude Opus 4.6', providerName: 'Anthropic', inputModalities: ['TEXT'], outputModalities: ['TEXT'], responseStreamingSupported: true },
          ],
        });
      }
      if (url.includes('/inference-profiles')) {
        return json({
          inferenceProfileSummaries: [
            { inferenceProfileId: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0', status: 'ACTIVE', models: [{ modelArn: 'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-sonnet-4-5-20250929-v1:0' }] },
            { inferenceProfileId: 'us.anthropic.claude-sonnet-4-6-v1:0', status: 'ACTIVE', models: [{ modelArn: 'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-sonnet-4-6-v1:0' }] },
            { inferenceProfileId: 'us.anthropic.claude-haiku-4-5-20251001-v1:0', status: 'ACTIVE', models: [{ modelArn: 'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-haiku-4-5-20251001-v1:0' }] },
            { inferenceProfileId: 'us.anthropic.claude-opus-4-6-v1:0', status: 'ACTIVE', models: [{ modelArn: 'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-opus-4-6-v1:0' }] },
          ],
        });
      }
      return json({}, 404);
    });
  });

  it('resolves sonnet, haiku, opus to the newest Bedrock inference profile', async () => {
    expect((await selectRoute({ provider: 'bedrock', model: 'sonnet' })).selected?.model).toBe('us.anthropic.claude-sonnet-4-6-v1:0');
    expect((await selectRoute({ provider: 'bedrock', model: 'haiku' })).selected?.model).toBe('us.anthropic.claude-haiku-4-5-20251001-v1:0');
    expect((await selectRoute({ provider: 'bedrock', model: 'opus' })).selected?.model).toBe('us.anthropic.claude-opus-4-6-v1:0');
  });

  it('defaults Bedrock to the newest discovered Sonnet inference profile when no model is set', async () => {
    const route = await selectRoute({ provider: 'bedrock' });
    expect(route.status).toBe('selected');
    expect(route.selected?.model).toBe('us.anthropic.claude-sonnet-4-6-v1:0');
  });
});
