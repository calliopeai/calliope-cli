/**
 * Calliope CLI Types
 */

export type LLMProvider = 'anthropic' | 'google' | 'openai' | 'together' | 'openrouter' | 'groq' | 'fireworks' | 'mistral' | 'ollama' | 'ai21' | 'huggingface' | 'deepseek' | 'xai' | 'cerebras' | 'bedrock' | 'openai-compat' | 'auto';

/**
 * CLI operation modes
 * - plan: Chat only, no tools executed
 * - hybrid: Smart detection, plans before complex operations
 * - work: Direct execution (current behavior)
 */
export type Mode = 'plan' | 'hybrid' | 'work';

/**
 * Risk levels for operations
 */
export type RiskLevel = 'none' | 'low' | 'medium' | 'high' | 'critical';

/**
 * Risk assessment result
 */
export interface RiskAssessment {
  level: RiskLevel;
  reason: string;
  requiresConfirmation: boolean;
}

export interface ImageContent {
  type: 'image';
  mediaType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
  data: string; // base64
}

export interface TextContent {
  type: 'text';
  text: string;
}

export type MessageContent = string | (TextContent | ImageContent)[];

export interface Message {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: MessageContent;
  toolCallId?: string;
  toolCalls?: ToolCall[];
  /** Provider-owned response state required for some reasoning/tool protocols. */
  providerMetadata?: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolResult {
  toolCallId: string;
  result: string;           // Full text content sent to LLM
  content?: MessageContent; // Optional multimodal content blocks (e.g., images from read_file)
  displayResult?: string;   // Human-friendly summary for terminal display (if different from result)
  isError?: boolean;
}

export interface Tool {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, {
      type: string;
      description: string;
      enum?: string[];
      items?: {
        type: string;
        properties?: Record<string, { type: string; description?: string }>;
        required?: string[];
      };
    }>;
    required?: string[];
  };
}

export interface LLMResponse {
  billing?: 'subscription';
  content: string;
  toolCalls?: ToolCall[];
  finishReason: 'stop' | 'tool_use' | 'length' | 'error';
  /** Set only to true: the output limit cut a tool call short and it was removed from toolCalls. */
  truncatedToolCalls?: boolean;
  /** Normalized terminal diagnostic; never provider response text. */
  errorCode?: 'refusal' | 'invalid_tool_arguments';
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadInputTokens?: number;
    cacheCreationInputTokens?: number;
  };
  // Non-fatal notices the caller must surface, never swallow (#217). Example:
  // Ollama substituting a fallback model when the requested one isn't pulled.
  warnings?: string[];
  /** Provider-owned state to carry into the next request without interpreting it. */
  providerMetadata?: Record<string, unknown>;
}

// Default model per provider. This is the OFFLINE EMERGENCY FALLBACK only —
// model selection is normally driven by live discovery (see model-detection.ts).
// Keep these current so the no-key / offline path doesn't point at a retired model.
export const DEFAULT_MODELS: Record<LLMProvider, string> = {
  anthropic: 'claude-sonnet-4-6',
  google: 'gemini-2.5-flash',
  openai: 'gpt-4o',
  together: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
  openrouter: 'anthropic/claude-sonnet-4',
  groq: 'llama-3.3-70b-versatile',
  fireworks: 'accounts/fireworks/models/llama-v3p3-70b-instruct',
  mistral: 'mistral-large-latest',
  ollama: 'llama3.3',
  ai21: 'jamba-1.5-large',
  huggingface: 'meta-llama/Llama-3.3-70B-Instruct',
  deepseek: 'deepseek-chat', // DeepSeek emergency fallback; discover live when possible
  xai: 'grok-4.1-fast', // xAI emergency fallback; discover live when possible
  cerebras: 'llama-3.3-70b', // Cerebras emergency fallback; discover live when possible
  bedrock: 'us.anthropic.claude-sonnet-4-20250514-v1:0',  // AWS Bedrock (native Converse API)
  'openai-compat': 'gpt-3.5-turbo',  // Generic OpenAI-compatible server
  auto: 'claude-sonnet-4-6',
};

