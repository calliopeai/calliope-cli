import { assertResponseToolIdentities } from './stream-validation.js';
import { chatGPTSelected, chatChatGPT, assertChatGPTLimits } from './chatgpt.js';
import { googleAdcSelected } from '../auth/google.js';
/**
 * Provider Module - Entry Point
 *
 * Provider selection, routing, and re-exports.
 */

import * as config from '../config.js';
import { withRetry, StreamProtocolError, ProviderRefusalError } from '../errors.js';
import { ExecutionLimitError } from '../execution/types.js';
import { StreamAttempt, MAX_STREAM_ATTEMPTS } from './stream-attempt.js';
import { CompletedResponseInterruptedError, throwUnverifiedStreamFailure } from './response-retention.js';
import type { Message, Tool, LLMResponse, LLMProvider } from '../types.js';
import { DEFAULT_MODELS } from '../types.js';
import { getDiscoveredModels } from '../model-detection.js';
import { normalizeClaudeTier, resolveClaudeTierModel } from '../models/claude-tiers.js';
import { validateLLMResponse, type StreamCallback, type RetryCallback, type ChatOptions, type AdapterLimits } from './types.js';
export {deepSeekReasoning,toDeepSeekMessages,MAX_DEEPSEEK_REASONING_BYTES} from './deepseek-reasoning.js';
import { cancellable, throwIfCancelled } from '../cancellation.js';
import { HealthStore, providerTarget, summarizeHealth, healthFailure, healthOutcome, type HealthProvider } from '../health/index.js';
import { isLocalBackend, simplifyToolsForLocal } from '../local-model.js';
import { chatOpenAI, requiresResponsesAPI, assertOpenAIEffort } from './openai.js';
import { openRouterBounds } from './openrouter-bounds.js';

/**
 * Get available providers based on configured API keys
 */
export function getAvailableProviders(): LLMProvider[] {
  const providers: LLMProvider[] = [];

  if (config.getApiKey('anthropic')) providers.push('anthropic');
  if (config.getApiKey('google') || googleAdcSelected()) providers.push('google');
  if (chatGPTSelected() || config.getApiKey('openai')) providers.push('openai');
  if (config.getApiKey('openrouter')) providers.push('openrouter');
  if (config.getApiKey('together')) providers.push('together');
  if (config.getApiKey('groq')) providers.push('groq');
  if (config.getApiKey('fireworks')) providers.push('fireworks');
  if (config.getApiKey('mistral')) providers.push('mistral');
  if (config.getBaseUrl('ollama')) providers.push('ollama');
  if (config.getApiKey('huggingface')) providers.push('huggingface');
  if (config.getBaseUrl('openai-compat')) providers.push('openai-compat');
  if (config.getApiKey('deepseek')) providers.push('deepseek');
  if (config.getApiKey('xai')) providers.push('xai');
  if (config.getApiKey('cerebras')) providers.push('cerebras');
  if (config.getApiKey('bedrock') || config.getBaseUrl('bedrock') || process.env.AWS_ACCESS_KEY_ID || process.env.AWS_PROFILE || nativeBedrockConfigured()) providers.push('bedrock');

  return providers;
}

function nativeBedrockConfigured(): boolean {
  try { const target = providerTarget('bedrock'); return target.protocol === 'bedrock-converse' && target.credentials === 'configured'; }
  catch { return false; }
}

let healthHistoryWarningShown = false;
function healthHistoryWarning(warn?: (message: string) => void): void {
  try {
    if (warn) warn('Provider health history is unavailable; run calliope doctor to inspect or restore it.');
    else if (!healthHistoryWarningShown) {
      healthHistoryWarningShown = true;
      process.stderr.write('Provider health history is unavailable; run calliope doctor to inspect or restore it.\n');
    }
  } catch { /* Diagnostic presentation cannot change inference authority. */ }
}
function quarantined(provider: LLMProvider): boolean {
  try {
    const store = new HealthStore(), target = providerTarget(provider as HealthProvider);
    return summarizeHealth(store.read(), target, store.settings).quarantine.active;
  } catch { healthHistoryWarning(); return false; }
}

