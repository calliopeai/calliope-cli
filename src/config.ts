/**
 * Calliope CLI Configuration
 *
 * Manages user preferences and API keys using the conf package.
 * Config is stored in ~/.config/calliope/config.json (or platform equivalent)
 */

import Conf from 'conf';

// Re-export types from canonical source
export type { LLMProvider } from './types.js';
import type { LLMProvider } from './types.js';

/**
 * Provider credentials. One entry per provider in the nested `providers` map.
 * Not every field applies to every provider (e.g. `region`/`profile` are Bedrock,
 * `baseUrl` is Ollama/Bedrock/openai-compat).
 */
export interface ProviderCred {
  accessMethod?: 'api-key' | 'chatgpt' | 'google-adc';
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  region?: string;
  profile?: string;
  project?: string;
}

export interface TelemetryConfig {
  enabled?: boolean;
  serviceName?: string;
  otelEndpoint?: string;
  otelTracesEndpoint?: string;
  otelMetricsEndpoint?: string;
  otelHeaders?: Record<string, string>;
  captureContent?: boolean;
  metricsPort?: number;
  metricsHost?: string;
  pushgatewayUrl?: string;
}

export interface CalliopeConfig {
  chatgptFallback?: { model: string; maxProjectCostUsd: number; maxOutputTokens: number; cooldownSeconds: number } | null;
  // Setup state
  setupComplete: boolean;

  // Provider settings
  defaultProvider: LLMProvider;
  defaultModel?: string;

  // Provider credentials, keyed by provider name (e.g. 'anthropic', 'ollama',
  // 'bedrock', 'openai-compat'). Replaces the old flat *ApiKey / *BaseUrl keys.
  providers?: Partial<Record<string, ProviderCred>>;

  // Agent settings
  fleet?: { enabled: boolean };
  maxIterations: number;
  maxIterationTime: number;   // Max seconds per iteration (0 = no limit, default: 600)

  // Session settings
  autoSaveHistory: boolean;

  // Update settings
  autoUpgrade: boolean;  // Prompt to upgrade on startup if update available

  // Display settings
  collapseTools: boolean;      // Auto-collapse tool output
  toolDisplayLimit: number;    // Show last N tools expanded, rest collapsed (0 = all expanded)
  diffStyle: 'inline' | 'unified' | 'side-by-side';  // Diff display style

  // Circuit Breakers
  circuitBreakersEnabled: boolean;

  // Sandbox
  sandboxMode: 'auto' | 'native' | 'docker' | 'off';

  // Default startup permission mode ('auto' | 'auto-safe' | 'confirm')
  permissionMode: 'auto' | 'auto-safe' | 'confirm';

  // Smart Routing
  routing?: {
    enabled: boolean;
    costSensitivity: number;
    preferredProviders?: Exclude<LLMProvider, 'auto'>[];
    providerPool?: Exclude<LLMProvider, 'auto'>[];
    discoveryTimeoutMs?: number;
    /** 'private' restricts routing to `privateTargets`; off when absent. */
    dataPolicy?: 'private';
    privateTargets?: { provider: string; endpoint: string }[];
  };
  providerHealth?: {
    retentionEvents?: number;
    retentionDays?: number;
    failureThreshold?: number;
    failureWindowMs?: number;
    quarantineMs?: number;
    probeTimeoutMs?: number;
  };

  // Session Lifecycle
  sessionLogLimit: number;    // Cap retained ledger entries/runs/failures per session (0 = unlimited)
  bugReportTelemetry?: 'minimal' | 'standard' | 'full';