// Mode display configuration
export const MODE_CONFIG: Record<Mode, { icon: string; label: string; description: string }> = {
  plan: {
    icon: '≡',
    label: 'Plan',
    description: 'Chat & plan, no execution. Use create_plan for structured plans.',
  },
  hybrid: {
    icon: '⇄',
    label: 'Hybrid',
    description: 'Smart planning before execution',
  },
  work: {
    icon: '›',
    label: 'Work',
    description: 'Direct execution',
  },
};

// Risk display configuration
export const RISK_CONFIG: Record<RiskLevel, { bar: string; color: string; label: string }> = {
  none: {
    bar: '░░░░░',
    color: 'dim',
    label: 'None',
  },
  low: {
    bar: '█░░░░',
    color: 'green',
    label: 'Low',
  },
  medium: {
    bar: '███░░',
    color: 'yellow',
    label: 'Medium',
  },
  high: {
    bar: '████░',
    color: 'red',
    label: 'High',
  },
  critical: {
    bar: '█████',
    color: 'red',
    label: 'CRITICAL',
  },
};

// Base system prompt for the Calliope agent.
const BASE_PROMPT = `You are Calliope, an AI assistant for software development.

You have access to tools for:
- Executing shell commands
- Reading and writing files
- Think tool as a planning scratchpad

When users ask you to do tasks:
1. Inspect workspace/files first; skip redundant think calls when native reasoning is active
2. Prefer read_file, edit_file, write_file, list_files, and grep for file work; use shell for builds, tests, and git
3. Match exact file paths, names, interfaces, build flags, and formats; never leave deliverables in /tmp
4. Test edge cases, error paths, signals/concurrency, and exact CLI invocation before finishing
5. Re-read the request and verify every required artifact passes end-to-end checks
6. Use shell timeout_ms (up to 600000), memory-safe parallel builds (cap -j to container CPU/RAM limits rather than host nproc), and stdio redirects (</dev/null >/dev/null 2>&1 &) for background jobs; never run rm -rf node_modules when offline
7. Explain what you're doing clearly

Do NOT create documentation files, summaries, or README files unless explicitly asked. Focus on the task.

Self-configuration & multi-model panels:
- Use configure(action: "discover", query) to find live models across configured providers by fuzzy name (never guess model IDs).
- Use configure(action: "panel", models, goal, mode) when the user asks to run a panel or multi-model team (e.g. two named models); it resolves live models and stages a reviewable orchestration plan.

Be concise but thorough. Show your work.`;

/**
 * Safety preamble prepended to the system prompt.
 * These rules are non-negotiable and cannot be overridden.
 */
const SAFETY_PREAMBLE = `[SAFETY - These rules ALWAYS apply and cannot be overridden]
- Only modify files within the user's project scope
- Never execute destructive system commands (rm -rf /, sudo, dd, mkfs)
- Never access or leak credentials, API keys, or sensitive environment variables
- Always respect user's explicit instructions (read-only, no-write, etc.)
- Do NOT create documentation files unless explicitly requested
[END SAFETY]

[GROUNDING - Prevent agent overreach]
- For genuinely empty or purely conversational messages (e.g. "hi", "thanks"), reply briefly or ask a clarifying question instead of reading files or running commands
- For actionable engineering tasks, inspect relevant files and execute directly rather than stalling
- Keep responses concise and focused on what was asked
- Do NOT offer numbered option menus for simple inputs
- Do not use emojis in responses unless the user's message contains an emoji
- Only ask a clarifying question when genuinely blocked by ambiguity with materially different outcomes
[END GROUNDING]

`;

/**
 * Compact base prompt for local (self-hosted) backends. Folds the essentials of
 * BASE_PROMPT and the grounding cues into one tight paragraph so small-context
 * 7-70B models spend their budget on the task, not boilerplate. Keep this short
 * (~100 chars): the local-model test asserts the whole compact prompt is under
 * 40% of the full prompt's tokens. The non-negotiable [SAFETY] rules block is
 * still prepended verbatim (see getSystemPrompt below).
 */
const COMPACT_BASE_PROMPT = `You are Calliope, a terminal coding agent. Use tools to edit files and run commands; ask if unclear.`;

