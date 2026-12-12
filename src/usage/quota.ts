/**
 * Unified Provider Account & Quota Usage Tracker
 *
 * Aggregates account/quota depletion signals across OpenAI (API key + ChatGPT
 * subscription), Anthropic (Claude), and Google (AI Studio + Vertex AI ADC):
 *   1. Standard rate-limit / quota response headers (captured passively or via --probe)
 *   2. ChatGPT subscription quota circuit state (ChatGPTStore)
 *   3. Local provider health observations (HealthStore quota / rate_limit failures)
 *   4. Optional lightweight non-inference pull (GET /models) to check live status
 */

import * as config from '../config.js';
import { ChatGPTStore } from '../auth/chatgpt/store.js';
import { quotaCircuit } from '../auth/chatgpt/fallback.js';
import { googleAuthStatus } from '../auth/google.js';
import { HealthStore, providerTarget, summarizeHealth } from '../health/index.js';

export type QuotaProvider = 'openai' | 'anthropic' | 'google' | 'openrouter';
export type QuotaStatus = 'ok' | 'low' | 'rate_limited' | 'depleted' | 'unconfigured' | 'unknown';

export interface CreditBalance {
  totalCreditsUsd?: number;
  usedCreditsUsd?: number;
  remainingCreditsUsd?: number;
}

export interface RateLimitWindow {
  limitRequests?: number;
  remainingRequests?: number;
  resetRequestsAt?: string;
  limitTokens?: number;
  remainingTokens?: number;
  resetTokensAt?: string;
  retryAfterSeconds?: number;
  httpStatus?: number;
  observedAt: string;
}

export interface ProviderQuotaSnapshot {
  provider: QuotaProvider;
  authMode: 'api-key' | 'chatgpt' | 'google-adc' | 'none';
  status: QuotaStatus;
  accountInfo?: string;
  credits?: CreditBalance;
  rateLimit?: RateLimitWindow;
  quotaCircuit?: { reason: 'quota' | 'rate-limit'; until: string };
  lastQuotaFailure?: { kind: string; at: string };
  warning?: string;
}

export interface ProjectBudgetSummary {
  maxCostPerProjectUsd?: number;
  maxCostPerRunUsd?: number;
}

export interface QuotaReport {
  version: 1;
  type: 'provider-quota';
  generatedAt: string;
  probed: boolean;
  providers: ProviderQuotaSnapshot[];
  projectBudget?: ProjectBudgetSummary;
}

export const QUOTA_PROVIDERS: readonly QuotaProvider[] = ['openai', 'anthropic', 'google', 'openrouter'];

const liveRateLimits = new Map<QuotaProvider, RateLimitWindow>();

export function clearLiveRateLimits(): void {
  liveRateLimits.clear();
}

export function getLiveRateLimit(provider: string): RateLimitWindow | undefined {
  return liveRateLimits.get(provider as QuotaProvider);
}

function getHeader(headers: Headers | Record<string, string | undefined>, name: string): string | undefined {
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name) ?? undefined;
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, string | undefined>)) {
    if (k.toLowerCase() === lower && v !== undefined) return v;
  }
  return undefined;
}