  // Governance (#189) — audit trail, budget caps, policy hook.
  // Audit run logs are ON by default (local disk, cheap; the audit trail is the point).
  audit?: {
    enabled?: boolean;   // default true
    dir?: string;        // override for the run-log directory (default ~/.calliope-cli/runs)
    retention?: number;  // keep the most recent N run-log files (default 100)
  };
  // Spend caps. Any cap left undefined is not enforced.
  budget?: {
    maxCostPerRun?: number;      // USD, per agent run
    maxTokensPerRun?: number;    // input+output tokens, per agent run
    maxCostPerProject?: number;  // USD, accumulated across runs in a project dir
  };
  // Pre-tool policy hook. `command` receives the tool-call JSON on stdin;
  // exit 0 = allow, non-zero = deny (stderr = reason), timeout = deny (fail closed).
  policy?: {
    command?: string;
    /** Built-in alternative to `command`: a judgment rules file (opt-in, off by default). */
    judgment?: string;
    judgmentProvider?: string;
    judgmentModel?: string;
    timeoutMs?: number;  // default 5000
  };
  // Plugin trust (#137). `devTrustLocal` names locally-edited plugins that are
  // exempt from entry-file hash pinning (see docs/security.md). A plugin cannot
  // add itself here — exemption is always a user-side decision.
  plugins?: {
    devTrustLocal?: string[];
  };
  // OpenTelemetry (OTLP) & Prometheus observability (#581) — opt-in, off by default.
  telemetry?: TelemetryConfig;
}

const DEFAULT_CONFIG = {
  setupComplete: false,
  defaultProvider: 'auto',
  maxIterations: 0,  // 0 = unlimited (circuit breakers provide safety)
  maxIterationTime: 600,  // 10 minutes per iteration (seconds, 0 = no limit)
  autoSaveHistory: true,
  autoUpgrade: true,
  collapseTools: false,
  toolDisplayLimit: 0,  // 0 = show all expanded
  diffStyle: 'inline',
  circuitBreakersEnabled: false,
  sandboxMode: 'auto',
  permissionMode: 'auto',
  sessionLogLimit: 0,  // Unlimited by default; set > 0 to cap retained session log items
  bugReportTelemetry: 'minimal',
} satisfies CalliopeConfig;

/**
 * Resolve the directory conf stores `config.json` in, and hard-guard tests.
 *
 * `CALLIOPE_CONFIG_DIR` overrides conf's default per-OS config location (conf's
 * `cwd` option). It is the single seam that lets the test suite point every
 * config read/write at a throwaway directory instead of the user's real store.
 *
 * The guard is the safety net behind #217: the config test suite calls
 * `resetConfig()` (conf's `clear()`) in beforeEach/afterEach, and under the old
 * default path that wiped the developer's real store on every run. Under Vitest
 * we therefore REFUSE to open the real store unless the isolation setup
 * (tests/setup/isolate-stores.ts) has pointed CALLIOPE_CONFIG_DIR at a temp dir.
 * Exported so the guard is unit-testable without spawning a subprocess.
 *
 * Outside tests with the override unset it returns `undefined`, which conf
 * treats as "use the env-paths default" (a falsy `cwd` is ignored by conf).
 */
export function resolveConfigCwd(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = env.CALLIOPE_CONFIG_DIR;
  if (env.VITEST && !dir) {
    throw new Error('tests must set CALLIOPE_CONFIG_DIR — refusing to touch the real config store');
  }
  return dir || undefined;
}

// Create config store
const config = new Conf<CalliopeConfig>({
  projectName: 'calliope',
  cwd: resolveConfigCwd(),
  defaults: DEFAULT_CONFIG,
  schema: {
    setupComplete: { type: 'boolean' },
    defaultProvider: { type: 'string' },
    defaultModel: { type: 'string' },
    providers: { type: 'object' },
    fleet: { type: 'object' },
    maxIterations: { type: 'number', minimum: 0, maximum: 1000000 },
    maxIterationTime: { type: 'number', minimum: 0, maximum: 3600 },
    autoSaveHistory: { type: 'boolean' },
    autoUpgrade: { type: 'boolean' },
    collapseTools: { type: 'boolean' },
    toolDisplayLimit: { type: 'number', minimum: 0, maximum: 100 },
    diffStyle: { type: 'string', enum: ['inline', 'unified', 'side-by-side'] },
    circuitBreakersEnabled: { type: 'boolean' },
    sandboxMode: { type: 'string', enum: ['auto', 'native', 'docker', 'off'] },
    permissionMode: { type: 'string', enum: ['auto', 'auto-safe', 'confirm'] },
    routing: { type: 'object', additionalProperties: false, properties: {
      enabled: { type: 'boolean' }, costSensitivity: { type: 'number', minimum: 0, maximum: 1 },
      preferredProviders: { type: 'array', items: { type: 'string' }, maxItems: 32 },
      providerPool: { type: 'array', items: { type: 'string' }, maxItems: 32 },
      discoveryTimeoutMs: { type: 'integer', minimum: 100, maximum: 30000 },
      dataPolicy: { type: 'string', enum: ['private'] },
      privateTargets: { type: 'array', maxItems: 32, items: { type: 'object', additionalProperties: false, required: ['provider', 'endpoint'],
        properties: { provider: { type: 'string' }, endpoint: { type: 'string', pattern: '^https?://' } } } },
    } },
    providerHealth: { type: 'object', additionalProperties: false, properties: {
      retentionEvents: { type: 'integer', minimum: 10, maximum: 10000 },
      retentionDays: { type: 'integer', minimum: 1, maximum: 365 },
      failureThreshold: { type: 'integer', minimum: 1, maximum: 100 },
      failureWindowMs: { type: 'integer', minimum: 1000, maximum: 86400000 },
      quarantineMs: { type: 'integer', minimum: 1000, maximum: 86400000 },
      probeTimeoutMs: { type: 'integer', minimum: 100, maximum: 60000 },
    } },
    sessionLogLimit: { type: 'number', minimum: 0, maximum: 100000 },
    bugReportTelemetry: { type: 'string', enum: ['minimal', 'standard', 'full'] },
    audit: { type: 'object' },
    budget: { type: 'object' },
    policy: { type: 'object' },
    plugins: { type: 'object' },
    telemetry: { type: 'object' },
  },
});

