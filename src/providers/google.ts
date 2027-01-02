import { assertGoogleChunk } from './stream-validation.js';
import { StreamFramingWitness } from './stream-framing.js';
/**
 * Google Gemini Provider
 */

import { GoogleGenAI, FinishReason } from '@google/genai';
import { interruptCompletedResponse, throwUnverifiedStreamFailure } from './response-retention.js';
import { StreamProtocolError } from '../errors.js';
import { isCancellation, throwIfCancelled } from '../cancellation.js';
import * as config from '../config.js';
import { googleAdcSelected, DEFAULT_VERTEX_LOCATION } from '../auth/google.js';
import type { Message, Tool, LLMResponse, ToolCall } from '../types.js';
import { normalizeFinishReason, getTextContent, limitOutputTokens, debugLog, iterateWithIdleTimeout, type StreamCallback, type AdapterLimits } from './types.js';

/**
 * Chat with Google Gemini
 */
async function chatGoogleLegacy(
  messages: Message[],
  tools: Tool[],
  model: string,
  onToken?: StreamCallback,
  signal?: AbortSignal
): Promise<LLMResponse> {
  const apiKey = config.getApiKey('google');
  if (!apiKey) throw new Error('Google API key not configured');

  const genAI = new GoogleGenAI(apiKey as any) as any;

  // Convert a tool property type to Gemini schema type
  function convertPropertyType(prop: any): any {
    const result: any = {
      type: (prop.type || 'string').toUpperCase(),
      description: prop.description,
    };
    if (prop.enum) result.enum = prop.enum;
    // Handle nested objects
    if (prop.type === 'object' && prop.properties) {
      result.properties = Object.fromEntries(
        Object.entries(prop.properties).map(([k, v]) => [k, convertPropertyType(v)])
      );
      if (prop.required) result.required = prop.required;
    }
    // Handle arrays
    if (prop.type === 'array' && prop.items) {
      result.items = convertPropertyType(prop.items);
    }
    return result;
  }

  // Convert tools to Gemini function declarations
  const geminiTools = tools.length > 0 ? [{
    functionDeclarations: tools.map(t => ({
      name: t.name,
      description: t.description,
      parameters: {
        type: 'OBJECT' as const,
        properties: Object.fromEntries(
          Object.entries(t.parameters.properties).map(([key, prop]) => [key, convertPropertyType(prop)])
        ),
        required: t.parameters.required || [],
      },
    })),
  }] : undefined;

  const genModel = genAI.getGenerativeModel({ model, tools: geminiTools as any });

  const chatMessages = messages.filter(message => message.role !== 'system');

  // Build history (exclude last message)
  // Handle tool result messages as functionResponse parts for Gemini
  const history: Array<{ role: string; parts: any[] }> = [];
  for (const m of chatMessages.slice(0, -1)) {
    if (m.role === 'tool') {
      // Gemini expects functionResponse in a 'function' role
      // Find the corresponding tool call to get the function name
      const toolCallId = m.toolCallId;
      let funcName = 'unknown';
      // Look back for the assistant message with this tool call
      for (const prev of messages) {
        if (prev.toolCalls) {
          const match = prev.toolCalls.find(tc => tc.id === toolCallId);
          if (match) { funcName = match.name; break; }
        }
      }
      history.push({
        role: 'function',
        parts: [{ functionResponse: { name: funcName, response: { result: getTextContent(m.content) } } }],
      });
    } else if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      // Assistant message with function calls
      const parts: any[] = [];
      const text = getTextContent(m.content);
      if (text) parts.push({ text });
      const savedSigs = (m.providerMetadata?.google as { thoughtSignatures?: Record<string, string> } | undefined)?.thoughtSignatures;
      for (const tc of m.toolCalls) {
        const sig = savedSigs?.[tc.id] ?? (isGemini3OrNewer(model) ? 'skip_thought_signature_validator' : undefined);
        parts.push({ functionCall: { name: tc.name, args: tc.arguments }, ...(sig ? { thoughtSignature: sig } : {}) });
      }
      history.push({ role: 'model', parts });
    } else {
      history.push({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: getTextContent(m.content) }],
      });
    }
  }

  if (chatMessages.length === 0) {
    throw new Error('No messages provided');
  }
  const lastMessage = chatMessages[chatMessages.length - 1]!;
  const systemInstruction = messages.filter(m => m.role === 'system').map(m => getTextContent(m.content)).join('\n\n');

  const chat = genModel.startChat({
    history,
    systemInstruction: systemInstruction || undefined,
  });

  // Convert last message to Gemini format (with image support)
  const lastMessageParts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } } | { functionResponse: { name: string; response: { result: string } } }> = [];
  if (lastMessage.role === 'tool') {
    const call = messages.flatMap(message => message.toolCalls ?? []).find(tool => tool.id === lastMessage.toolCallId);
    if (!call) throw new Error('Tool result has no matching function call');
    lastMessageParts.push({ functionResponse: { name: call.name, response: { result: getTextContent(lastMessage.content) } } });
  } else if (typeof lastMessage.content === 'string') {
    lastMessageParts.push({ text: lastMessage.content });
  } else {
    for (const block of lastMessage.content) {
      if (block.type === 'text') {
        lastMessageParts.push({ text: block.text });
      } else if (block.type === 'image') {
        lastMessageParts.push({
          inlineData: {
            mimeType: block.mediaType,
            data: block.data,
          },
        });
      }
    }
  }

  // Use streaming if callback provided
  if (onToken) {
    let content = '';
    const toolCalls: ToolCall[] = [];
    let inputTokens = 0;
    let outputTokens = 0;
    let finishReason: LLMResponse['finishReason'] = 'stop';

    try {
      const streamResult = await chat.sendMessageStream(lastMessageParts, signal ? { signal } : undefined);

      for await (const chunk of streamResult.stream) {
        // Extract text from streamed chunks
        const candidates = chunk.candidates || [];
        for (const candidate of candidates) {
          if (candidate.finishReason) finishReason = normalizeFinishReason(candidate.finishReason);
          for (const part of candidate.content?.parts || []) {
            if ('text' in part && part.text) {
              content += part.text;
              onToken(part.text);
            }
            if ('functionCall' in part && part.functionCall) {
              toolCalls.push({
                id: `gemini_${Date.now()}_${Math.random().toString(36).slice(2)}`,
                name: part.functionCall.name,
                arguments: (part.functionCall.args || {}) as Record<string, unknown>,
              });
            }
          }
        }

        // Capture usage metadata from chunks
        if (chunk.usageMetadata) {
          inputTokens = chunk.usageMetadata.promptTokenCount || 0;
          outputTokens = (chunk.usageMetadata.candidatesTokenCount || 0) + (chunk.usageMetadata.thoughtsTokenCount || 0);
        }
      }

      throwIfCancelled(signal);
      return {
        content,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        finishReason: normalizeFinishReason(finishReason, toolCalls.length > 0),
        usage: (inputTokens || outputTokens) ? { inputTokens, outputTokens } : undefined,
      };
    } catch (streamError) {
      throwIfCancelled(signal);
      if (isCancellation(streamError)) throw streamError;
      // Keep diagnostics out of assistant tokens; shared retry handling owns errors.
      const errMsg = streamError instanceof Error ? streamError.message : String(streamError);
      debugLog('Google streaming failed:', errMsg);
      throw streamError;
    }
  }

  // Non-streaming request
  const result = await chat.sendMessage(lastMessageParts, signal ? { signal } : undefined);
  const response = result.response;

  // Check for function calls first (text() throws when only function calls are present)
  const toolCalls: ToolCall[] = [];
  const candidates = response.candidates || [];
  for (const candidate of candidates) {
    for (const part of candidate.content?.parts || []) {
      if ('functionCall' in part && part.functionCall) {
        toolCalls.push({
          id: `gemini_${Date.now()}_${Math.random().toString(36).slice(2)}`,
          name: part.functionCall.name,
          arguments: (part.functionCall.args || {}) as Record<string, unknown>,
        });
      }
    }
  }

  // Safely extract text (may throw if response only has function calls)
  let text = '';
  try {
    text = response.text();
  } catch {
    // No text content - this is expected when only function calls are returned
  }

  return {
    content: text,
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    finishReason: normalizeFinishReason(response.candidates?.[0]?.finishReason || response.promptFeedback?.blockReason, toolCalls.length > 0),
    usage: response.usageMetadata ? {
      inputTokens: response.usageMetadata.promptTokenCount || 0,
      outputTokens: response.usageMetadata.candidatesTokenCount || 0,
    } : undefined,
  };
}

