import { StreamFramingWitness } from './stream-framing.js';
import { assertChatToolIdentity, parseCapturedToolArguments, assertChatStreamChunk, assertChatTerminalResponse } from './stream-validation.js';
/**
 * OpenAI-Compatible Provider
 *
 * Handles OpenRouter, Together, Groq, Fireworks, Mistral, AI21,
 * HuggingFace, DeepSeek, xAI, Cerebras, and Ollama via the OpenAI SDK.
 */

import OpenAI from 'openai';
import type { ChatCompletionCreateParamsStreaming, ChatCompletionCreateParamsNonStreaming, ChatCompletionCreateParamsBase } from 'openai/resources/chat/completions.js';
import { isCancellation, throwIfCancelled } from '../cancellation.js';
import * as config from '../config.js';
import { interruptCompletedResponse, throwUnverifiedStreamFailure } from './response-retention.js';
import { StreamProtocolError } from '../errors.js';
import type { Message, Tool, LLMResponse, LLMProvider, ToolCall } from '../types.js';
import { normalizeFinishReason, calculateMaxTokens, debugLog, iterateWithIdleTimeout, type StreamCallback, type AdapterLimits } from './types.js';
import { toOpenAIMessages, toOpenAITools, parseOpenAIToolCalls, resolveOpenAIRequestTimeoutMs } from './openai.js';
import { getOllamaFallbackModel } from '../model-detection.js';
import { openRouterBounds } from './openrouter-bounds.js';
import {deepSeekReasoning,toDeepSeekMessages} from './deepseek-reasoning.js';

// API base URLs for OpenAI-compatible providers
export const PROVIDER_BASE_URLS: Readonly<Record<string, string>> = {
  openrouter: 'https://openrouter.ai/api/v1',
  together: 'https://api.together.xyz/v1',
  groq: 'https://api.groq.com/openai/v1',
  fireworks: 'https://api.fireworks.ai/inference/v1',
  mistral: 'https://api.mistral.ai/v1',
  ai21: 'https://api.ai21.com/studio/v1',
  huggingface: 'https://router.huggingface.co/v1',
  deepseek: 'https://api.deepseek.com',
  xai: 'https://api.x.ai/v1',
  cerebras: 'https://api.cerebras.ai/v1',
};

// ---------------------------------------------------------------------------
// OpenAI-Compatible Server Shims
//
// Compatibility shims for popular local inference servers (LM Studio,
// AnythingLLM, vLLM, Jan, LocalAI). Each shim detects its target server by
// URL pattern and transforms request params to work around server-specific
// limitations. Merged from the former standalone shims module (#181).
// ---------------------------------------------------------------------------
export interface CompatShim {
  id: 'lmstudio' | 'anythingllm' | 'vllm' | 'jan' | 'localai' | 'none';
  name: string;
  description: string;
  detect(baseUrl: string): boolean;
  transformRequest(params: ChatCompletionCreateParamsBase): ChatCompletionCreateParamsBase;
  supportsTools: boolean;
  supportsStreaming: boolean;
}

// ---------------------------------------------------------------------------
// One-time tool-strip warnings (keyed by shim id)
// Exported for test resets via resetToolWarnings()
// ---------------------------------------------------------------------------

const warnedShims = new Set<string>();

/** Reset tool-strip warnings — for use in tests only. */
export function resetToolWarnings(): void {
  warnedShims.clear();
}

// ---------------------------------------------------------------------------
// Shim implementations
// ---------------------------------------------------------------------------

const lmstudioShim: CompatShim = {
  id: 'lmstudio',
  name: 'LM Studio',
  description: 'Local LLM server by LM Studio (default port 1234)',
  supportsTools: true,
  supportsStreaming: true,
  detect(baseUrl: string): boolean {
    return baseUrl.includes(':1234');
  },
  transformRequest(params: ChatCompletionCreateParamsBase): ChatCompletionCreateParamsBase {
    const result = { ...params };
    if (result.max_tokens == null && result.max_completion_tokens == null) {
      result.max_tokens = 8192;
    }
    return result;
  },
};