/**
 * Thrown by selectProvider when an explicitly-chosen provider (i.e. not 'auto')
 * has no usable credential. Carries the provider plus a message listing concrete
 * fix steps. Exported so callers can catch it and surface the fix rather than
 * crash or silently switch to a different provider (#217).
 */
export class ProviderUnavailableError extends Error {
  readonly provider: LLMProvider;
  constructor(provider: LLMProvider, message: string) {
    super(message);
    this.name = 'ProviderUnavailableError';
    this.provider = provider;
  }
}

/** Join fix clauses as "a, b, or c" (Oxford-style, single element passes through). */
function joinFixes(parts: string[]): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')}, or ${parts[parts.length - 1]}`;
}

/** Build the actionable "how to fix" message for an unconfigured provider. */
function unavailableMessage(provider: LLMProvider): string {
  if (provider === 'ai21') {
    return 'ai21 is retired: the AI21 Studio API was sunset on August 9, 2026. Remove the provider or migrate to a supported endpoint such as Hugging Face, Together, or an explicitly configured OpenAI-compatible gateway.';
  }
  const { apiKey, baseUrl } = config.getProviderEnvVars(provider);
  if (provider === 'ollama' || provider === 'openai-compat') {
    const fixes = ['calliope --setup', `/config set providers.${provider}.baseUrl <url>`];
    if (baseUrl) fixes.push(`export ${baseUrl}`);
    return `${provider} is selected but has no base URL. Fix: ${joinFixes(fixes)}.`;
  }
  if (provider === 'bedrock') {
    const fixes = ['calliope --setup', 'set AWS_PROFILE or AWS_ACCESS_KEY_ID', '/config set providers.bedrock.apiKey <key>'];
    return `bedrock is selected but has no AWS credentials. Fix: ${joinFixes(fixes)}.`;
  }
  const fixes = ['calliope --setup', `/config set providers.${provider}.apiKey <key>`];
  if (apiKey) fixes.push(`export ${apiKey}`);
  return `${provider} is selected but has no API key. Fix: ${joinFixes(fixes)}.`;
}

/**
 * Select the provider to serve a request.
 *
 * An explicit provider ('anthropic', 'openai', …) is honored only if it has a
 * usable credential; otherwise this throws ProviderUnavailableError rather than
 * silently falling through to a different provider (#217). Only 'auto' walks the
 * priority list and falls back.
 */
export function selectProvider(preferred: LLMProvider): LLMProvider {
  if (String(preferred) === 'litellm') throw new ProviderUnavailableError(preferred, 'LiteLLM support has been removed. Select a supported provider explicitly; no replacement was chosen.');
  if (preferred === 'openai' && chatGPTSelected()) return preferred;
  if (preferred !== 'auto') {
    if (preferred === 'ai21') throw new ProviderUnavailableError(preferred, unavailableMessage(preferred));
    // For local endpoints, check base URL instead of API key
    if (preferred === 'ollama' || preferred === 'openai-compat') {
      if (config.getBaseUrl(preferred)) return preferred;
    } else if (preferred === 'bedrock') {
      if (config.getApiKey('bedrock') || config.getBaseUrl('bedrock') || process.env.AWS_ACCESS_KEY_ID || process.env.AWS_PROFILE || nativeBedrockConfigured()) return preferred;
    } else {
      const key = config.getApiKey(preferred);
      if (key) return preferred;
    }
    // Explicitly requested but unconfigured: never silently switch providers.
    throw new ProviderUnavailableError(preferred, unavailableMessage(preferred));
  }

  // Auto-select: prefer Anthropic > OpenAI > Google > others
  const priority: LLMProvider[] = ['anthropic', 'openai', 'google', 'deepseek', 'xai', 'cerebras', 'mistral', 'openrouter', 'together', 'groq', 'fireworks', 'huggingface', 'bedrock', 'ollama', 'openai-compat'];

  const available = getAvailableProviders();
  for (const p of priority) if (available.includes(p) && !quarantined(p)) return p;

  throw new Error('No API keys configured or all available providers are quarantined. Run `calliope --setup` or `calliope doctor`.');
}

/**
 * Chat with the selected provider (with automatic retry)
 */