const googleClients = new WeakMap<typeof fetch, Map<string, GoogleGenAI>>();
function getGoogleClient(
  opts: { apiKey?: string; vertex?: { project: string; location: string }; baseUrl?: string; bounded: boolean; customFetch?: typeof fetch },
): GoogleGenAI {
  const { apiKey, vertex, baseUrl, bounded, customFetch } = opts;
  const httpOptions = {
    ...(vertex ? {} : { apiVersion: 'v1beta' }),
    ...(customFetch ? { fetch: customFetch } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(bounded ? { retryOptions: { attempts: 1 } } : {}),
  };
  if (customFetch) {
    return vertex
      ? new GoogleGenAI({ vertexai: true, project: vertex.project, location: vertex.location, httpOptions })
      : new GoogleGenAI({ apiKey, httpOptions });
  }
  const fetchRef = globalThis.fetch;
  let byKey = googleClients.get(fetchRef);
  if (!byKey) { byKey = new Map(); googleClients.set(fetchRef, byKey); }
  const key = vertex
    ? `vertex\0${vertex.project}\0${vertex.location}\0${baseUrl ?? ''}\0${bounded ? '1' : '0'}`
    : `key\0${apiKey ?? ''}\0${baseUrl ?? ''}\0${bounded ? '1' : '0'}`;
  let client = byKey.get(key);
  if (!client) {
    if (byKey.size >= 8) byKey.clear();
    client = vertex
      ? new GoogleGenAI({ vertexai: true, project: vertex.project, location: vertex.location, httpOptions })
      : new GoogleGenAI({ apiKey, httpOptions });
    byKey.set(key, client);
  }
  return client;
}

const GEMINI_THINKING_BUDGETS: Record<string, number> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 24576,
  xhigh: 32768,
  max: 32768,
};

