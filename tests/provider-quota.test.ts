import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as config from '../src/config.js';
import {
  clearLiveRateLimits,
  parseRateLimitHeaders,
  recordRateLimitHeaders,
  getProviderQuotaSnapshot,
  pullProviderQuota,
  diagnoseProviderQuotas,
  formatQuotaReport,
} from '../src/usage/quota.js';

describe('provider account & quota usage tracking', () => {
  beforeEach(() => {
    config.resetConfig();
    clearLiveRateLimits();
  });

  afterEach(() => {
    clearLiveRateLimits();
    config.resetConfig();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('parses Anthropic and OpenAI rate-limit headers into normalized windows', () => {
    const anth = parseRateLimitHeaders('anthropic', {
      'anthropic-ratelimit-requests-limit': '100',
      'anthropic-ratelimit-requests-remaining': '8',
      'anthropic-ratelimit-tokens-limit': '80000',
      'anthropic-ratelimit-tokens-remaining': '64000',
      'anthropic-ratelimit-tokens-reset': '2026-11-30T01:00:00Z',
    });
    expect(anth).toMatchObject({
      limitRequests: 100,
      remainingRequests: 8,
      limitTokens: 80000,
      remainingTokens: 64000,
      resetTokensAt: '2026-11-30T01:00:00Z',
    });

    const oai = parseRateLimitHeaders('openai', {
      'x-ratelimit-limit-requests': '500',
      'x-ratelimit-remaining-requests': '0',
      'retry-after': '30',
    }, 429);
    expect(oai).toMatchObject({
      limitRequests: 500,
      remainingRequests: 0,
      retryAfterSeconds: 30,
      httpStatus: 429,
    });
  });

  it('flags low quota (<10% remaining) and depleted accounts (HTTP 402 / exhausted 429)', async () => {
    config.setProviderCred('anthropic', { apiKey: 'sk-ant-test' });
    recordRateLimitHeaders('anthropic', {
      'anthropic-ratelimit-requests-limit': '100',
      'anthropic-ratelimit-requests-remaining': '5',
    }, 200);

    const lowSnap = getProviderQuotaSnapshot('anthropic');
    expect(lowSnap.status).toBe('low');
    expect(lowSnap.warning).toContain('5% remaining');

    config.setProviderCred('openai', { apiKey: 'sk-oai-test' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } }),
      { status: 429, headers: { 'retry-after': '60' } },
    )));

    const depleted = await pullProviderQuota('openai');
    expect(depleted.status).toBe('depleted');
    expect(depleted.warning).toContain('exhausted');
  });

  it('pulls OpenRouter credit balances and flags low/depleted credits', async () => {
    config.setProviderCred('openrouter', { apiKey: 'sk-or-test' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ data: { total_credits: 10, total_usage: 9.5 } }),
      { status: 200 },
    )));
    const lowCredits = await pullProviderQuota('openrouter');
    expect(lowCredits.status).toBe('low');
    expect(lowCredits.credits?.remainingCreditsUsd).toBeCloseTo(0.5);
    expect(lowCredits.warning).toContain('$0.50 remaining');
  });

  it('formats a clean unified report across openai, anthropic, google, and openrouter', async () => {
    config.setProviderCred('google', { apiKey: 'AIza-test' });
    const report = await diagnoseProviderQuotas({ probe: false });
    expect(report.providers.map(p => p.provider)).toEqual(['openai', 'anthropic', 'google', 'openrouter']);
    const text = formatQuotaReport(report);
    expect(text).toContain('openai');
    expect(text).toContain('anthropic');
    expect(text).toContain('google');
    expect(text).toContain('openrouter');
  });
});
