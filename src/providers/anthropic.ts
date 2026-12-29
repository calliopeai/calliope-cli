import { AnthropicBlocks, type CapturedAnthropicThinkingBlock } from './anthropic-blocks.js';
import { assertToolArgumentObject, assertAnthropicTerminalResponse, assertAnthropicInputUsage, assertTerminalReason } from './stream-validation.js';
import { StreamFramingWitness } from './stream-framing.js';
/**
 * Anthropic Claude Provider
 */

import Anthropic from '@anthropic-ai/sdk';
import {createHash} from 'node:crypto';
import {getDiscoveredModels} from '../model-detection.js';
import {isReasoningEffort} from '../models/index.js';
import {ExecutionLimitError} from '../execution/types.js';
import {validateInputCount,type InputCount} from '../execution/billing.js';
import { isCancellation, throwIfCancelled } from '../cancellation.js';
import * as config from '../config.js';
import { interruptCompletedResponse, throwUnverifiedStreamFailure } from './response-retention.js';
import { StreamProtocolError } from '../errors.js';
import type { Message, Tool, LLMResponse, ToolCall, TextContent, MessageContent } from '../types.js';
import { normalizeFinishReason, getTextContent, calculateMaxTokens, debugLog, type StreamCallback, type AdapterLimits } from './types.js';

/**
 * Convert MessageContent to Anthropic content format
 */
function toAnthropicContent(content: MessageContent): Anthropic.MessageParam['content'] {
  if (typeof content === 'string') {
    return content;
  }

  return content.map(block => {
    if (block.type === 'text') {
      return { type: 'text' as const, text: block.text };
    } else if (block.type === 'image') {
      return {
        type: 'image' as const,
        source: {
          type: 'base64' as const,
          media_type: block.mediaType,
          data: block.data,
        },
      };
    }
    return { type: 'text' as const, text: '' };
  });
}

/**
 * Whether a model supports adaptive thinking. Live discovery answers this
 * (`capabilities.thinking.types.adaptive`); the name check is only the offline
 * fallback (Opus 4.6+, Sonnet 4.6+, Fable/Mythos 5). Older models (Haiku 4.5,
 * the dated -20250514 ids, Claude 3.x) do not, so we omit the parameter for
 * them to avoid a 400.
 */
export function supportsAdaptiveThinking(model: string): boolean {
  const discovered = getDiscoveredModels('anthropic')?.find(m => m.id === model || m.aliases?.includes(model));
  if (discovered?.capabilities?.adaptiveThinking !== undefined) return discovered.capabilities.adaptiveThinking;
  const m = model.toLowerCase();
  return /claude-opus-(4-[678]|5)/.test(m)
    || /claude-sonnet-(4-6|5)/.test(m)
    || m.includes('claude-fable-5')
    || m.includes('claude-mythos-5');
}

/** Rechecked before admission and after its asynchronous reservation boundary. */
export function assertAnthropicEffort(model:string,effort:AdapterLimits['reasoningEffort']):void {
  if (effort !== undefined) {
    const discovered = getDiscoveredModels('anthropic')?.find(m => m.id === model || m.aliases?.includes(model));
    if (!isReasoningEffort(effort) || !discovered?.reasoningEfforts?.includes(effort))
      throw new ExecutionLimitError('authority', 'Live discovery does not confirm the requested reasoning effort; refresh models or remove the explicit effort setting.');
  }
}

const DEFAULT_ANTHROPIC_STREAM_MAX_TOKENS = 16384;
const DEFAULT_ANTHROPIC_ADAPTIVE_STREAM_MAX_TOKENS = 32768;

function resolveAnthropicStreamMaxCap(model: string): number {
  const raw = Number(process.env.CALLIOPE_ANTHROPIC_MAX_OUTPUT_TOKENS);
  if (Number.isSafeInteger(raw) && raw >= 1024) return raw;
  return supportsAdaptiveThinking(model)
    ? DEFAULT_ANTHROPIC_ADAPTIVE_STREAM_MAX_TOKENS
    : DEFAULT_ANTHROPIC_STREAM_MAX_TOKENS;
}