const anythingllmShim: CompatShim = {
  id: 'anythingllm',
  name: 'AnythingLLM',
  description: 'All-in-one AI application (default port 3001, /api/openai path)',
  supportsTools: false,
  supportsStreaming: true,
  detect(baseUrl: string): boolean {
    return baseUrl.includes(':3001') || baseUrl.includes('/api/openai');
  },
  transformRequest(params: ChatCompletionCreateParamsBase): ChatCompletionCreateParamsBase {
    const result = { ...params };
    if ((result.tools || result.tool_choice) && !warnedShims.has('anythingllm')) {
      warnedShims.add('anythingllm');
      process.stderr.write(
        '[openai-compat] AnythingLLM does not support tool_calls — stripping tools and tool_choice\n'
      );
    }
    delete result.tools;
    delete result.tool_choice;
    return result;
  },
};

const vllmShim: CompatShim = {
  id: 'vllm',
  name: 'vLLM',
  description: 'High-throughput inference engine (default port 8000)',
  supportsTools: true,
  supportsStreaming: true,
  detect(baseUrl: string): boolean {
    return baseUrl.includes(':8000');
  },
  transformRequest(params: ChatCompletionCreateParamsBase): ChatCompletionCreateParamsBase {
    const result = { ...params };
    if (result.max_tokens == null && result.max_completion_tokens == null) {
      result.max_tokens = 4096;
    }
    return result;
  },
};

const janShim: CompatShim = {
  id: 'jan',
  name: 'Jan',
  description: 'Open-source local AI desktop app (default port 1337)',
  supportsTools: false,
  supportsStreaming: true,
  detect(baseUrl: string): boolean {
    return baseUrl.includes(':1337');
  },
  transformRequest(params: ChatCompletionCreateParamsBase): ChatCompletionCreateParamsBase {
    const result = { ...params };
    if ((result.tools || result.tool_choice) && !warnedShims.has('jan')) {
      warnedShims.add('jan');
      process.stderr.write(
        '[openai-compat] Jan does not support tool_calls — stripping tools and tool_choice\n'
      );
    }
    delete result.tools;
    delete result.tool_choice;
    return result;
  },
};

const localaiShim: CompatShim = {
  id: 'localai',
  name: 'LocalAI',
  description: 'Free, open-source OpenAI alternative (default port 8080)',
  supportsTools: false,
  supportsStreaming: true,
  detect(baseUrl: string): boolean {
    return baseUrl.includes(':8080');
  },
  transformRequest(params: ChatCompletionCreateParamsBase): ChatCompletionCreateParamsBase {
    const result = { ...params };
    if ((result.tools || result.tool_choice) && !warnedShims.has('localai')) {
      warnedShims.add('localai');
      process.stderr.write(
        '[openai-compat] LocalAI does not support tool_calls — stripping tools and tool_choice\n'
      );
    }
    delete result.tools;
    delete result.tool_choice;
    // Convert system role messages to user messages with [SYSTEM] prefix
    if (result.messages) {
      result.messages = result.messages.map((msg) => {
        if (msg.role === 'system') {
          const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
          return { role: 'user' as const, content: `[SYSTEM] ${content}` };
        }
        return msg;
      });
    }
    return result;
  },
};

const noneShim: CompatShim = {
  id: 'none',
  name: 'None (pass-through)',
  description: 'No shim applied — pass requests through unchanged',
  supportsTools: true,
  supportsStreaming: true,
  detect(_baseUrl: string): boolean {
    return false;
  },
  transformRequest(params: ChatCompletionCreateParamsBase): ChatCompletionCreateParamsBase {
    return params;
  },
};

// ---------------------------------------------------------------------------
// Detection order (priority: env var → URL pattern → fallback)
// ---------------------------------------------------------------------------

const ALL_SHIMS: CompatShim[] = [lmstudioShim, anythingllmShim, vllmShim, janShim, localaiShim];