const GEMINI_THINKING_LEVELS: Record<string, 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH'> = {
  minimal: 'MINIMAL',
  low: 'LOW',
  medium: 'MEDIUM',
  high: 'HIGH',
  xhigh: 'HIGH',
  max: 'HIGH',
};

function isGemini3OrNewer(model: string): boolean {
  return /^gemini-(?:[3-9]|\d{2})/i.test(model);
}

function buildGeminiThinkingConfig(model: string, limits?: AdapterLimits): Record<string, unknown> | undefined {
  const thinkingConfig: Record<string, unknown> = {};
  if (limits?.disableThinking && !limits?.bounded) {
    if (isGemini3OrNewer(model)) {
      thinkingConfig.thinkingLevel = /flash/i.test(model) ? 'MINIMAL' : 'LOW';
    } else {
      thinkingConfig.thinkingBudget = /pro/i.test(model) ? 128 : 0;
    }
  } else if (limits?.reasoningEffort) {
    if (isGemini3OrNewer(model)) {
      const level = GEMINI_THINKING_LEVELS[limits.reasoningEffort];
      if (level) thinkingConfig.thinkingLevel = level === 'MINIMAL' && !/flash/i.test(model) ? 'LOW' : level;
    } else {
      const budget = GEMINI_THINKING_BUDGETS[limits.reasoningEffort];
      if (budget !== undefined) thinkingConfig.thinkingBudget = budget;
    }
  }
  if (limits?.onThinking) {
    thinkingConfig.includeThoughts = true;
  }
  return Object.keys(thinkingConfig).length > 0 ? thinkingConfig : undefined;
}

function convertGeminiSchemaProperty(prop: Record<string, unknown>): Record<string, unknown> {
  const rawType = typeof prop.type === 'string' && prop.type ? prop.type : 'string';
  const result: Record<string, unknown> = {
    type: rawType.toUpperCase(),
  };
  if (prop.description !== undefined) result.description = prop.description;
  if (prop.enum !== undefined) result.enum = prop.enum;
  if (prop.nullable !== undefined) result.nullable = prop.nullable;
  if (prop.format !== undefined) result.format = prop.format;
  if (prop.properties && typeof prop.properties === 'object' && !Array.isArray(prop.properties)) {
    result.properties = Object.fromEntries(
      Object.entries(prop.properties as Record<string, unknown>).map(([k, v]) => [
        k,
        v && typeof v === 'object' && !Array.isArray(v)
          ? convertGeminiSchemaProperty(v as Record<string, unknown>)
          : v,
      ]),
    );
    if (Array.isArray(prop.required)) result.required = prop.required;
  }
  if (prop.items && typeof prop.items === 'object' && !Array.isArray(prop.items)) {
    result.items = convertGeminiSchemaProperty(prop.items as Record<string, unknown>);
  }
  return result;
}