function resolveDefaultAnthropicEffort(model: string, limits?: AdapterLimits): AdapterLimits['reasoningEffort'] {
  if (limits?.reasoningEffort !== undefined) return limits.reasoningEffort;
  if (limits?.bounded || !supportsAdaptiveThinking(model)) return undefined;
  const discovered = getDiscoveredModels('anthropic')?.find(m => m.id === model || m.aliases?.includes(model));
  const supported = discovered?.reasoningEfforts;
  if (!supported?.length) return undefined;
  const envVal = process.env.CALLIOPE_ANTHROPIC_DEFAULT_EFFORT?.trim().toLowerCase();
  if (envVal === 'none' || envVal === 'off') return undefined;
  if (envVal && isReasoningEffort(envVal)) return supported.includes(envVal) ? envVal : undefined;
  if (supported.includes('low')) return 'low';
  if (supported.includes('medium')) return 'medium';
  return undefined;
}

function extractAnthropicThinkingBlocks(m: Message): CapturedAnthropicThinkingBlock[] {
  if (m.role !== 'assistant' || !m.providerMetadata) return [];
  const origin = m.providerMetadata.calliopeRouting as { provider?: unknown } | undefined;
  if (typeof origin?.provider === 'string' && origin.provider !== 'anthropic') return [];
  const raw = (m.providerMetadata.anthropic as { thinkingBlocks?: unknown } | undefined)?.thinkingBlocks;
  if (!Array.isArray(raw)) return [];
  const valid: CapturedAnthropicThinkingBlock[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const b = item as Record<string, unknown>;
    if (b.type === 'thinking' && typeof b.thinking === 'string' && typeof b.signature === 'string' && b.signature.length > 0) {
      valid.push({ type: 'thinking', thinking: b.thinking, signature: b.signature });
    } else if (b.type === 'redacted_thinking' && typeof b.data === 'string' && b.data.length > 0) {
      valid.push({ type: 'redacted_thinking', data: b.data });
    }
  }
  return valid;
}