const SHIM_MAP: Record<string, CompatShim> = {
  lmstudio: lmstudioShim,
  anythingllm: anythingllmShim,
  vllm: vllmShim,
  jan: janShim,
  localai: localaiShim,
  none: noneShim,
};

/**
 * Detect which compatibility shim to use for the given base URL.
 *
 * Priority:
 * 1. `OPENAI_COMPAT_SHIM` env var (exact match to shim id)
 * 2. URL pattern matching (in order: lmstudio, anythingllm, vllm, jan, localai)
 * 3. Fallback to pass-through (none)
 */
export function detectShim(baseUrl: string): CompatShim {
  // 1. Env var override
  const envShim = process.env.OPENAI_COMPAT_SHIM;
  if (envShim && envShim in SHIM_MAP) {
    const shim = SHIM_MAP[envShim]!;
    if (shim.id !== 'none') {
      process.stderr.write(`[openai-compat] Detected ${shim.name} — applying compatibility shim\n`);
    }
    return shim;
  }

  // 2. URL pattern matching
  for (const shim of ALL_SHIMS) {
    if (shim.detect(baseUrl)) {
      process.stderr.write(`[openai-compat] Detected ${shim.name} — applying compatibility shim\n`);
      return shim;
    }
  }

  // 3. Pass-through
  return noneShim;
}

/**
 * Chat with OpenAI-compatible APIs (OpenRouter, Together, Groq, Mistral, etc.)
 */