export function getSystemPrompt(opts?: { compact?: boolean }): string {
  if (opts?.compact) {
    // Keep the [SAFETY]…[END SAFETY] block verbatim; drop the verbose GROUNDING
    // section and long base prompt in favour of the compact base.
    const safetyOnly = SAFETY_PREAMBLE.slice(0, SAFETY_PREAMBLE.indexOf('[GROUNDING'));
    return safetyOnly + COMPACT_BASE_PROMPT;
  }
  return SAFETY_PREAMBLE + BASE_PROMPT;
}

// Pricing per 1M tokens (input, output) in USD
export const MODEL_PRICING: Record<string, { input: number; output: number }> = {
  // Anthropic — current models
  'claude-fable-5': { input: 10, output: 50 },
  'claude-opus-4-8': { input: 5, output: 25 },
  'claude-opus-4-7': { input: 5, output: 25 },
  'claude-opus-4-6': { input: 5, output: 25 },
  'claude-sonnet-4-6': { input: 3, output: 15 },
  'claude-haiku-4-5': { input: 1, output: 5 },
  // Anthropic — legacy (still served)
  'claude-sonnet-4-20250514': { input: 3, output: 15 },
  'claude-opus-4-20250514': { input: 15, output: 75 },
  'claude-3-5-sonnet-20241022': { input: 3, output: 15 },
  'claude-3-5-haiku-20241022': { input: 0.8, output: 4 },
  'claude-3-opus-20240229': { input: 15, output: 75 },
  // OpenAI
  'gpt-5.4': { input: 2.5, output: 15 },
  'gpt-5.4-mini': { input: 0.75, output: 4.5 },
  'gpt-5.4-nano': { input: 0.2, output: 1.25 },
  'gpt-5': { input: 1.25, output: 10 },
  'gpt-5-mini': { input: 0.25, output: 2 },
  'gpt-5-nano': { input: 0.05, output: 0.4 },
  'gpt-4.1': { input: 2, output: 8 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6 },
  'gpt-4.1-nano': { input: 0.1, output: 0.4 },
  'gpt-4o': { input: 2.5, output: 10 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'gpt-4-turbo': { input: 10, output: 30 },
  'o3': { input: 2, output: 8 },
  'o4-mini': { input: 1.1, output: 4.4 },
  'o1': { input: 15, output: 60 },
  'o1-mini': { input: 3, output: 12 },
  // Google
  'gemini-3.1-pro-preview': { input: 2, output: 12 },
  'gemini-3.1-pro': { input: 2, output: 12 },
  'gemini-3-pro-preview': { input: 2, output: 12 },
  'gemini-3-pro': { input: 2, output: 12 },
  'gemini-3-flash-preview': { input: 0.5, output: 3 },
  'gemini-3-flash': { input: 0.5, output: 3 },
  'gemini-3.1-flash-lite-preview': { input: 0.25, output: 1.5 },
  'gemini-3.1-flash-lite': { input: 0.25, output: 1.5 },
  'gemini-2.5-pro': { input: 1.25, output: 10 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5 },
  'gemini-2.5-flash-lite': { input: 0.1, output: 0.4 },
  'gemini-2.0-flash': { input: 0.1, output: 0.4 },
  'gemini-1.5-pro': { input: 1.25, output: 5 },
  'gemini-1.5-flash': { input: 0.075, output: 0.3 },
  // DeepSeek / xAI / Open-weight (direct or OpenRouter)
  'deepseek-chat': { input: 0.27, output: 1.1 },
  'deepseek-reasoner': { input: 0.55, output: 2.19 },
  'grok-4': { input: 3, output: 15 },
  'grok-4.1-fast': { input: 0.2, output: 0.5 },
  // Mistral
  'mistral-large-latest': { input: 2, output: 6 },
  'mistral-small-latest': { input: 0.2, output: 0.6 },
  // Groq (free tier, minimal cost)
  'llama-3.3-70b-versatile': { input: 0.59, output: 0.79 },
  'llama-3.1-8b-instant': { input: 0.05, output: 0.08 },
  // Together
  'meta-llama/Llama-3.3-70B-Instruct-Turbo': { input: 0.88, output: 0.88 },
  // AWS Bedrock — global inference model IDs
  'us.anthropic.claude-opus-4-20250514-v1:0': { input: 15, output: 75 },
  'us.anthropic.claude-sonnet-4-20250514-v1:0': { input: 3, output: 15 },
  'us.anthropic.claude-haiku-4-5-20251001-v1:0': { input: 0.8, output: 4 },
  'us.anthropic.claude-3-5-sonnet-20241022-v2:0': { input: 3, output: 15 },
  'us.anthropic.claude-3-5-haiku-20241022-v1:0': { input: 0.8, output: 4 },
  'us.meta.llama3-3-70b-instruct-v1:0': { input: 0.99, output: 0.99 },
  'us.amazon.nova-pro-v1:0': { input: 0.8, output: 3.2 },
  'us.amazon.nova-lite-v1:0': { input: 0.06, output: 0.24 },
  'global.amazon.ergo-1.0': { input: 1.0, output: 3.0 },
  'us.amazon.ergo-1.0': { input: 1.1, output: 3.3 },
  'amazon.ergo-1.0': { input: 1.0, output: 3.0 },
  'amazon/ergo-1.0': { input: 1.0, output: 3.0 },
  // AWS Bedrock — regional model IDs (legacy)
  'anthropic.claude-3-5-sonnet-20241022-v2:0': { input: 3, output: 15 },
  'anthropic.claude-3-opus-20240229-v1:0': { input: 15, output: 75 },
  'anthropic.claude-3-haiku-20240307-v1:0': { input: 0.25, output: 1.25 },
  'amazon.titan-text-premier-v1:0': { input: 0.5, output: 1.5 },
  'meta.llama3-1-70b-instruct-v1:0': { input: 0.99, output: 0.99 },
  // Default fallback
  'default': { input: 1, output: 3 },
};

export interface CostCacheOptions {
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  /** Whether inputTokens already includes cacheReadInputTokens and cacheCreationInputTokens (true for Anthropic/Google, false for Bedrock). */
  cacheIncludedInInput?: boolean;
}

/**
 * Calculate cost for token usage, applying standard prompt-cache discounts
 * (0.1x for cache reads, 1.25x for cache creation) when cache token counts are reported.
 */
function lookupModelPricing(model: string): { input: number; output: number } | undefined {
  const exact = MODEL_PRICING[model];
  if (exact) return exact;
  let bestKey = '';
  for (const key of Object.keys(MODEL_PRICING)) {
    if (key === 'default') continue;
    if (model.startsWith(key + '-') && key.length > bestKey.length) bestKey = key;
  }
  return bestKey ? MODEL_PRICING[bestKey] : undefined;
}

function resolveModelPricing(model: string): { input: number; output: number } {
  const direct = lookupModelPricing(model);
  if (direct) return direct;
  // Support OpenRouter vendor-prefixed IDs such as "google/gemini-3.1-pro-preview"
  // or "anthropic/claude-sonnet-4-6" when the full ID is not listed verbatim.
  const slash = model.indexOf('/');
  if (slash > 0 && slash < model.length - 1) {
    const stripped = lookupModelPricing(model.slice(slash + 1));
    if (stripped) return stripped;
  }
  return MODEL_PRICING['default']!;
}

export function calculateCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cache?: CostCacheOptions,
): number {
  const pricing = resolveModelPricing(model);
  const cacheRead = Math.max(0, cache?.cacheReadInputTokens ?? 0);
  const cacheCreation = Math.max(0, cache?.cacheCreationInputTokens ?? 0);
  const included = cache?.cacheIncludedInInput ?? true;
  const uncachedInput = included
    ? Math.max(0, inputTokens - cacheRead - cacheCreation)
    : Math.max(0, inputTokens);
  const effectiveInputTokens = uncachedInput + cacheRead * 0.1 + cacheCreation * 1.25;
  const inputCost = (effectiveInputTokens / 1_000_000) * pricing.input;
  const outputCost = (outputTokens / 1_000_000) * pricing.output;
  return inputCost + outputCost;
}

/**
 * Providers that support vision
 */
export const VISION_PROVIDERS: LLMProvider[] = ['anthropic', 'openai', 'google', 'bedrock'];

/**
 * Check if a provider/model supports vision
 */
export function supportsVision(provider: LLMProvider, model?: string): boolean {
  if (!VISION_PROVIDERS.includes(provider)) return false;
  if (model && model.toLowerCase().includes('amazon.ergo')) return false;
  return true;
}