function prepareAnthropicRequest(messages:Message[],tools:Tool[],model:string,streaming:boolean,limits?:AdapterLimits):Anthropic.MessageCreateParamsNonStreaming {
  assertAnthropicEffort(model,limits?.reasoningEffort);
  // Extract system message
  const systemInstruction = messages.filter(m => m.role === 'system').map(m => getTextContent(m.content)).join('\n\n');
  const chatMessages = messages.filter(m => m.role !== 'system');

  // Adaptive thinking improves agentic/coding quality on the models that support it (#147).
  // Allow one-shot suppression on non-bounded recovery turns after pure-thinking length exhaustion.
  const suppressThinking = Boolean(limits?.disableThinking && !limits?.bounded);
  const thinking = !suppressThinking && supportsAdaptiveThinking(model)
    ? { type: 'adaptive' as const }
    : undefined;
  const effort = suppressThinking ? undefined : resolveDefaultAnthropicEffort(model, limits);

  // Convert to Anthropic format, merging consecutive tool results into a single user message
  const anthropicMessages: Anthropic.MessageParam[] = [];
  for (const m of chatMessages) {
    if (m.role === 'tool') {
      const toolResultBlock: Anthropic.ToolResultBlockParam = {
        type: 'tool_result' as const,
        tool_use_id: m.toolCallId || '',
        content: typeof m.content === 'string'
          ? m.content
          : toAnthropicContent(m.content) as Anthropic.ToolResultBlockParam['content'],
      };
      const prev = anthropicMessages[anthropicMessages.length - 1];
      if (prev && prev.role === 'user' && Array.isArray(prev.content) && prev.content.length > 0 &&
          (prev.content[0] as { type?: string }).type === 'tool_result') {
        prev.content.push(toolResultBlock);
      } else {
        anthropicMessages.push({ role: 'user' as const, content: [toolResultBlock] });
      }
      continue;
    }

    const savedThinking = thinking ? extractAnthropicThinkingBlocks(m) : [];

    if (m.toolCalls && m.toolCalls.length > 0) {
      const textContent = typeof m.content === 'string' ? m.content :
        (Array.isArray(m.content) ? m.content.filter(b => b.type === 'text').map(b => (b as TextContent).text).join('\n') : '');
      anthropicMessages.push({
        role: 'assistant' as const,
        content: [
          ...savedThinking,
          ...(textContent ? [{ type: 'text' as const, text: textContent }] : []),
          ...m.toolCalls.map(tc => ({
            type: 'tool_use' as const,
            id: tc.id,
            name: tc.name,
            input: tc.arguments,
          })),
        ],
      });
      continue;
    }

    // Handle multi-modal content for user messages
    if (m.role === 'user' && Array.isArray(m.content)) {
      anthropicMessages.push({
        role: 'user' as const,
        content: toAnthropicContent(m.content),
      });
      continue;
    }

    const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
    if (m.role === 'assistant' && savedThinking.length > 0) {
      anthropicMessages.push({
        role: 'assistant' as const,
        content: [
          ...savedThinking,
          ...(content ? [{ type: 'text' as const, text: content }] : []),
        ],
      });
      continue;
    }
    anthropicMessages.push({
      role: m.role as 'user' | 'assistant',
      // Anthropic requires non-empty content for all non-final messages
      content: content || '(continued)',
    });
  }

  // Enable Anthropic prompt caching on real multi-tool/long-prompt sessions
  // (Anthropic requires >=1024 tokens for cache breakpoints to activate, and
  // tiny conformance probes expect plain string system/unmarked tool schemas).
  const enablePromptCache =
    systemInstruction.length >= 2048 ||
    tools.length >= 3 ||
    anthropicMessages.length >= 6;

  // Convert tools to Anthropic format with prompt-cache breakpoint on last tool.
  // Enable GA eager_input_streaming on native Anthropic adaptive-thinking streams so
  // large tool_use payloads stream incrementally instead of buffering silently for
  // minutes (Anthropic SDK swallows SSE ping events, which otherwise trips the idle watchdog).
  const enableEagerToolStreaming =
    streaming &&
    !limits?.bounded &&
    !limits?.retainCompletedResponse &&
    supportsAdaptiveThinking(model) &&
    !config.getBaseUrl('anthropic');
  const anthropicTools: Anthropic.Tool[] = tools.map((t, idx) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters as Anthropic.Tool.InputSchema,
    ...(enableEagerToolStreaming ? { eager_input_streaming: true } : {}),
    ...(enablePromptCache && idx === tools.length - 1 ? { cache_control: { type: 'ephemeral' as const } } : {}),
  } as Anthropic.Tool));

  // Rolling prompt-cache breakpoints on the last and penultimate user/tool messages
  // (uses all 4 Anthropic breakpoints: system + last tool + penultimate user + last user)
  if (enablePromptCache && anthropicMessages.length >= 2) {
    let placed = 0;
    for (let i = anthropicMessages.length - 1; i >= 0 && placed < 2; i--) {
      const msg = anthropicMessages[i]!;
      if (msg.role !== 'user') continue;
      if (typeof msg.content === 'string') {
        msg.content = [{ type: 'text', text: msg.content, cache_control: { type: 'ephemeral' } }];
      } else if (Array.isArray(msg.content) && msg.content.length > 0) {
        const last = msg.content[msg.content.length - 1]!;
        if (last && typeof last === 'object') {
          (last as { cache_control?: { type: 'ephemeral' } }).cache_control = { type: 'ephemeral' };
        }
      }
      placed++;
    }
  }

  // Calculate dynamic max_tokens based on available context space.
  // Cap default streaming max_tokens so adaptive-thinking models with 128k output limits
  // do not spend 15-30+ minutes thinking on a single turn when no explicit cap was requested.
  const effectiveMaxOutput = limits?.maxOutputTokens !== undefined
    ? limits.maxOutputTokens
    : (streaming ? resolveAnthropicStreamMaxCap(model) : undefined);
  const dynamicMaxTokens = calculateMaxTokens('anthropic', model, messages, tools, effectiveMaxOutput, streaming);
  debugLog(`Anthropic request: model=${model}, max_tokens=${dynamicMaxTokens}${effort ? `, effort=${effort}` : ''}`);

  // Keep the static base system prompt as its own cached block so appended dynamic
  // system blocks (like [Auto-compressed context ...]) do not invalidate the prompt cache prefix.
  const systemParts = messages.filter(m => m.role === 'system').map(m => getTextContent(m.content)).filter(Boolean);
  const systemParam: string | Anthropic.TextBlockParam[] = systemInstruction && enablePromptCache
    ? (systemParts.length > 1
        ? [
            { type: 'text', text: systemParts[0]!, cache_control: { type: 'ephemeral' } },
            { type: 'text', text: systemParts.slice(1).join('\n\n') },
          ]
        : [{ type: 'text', text: systemInstruction, cache_control: { type: 'ephemeral' } }])
    : systemInstruction;

  return {model,max_tokens:dynamicMaxTokens,system:systemParam,messages:anthropicMessages,
    tools:anthropicTools.length?anthropicTools:undefined,...(thinking?{thinking}:{}),
    ...(effort !== undefined ? {output_config:{effort}} : {})};
}
const anthropicClients = new WeakMap<typeof fetch, Map<string, Anthropic>>();
function getAnthropicClient(apiKey: string, baseURL: string | undefined, opts: { maxRetries?: number; timeout?: number; fetch?: typeof fetch } = {}): Anthropic {
  if (opts.fetch) return new Anthropic({ apiKey, baseURL, ...opts });
  const fetchRef = globalThis.fetch;
  let byKey = anthropicClients.get(fetchRef);
  if (!byKey) {
    byKey = new Map();
    anthropicClients.set(fetchRef, byKey);
  }
  const key = `${apiKey}\0${baseURL ?? ''}\0${opts.maxRetries ?? ''}\0${opts.timeout ?? ''}`;
  let client = byKey.get(key);
  if (!client) {
    if (byKey.size >= 8) byKey.clear();
    client = new Anthropic({ apiKey, baseURL, ...(opts.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : {}), ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}) });
    byKey.set(key, client);
  }
  return client;
}
function requestHash(request:Anthropic.MessageCreateParamsNonStreaming,streaming:boolean):string {
  return createHash('sha256').update(JSON.stringify({request,streaming})).digest('hex');
}
/** Free preflight on the exact selected model; never reuse a different model's tokenizer. */
export async function countAnthropicInput(messages:Message[],tools:Tool[],model:string,streaming:boolean,signal?:AbortSignal,limits?:AdapterLimits):Promise<InputCount> {
  throwIfCancelled(signal);
  const apiKey=config.getApiKey('anthropic');if(!apiKey)throw new Error('Anthropic API key not configured');
  const request=prepareAnthropicRequest(messages,tools,model,streaming,limits);
  const hash=requestHash(request,streaming),{max_tokens:_,...input}=request;
  const client=getAnthropicClient(apiKey,config.getBaseUrl('anthropic')?.replace(/\/v1\/?$/,''),{maxRetries:0,timeout:15000});
  const result=await client.messages.countTokens(input,{signal});
  throwIfCancelled(signal);
  return validateInputCount({version:1,method:'anthropic-count-tokens',requestHash:hash,inputTokens:result.input_tokens,at:Date.now()});
}