export async function chatOpenAICompatible(
  provider: LLMProvider,
  messages: Message[],
  tools: Tool[],
  model: string,
  onToken?: StreamCallback,
  signal?: AbortSignal,
  limits?: AdapterLimits
): Promise<LLMResponse> {
  if (String(provider) === 'litellm') throw new Error('LiteLLM support has been removed. Select a supported provider explicitly.');
  const routingBounds = provider === 'openrouter' && limits?.bounded ? openRouterBounds(limits.priceCeiling) : {};
  // Local endpoints use base URL, others use API key
  let apiKey: string | undefined;
  let baseURL: string;

  if (provider === 'ollama') {
    const ollamaBase = config.getBaseUrl('ollama') || 'http://localhost:11434';
    // Append /v1 for OpenAI-compatible endpoint, unless already present
    baseURL = ollamaBase.endsWith('/v1') ? ollamaBase : `${ollamaBase}/v1`;
    apiKey = 'ollama'; // Ollama doesn't require a real API key
  } else if (provider === 'bedrock') {
    const bedrockBase = config.getBaseUrl('bedrock');
    if (!bedrockBase) throw new Error('Bedrock base URL not configured. Set BEDROCK_BASE_URL to your Bedrock gateway/proxy endpoint.');
    // Append /v1 for OpenAI-compatible endpoint, unless already present
    baseURL = bedrockBase.endsWith('/v1') ? bedrockBase : `${bedrockBase}/v1`;
    apiKey = config.getApiKey('bedrock') || 'bedrock'; // Key depends on gateway setup
  } else if (provider === 'openai-compat') {
    const rawBase = config.getBaseUrl('openai-compat') || 'http://localhost:1234';
    baseURL = rawBase.endsWith('/v1') ? rawBase : `${rawBase}/v1`;
    apiKey = config.getApiKey('openai-compat') || 'openai-compat';
  } else {
    apiKey = config.getApiKey(provider);
    if (!apiKey) throw new Error(`${provider} API key not configured`);

    const resolvedBase = PROVIDER_BASE_URLS[provider];
    if (!resolvedBase) throw new Error(`Unknown provider: ${provider}`);
    baseURL = config.getBaseUrl(provider) || resolvedBase;
  }

  // Apply openai-compat shim if applicable
  let activeShim: CompatShim | null = null;
  if (provider === 'openai-compat') {
    activeShim = detectShim(baseURL);
    if (limits?.bounded && tools.length && !activeShim.supportsTools)
      throw new Error('Bounded execution requires a server shim that preserves requested tools.');
  }

  // Bind the active transport at request setup time. This keeps provider
  // calls observable and cancellable for embedded runtimes and test harnesses
  // that install a scoped fetch implementation after module initialization.
  const framing = limits?.retainCompletedResponse && onToken ? new StreamFramingWitness() : undefined;
  const client = new OpenAI({
    apiKey,
    baseURL,
    timeout: resolveOpenAIRequestTimeoutMs(),
    maxRetries: 0,
    fetch: framing?.fetch ?? globalThis.fetch,
  });
  const openaiMessages = provider==='deepseek'?toDeepSeekMessages(messages):toOpenAIMessages(messages);
  const openaiTools = toOpenAITools(tools);

  // Calculate dynamic max_tokens based on available context space
  const dynamicMaxTokens = calculateMaxTokens(provider, model, messages, tools, limits?.maxOutputTokens);
  // OpenAI's own API rejects max_tokens on newer models; other servers only accept it.
  let targetsOpenAI = false;
  try {
    targetsOpenAI = new URL(baseURL).hostname === 'api.openai.com';
  } catch {
    targetsOpenAI = false;
  }
  const tokenField = targetsOpenAI ? { max_completion_tokens: dynamicMaxTokens } : { max_tokens: dynamicMaxTokens };
  debugLog(`${provider} request: model=${model}, ${targetsOpenAI ? 'max_completion_tokens' : 'max_tokens'}=${dynamicMaxTokens}`);

  const openRouterReasoning = (() => {
    if (provider !== 'openrouter') return {};
    if (limits?.disableThinking && !limits?.bounded) return { reasoning: { enabled: false } };
    if (limits?.reasoningEffort) {
      const effort = limits.reasoningEffort === 'max' || limits.reasoningEffort === 'xhigh'
        ? 'high'
        : limits.reasoningEffort;
      return { reasoning: { effort } };
    }
    return {};
  })();
  const extractCompatUsage = (rawUsage: { prompt_tokens: number; completion_tokens: number; prompt_tokens_details?: { cached_tokens?: number } }): NonNullable<LLMResponse['usage']> => {
    const cached = rawUsage.prompt_tokens_details?.cached_tokens;
    return {
      inputTokens: rawUsage.prompt_tokens,
      outputTokens: rawUsage.completion_tokens,
      ...(!limits?.bounded && typeof cached === 'number' && cached > 0 ? { cacheReadInputTokens: cached } : {}),
    };
  };

  // Use streaming if callback provided
  // Stream text content while collecting tool calls
  if (onToken) {
    let content = '';
    let reasoningContent:string|undefined;
    let toolCallDeltas: Record<number, { id: string; name: string; arguments: string }> = {};
    let finishReason: 'stop' | 'tool_use' | 'length' | 'error' = 'stop';
    let rawFinishReason: string | undefined;
    let usage: LLMResponse['usage'];

    let completed = false;
    const normalized = (): LLMResponse => {
      // Convert tool call deltas to tool calls
      let truncatedToolCalls = false;
      const toolCalls: ToolCall[] = [];
      for (const tc of Object.values(toolCallDeltas)) {
        const capturedArgs = limits?.retainCompletedResponse ? parseCapturedToolArguments(tc.arguments, finishReason === 'length') : undefined;
        if (!tc.id || !tc.name) {
          if (limits?.retainCompletedResponse && finishReason !== 'length') throw new StreamProtocolError('Incomplete provider tool identity; its reservation remains charged.');
          if (limits?.retainCompletedResponse) truncatedToolCalls = true;
          continue;
        }
        if (finishReason === 'length' && !tc.arguments.trim()) {
          truncatedToolCalls = true;
          continue;
        }
        let parsedArgs: Record<string, unknown> = {};
        try {
          if (limits?.retainCompletedResponse) {
            const parsed = capturedArgs;
            if (parsed === undefined) { truncatedToolCalls = true; continue; }
            parsedArgs = parsed;
          } else parsedArgs = JSON.parse(tc.arguments || '{}');
        } catch (error) {
          if (limits?.retainCompletedResponse && error instanceof StreamProtocolError) throw error;
          debugLog(`Failed to parse streaming tool call arguments for ${tc.name}: ${tc.arguments?.substring(0, 200)}`);
          // Output limit cut the arguments short: drop the call and flag it (#487).
          if (finishReason === 'length') {
            truncatedToolCalls = true;
            continue;
          }
          if (limits?.retainCompletedResponse) throw new StreamProtocolError('Malformed provider tool arguments; its reservation remains charged.');
        }
        toolCalls.push({ id: tc.id, name: tc.name, arguments: parsedArgs });
      }

      finishReason = normalizeFinishReason(finishReason, toolCalls.length > 0);

      const warnings: string[] = [];
      if (!usage) warnings.push('Streaming usage was not reported; token and cost totals are incomplete.');
      if (finishReason === 'error' && rawFinishReason) warnings.push(`${provider} finish_reason=${rawFinishReason}`);

      return {
        content,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        finishReason,
        ...(truncatedToolCalls ? { truncatedToolCalls: true } : {}),
        usage,
        ...(reasoningContent===undefined?{}:{providerMetadata:{deepseek:{version:1,reasoningContent}}}),
        warnings: warnings.length > 0 ? warnings : undefined,
      };
    };
    try {
      let streamParams: ChatCompletionCreateParamsStreaming = {
        model,
        messages: openaiMessages,
        tools: openaiTools.length > 0 ? openaiTools : undefined,
        ...tokenField,
        stream: true,
        ...(limits?.bounded || provider === 'openrouter' ? { stream_options: { include_usage: true } } : {}),
        ...routingBounds,
        ...openRouterReasoning,
      };
      if (activeShim) streamParams = activeShim.transformRequest(streamParams) as ChatCompletionCreateParamsStreaming;
      const stream = await client.chat.completions.create(streamParams, signal ? { signal } : undefined);

      for await (const chunk of iterateWithIdleTimeout(stream, provider)) {
        if (limits?.retainCompletedResponse) assertChatStreamChunk(chunk, usage);
        if(limits?.retainCompletedResponse && completed && chunk.choices?.length) throw new StreamProtocolError('Chat data followed terminal proof; its reservation remains charged.');
        if (chunk.usage) usage = extractCompatUsage(chunk.usage as { prompt_tokens: number; completion_tokens: number; prompt_tokens_details?: { cached_tokens?: number } });
        const choice = chunk.choices[0];
        if (!choice) continue;
        const deltaExt = choice.delta as { reasoning_content?: unknown; reasoning?: unknown } | undefined;
        const thoughtDelta = typeof deltaExt?.reasoning_content === 'string'
          ? deltaExt.reasoning_content
          : (provider === 'openrouter' && typeof deltaExt?.reasoning === 'string' ? deltaExt.reasoning : undefined);
        if (thoughtDelta) limits?.onThinking?.(thoughtDelta);
        if(provider==='deepseek')reasoningContent=deepSeekReasoning(deltaExt?.reasoning_content,reasoningContent);

        // Handle text content
        const textDelta = choice.delta?.content;
        if (textDelta) {
          content += textDelta;
          onToken(textDelta);
        }

        // Handle tool calls (collect deltas)
        const toolCallDelta = choice.delta?.tool_calls;
        if (toolCallDelta) {
          for (const tc of toolCallDelta) {
            if (limits?.retainCompletedResponse) assertChatToolIdentity(tc.index, tc, toolCallDeltas);
            if (!toolCallDeltas[tc.index]) {
              toolCallDeltas[tc.index] = { id: '', name: '', arguments: '' };
            }
            const slot = toolCallDeltas[tc.index]!;
            if (tc.id) slot.id = tc.id;
            if (tc.function?.name) slot.name = tc.function.name;
            if (tc.function?.arguments) slot.arguments += tc.function.arguments;
          }
        }

        // Track finish reason
        if (choice.finish_reason) { rawFinishReason = choice.finish_reason; finishReason = normalizeFinishReason(choice.finish_reason); completed = true; }
      }

      // The SDK's async iterator can end normally after an abort.
      throwIfCancelled(signal);
      if (limits?.retainCompletedResponse && !completed) throw new StreamProtocolError('Compatible provider stream ended without terminal proof; its reservation remains charged.');
      framing?.assertBoundary();
      return normalized();
    } catch (streamError) {
      if (limits?.retainCompletedResponse && streamError instanceof StreamProtocolError) throw streamError;
      if (limits?.retainCompletedResponse) framing?.assertInterruptionBoundary();
      if (limits?.retainCompletedResponse && completed) interruptCompletedResponse(normalized(), streamError);
      if (limits?.retainCompletedResponse) throwUnverifiedStreamFailure(streamError);
      throwIfCancelled(signal);
      if (isCancellation(streamError)) throw streamError;
      // Keep diagnostics out of assistant tokens; shared retry handling owns errors.
      const errMsg = streamError instanceof Error ? streamError.message : String(streamError);
      debugLog(`${provider} streaming failed:`, errMsg);
      throw streamError;
    }
  }

  // Non-streaming request with Ollama fallback (#41)
  let actualModel = model;
  let response;
  try {
    let reqParams: ChatCompletionCreateParamsNonStreaming = {
      model: actualModel,
      messages: openaiMessages,
      tools: openaiTools.length > 0 ? openaiTools : undefined,
      ...tokenField,
      ...routingBounds,
      ...openRouterReasoning,
    };
    if (activeShim) reqParams = activeShim.transformRequest(reqParams) as ChatCompletionCreateParamsNonStreaming;
    response = await client.chat.completions.create(reqParams, signal ? { signal } : undefined);
  } catch (error: unknown) {
    // Ollama model not found - try fallback discovery
    const status = (error as { status?: number })?.status;
    if (!limits?.bounded && provider === 'ollama' && (status === 404 || String(error).includes('not found'))) {
      const fallback = await getOllamaFallbackModel();
      if (fallback && fallback !== model) {
        debugLog(`Ollama model "${model}" not found, falling back to "${fallback}"`);
        actualModel = fallback;
        let fallbackParams: ChatCompletionCreateParamsNonStreaming = {
          model: actualModel,
          messages: openaiMessages,
          tools: openaiTools.length > 0 ? openaiTools : undefined,
          ...tokenField,
        };
        if (activeShim) fallbackParams = activeShim.transformRequest(fallbackParams) as ChatCompletionCreateParamsNonStreaming;
        response = await client.chat.completions.create(fallbackParams, signal ? { signal } : undefined);
      } else {
        throw new Error(`Ollama model "${model}" not found. Pull it with: ollama pull ${model}`);
      }
    } else {
      throw error;
    }
  }

  if (limits?.retainCompletedResponse) assertChatTerminalResponse(response);

  if (!response.choices || response.choices.length === 0) {
    throw new Error(`Empty response from ${provider} API`);
  }

  const choice = response.choices[0]!;
  const message = choice.message;
  const reasoningContent=provider==='deepseek'?deepSeekReasoning((message as {reasoning_content?:unknown}).reasoning_content):undefined;
  let truncatedToolCalls = false;
  const toolCalls = parseOpenAIToolCalls(message.tool_calls, normalizeFinishReason(choice.finish_reason), () => {
    truncatedToolCalls = true;
  });

  // Map finish reasons
  const finishReason = normalizeFinishReason(choice.finish_reason, toolCalls.length > 0);

  return {
    content: message.content || '',
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    finishReason,
    ...(truncatedToolCalls ? { truncatedToolCalls: true } : {}),
    ...(reasoningContent===undefined?{}:{providerMetadata:{deepseek:{version:1,reasoningContent}}}),
    usage: response.usage ? extractCompatUsage(response.usage as { prompt_tokens: number; completion_tokens: number; prompt_tokens_details?: { cached_tokens?: number } }) : undefined,
  };
}