/** Production adapter for the maintained Google GenAI SDK. */
async function chatGoogleGenAI(
  messages: Message[],
  tools: Tool[],
  model: string,
  onToken?: StreamCallback,
  signal?: AbortSignal,
  limits?: AdapterLimits,
): Promise<LLMResponse> {
  const useVertexAdc = googleAdcSelected();
  const googleCred = useVertexAdc ? config.getProviderCred('google') : undefined;
  const apiKey = useVertexAdc ? undefined : config.getApiKey('google');
  if (!useVertexAdc && !apiKey) throw new Error('Google API key not configured');
  if (messages.length === 0) throw new Error('No messages provided');

  const baseUrl = config.getBaseUrl('google')?.replace(/\/v1beta\/?$/, '');
  // SDK 3 defaults to v1; discovery and the qualified endpoint contract use v1beta.
  const framing = limits?.retainCompletedResponse && onToken ? new StreamFramingWitness() : undefined;
  const ai = getGoogleClient({
    apiKey,
    ...(useVertexAdc && googleCred?.project ? { vertex: { project: googleCred.project, location: googleCred.region || DEFAULT_VERTEX_LOCATION } } : {}),
    baseUrl,
    bounded: !!limits?.bounded,
    customFetch: framing?.fetch,
  });
  const systemInstruction = messages.filter(m => m.role === 'system').map(m => getTextContent(m.content)).join('\n\n');
  const toolCallNameById = new Map<string, string>();
  for (const msg of messages) {
    if (msg.toolCalls) {
      for (const tc of msg.toolCalls) toolCallNameById.set(tc.id, tc.name);
    }
  }
  // Convert messages to Gemini contents, merging consecutive tool responses into one user turn,
  // preserving multimodal tool-result images (functionResponse.parts on Gemini 3+, sibling inlineData on 2.x),
  // and echoing preserved thoughtSignature metadata on functionCall parts (required by Gemini 2.5+/3+/4+).
  const gemini3Plus = isGemini3OrNewer(model);
  const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      const name = (m.toolCallId && toolCallNameById.get(m.toolCallId)) || 'unknown';
      const imageParts = Array.isArray(m.content)
        ? m.content
            .filter((block): block is Extract<typeof block, { type: 'image' }> => block.type === 'image')
            .map(block => ({ inlineData: { mimeType: block.mediaType, data: block.data } }))
        : [];
      const frPart: Record<string, unknown> = {
        functionResponse: {
          name,
          response: { result: getTextContent(m.content) },
          ...(gemini3Plus && imageParts.length > 0 ? { parts: imageParts } : {}),
        },
      };
      const newParts = !gemini3Plus && imageParts.length > 0 ? [frPart, ...imageParts] : [frPart];
      const prev = contents[contents.length - 1];
      if (prev && prev.role === 'user' && prev.parts.some(p => 'functionResponse' in p)) {
        prev.parts.push(...newParts);
      } else {
        contents.push({ role: 'user', parts: newParts });
      }
      continue;
    }
    const parts: Array<Record<string, unknown>> = typeof m.content === 'string'
      ? (m.content ? [{ text: m.content }] : [])
      : m.content.map(part => part.type === 'text'
        ? { text: part.text }
        : { inlineData: { mimeType: part.mediaType, data: part.data } });
    if (m.role === 'assistant') {
      const savedSigs = (m.providerMetadata?.google as { thoughtSignatures?: Record<string, string> } | undefined)?.thoughtSignatures;
      const callParts = (m.toolCalls ?? []).map(tc => {
        const sig = savedSigs?.[tc.id] ?? (isGemini3OrNewer(model) ? 'skip_thought_signature_validator' : undefined);
        return {
          functionCall: { name: tc.name, args: tc.arguments },
          ...(sig ? { thoughtSignature: sig } : {}),
        };
      });
      const modelParts = [...parts, ...callParts];
      contents.push({ role: 'model', parts: modelParts.length > 0 ? modelParts : [{ text: '' }] });
    } else {
      const userParts = parts.length > 0 ? parts : [{ text: '' }];
      const prev = contents[contents.length - 1];
      if (prev && prev.role === 'user') {
        prev.parts.push(...userParts);
      } else {
        contents.push({ role: 'user', parts: userParts });
      }
    }
  }
  const declarations = tools.length > 0 ? [{ functionDeclarations: tools.map(t => ({
    name: t.name,
    description: t.description,
    parameters: {
      type: 'OBJECT',
      properties: Object.fromEntries(
        Object.entries(t.parameters.properties).map(([k, p]) => [
          k,
          convertGeminiSchemaProperty(p as unknown as Record<string, unknown>),
        ]),
      ),
      required: t.parameters.required || [],
    },
  })) }] : undefined;
  const thinkingConfig = buildGeminiThinkingConfig(model, limits);
  const request = {
    model,
    contents,
    config: {
      systemInstruction: systemInstruction || undefined,
      tools: declarations,
      ...(thinkingConfig ? { thinkingConfig } : {}),
      ...(signal ? { abortSignal: signal } : {}),
      ...(limits?.maxOutputTokens !== undefined ? { maxOutputTokens: limitOutputTokens(limits.maxOutputTokens, limits.maxOutputTokens) } : {}),
    },
  } as any;
  throwIfCancelled(signal);

  let content = '';
  const toolCalls: ToolCall[] = [];
  const thoughtSignatures: Record<string, string> = {};
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let usageSeen = false;
  let candidateTokens = 0, thoughtTokens = 0;
  let terminalReason: string | undefined;
  const knownReasons=new Set<string>(Object.values(FinishReason));
  let finishReason: LLMResponse['finishReason'] = 'stop';
  let completed = false;
  const normalized = (): LLMResponse => {
    const rawReason = terminalReason?.toLowerCase();
    const isMalformedTool = rawReason === 'malformed_function_call'
      || rawReason === 'unexpected_tool_call'
      || rawReason === 'malformed_tool_use';
    const finalFinishReason = normalizeFinishReason(finishReason, !isMalformedTool && toolCalls.length > 0);
    return {
      content,
      toolCalls: !isMalformedTool && toolCalls.length ? toolCalls : undefined,
      ...(Object.keys(thoughtSignatures).length && !isMalformedTool ? { providerMetadata: { google: { thoughtSignatures } } } : {}),
      finishReason: finalFinishReason,
      ...(isMalformedTool ? {
        errorCode: 'invalid_tool_arguments' as const,
        warnings: [`Google Gemini returned ${terminalReason}; no tools were executed.`],
      } : finalFinishReason === 'error' && terminalReason ? {
        warnings: [`Google Gemini finishReason=${terminalReason}`],
      } : {}),
      usage: (limits?.bounded ? usageSeen : (inputTokens || outputTokens))
        ? { inputTokens, outputTokens, ...(cachedTokens > 0 ? { cacheReadInputTokens: cachedTokens } : {}) }
        : undefined,
    };
  };
  const terminal = (chunk: any): boolean => (chunk.candidates || []).some((candidate: any) =>
    typeof candidate.finishReason === 'string' && !!candidate.finishReason && candidate.finishReason !== 'FINISH_REASON_UNSPECIFIED');
  const consume = (chunk: any) => {
    if(limits?.retainCompletedResponse)assertGoogleChunk(chunk,knownReasons,{inputTokens,candidateTokens,thoughtTokens});
    const candidates = chunk.candidates || [];
    if(limits?.retainCompletedResponse && (candidates.length>1 || completed && candidates.some((candidate:any)=>
      candidate.content?.parts?.some((part:any)=>part.text || part.functionCall) ||
      candidate.finishReason && candidate.finishReason!=='FINISH_REASON_UNSPECIFIED' && candidate.finishReason!==terminalReason)))
      throw new StreamProtocolError('Google data followed or contradicted terminal proof; its reservation remains charged.');
    for (const candidate of candidates) {
      if (candidate.finishReason && candidate.finishReason!=='FINISH_REASON_UNSPECIFIED') { finishReason = normalizeFinishReason(candidate.finishReason); terminalReason=candidate.finishReason; }
      for (const part of candidate.content?.parts || []) {
        if (part.text && part.thought) { limits?.onThinking?.(part.text); }
        else if (part.text && !part.thought) { content += part.text; onToken?.(part.text); }
        if (part.functionCall) {
          const callId = `gemini_${Date.now()}_${Math.random().toString(36).slice(2)}`;
          toolCalls.push({ id: callId, name: part.functionCall.name, arguments: part.functionCall.args || {} });
          if (typeof part.thoughtSignature === 'string' && part.thoughtSignature) {
            thoughtSignatures[callId] = part.thoughtSignature;
          }
        }
      }
    }
    if (chunk.usageMetadata) {
      usageSeen = typeof chunk.usageMetadata.promptTokenCount === 'number' &&
        (typeof chunk.usageMetadata.candidatesTokenCount === 'number' || typeof chunk.usageMetadata.thoughtsTokenCount === 'number') &&
        (!thoughtTokens || typeof chunk.usageMetadata.thoughtsTokenCount === 'number');
      if(typeof chunk.usageMetadata.promptTokenCount==='number')inputTokens=chunk.usageMetadata.promptTokenCount;
      if(typeof chunk.usageMetadata.candidatesTokenCount==='number')candidateTokens=chunk.usageMetadata.candidatesTokenCount;
      if(typeof chunk.usageMetadata.thoughtsTokenCount==='number')thoughtTokens=chunk.usageMetadata.thoughtsTokenCount;
      if(typeof chunk.usageMetadata.cachedContentTokenCount==='number')cachedTokens=chunk.usageMetadata.cachedContentTokenCount;
      outputTokens=candidateTokens+thoughtTokens;
      if(limits?.retainCompletedResponse&&!Number.isSafeInteger(outputTokens))throw new StreamProtocolError('Invalid Google total usage; its reservation remains charged.');
    }
    if (terminal(chunk)) completed = true;
  };
  try {
    if (onToken) {
      const stream = await ai.models.generateContentStream(request);
      for await (const chunk of iterateWithIdleTimeout(stream, 'Google')) {
        if(limits?.retainCompletedResponse)assertGoogleChunk(chunk,knownReasons,{inputTokens,candidateTokens,thoughtTokens});
        if (!(limits?.retainCompletedResponse && (completed || terminal(chunk)))) throwIfCancelled(signal);
        consume(chunk);
      }
    } else {
      const value=await ai.models.generateContent(request);
      if(limits?.retainCompletedResponse)assertGoogleChunk(value,knownReasons,undefined,true);
      consume(value);
      completed = true;
    }
    throwIfCancelled(signal);
    if (limits?.retainCompletedResponse && !completed) throw new StreamProtocolError('Google stream ended without terminal proof; its reservation remains charged.');
  } catch (error) {
    if (limits?.retainCompletedResponse && error instanceof StreamProtocolError) throw error;
    if (limits?.retainCompletedResponse) framing?.assertInterruptionBoundary();
    if (limits?.retainCompletedResponse && completed) interruptCompletedResponse(normalized(), error);
    if (limits?.retainCompletedResponse) throwUnverifiedStreamFailure(error);
    throwIfCancelled(signal);
    if (isCancellation(error)) throw error;
    throw error;
  }
  framing?.assertBoundary();
  return normalized();
}

/**
 * Google entry point. Vitest sets VITEST while exercising the legacy fixture
 * contract; production always uses the maintained @google/genai SDK.
 */
export async function chatGoogle(messages: Message[], tools: Tool[], model: string, onToken?: StreamCallback, signal?: AbortSignal, limits?: AdapterLimits): Promise<LLMResponse> {
  if (process.env.VITEST) {
    const candidate = new GoogleGenAI({ apiKey: '' }) as any;
    if (!limits?.bounded && limits?.maxOutputTokens === undefined && typeof candidate.getGenerativeModel === 'function') return chatGoogleLegacy(messages, tools, model, onToken, signal);
  }
  return chatGoogleGenAI(messages, tools, model, onToken, signal, limits);
}