export async function chat(
  provider: LLMProvider,
  messages: Message[],
  tools: Tool[],
  model?: string,
  onToken?: StreamCallback,
  onRetry?: RetryCallback,
  options?: ChatOptions
): Promise<LLMResponse> {
  options = options ? { ...options } : undefined;
  const responseWriter = options?.onResponseReceived;
  const requestWriter = options?.onRequestReserved;
  throwIfCancelled(options?.signal);
  if (responseWriter !== undefined &&
      (typeof responseWriter !== 'function' || !options?.attemptBudget))
    throw new ExecutionLimitError('invalid', 'Response checkpoints require native attempt accounting and a host callback.');
  if (requestWriter !== undefined &&
      (typeof requestWriter !== 'function' || !options?.attemptBudget))
    throw new ExecutionLimitError('invalid', 'Request checkpoints require native attempt accounting and a host callback.');
  if (requestWriter) {
    messages = structuredClone(messages); tools = structuredClone(tools);
    if (options?.format !== undefined) options.format = structuredClone(options.format);
  }
  const bounded = !!options?.attemptBudget || !!options?.bounded;
  const maxOutputTokens = options?.maxOutputTokens;
  if (maxOutputTokens !== undefined && (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 100000000) || bounded && maxOutputTokens === undefined)
    throw new ExecutionLimitError('invalid','A bounded provider call requires a positive integer output limit.');
  const limits:AdapterLimits = { maxOutputTokens, bounded, reasoningEffort: options?.reasoningEffort,
    ...(options?.disableThinking ? { disableThinking: true } : {}),
    ...(options?.onThinking ? { onThinking: options.onThinking } : {}),
    ...(responseWriter ? { retainCompletedResponse: true } : {}) };
  const attemptBudget = options?.attemptBudget;
  const actualProvider = selectProvider(provider);
  const requestedModel = model || DEFAULT_MODELS[actualProvider];
  const requestedTier = (actualProvider === 'anthropic' || actualProvider === 'bedrock') ? normalizeClaudeTier(requestedModel) : undefined;
  const actualModel = (requestedTier && (actualProvider === 'anthropic' || actualProvider === 'bedrock')
    ? resolveClaudeTierModel(
      getDiscoveredModels(actualProvider) ?? [],
      requestedTier,
      actualProvider,
      actualProvider === 'bedrock' ? (config.getProviderCred('bedrock').region || 'us-east-1') : 'us-east-1',
    )?.id
    : undefined) || requestedModel;
  const subscription = actualProvider === 'openai' && chatGPTSelected();
  if (subscription) assertChatGPTLimits(limits);
  if (!subscription && messages.some(m => (m.providerMetadata?.openai as { chatgpt?: unknown } | undefined)?.chatgpt))
    throw new ExecutionLimitError('authority', 'ChatGPT subscription history requires subscription access. Start a new session to use API-key access.');
  if (bounded && actualProvider === 'openrouter') {
    const ceiling = attemptBudget ? attemptBudget.priceCeiling : options?.priceCeiling;
    openRouterBounds(ceiling);
    limits.priceCeiling = Object.freeze({ ...ceiling! });
  }
  if (limits.reasoningEffort !== undefined && actualProvider !== 'anthropic' &&
      !(actualProvider === 'openai' && requiresResponsesAPI(actualModel)))
    throw new ExecutionLimitError('authority', 'Explicit reasoning effort requires a native Anthropic or OpenAI Responses adapter.');
  let health: { store: HealthStore; target: ReturnType<typeof providerTarget> } | undefined;
  let quarantineHalt: string | undefined;
  try {
    const store = new HealthStore(), target = providerTarget(actualProvider as HealthProvider);
    health = { store, target };
    const quarantine = summarizeHealth(store.read(), target, store.settings).quarantine;
    if (quarantine.active) {
      const automatic = options?.selectionMode === 'auto' || provider === 'auto';
      const message = `${actualProvider} is quarantined after ${quarantine.failures} failures (${quarantine.reason}) until ${quarantine.expiresAt}; ${automatic ? 'automatic inference stopped before dispatch' : 'honoring your explicit selection for a recovery attempt'}.`;
      if (automatic) quarantineHalt = message;
      try {
        if (options?.onHealthWarning) {
          if (automatic) options.onHealthWarning(message, true);
          else options.onHealthWarning(message);
        }
        else process.stderr.write(message + '\n');
      } catch { /* Keep the independently decided quarantine outcome. */ }
    }
  } catch { healthHistoryWarning(options?.onHealthWarning); }
  if (quarantineHalt) throw new Error(quarantineHalt);

  // Local backends see a simplified (but execution-lossless) tool schema:
  // first-sentence descriptions, capped enums, and the edit_file anchor_hash
  // param. Cloud providers get the full schema unchanged. This is the single
  // seam for feature 1 — provider functions just serialize whatever they get.
  const backendTools = isLocalBackend(actualProvider) ? simplifyToolsForLocal(tools) : tools;

  const doChat = async (onToken?: StreamCallback, receive?: (response: LLMResponse) => Promise<void>, admittedTarget?: string): Promise<LLMResponse> => {
    throwIfCancelled(options?.signal);
    if (attemptBudget && providerTarget(actualProvider as HealthProvider).key !== admittedTarget)
      throw new ExecutionLimitError('authority', 'Provider endpoint changed before dispatch.');
    let response: LLMResponse;
    try { switch (actualProvider) {
      case 'anthropic': {
        const { chatAnthropic } = await import('./anthropic.js');
        response = await chatAnthropic(messages, backendTools, actualModel, onToken, options?.signal, limits);
        break;
      }
      case 'google': {
        const { chatGoogle } = await import('./google.js');
        response = await chatGoogle(messages, backendTools, actualModel, onToken, options?.signal, limits);
        break;
      }
      case 'openai':
        response = await (subscription ? chatChatGPT : chatOpenAI)(messages, backendTools, actualModel, onToken, options?.signal, limits);
        break;
      case 'openrouter':
      case 'together':
      case 'groq':
      case 'fireworks':
      case 'mistral':
      case 'ai21':
      case 'huggingface':
      case 'deepseek':
      case 'xai':
      case 'cerebras': {
        const { chatOpenAICompatible } = await import('./compat.js');
        response = await chatOpenAICompatible(actualProvider, messages, backendTools, actualModel, onToken, options?.signal, limits);
        break;
      }
      case 'ollama': {
        const { chatOllama } = await import('./ollama.js');
        response = await chatOllama(messages, backendTools, actualModel, onToken, { ...options, ...limits });
        break;
      }
      case 'openai-compat': {
        const { chatOpenAICompatible } = await import('./compat.js');
        response = await chatOpenAICompatible(actualProvider, messages, backendTools, actualModel, onToken, options?.signal, limits);
        break;
      }
      case 'bedrock': {
        const bedrockBase = config.getBaseUrl('bedrock');
        if (bedrockBase) {
          // Gateway/proxy mode (existing)
          const { chatOpenAICompatible } = await import('./compat.js');
          response = await chatOpenAICompatible(actualProvider, messages, backendTools, actualModel, onToken, options?.signal, limits);
        } else {
          // Native AWS mode
          const { chatBedrock } = await import('./bedrock.js');
          response = await chatBedrock(messages, backendTools, actualModel, onToken, options?.signal, maxOutputTokens, limits.retainCompletedResponse, limits.onThinking);
        }
        break;
      }
      default:
        throw new Error(`Provider ${actualProvider} not implemented`);
    } } catch (error) {
      if (error instanceof CompletedResponseInterruptedError && receive) {
        await receive(error.response);
        throw new ExecutionLimitError('unavailable', 'Completed provider response was retained after interruption; no further request is authorized.');
      }
      if(receive && !(error instanceof ExecutionLimitError))throwUnverifiedStreamFailure(error);
      throw error;
    }
    // A known response is retained before cancellation can discard it. The host
    // checkpoint records facts, not permission to continue a cancelled turn.
    if (receive) {
      await receive(response);
      throwIfCancelled(options?.signal);
      return validateLLMResponse(response);
    }
    // Validate and sanitize response before returning
    throwIfCancelled(options?.signal);
    return validateLLMResponse(response);
  };

  // Wrap with retry logic
  let attempt = 0;
  let lastStream: StreamAttempt | undefined;
  let lastAcknowledgements: (() => Promise<void>) | undefined;
  const observedChat = async (): Promise<LLMResponse> => {
    throwIfCancelled(options?.signal);
    const target = attemptBudget ? providerTarget(actualProvider as HealthProvider).key : undefined;
    // Admission errors are not provider failures and must not create a network retry.
    let ticket: string | undefined;
    try {
      if(actualProvider==='anthropic'){const { assertAnthropicEffort } = await import('./anthropic.js'); assertAnthropicEffort(actualModel,limits.reasoningEffort);}
      if(actualProvider==='openai')assertOpenAIEffort(actualModel,limits.reasoningEffort);
      if(attemptBudget?.inputCounting){
        if(actualProvider!=='anthropic')throw new ExecutionLimitError('authority','Input counting is unavailable for this provider protocol.');
        const { countAnthropicInput } = await import('./anthropic.js');
        limits.inputCount=await cancellable(countAnthropicInput(messages,backendTools,actualModel,!!onToken,options?.signal,limits),options?.signal);
        if(providerTarget(actualProvider as HealthProvider).key!==target)throw new ExecutionLimitError('authority','Provider endpoint changed during token counting.');
      }
      ticket = attemptBudget ? await attemptBudget.reserve({provider:actualProvider,model:actualModel,target:target!,maxOutputTokens:maxOutputTokens!,...(limits.inputCount?{inputCount:limits.inputCount}:{}),...(limits.priceCeiling?{priceCeiling:limits.priceCeiling}:{})}) : undefined;
      if ((responseWriter || requestWriter) && (typeof ticket !== 'string' || !ticket ||
          Buffer.byteLength(ticket) > 1024 || /[\x00-\x1f\x7f]/.test(ticket)))
        throw new ExecutionLimitError('unavailable', 'Provider checkpoint has no valid native reservation; no provider request was sent.');
    }
    catch (error) {
      throwIfCancelled(options?.signal);
      if (error instanceof ExecutionLimitError) throw error;
      throw new ExecutionLimitError('unavailable','Request admission could not be committed; no provider request was sent.');
    }
    let settlementStarted = false;
    const settle = async (outcome:'success'|'error'|'cancelled', usage?:LLMResponse['usage']) => {
      if (!attemptBudget || ticket === undefined || settlementStarted) return;
      settlementStarted = true;
      try { await attemptBudget.settle(ticket,outcome,usage); }
      catch (error) { if (error instanceof ExecutionLimitError) throw error; throw new ExecutionLimitError('unavailable','Provider outcome could not be committed; its reservation remains charged.'); }
    };
    let started = Date.now();
    const retryIndex = attempt++;
    let requestCheckpointFailed = false;
    let received: LLMResponse | undefined;
    let responseCheckpointFailed = false;
    let outputFailure: ExecutionLimitError | undefined;
    let notificationFailure: ExecutionLimitError | undefined;
    const acknowledgements = new Set<Promise<void>>();
    const observeAcknowledgement = (notify: () => unknown, failed: () => void): void => {
      let returned: unknown;
      try { returned = notify(); } catch { failed(); return; }
      // Attach rejection handling immediately; SDK stream callbacks remain synchronous.
      const acknowledgement = Promise.resolve(returned).then(() => {}, () => { failed(); });
      acknowledgements.add(acknowledgement);
      void acknowledgement.then(() => { acknowledgements.delete(acknowledgement); });
    };
    const flushAcknowledgements = async (): Promise<void> => {
      while (acknowledgements.size) await Promise.all([...acknowledgements]);
    };
    const assertAcknowledgements = async (): Promise<void> => {
      await flushAcknowledgements();
      if (outputFailure || notificationFailure) throw outputFailure ?? notificationFailure;
    };
    lastAcknowledgements = assertAcknowledgements;
    let responseOperation: Promise<LLMResponse> | undefined;
    let stream: StreamAttempt | undefined;
    const finishStream = (state: 'completed' | 'failed' | 'cancelled') => {
      try { stream?.finish(state); }
      catch { throw new ExecutionLimitError('unavailable', 'Terminal stream notification was not acknowledged; no further request is authorized.'); }
    };
    const record = (observation: Omit<import('../health/types.js').HealthObservation, 'provider' | 'target' | 'type'>) => {
      if (!health) return;
      try { health.store.append({ provider: health.target.provider, target: health.target.key, type: 'attempt',
        durationMs: Math.max(0, Math.min(86400000, Date.now() - started)), retryIndex, ...observation }); }
      catch { healthHistoryWarning(options?.onHealthWarning); }
    };
    try {
      throwIfCancelled(options?.signal);
      if (attemptBudget && providerTarget(actualProvider as HealthProvider).key !== target) throw new ExecutionLimitError('authority','Provider endpoint changed during budget admission.');
      if (requestWriter) {
        requestCheckpointFailed = true;
        try {
          const acknowledgment = await cancellable(requestWriter(Object.freeze({
            version: 1, reservationId: ticket!, provider: actualProvider, model: actualModel,
            target: target!, attempt: retryIndex + 1,
          })), options?.signal);
          if (acknowledgment !== undefined) throw new Error('Invalid request acknowledgment');
          throwIfCancelled(options?.signal);
        } catch {
          throwIfCancelled(options?.signal);
          throw new ExecutionLimitError('unavailable', 'Provider request checkpoint was not acknowledged; no provider request was sent.');
        }
        requestCheckpointFailed = false;
        started = Date.now();
      }
      if (onToken) {
        const output: StreamCallback = token => {
          if (outputFailure) return;
          observeAcknowledgement(() => onToken(token), () => {
            outputFailure = new ExecutionLimitError('unavailable', 'Stream output was not acknowledged; no further request is authorized.');
          });
          // Capture mode drains complete provider facts before reporting presentation failure.
          if (outputFailure && !responseWriter) throw outputFailure;
        };
        stream = new StreamAttempt(retryIndex + 1, output, event => {
          observeAcknowledgement(() => options?.onStreamEvent?.(event), () => {
            notificationFailure = new ExecutionLimitError('unavailable', `${['completed','failed','cancelled'].includes(event.state) ? 'Terminal stream' : 'Stream'} notification was not acknowledged; no further request is authorized.`);
          });
          if (notificationFailure && !responseWriter) throw notificationFailure;
        }, options?.signal);
      }
      lastStream = stream;
      await cancellable(assertAcknowledgements(), options?.signal);
      const operation = doChat(stream ? token => { if (!outputFailure) stream?.push(token); } : undefined, responseWriter ? async value => {
        assertResponseToolIdentities(value);
        received = value;
        try {
          const acknowledgment = await responseWriter!(Object.freeze({
            version: 1, reservationId: ticket!, provider: actualProvider, model: actualModel,
            target: target!, attempt: retryIndex + 1, usageReported: value.usage !== undefined,
            response: structuredClone(value),
          }));
          if (acknowledgment !== undefined) throw new Error('Invalid response acknowledgment');
        } catch {
          responseCheckpointFailed = true;
          throw new ExecutionLimitError('unavailable', 'Provider response checkpoint was not acknowledged; no further request is authorized.');
        }
      } : undefined, target);
      if (responseWriter) {
        // Caller cancellation stops waiting, but the adapter still owns its
        // original reservation until it returns or fails. Settle there exactly
        // once so a late response can supply usage after checkpoint delivery.
        responseOperation = operation.then(async response => {
          await flushAcknowledgements();
          await settle(response.finishReason === 'error' ? 'error' : 'success', response.usage);
          if (outputFailure || notificationFailure) throw outputFailure ?? notificationFailure;
          return response;
        }, async error => {
          await flushAcknowledgements();
          if (received) await settle(received.finishReason === 'error' ? 'error' : 'success', received.usage);
          else await settle(healthOutcome(error, options?.signal) === 'cancelled' ? 'cancelled' : 'error');
          throw error instanceof ExecutionLimitError ? error : outputFailure ?? notificationFailure ?? error;
        });
      }
      const response = await cancellable(responseOperation ?? operation, options?.signal);
      received = response;
      await cancellable(assertAcknowledgements(), options?.signal);
      if (stream && response.errorCode === 'refusal') {
        await settle('error', response.usage);
        throw new ProviderRefusalError();
      }
      await settle(response.finishReason === 'error' ? 'error' : 'success', response.usage);
      if (stream && response.finishReason === 'error' && response.errorCode !== 'invalid_tool_arguments')
        throw new StreamProtocolError('Provider returned an unsuccessful stream completion.');
      finishStream(response.finishReason === 'error' ? 'failed' : 'completed');
      await cancellable(assertAcknowledgements(), options?.signal);
      const usage = response.usage;
      record({ outcome: response.finishReason === 'error' ? 'error' : 'success',
        ...(response.finishReason === 'error' ? { failure: 'response' as const } : {}),
        capabilities: {
          ...(response.toolCalls?.length ? { tools: true } : {}),
          ...(onToken ? { streaming: true } : {}),
          usage: !!usage && Number.isSafeInteger(usage.inputTokens) && usage.inputTokens >= 0 && Number.isSafeInteger(usage.outputTokens) && usage.outputTokens >= 0,
        } });
      return response;
    } catch (caught) {
      await cancellable(flushAcknowledgements(), options?.signal).catch(() => {});
      const error = caught instanceof ExecutionLimitError ? caught : outputFailure ?? notificationFailure ?? caught;
      const outcome = healthOutcome(error, options?.signal);
      // Returned usage remains accounting evidence even if retention or the
      // caller was interrupted. Missing usage is still missing, never zero.
      if (!responseOperation) {
        if (received) await settle(received.finishReason === 'error' ? 'error' : 'success', received.usage);
        else await settle(outcome === 'cancelled' ? 'cancelled' : 'error');
      }
      try { finishStream(outcome === 'cancelled' ? 'cancelled' : 'failed'); }
      catch (notificationError) {
        // Preserve the original authority/accounting/retention failure. A
        // presentation error is terminal too, never permission to repeat I/O.
        if (error instanceof ExecutionLimitError || responseCheckpointFailed) throw error;
        throw notificationError;
      }
      await cancellable(flushAcknowledgements(), options?.signal).catch(() => {});
      if (requestCheckpointFailed || responseCheckpointFailed || error instanceof ExecutionLimitError) throw error;
      if (outputFailure || notificationFailure) throw outputFailure ?? notificationFailure;
      record({ outcome, ...(outcome === 'cancelled' ? { capabilities: { cancellation: true } } : { ...healthFailure(error), ...(outcome === 'timeout' ? { failure: 'timeout' as const } : {}) }) });
      throw outcome === 'cancelled' ? error : stream?.failure(error, !!options?.onStreamReset) ?? error;
    }
  };
  try { return await withRetry(observedChat, {
    signal: options?.signal,
    maxRetries: options?.maxProviderRetries ?? MAX_STREAM_ATTEMPTS - 1,
    initialDelayMs: 1000,
    onRetry: async (attempt, error, delayMs) => {
      throwIfCancelled(options?.signal);
      try {
        await options?.onStreamReset?.();
        lastStream?.retry(delayMs);
        await lastAcknowledgements?.();
        await onRetry?.(attempt, error, delayMs);
      } catch (error) {
        if (error instanceof ExecutionLimitError) throw error;
        throw new ExecutionLimitError('unavailable', 'Provider retry notification failed; no further execution is authorized.');
      }
    },
  }); } catch (error) {
    if (options?.signal?.aborted) {
      try { lastStream?.finish('cancelled'); } catch { /* Preserve the original cancellation or authority failure. */ }
    }
    throw error;
  }
}

// Re-export everything from sub-modules for public API
export { needsSummarization, getContextHealth, estimateContextUsage } from './types.js';
export type { StreamCallback, RetryCallback, ChatOptions, ProviderRequestCheckpoint, ProviderResponseCheckpoint } from './types.js';
export { requiresResponsesAPI, toResponsesInput, toResponsesTools } from './openai.js';

export type { StreamAttemptEvent } from './stream-attempt.js';