// ---------------------------------------------------------------------------
// Provider credential resolution
//
// Environment variables take precedence over stored config for every provider
// except the openai-compat base URL, which historically preferred the stored
// value — preserved here byte-for-byte. `model` has no environment fallback.
// ---------------------------------------------------------------------------

const PROVIDER_ENV: Record<string, { apiKey?: string | string[]; baseUrl?: string; region?: string[]; profile?: string; project?: string[] }> = {
  google: { apiKey: ['GOOGLE_API_KEY', 'GEMINI_API_KEY'], baseUrl: 'GOOGLE_GEMINI_BASE_URL', region: ['GOOGLE_CLOUD_LOCATION', 'VERTEX_LOCATION'], project: ['GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT'] },
  openai: { apiKey: 'OPENAI_API_KEY', baseUrl: 'OPENAI_BASE_URL' },
  xai: { apiKey: 'XAI_API_KEY', baseUrl: 'XAI_BASE_URL' },
  anthropic: { apiKey: 'ANTHROPIC_API_KEY', baseUrl: 'ANTHROPIC_BASE_URL' },
  ollama: { baseUrl: 'OLLAMA_BASE_URL' },
  bedrock: { apiKey: 'BEDROCK_API_KEY', baseUrl: 'BEDROCK_BASE_URL', region: ['AWS_REGION', 'AWS_DEFAULT_REGION'], profile: 'AWS_PROFILE' },
  cerebras: { apiKey: 'CEREBRAS_API_KEY', baseUrl: 'CEREBRAS_BASE_URL' },
  deepseek: { apiKey: 'DEEPSEEK_API_KEY', baseUrl: 'DEEPSEEK_BASE_URL' },
  fireworks: { apiKey: 'FIREWORKS_API_KEY' },
  groq: { apiKey: 'GROQ_API_KEY' },
  huggingface: { apiKey: 'HUGGINGFACE_API_KEY' },
  mistral: { apiKey: 'MISTRAL_API_KEY' },
  'openai-compat': { apiKey: 'OPENAI_COMPAT_API_KEY', baseUrl: 'OPENAI_COMPAT_BASE_URL' },
  openrouter: { apiKey: 'OPENROUTER_API_KEY' },
  together: { apiKey: 'TOGETHER_API_KEY' },
  ai21: { apiKey: 'AI21_API_KEY' },
};

/** Adapter identities come from the credential registry; model IDs remain discovered. */
export function getProviderNames(): Exclude<LLMProvider, 'auto'>[] {
  return Object.keys(PROVIDER_ENV).filter(name => name !== 'ai21') as Exclude<LLMProvider, 'auto'>[];
}

function firstEnv(names?: string | string[]): string | undefined {
  if (!names) return undefined;
  for (const name of Array.isArray(names) ? names : [names]) {
    const value = process.env[name];
    if (value) return value;
  }
  return undefined;
}

/**
 * Resolve credentials for a provider, merging the stored nested config with the
 * same environment-variable fallbacks that existed before the config shrink.
 */