/**
 * Chat with Anthropic Claude
 */
export async function chatAnthropic(
  messages: Message[],
  tools: Tool[],
  model: string,
  onToken?: StreamCallback,
  signal?: AbortSignal,
  limits?: AdapterLimits
): Promise<LLMResponse> {
  const apiKey = config.getApiKey('anthropic');
  if (!apiKey) throw new Error('Anthropic API key not configured');

  const framing = limits?.retainCompletedResponse && onToken ? new StreamFramingWitness() : undefined;
  // Shared retry handling in providers/index.ts (`withRetry`) owns backoff and
  // surfaces retry telemetry via `onRetry`. Disabling the SDK's hidden internal
  // retries prevents silent 100s+ nested backoff stalls on 429/529 responses.
  const client = getAnthropicClient(apiKey, config.getBaseUrl('anthropic')?.replace(/\/v1\/?$/, ''), {
    ...(framing ? { fetch: framing.fetch } : {}),
    maxRetries: 0,
  });

  const request=prepareAnthropicRequest(messages,tools,model,!!onToken,limits);
  if(limits?.inputCount){
    const count=validateInputCount(limits.inputCount);
    if(count.requestHash!==requestHash(request,!!onToken)||count.at>Date.now()+1000||Date.now()-count.at>60000)
      throw new ExecutionLimitError('authority','Anthropic request changed after token counting.');
  }
  throwIfCancelled(signal);

  // Use streaming if callback provided - handles both text and tool calls
  if (onToken) {
    let content = '';
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadInputTokens = 0;
    let cacheCreationInputTokens = 0;
    let inputUsageSeen = false, outputUsageSeen = false;
    let terminalReasonSeen = false, messageStarted = false;
    const toolCalls: ToolCall[] = [];
    const thinkingBlocks: CapturedAnthropicThinkingBlock[] = [];
    let currentThinkingActive = false;
    let currentThinkingText = '';
    let currentThinkingSignature = '';
    let currentToolId = '';
    const unparsedToolIds = new Set<string>();
    let currentToolName = '';
    let currentToolInput = '';
    let finishReason: 'stop' | 'tool_use' | 'length' | 'error' = 'stop';

    const blocks = limits?.retainCompletedResponse ? new AnthropicBlocks() : undefined;
    let terminalReason: string | undefined;
    let completed = false;
    const normalized = (): LLMResponse => {
      let truncatedToolCalls = false;
      let keptToolCalls = toolCalls;
      let keptThinking = thinkingBlocks;
      if (finishReason === 'length') {
        truncatedToolCalls = unparsedToolIds.size > 0 || Boolean(currentToolId);
        keptToolCalls = toolCalls.filter((tc) => !unparsedToolIds.has(tc.id));
      }

      if (limits?.retainCompletedResponse && finishReason !== 'length' && (unparsedToolIds.size || currentToolId))
        throw new StreamProtocolError('Malformed or incomplete provider tool arguments; its reservation remains charged.');
      const captured = blocks?.result(finishReason);
      if (captured) {
        keptToolCalls = captured.toolCalls;
        truncatedToolCalls = captured.truncatedToolCalls;
        keptThinking = captured.thinkingBlocks;
      }
      return {
        content: finishReason === 'error' ? content : captured?.content ?? content,
        toolCalls: finishReason !== 'error' && keptToolCalls.length > 0 ? keptToolCalls : undefined,
        finishReason,
        ...(truncatedToolCalls ? { truncatedToolCalls: true } : {}),
        ...(finishReason === 'error' ? { errorCode: 'refusal' as const } : {}),
        ...(finishReason !== 'error' && keptThinking.length > 0 ? { providerMetadata: { anthropic: { thinkingBlocks: keptThinking } } } : {}),
        usage: limits?.bounded && (!inputUsageSeen || !outputUsageSeen) ? undefined : {
          inputTokens,
          outputTokens,
          ...(!limits?.bounded && cacheReadInputTokens > 0 ? { cacheReadInputTokens } : {}),
          ...(!limits?.bounded && cacheCreationInputTokens > 0 ? { cacheCreationInputTokens } : {}),
        },
      };
    };
    const idleTimeoutMs = (() => {
      const raw = Number(process.env.CALLIOPE_STREAM_IDLE_TIMEOUT_MS);
      return Number.isFinite(raw) && raw > 0 ? raw : 180_000;
    })();
    const thinkingTimeoutMs = (() => {
      if (limits?.bounded || limits?.retainCompletedResponse) return 0;
      const env = process.env.CALLIOPE_THINKING_TIMEOUT_MS?.trim().toLowerCase();
      if (env === '0' || env === 'off' || env === 'none') return 0;
      const raw = Number(env);
      return Number.isFinite(raw) && raw > 0 ? raw : 90_000;
    })();
    let idleTimedOut = false;
    let thinkingTimedOut = false;
    let visibleOutputStarted = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let thinkingTimer: ReturnType<typeof setTimeout> | undefined;
    let activeStream: { abort?: () => void; controller?: { abort?: () => void } } | undefined;
    const abortActiveStream = () => {
      try {
        if (typeof activeStream?.abort === 'function') activeStream.abort();
        else activeStream?.controller?.abort?.();
      } catch { /* ignore */ }
    };
    const armIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleTimedOut = true;
        abortActiveStream();
      }, idleTimeoutMs);
    };
    const armThinkingTimer = () => {
      if (thinkingTimeoutMs <= 0 || visibleOutputStarted || thinkingTimer) return;
      thinkingTimer = setTimeout(() => {
        if (visibleOutputStarted) return;
        thinkingTimedOut = true;
        abortActiveStream();
      }, thinkingTimeoutMs);
    };
    const clearThinkingTimer = () => {
      if (thinkingTimer) {
        clearTimeout(thinkingTimer);
        thinkingTimer = undefined;
      }
    };

    try {
      const stream = await client.messages.stream(request, signal ? { signal } : undefined);
      activeStream = stream as unknown as typeof activeStream;
      armIdleTimer();

      for await (const event of stream) {
        armIdleTimer();
        if(limits?.retainCompletedResponse){
          if(completed)throw new StreamProtocolError('Anthropic data followed terminal proof; its reservation remains charged.');
          if(event.type==='message_start'){
            if (!event.message || event.message.role !== 'assistant' || !Array.isArray(event.message.content) || event.message.content.length)
              throw new StreamProtocolError('Invalid Anthropic stream message; its reservation remains charged.');
            if(messageStarted)throw new StreamProtocolError('Anthropic message restarted within one response; its reservation remains charged.');
            messageStarted=true;
            if(event.message.usage){assertAnthropicInputUsage(event.message.usage);if(!Number.isSafeInteger(event.message.usage.output_tokens)||event.message.usage.output_tokens<0)throw new StreamProtocolError('Invalid Anthropic starting usage; its reservation remains charged.');outputTokens=event.message.usage.output_tokens;}
          }
          if(event.type==='message_delta'){
            if(event.delta?.stop_reason!=null){assertTerminalReason(event.delta.stop_reason,'anthropic');if(terminalReasonSeen && terminalReason!==event.delta.stop_reason)throw new StreamProtocolError('Anthropic completion reason changed; its reservation remains charged.');terminalReason=event.delta.stop_reason;terminalReasonSeen=true;}
            if(event.usage && (!Number.isSafeInteger(event.usage.output_tokens) || event.usage.output_tokens<outputTokens))
              throw new StreamProtocolError('Invalid or regressed Anthropic usage; its reservation remains charged.');
          }
          if(event.type==='message_stop'&&!terminalReasonSeen)throw new StreamProtocolError('Missing Anthropic completion reason; its reservation remains charged.');
        }
        if (blocks && event.type.startsWith('content_block_')) {
          if (!messageStarted || terminalReasonSeen) throw new StreamProtocolError('Anthropic block outside its message; its reservation remains charged.');
          if (event.type === 'content_block_start') blocks.start(event.index, event.content_block);
          else if (event.type === 'content_block_delta') blocks.delta(event.index, event.delta);
          else if (event.type === 'content_block_stop') blocks.stop(event.index);
        }
        if (event.type === 'content_block_start') {
          if (event.content_block.type === 'tool_use') {
            visibleOutputStarted = true;
            clearThinkingTimer();
          } else if (event.content_block.type === 'thinking') {
            armThinkingTimer();
          }
          if (!blocks && event.content_block.type === 'tool_use') {
            currentToolId = event.content_block.id;
            currentToolName = event.content_block.name;
            currentToolInput = '';
          } else if (!blocks && event.content_block.type === 'thinking') {
            currentThinkingActive = true;
            currentThinkingText = typeof event.content_block.thinking === 'string' ? event.content_block.thinking : '';
            currentThinkingSignature = typeof event.content_block.signature === 'string' ? event.content_block.signature : '';
          } else if (!blocks && event.content_block.type === 'redacted_thinking') {
            const data = (event.content_block as { data?: unknown }).data;
            if (typeof data === 'string' && data.length > 0) {
              thinkingBlocks.push({ type: 'redacted_thinking', data });
            }
          }
        } else if (event.type === 'content_block_delta') {
          if (event.delta.type === 'text_delta') {
            const text = event.delta.text;
            if (text.length > 0) {
              visibleOutputStarted = true;
              clearThinkingTimer();
            }
            content += text;
            onToken(text);
          } else if (event.delta.type === 'thinking_delta') {
            armThinkingTimer();
            if (!blocks && currentThinkingActive && typeof event.delta.thinking === 'string') {
              currentThinkingText += event.delta.thinking;
            }
            if (event.delta.thinking) limits?.onThinking?.(event.delta.thinking);
          } else if (event.delta.type === 'signature_delta') {
            if (!blocks && currentThinkingActive && typeof event.delta.signature === 'string') {
              currentThinkingSignature += event.delta.signature;
            }
          } else if (!blocks && event.delta.type === 'input_json_delta') {
            currentToolInput += event.delta.partial_json;
          }
        } else if (event.type === 'content_block_stop') {
          if (!blocks && currentThinkingActive) {
            if (currentThinkingSignature.length > 0) {
              thinkingBlocks.push({ type: 'thinking', thinking: currentThinkingText, signature: currentThinkingSignature });
            }
            currentThinkingActive = false;
            currentThinkingText = '';
            currentThinkingSignature = '';
          } else if (!blocks && currentToolId && currentToolName) {
            try {
              const parsed = JSON.parse(currentToolInput || '{}');
              if (limits?.retainCompletedResponse) assertToolArgumentObject(parsed);
              toolCalls.push({
                id: currentToolId,
                name: currentToolName,
                arguments: parsed,
              });
            } catch {
              unparsedToolIds.add(currentToolId);
              toolCalls.push({
                id: currentToolId,
                name: currentToolName,
                arguments: {},
              });
            }
            currentToolId = '';
            currentToolName = '';
            currentToolInput = '';
          }
        } else if (event.type === 'message_delta') {
          if (event.delta.stop_reason) finishReason = normalizeFinishReason(event.delta.stop_reason);
          if (event.usage) {
            outputTokens = event.usage.output_tokens;
            outputUsageSeen = typeof event.usage.output_tokens === 'number';
          }
          if (event.delta.stop_reason === 'tool_use') {
            finishReason = 'tool_use';
          } else if (event.delta.stop_reason === 'max_tokens') {
            finishReason = 'length';
          } else if (event.delta.stop_reason === 'refusal') {
            // Safety classifier declined mid-stream (#147); discard the partial.
            finishReason = 'error';
            content = '[Request refused by the safety classifier]';
            onToken('\n[Request refused by the safety classifier]\n');
          }
        } else if (event.type === 'message_stop') {
          completed = true;
        } else if (event.type === 'message_start' && event.message.usage) {
          cacheCreationInputTokens = event.message.usage.cache_creation_input_tokens || 0;
          cacheReadInputTokens = event.message.usage.cache_read_input_tokens || 0;
          inputTokens = event.message.usage.input_tokens + cacheCreationInputTokens + cacheReadInputTokens;
          inputUsageSeen = typeof event.message.usage.input_tokens === 'number';
        }
      }

      if (idleTimer) clearTimeout(idleTimer);
      clearThinkingTimer();
      if (limits?.retainCompletedResponse && !completed) throw new StreamProtocolError('Anthropic stream ended without terminal proof; its reservation remains charged.');
      framing?.assertBoundary();
      return normalized();
    } catch (streamError) {
      if (idleTimer) clearTimeout(idleTimer);
      clearThinkingTimer();
      if (thinkingTimedOut && !visibleOutputStarted && !signal?.aborted) {
        debugLog(`Anthropic adaptive thinking exceeded ${Math.round(thinkingTimeoutMs / 1000)}s without visible output; returning length finish for recovery.`);
        finishReason = 'length';
        return {
          content: '',
          finishReason: 'length',
          usage: inputUsageSeen ? {
            inputTokens,
            outputTokens,
            ...(cacheReadInputTokens > 0 ? { cacheReadInputTokens } : {}),
            ...(cacheCreationInputTokens > 0 ? { cacheCreationInputTokens } : {}),
          } : undefined,
        };
      }
      if (idleTimedOut && !signal?.aborted) {
        throw new Error(`Anthropic stream stalled with no events for ${Math.round(idleTimeoutMs / 1000)}s (timeout)`);
      }
      if (limits?.retainCompletedResponse && streamError instanceof StreamProtocolError) throw streamError;
      if (limits?.retainCompletedResponse) framing?.assertInterruptionBoundary();
      if (limits?.retainCompletedResponse && completed) interruptCompletedResponse(normalized(), streamError);
      if (limits?.retainCompletedResponse) throwUnverifiedStreamFailure(streamError);
      throwIfCancelled(signal);
      if (isCancellation(streamError)) throw streamError;
      // Keep diagnostics out of assistant tokens; shared retry handling owns errors.
      const errMsg = streamError instanceof Error ? streamError.message : String(streamError);
      debugLog('Anthropic streaming failed:', errMsg);
      throw streamError;
    }
  }

  const response = await client.messages.create(request, signal ? { signal } : undefined);
  if(limits?.retainCompletedResponse)assertAnthropicTerminalResponse(response);

  // Parse response
  let content = '';
  const toolCalls: ToolCall[] = [];
  const nonStreamThinkingBlocks: CapturedAnthropicThinkingBlock[] = [];

  for (const block of response.content) {
    if (block.type === 'text') {
      content += block.text;
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id,
        name: block.name,
        arguments: block.input as Record<string, unknown>,
      });
    } else if (block.type === 'thinking' && typeof block.signature === 'string' && block.signature.length > 0) {
      nonStreamThinkingBlocks.push({
        type: 'thinking',
        thinking: typeof block.thinking === 'string' ? block.thinking : '',
        signature: block.signature,
      });
    } else if (block.type === 'redacted_thinking' && typeof block.data === 'string' && block.data.length > 0) {
      nonStreamThinkingBlocks.push({
        type: 'redacted_thinking',
        data: block.data,
      });
    }
  }

  // Map Anthropic stop reasons to our finish reasons
  let finishReason: 'stop' | 'tool_use' | 'length' | 'error' = normalizeFinishReason(response.stop_reason);
  if (response.stop_reason === 'tool_use') {
    finishReason = 'tool_use';
  } else if (response.stop_reason === 'max_tokens') {
    finishReason = 'length';
  } else if (response.stop_reason === 'refusal') {
    // Safety classifier declined the request (#147) — content is empty/partial.
    finishReason = 'error';
    if (!content) content = '[Request refused by the safety classifier]';
  }

  // Output limit inside a tool block: the cut-off call must not run (#487).
  let truncatedToolCalls = false;
  if (finishReason === 'length' && response.content[response.content.length - 1]?.type === 'tool_use') {
    toolCalls.pop();
    truncatedToolCalls = true;
  }

  const respCacheCreation = response.usage?.cache_creation_input_tokens || 0;
  const respCacheRead = response.usage?.cache_read_input_tokens || 0;

  return {
    content,
    toolCalls: finishReason !== 'error' && toolCalls.length > 0 ? toolCalls : undefined,
    finishReason,
    ...(truncatedToolCalls ? { truncatedToolCalls: true } : {}),
    ...(response.stop_reason === 'refusal' ? { errorCode: 'refusal' as const } : {}),
    ...(finishReason !== 'error' && nonStreamThinkingBlocks.length > 0 ? { providerMetadata: { anthropic: { thinkingBlocks: nonStreamThinkingBlocks } } } : {}),
    usage: response.usage ? {
      inputTokens: response.usage.input_tokens + respCacheCreation + respCacheRead,
      outputTokens: response.usage.output_tokens,
      ...(!limits?.bounded && respCacheRead > 0 ? { cacheReadInputTokens: respCacheRead } : {}),
      ...(!limits?.bounded && respCacheCreation > 0 ? { cacheCreationInputTokens: respCacheCreation } : {}),
    } : undefined,
  };
}