function parseNum(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const n = Number(value.trim());
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/**
 * Parse standard rate-limit and quota headers across Anthropic, OpenAI, and Google.
 */
export function parseRateLimitHeaders(
  provider: QuotaProvider,
  headers: Headers | Record<string, string | undefined>,
  httpStatus?: number,
  now: Date = new Date(),
): RateLimitWindow | undefined {
  const limitRequests =
    parseNum(getHeader(headers, 'anthropic-ratelimit-requests-limit')) ??
    parseNum(getHeader(headers, 'x-ratelimit-limit-requests'));
  const remainingRequests =
    parseNum(getHeader(headers, 'anthropic-ratelimit-requests-remaining')) ??
    parseNum(getHeader(headers, 'x-ratelimit-remaining-requests'));
  const resetRequestsAt =
    getHeader(headers, 'anthropic-ratelimit-requests-reset') ??
    getHeader(headers, 'x-ratelimit-reset-requests');

  const limitTokens =
    parseNum(getHeader(headers, 'anthropic-ratelimit-tokens-limit')) ??
    parseNum(getHeader(headers, 'anthropic-ratelimit-input-tokens-limit')) ??
    parseNum(getHeader(headers, 'x-ratelimit-limit-tokens'));
  const remainingTokens =
    parseNum(getHeader(headers, 'anthropic-ratelimit-tokens-remaining')) ??
    parseNum(getHeader(headers, 'anthropic-ratelimit-input-tokens-remaining')) ??
    parseNum(getHeader(headers, 'x-ratelimit-remaining-tokens'));
  const resetTokensAt =
    getHeader(headers, 'anthropic-ratelimit-tokens-reset') ??
    getHeader(headers, 'anthropic-ratelimit-input-tokens-reset') ??
    getHeader(headers, 'x-ratelimit-reset-tokens');

  const retryAfterSeconds = parseNum(getHeader(headers, 'retry-after'));

  const hasAny =
    limitRequests !== undefined ||
    remainingRequests !== undefined ||
    limitTokens !== undefined ||
    remainingTokens !== undefined ||
    retryAfterSeconds !== undefined ||
    httpStatus === 402 ||
    httpStatus === 429;

  if (!hasAny) return undefined;

  return {
    ...(limitRequests !== undefined ? { limitRequests } : {}),
    ...(remainingRequests !== undefined ? { remainingRequests } : {}),
    ...(resetRequestsAt ? { resetRequestsAt } : {}),
    ...(limitTokens !== undefined ? { limitTokens } : {}),
    ...(remainingTokens !== undefined ? { remainingTokens } : {}),
    ...(resetTokensAt ? { resetTokensAt } : {}),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    observedAt: now.toISOString(),
  };
}

/** Record observed response headers for passive quota visibility during sessions. */
export function recordRateLimitHeaders(
  provider: QuotaProvider,
  headers: Headers | Record<string, string | undefined>,
  httpStatus?: number,
): RateLimitWindow | undefined {
  const parsed = parseRateLimitHeaders(provider, headers, httpStatus);
  if (parsed) liveRateLimits.set(provider, parsed);
  return parsed;
}

function classifyFromRateLimit(rl: RateLimitWindow | undefined): { status: QuotaStatus; warning?: string } | undefined {
  if (!rl) return undefined;
  if (rl.httpStatus === 402) {
    return { status: 'depleted', warning: 'Account billing or credit balance is depleted (HTTP 402).' };
  }
  if (rl.httpStatus === 429 || rl.remainingRequests === 0 || rl.remainingTokens === 0) {
    const resetNote = rl.retryAfterSeconds !== undefined
      ? ` Retry after ${rl.retryAfterSeconds}s.`
      : rl.resetTokensAt || rl.resetRequestsAt
        ? ` Resets at ${rl.resetTokensAt ?? rl.resetRequestsAt}.`
        : '';
    return { status: 'rate_limited', warning: `Rate limit or quota reached.${resetNote}` };
  }
  const reqRatio = rl.limitRequests && rl.remainingRequests !== undefined
    ? rl.remainingRequests / rl.limitRequests
    : undefined;
  const tokRatio = rl.limitTokens && rl.remainingTokens !== undefined
    ? rl.remainingTokens / rl.limitTokens
    : undefined;
  if ((reqRatio !== undefined && reqRatio <= 0.1) || (tokRatio !== undefined && tokRatio <= 0.1)) {
    const pct = Math.round(Math.min(reqRatio ?? 1, tokRatio ?? 1) * 100);
    return { status: 'low', warning: `Quota running low (${pct}% remaining in current window).` };
  }
  return { status: 'ok' };
}

/**
 * Build a local-only quota/account status snapshot for a provider.
 */
export function getProviderQuotaSnapshot(
  provider: QuotaProvider,
  options: { healthStore?: HealthStore; chatgptStore?: ChatGPTStore; now?: number } = {},
): ProviderQuotaSnapshot {
  const now = options.now ?? Date.now();
  const cred = config.getProviderCred(provider);
  let authMode: ProviderQuotaSnapshot['authMode'] = 'none';
  let accountInfo: string | undefined;
  let circuitInfo: ProviderQuotaSnapshot['quotaCircuit'];

  if (provider === 'openai') {
    if (cred.accessMethod === 'chatgpt') {
      authMode = 'chatgpt';
      try {
        const store = options.chatgptStore ?? new ChatGPTStore();
        const active = store.active();
        if (active?.email) accountInfo = active.email;
        const circuit = quotaCircuit(store, now);
        if (circuit) {
          circuitInfo = { reason: circuit.reason, until: new Date(circuit.until).toISOString() };
        }
      } catch {
        // Ignore unreadable ChatGPT store
      }
    } else if (config.getApiKey('openai')) {
      authMode = 'api-key';
    }
  } else if (provider === 'google') {
    const gStatus = googleAuthStatus();
    if (gStatus.accessMethod === 'google-adc' && gStatus.adcConfigured && gStatus.project) {
      authMode = 'google-adc';
      accountInfo = `project:${gStatus.project} (${gStatus.location})`;
    } else if (config.getApiKey('google')) {
      authMode = 'api-key';
      accountInfo = 'Google AI Studio';
    }
  } else if (provider === 'anthropic') {
    if (config.getApiKey('anthropic')) {
      authMode = 'api-key';
    }
  } else if (provider === 'openrouter') {
    if (config.getApiKey('openrouter')) {
      authMode = 'api-key';
    }
  }

  const rateLimit = liveRateLimits.get(provider);

  // Read recent quota/rate-limit failures from HealthStore (local only)
  let lastQuotaFailure: ProviderQuotaSnapshot['lastQuotaFailure'];
  try {
    const store = options.healthStore ?? new HealthStore();
    const events = store.read();
    const target = providerTarget(provider);
    const health = summarizeHealth(events, target, store.settings);
    if (health.lastFailure && (health.lastFailure.kind === 'quota' || health.lastFailure.kind === 'rate_limit')) {
      lastQuotaFailure = { kind: health.lastFailure.kind, at: health.lastFailure.at };
    }
  } catch {
    // Ignore health store read errors
  }

  if (authMode === 'none') {
    return {
      provider,
      authMode,
      status: 'unconfigured',
      warning: `No credentials configured for ${provider}.`,
    };
  }

  // Priority order: active ChatGPT quota circuit > live rate-limit headers > recent health quota failure > ok/unknown
  if (circuitInfo) {
    const isDepleted = circuitInfo.reason === 'quota';
    return {
      provider,
      authMode,
      status: isDepleted ? 'depleted' : 'rate_limited',
      ...(accountInfo ? { accountInfo } : {}),
      ...(rateLimit ? { rateLimit } : {}),
      quotaCircuit: circuitInfo,
      ...(lastQuotaFailure ? { lastQuotaFailure } : {}),
      warning: isDepleted
        ? `ChatGPT plan quota depleted until ${circuitInfo.until}. Switch provider or enable API-key fallback.`
        : `ChatGPT rate limit active until ${circuitInfo.until}.`,
    };
  }

  const rlClass = classifyFromRateLimit(rateLimit);
  if (rlClass) {
    return {
      provider,
      authMode,
      status: rlClass.status,
      ...(accountInfo ? { accountInfo } : {}),
      ...(rateLimit ? { rateLimit } : {}),
      ...(lastQuotaFailure ? { lastQuotaFailure } : {}),
      ...(rlClass.warning ? { warning: rlClass.warning } : {}),
    };
  }

  if (lastQuotaFailure) {
    const isDepleted = lastQuotaFailure.kind === 'quota';
    return {
      provider,
      authMode,
      status: isDepleted ? 'depleted' : 'rate_limited',
      ...(accountInfo ? { accountInfo } : {}),
      lastQuotaFailure,
      warning: isDepleted
        ? `Recent quota/billing exhaustion recorded at ${lastQuotaFailure.at}. Check account credits or switch provider.`
        : `Recent rate limit recorded at ${lastQuotaFailure.at}.`,
    };
  }

  return {
    provider,
    authMode,
    status: 'unknown',
    ...(accountInfo ? { accountInfo } : {}),
  };
}

/**
 * Lightweight non-inference pull against a provider's models endpoint to read
 * live quota/rate-limit headers or 402/429 depletion errors.
 */
export async function pullProviderQuota(
  provider: QuotaProvider,
  options: { signal?: AbortSignal; timeoutMs?: number; healthStore?: HealthStore; chatgptStore?: ChatGPTStore } = {},
): Promise<ProviderQuotaSnapshot> {
  const base = getProviderQuotaSnapshot(provider, options);
  if (base.authMode === 'none') return base;

  const timeoutMs = options.timeoutMs ?? 8000;
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;

  try {
    let url: string | undefined;
    const headers: Record<string, string> = {};

    if (provider === 'openai' && base.authMode === 'api-key') {
      const apiKey = config.getApiKey('openai');
      const baseUrl = (config.getBaseUrl('openai') || 'https://api.openai.com/v1').replace(/\/$/, '');
      url = `${baseUrl}/models`;
      if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
    } else if (provider === 'anthropic' && base.authMode === 'api-key') {
      const apiKey = config.getApiKey('anthropic');
      const baseUrl = (config.getBaseUrl('anthropic') || 'https://api.anthropic.com').replace(/\/$/, '');
      url = `${baseUrl}/v1/models`;
      if (apiKey) headers['x-api-key'] = apiKey;
      headers['anthropic-version'] = '2023-06-01';
    } else if (provider === 'openrouter' && base.authMode === 'api-key') {
      const apiKey = config.getApiKey('openrouter');
      const baseUrl = (config.getBaseUrl('openrouter') || 'https://openrouter.ai/api/v1').replace(/\/$/, '');
      const creditsUrl = `${baseUrl}/credits`;
      const res = await fetch(creditsUrl, {
        method: 'GET',
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        signal,
      });
      const rl = recordRateLimitHeaders(provider, res.headers, res.status);
      if (res.ok) {
        const json = await res.json().catch(() => null) as { data?: { total_credits?: number; total_usage?: number } } | null;
        const total = json?.data?.total_credits;
        const used = json?.data?.total_usage;
        if (typeof total === 'number' && typeof used === 'number') {
          const remaining = Math.max(0, total - used);
          const credits: CreditBalance = { totalCreditsUsd: total, usedCreditsUsd: used, remainingCreditsUsd: remaining };
          const ratio = total > 0 ? remaining / total : 0;
          if (remaining <= 0) {
            return { ...base, status: 'depleted', credits, ...(rl ? { rateLimit: rl } : {}), warning: `OpenRouter credits depleted ($${used.toFixed(2)} / $${total.toFixed(2)} used).` };
          }
          if (ratio <= 0.1 || remaining < 1) {
            return { ...base, status: 'low', credits, ...(rl ? { rateLimit: rl } : {}), warning: `OpenRouter credits low ($${remaining.toFixed(2)} remaining of $${total.toFixed(2)}).` };
          }
          return { ...base, status: 'ok', credits, ...(rl ? { rateLimit: rl } : {}) };
        }
      }
      return getProviderQuotaSnapshot(provider, options);
    } else if (provider === 'google' && base.authMode === 'api-key') {
      const apiKey = config.getApiKey('google');
      const baseUrl = (config.getBaseUrl('google') || 'https://generativelanguage.googleapis.com').replace(/\/v1beta\/?$/, '').replace(/\/$/, '');
      url = `${baseUrl}/v1beta/models`;
      if (apiKey) headers['x-goog-api-key'] = apiKey;
    }

    if (url) {
      const res = await fetch(url, { method: 'GET', headers, signal });
      const rl = recordRateLimitHeaders(provider, res.headers, res.status);
      if (res.status === 402) {
        return {
          ...base,
          status: 'depleted',
          ...(rl ? { rateLimit: rl } : {}),
          warning: `${provider} account billing or quota is depleted (HTTP 402).`,
        };
      }
      if (res.status === 429) {
        const body = await res.text().catch(() => '');
        const isQuota = /quota|insufficient_quota|credit|billing|exhausted/i.test(body);
        return {
          ...base,
          status: isQuota ? 'depleted' : 'rate_limited',
          ...(rl ? { rateLimit: rl } : {}),
          warning: isQuota
            ? `${provider} account quota is exhausted (HTTP 429). Check billing or switch provider.`
            : `${provider} is currently rate-limited (HTTP 429).`,
        };
      }
      if (res.ok) {
        const refreshed = getProviderQuotaSnapshot(provider, options);
        return refreshed.status === 'unknown' ? { ...refreshed, status: 'ok' } : refreshed;
      }
    }
  } catch {
    // Network/timeout errors leave local snapshot intact
  }

  return getProviderQuotaSnapshot(provider, options);
}

export async function diagnoseProviderQuotas(
  options: { probe?: boolean; signal?: AbortSignal; timeoutMs?: number; healthStore?: HealthStore; chatgptStore?: ChatGPTStore } = {},
): Promise<QuotaReport> {
  const providers = options.probe
    ? await Promise.all(QUOTA_PROVIDERS.map(p => pullProviderQuota(p, options)))
    : QUOTA_PROVIDERS.map(p => getProviderQuotaSnapshot(p, options));

  const budget = config.get('budget');
  const projectBudget: ProjectBudgetSummary | undefined = budget && (budget.maxCostPerProject !== undefined || budget.maxCostPerRun !== undefined)
    ? {
        ...(budget.maxCostPerProject !== undefined ? { maxCostPerProjectUsd: budget.maxCostPerProject } : {}),
        ...(budget.maxCostPerRun !== undefined ? { maxCostPerRunUsd: budget.maxCostPerRun } : {}),
      }
    : undefined;

  return {
    version: 1,
    type: 'provider-quota',
    generatedAt: new Date().toISOString(),
    probed: Boolean(options.probe),
    providers,
    ...(projectBudget ? { projectBudget } : {}),
  };
}

export function formatQuotaReport(report: QuotaReport): string {
  const lines = [
    `Provider account, credits & quota status (${report.probed ? 'live probe' : 'local observations; pass --probe for live check'})`,
  ];
  for (const p of report.providers) {
    const label = p.status.toUpperCase();
    const info = p.accountInfo ? ` (${p.accountInfo})` : '';
    lines.push(`\n${p.provider} [${p.authMode}]${info}: ${label}`);
    if (p.credits && p.credits.remainingCreditsUsd !== undefined) {
      lines.push(`  Credits: $${p.credits.remainingCreditsUsd.toFixed(2)} remaining ($${(p.credits.usedCreditsUsd ?? 0).toFixed(2)} / $${(p.credits.totalCreditsUsd ?? 0).toFixed(2)} used)`);
    }
    if (p.rateLimit) {
      const parts: string[] = [];
      if (p.rateLimit.remainingRequests !== undefined) {
        parts.push(`requests ${p.rateLimit.remainingRequests}${p.rateLimit.limitRequests !== undefined ? `/${p.rateLimit.limitRequests}` : ''}`);
      }
      if (p.rateLimit.remainingTokens !== undefined) {
        parts.push(`tokens ${p.rateLimit.remainingTokens}${p.rateLimit.limitTokens !== undefined ? `/${p.rateLimit.limitTokens}` : ''}`);
      }
      if (parts.length) lines.push(`  Remaining: ${parts.join(', ')}`);
      if (p.rateLimit.resetTokensAt || p.rateLimit.resetRequestsAt) {
        lines.push(`  Reset: ${p.rateLimit.resetTokensAt ?? p.rateLimit.resetRequestsAt}`);
      }
    }
    if (p.quotaCircuit) {
      lines.push(`  Quota circuit: ${p.quotaCircuit.reason} until ${p.quotaCircuit.until}`);
    }
    if (p.warning) {
      lines.push(`  Warning: ${p.warning}`);
    }
  }
  return lines.join('\n');
}