export function getProviderCred(provider: string): ProviderCred {
  if (provider === 'litellm') return {}; // Retained settings never enable a retired provider.
  const stored: ProviderCred = (config.get('providers') ?? {})[provider] ?? {};
  const env = PROVIDER_ENV[provider] ?? {};
  // openai-compat prefers the stored base URL over the env var; all others prefer env.
  const baseUrl = provider === 'openai-compat'
    ? (stored.baseUrl || firstEnv(env.baseUrl))
    : (firstEnv(env.baseUrl) || stored.baseUrl);
  return {
    apiKey: firstEnv(env.apiKey) || stored.apiKey,
    baseUrl,
    model: stored.model,
    ...(stored.accessMethod ? { accessMethod: stored.accessMethod } : {}),
    region: firstEnv(env.region) || stored.region,
    profile: firstEnv(env.profile) || stored.profile,
    ...(firstEnv(env.project) || stored.project ? { project: firstEnv(env.project) || stored.project } : {}),
  };
}

/**
 * Write (merge) credentials for a provider into the nested `providers` map.
 * Only the fields present in `patch` are updated. Validates non-empty API keys
 * and well-formed base URLs, matching the old flat-key validation.
 */
export function setProviderCred(provider: string, patch: ProviderCred): void {
  if (provider === 'litellm') throw new Error('LiteLLM support has been removed. Select a supported provider explicitly.');
  if (patch.accessMethod !== undefined) {
    const validOpenAI = provider === 'openai' && ['api-key', 'chatgpt'].includes(patch.accessMethod);
    const validGoogle = provider === 'google' && ['api-key', 'google-adc'].includes(patch.accessMethod);
    if (!validOpenAI && !validGoogle) throw new Error('Invalid provider access method');
  }
  if (patch.apiKey !== undefined) {
    if (typeof patch.apiKey !== 'string' || patch.apiKey.trim().length === 0) {
      throw new Error(`API key for ${provider} must be a non-empty string`);
    }
  }
  if (patch.baseUrl !== undefined) {
    if (typeof patch.baseUrl !== 'string') {
      throw new Error(`Base URL for ${provider} must be a string`);
    }
    try {
      new URL(patch.baseUrl);
    } catch {
      throw new Error(`Base URL for ${provider} must be a valid URL`);
    }
  }

  const all = { ...(config.get('providers') ?? {}) };
  const merged: ProviderCred = { ...(all[provider] ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) {
      (merged as Record<string, unknown>)[key] = value;
    }
  }
  all[provider] = merged;
  config.set('providers', all);
}

/**
 * The credential environment variable(s) a provider reads, surfaced in the
 * "how to fix" hint when an explicitly-selected provider has no credential
 * (see providers/index.ts ProviderUnavailableError). `region`/`profile` arrays
 * are intentionally omitted — only the primary apiKey/baseUrl var is a hint.
 */
export function getProviderEnvVars(provider: string): { apiKey?: string; baseUrl?: string } {
  const env = PROVIDER_ENV[provider] ?? {};
  return { apiKey: Array.isArray(env.apiKey) ? env.apiKey[0] : env.apiKey, baseUrl: env.baseUrl };
}

/**
 * Get the full config object
 */
export function getConfig(): CalliopeConfig {
  return config.store;
}

/**
 * Get a specific config value
 */
export function get<K extends keyof CalliopeConfig>(key: K): CalliopeConfig[K] {
  return config.get(key);
}

/**
 * Set a config value with validation
 */
export function set<K extends keyof CalliopeConfig>(key: K, value: CalliopeConfig[K]): void {
  validateConfigValue(key, value);
  config.set(key, value as Exclude<CalliopeConfig[K], undefined>);
}

/**
 * Set multiple config values with validation
 */
export function unset(key: keyof CalliopeConfig): void {
  (config as unknown as { delete(k: string): void }).delete(key as string);
}

export function setMultiple(values: Partial<CalliopeConfig>): void {
  // Validate all values first before setting any
  for (const [key, value] of Object.entries(values)) {
    validateConfigValue(key as keyof CalliopeConfig, value);
  }
  // All validations passed, now set values
  for (const [key, value] of Object.entries(values)) {
    set(key as keyof CalliopeConfig, value);
  }
}

