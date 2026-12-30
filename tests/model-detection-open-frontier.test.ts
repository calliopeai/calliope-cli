import { afterEach, describe, expect, it } from 'vitest';
import { getModelContextLimit, getModelMaxOutput } from '../src/model-detection.js';

describe('open-frontier model limits (FrontierHarness / Baseten / LiteLLM)', () => {
  const origCtx = process.env.CALLIOPE_CONTEXT_LIMIT;
  const origOut = process.env.CALLIOPE_MAX_OUTPUT_TOKENS;

  afterEach(() => {
    if (origCtx === undefined) delete process.env.CALLIOPE_CONTEXT_LIMIT;
    else process.env.CALLIOPE_CONTEXT_LIMIT = origCtx;
    if (origOut === undefined) delete process.env.CALLIOPE_MAX_OUTPUT_TOKENS;
    else process.env.CALLIOPE_MAX_OUTPUT_TOKENS = origOut;
  });

  it('assigns modern context and 131k output ceilings for FrontierHarness v1.1 open models', () => {
    expect(getModelContextLimit('openai', 'glm-5.3')).toBe(200000);
    expect(getModelMaxOutput('openai', 'glm-5.3')).toBe(131072);

    expect(getModelContextLimit('openai', 'kimi-k3')).toBe(256000);
    expect(getModelMaxOutput('openai', 'kimi-k3')).toBe(131072);

    expect(getModelContextLimit('openai', 'deepseek-v4.1-flash-1017')).toBe(256000);
    expect(getModelMaxOutput('openai', 'deepseek-v4.1-flash-1017')).toBe(131072);

    expect(getModelContextLimit('openai', 'muse-spark-open')).toBe(256000);
    expect(getModelMaxOutput('openai', 'muse-spark-open')).toBe(131072);
  });

  it('honors CALLIOPE_CONTEXT_LIMIT and CALLIOPE_MAX_OUTPUT_TOKENS for unknown custom proxy models', () => {
    process.env.CALLIOPE_CONTEXT_LIMIT = '196608';
    process.env.CALLIOPE_MAX_OUTPUT_TOKENS = '65536';
    expect(getModelContextLimit('openai', 'custom-internal-model-x')).toBe(196608);
    expect(getModelMaxOutput('openai', 'custom-internal-model-x')).toBe(65536);
  });
});
