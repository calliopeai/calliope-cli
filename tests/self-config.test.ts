import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as config from '../src/config.js';
import { scoreModelMatch, discoverModelsAcrossProviders, buildAgentPanelPlan, setRoutingConfigKey } from '../src/self-config.js';
import type { ModelInfo } from '../src/model-detection.js';

vi.mock('../src/model-detection.js', () => ({
  getAvailableModels: vi.fn(async (provider: string): Promise<ModelInfo[]> => {
    if (provider === 'google') {
      return [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon', description: 'Fast reasoning Gemini model', contextLength: 1000000 },
        { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', description: 'Pro Gemini model', contextLength: 1000000 },
      ];
    }
    if (provider === 'anthropic') {
      return [
        { id: 'claude-astra-5', name: 'Claude Astra 5', description: 'Frontier model', contextLength: 1000000 },
        { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', description: 'Balanced model', contextLength: 200000 },
      ];
    }
    return [];
  }),
}));

describe('self-config & multi-model agent panels', () => {
  let tmpDir: string;
  const savedGoogle = process.env.GOOGLE_API_KEY;
  const savedGemini = process.env.GEMINI_API_KEY;
  const savedAnthropic = process.env.ANTHROPIC_API_KEY;

  beforeEach(() => {
    config.resetConfig();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calliope-panel-'));
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
  });

  afterEach(() => {
    config.resetConfig();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (savedGoogle !== undefined) process.env.GOOGLE_API_KEY = savedGoogle; else delete process.env.GOOGLE_API_KEY;
    if (savedGemini !== undefined) process.env.GEMINI_API_KEY = savedGemini; else delete process.env.GEMINI_API_KEY;
    if (savedAnthropic !== undefined) process.env.ANTHROPIC_API_KEY = savedAnthropic; else delete process.env.ANTHROPIC_API_KEY;
  });

  it('supports GEMINI_API_KEY as an alias for GOOGLE_API_KEY', () => {
    process.env.GEMINI_API_KEY = 'gemini-test-key';
    expect(config.getApiKey('google')).toBe('gemini-test-key');
    expect(config.getConfiguredProviders()).toContain('google');
  });

  it('ranks fuzzy model queries accurately', () => {
    const neon: ModelInfo = { id: 'gemini-4-neon', name: 'Gemini 4 Neon' };
    const pro: ModelInfo = { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' };
    expect(scoreModelMatch('google', neon, 'neon')).toBeGreaterThan(scoreModelMatch('google', pro, 'neon'));
    expect(scoreModelMatch('google', neon, 'google:neon')).toBeGreaterThan(80);
    expect(scoreModelMatch('anthropic', neon, 'google:neon')).toBe(0);
  });

  it('discovers models across configured providers by fuzzy query', async () => {
    process.env.GEMINI_API_KEY = 'g-key';
    process.env.ANTHROPIC_API_KEY = 'a-key';

    const neon = await discoverModelsAcrossProviders('neon');
    expect(neon.matches[0]?.provider).toBe('google');
    expect(neon.matches[0]?.model.id).toBe('gemini-4-neon');

    const astra = await discoverModelsAcrossProviders('astra');
    expect(astra.matches[0]?.provider).toBe('anthropic');
    expect(astra.matches[0]?.model.id).toBe('claude-astra-5');
  });

  it('builds and writes a valid multi-model panel plan for neon and astra', async () => {
    process.env.GEMINI_API_KEY = 'g-key';
    process.env.ANTHROPIC_API_KEY = 'a-key';

    const result = await buildAgentPanelPlan({
      goal: 'Evaluate architecture trade-offs',
      models: ['neon', 'astra'],
      cwd: tmpDir,
      mode: 'review',
    });

    expect(result.ok).toBe(true);
    expect(result.planPath).toBeDefined();
    expect(result.plan?.agents).toHaveLength(3); // coordinator + 2 panelists
    expect(result.plan?.tasks).toHaveLength(3); // 2 panel tasks + synthesis
    expect(result.plan?.agents[1]?.preference).toEqual({ provider: 'google', model: 'gemini-4-neon' });
    expect(result.plan?.agents[2]?.preference).toEqual({ provider: 'anthropic', model: 'claude-astra-5' });

    const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, result.planPath!), 'utf-8'));
    expect(saved.id).toBe(result.plan?.id);
  });

  it('returns actionable diagnostics when a requested panel model is unavailable', async () => {
    process.env.GEMINI_API_KEY = 'g-key';

    const result = await buildAgentPanelPlan({
      goal: 'Review PR',
      models: ['neon', 'nonexistent-model'],
      cwd: tmpDir,
    });

    expect(result.ok).toBe(false);
    expect(result.message).toContain('gemini-4-neon');
    expect(result.message).toContain('nonexistent-model');
    expect(result.message).toContain('GEMINI_API_KEY');
  });

  it('updates nested routing settings safely and rejects invalid values', () => {
    expect(setRoutingConfigKey('enabled', 'true')).toContain('true');
    expect(config.get('routing')?.enabled).toBe(true);
    expect(setRoutingConfigKey('costSensitivity', '0.4')).toContain('0.4');
    expect(config.get('routing')?.costSensitivity).toBe(0.4);
    expect(setRoutingConfigKey('preferredProviders', 'google, anthropic')).toContain('google');
    expect(config.get('routing')?.preferredProviders).toEqual(['google', 'anthropic']);
    expect(() => setRoutingConfigKey('enabled', 'maybe')).toThrow();
    expect(() => setRoutingConfigKey('costSensitivity', '2')).toThrow();
    expect(() => setRoutingConfigKey('unknown', '1')).toThrow();
  });
});