/**
 * Validate a single config value without setting it
 */
function validateConfigValue(key: keyof CalliopeConfig, value: unknown): void {
  if (value === undefined) throw new TypeError('Use unset() to clear config values');
  if (key === 'defaultProvider' && value === 'litellm') throw new Error('LiteLLM support has been removed. Select a supported provider explicitly.');
  if (key === 'maxIterations' && typeof value === 'number') {
    if (value < 0 || value > 1000000) {
      throw new Error('maxIterations must be between 0 and 1000000 (0 = unlimited)');
    }
  }
  if (key === 'sessionLogLimit' && typeof value === 'number') {
    if (value < 0 || value > 100000) {
      throw new Error('sessionLogLimit must be between 0 and 100000 (0 = unlimited)');
    }
  }
  if (key === 'permissionMode') {
    if (value !== 'auto' && value !== 'auto-safe' && value !== 'confirm') {
      throw new Error('permissionMode must be auto, auto-safe, or confirm');
    }
  }
}

/**
 * Check if setup is complete
 */
export function isSetupComplete(): boolean {
  return config.get('setupComplete') === true;
}

/**
 * Mark setup as complete
 */
export function markSetupComplete(): void {
  config.set('setupComplete', true);
}

/**
 * Get config file path (for display to user)
 */
export function getConfigPath(): string {
  return config.path;
}

/**
 * Reset config to defaults
 */
export function resetConfig(): void {
  config.clear();
}

/**
 * Check which providers have API keys configured
 */
export function getConfiguredProviders(): LLMProvider[] {
  const providers: LLMProvider[] = [];

  if (getProviderCred('google').apiKey) providers.push('google');
  if (getProviderCred('openai').accessMethod === 'chatgpt' || getProviderCred('openai').apiKey) providers.push('openai');
  if (getProviderCred('xai').apiKey) providers.push('xai');
  if (getProviderCred('anthropic').apiKey) providers.push('anthropic');
  if (getProviderCred('ollama').baseUrl) providers.push('ollama');
  const bedrock = getProviderCred('bedrock');
  if (bedrock.apiKey || bedrock.baseUrl || bedrock.profile || process.env.AWS_ACCESS_KEY_ID ||
      process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI || process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ||
      process.env.AWS_ROLE_ARN && process.env.AWS_WEB_IDENTITY_TOKEN_FILE) providers.push('bedrock');
  if (getProviderCred('cerebras').apiKey) providers.push('cerebras');
  if (getProviderCred('deepseek').apiKey) providers.push('deepseek');
  if (getProviderCred('fireworks').apiKey) providers.push('fireworks');
  if (getProviderCred('groq').apiKey) providers.push('groq');
  if (getProviderCred('huggingface').apiKey) providers.push('huggingface');
  if (getProviderCred('mistral').apiKey) providers.push('mistral');
  if (getProviderCred('openai-compat').baseUrl) providers.push('openai-compat');
  if (getProviderCred('openrouter').apiKey) providers.push('openrouter');
  if (getProviderCred('together').apiKey) providers.push('together');

  return providers;
}

/**
 * Get API key for a provider
 */
export function getApiKey(provider: LLMProvider): string | undefined {
  // Ollama has no API key — its "key" is the base URL.
  if (provider === 'ollama') return getProviderCred('ollama').baseUrl;
  // openai-compat defaults to a placeholder key when none is configured.
  if (provider === 'openai-compat') return getProviderCred('openai-compat').apiKey || 'openai-compat';
  return getProviderCred(provider).apiKey;
}

/**
 * Get base URL for a provider (for Ollama/Bedrock/openai-compat)
 */
export function getBaseUrl(provider: LLMProvider): string | undefined {
  if (provider === 'ollama') return getProviderCred('ollama').baseUrl || 'http://localhost:11434';
  if (provider === 'bedrock') return getProviderCred('bedrock').baseUrl;
  if (provider === 'openai-compat') return getProviderCred('openai-compat').baseUrl;
  return getProviderCred(provider).baseUrl;
}

// ---------------------------------------------------------------------------
// One-time migration to the nested provider-credential config format (#193)
// ---------------------------------------------------------------------------

// Old flat credential keys → [nested provider, field].
const LEGACY_FLAT_CREDS: Array<[string, string, keyof ProviderCred]> = [
  ['anthropicApiKey', 'anthropic', 'apiKey'],
  ['googleApiKey', 'google', 'apiKey'],
  ['openaiApiKey', 'openai', 'apiKey'],
  ['togetherApiKey', 'together', 'apiKey'],
  ['openrouterApiKey', 'openrouter', 'apiKey'],
  ['groqApiKey', 'groq', 'apiKey'],
  ['fireworksApiKey', 'fireworks', 'apiKey'],
  ['mistralApiKey', 'mistral', 'apiKey'],
  ['ai21ApiKey', 'ai21', 'apiKey'],
  ['huggingfaceApiKey', 'huggingface', 'apiKey'],
  ['ollamaBaseUrl', 'ollama', 'baseUrl'],
  ['litellmBaseUrl', 'litellm', 'baseUrl'],
  ['litellmApiKey', 'litellm', 'apiKey'],
  ['bedrockApiKey', 'bedrock', 'apiKey'],
  ['bedrockBaseUrl', 'bedrock', 'baseUrl'],
  ['awsRegion', 'bedrock', 'region'],
  ['awsProfile', 'bedrock', 'profile'],
  ['openaiCompatBaseUrl', 'openai-compat', 'baseUrl'],
  ['openaiCompatApiKey', 'openai-compat', 'apiKey'],
  ['openaiCompatModel', 'openai-compat', 'model'],
];

// The complete set of keys the current schema recognises. Anything else in a
// stored config is legacy (old flat creds, renamed routing keys, or junk from
// removed subsystems) and is dropped by the migration.
const SURVIVOR_KEYS = new Set<string>([
  'setupComplete', 'defaultProvider', 'defaultModel', 'providers', 'fleet',
  'maxIterations', 'maxIterationTime', 'autoSaveHistory', 'autoUpgrade',
  'collapseTools', 'toolDisplayLimit', 'diffStyle', 'circuitBreakersEnabled',
  'sandboxMode', 'permissionMode', 'routing', 'providerHealth', 'sessionLogLimit', 'bugReportTelemetry',
  // Governance (#189)
  'audit', 'budget', 'policy',
  // Plugin trust (#137)
  'plugins',
  // Observability (#581)
  'telemetry',
]);

/**
 * Migrate a stored config from the pre-#193 flat format to the nested format.
 * Runs once at startup and is idempotent — a second run is a no-op.
 *
 * Steps: (1) fold the old flat credential keys into `providers`, (2) rename the
 * smart-routing keys into `routing`, (3) drop every remaining non-survivor key
 * (cut settings + junk from removed subsystems). Values are read from a snapshot
 * so the live deletes below don't disturb the reads.
 */
export function migrateV3(): void {
  const store = { ...(config.store as unknown as Record<string, unknown>) };
  const raw = config as unknown as { delete(key: string): void };

  let hadFlatCred = false;
  const providers: Record<string, ProviderCred> = { ...((store.providers as Record<string, ProviderCred>) ?? {}) };

  for (const [flatKey, provider, field] of LEGACY_FLAT_CREDS) {
    if (flatKey in store) {
      hadFlatCred = true;
      const value = store[flatKey];
      if (typeof value === 'string' && value.length > 0) {
        providers[provider] = { ...(providers[provider] ?? {}), [field]: value };
      }
    }
  }

  // Fold the old smart-routing keys into the nested `routing` object.
  if (('smartRoutingEnabled' in store || 'smartRoutingCostSensitivity' in store) && !('routing' in store)) {
    const enabled = store.smartRoutingEnabled === true;
    const costSensitivity = typeof store.smartRoutingCostSensitivity === 'number'
      ? (store.smartRoutingCostSensitivity as number)
      : 0.3;
    config.set('routing', { enabled, costSensitivity });
  }

  if (hadFlatCred && Object.keys(providers).length > 0) {
    config.set('providers', providers);
  }

  // Drop every stored key not in the current schema: old flat creds, the renamed
  // routing keys, cut display settings, and junk from removed subsystems.
  for (const key of Object.keys(store)) {
    if (!SURVIVOR_KEYS.has(key)) raw.delete(key);
  }

  if (hadFlatCred) {
    console.error('calliope: migrated provider credentials to the new config format.');
  }
}

migrateV3();

export default config;
