/**
 * Zero-Dependency OTLP/HTTP JSON Exporter & GenAI Semantic Convention Mapper (#581)
 *
 * Emits spec-compliant OpenTelemetry `ExportTraceServiceRequest` JSON payloads
 * (`application/json` to `/v1/traces`) directly compatible with Astrolift's
 * `otel-collector` (:4318), Grafana Tempo, Jaeger, and cloud OTLP gateways.
 *
 * Follows OTel GenAI Semantic Conventions (`gen_ai.*`):
 *   - `invoke_agent calliope` (root session span)
 *   - `chat <model>` (assistant LLM turn span)
 *   - `execute_tool <name>` (tool invocation span)
 */

import type { RunLogLine } from '../runlog.js';
import { generateSpanId, generateTraceId } from './context.js';

export type OtlpAttributeValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { boolValue: boolean };

export interface OtlpKeyValue {
  key: string;
  value: OtlpAttributeValue;
}

export interface OtlpSpanEvent {
  timeUnixNano: string;
  name: string;
  attributes?: OtlpKeyValue[];
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  /** 1 = INTERNAL, 2 = SERVER, 3 = CLIENT */
  kind: 1 | 2 | 3;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpKeyValue[];
  events?: OtlpSpanEvent[];
  status: {
    /** 0 = UNSET, 1 = OK, 2 = ERROR */
    code: 0 | 1 | 2;
    message?: string;
  };
}

export interface OtlpTracePayload {
  resourceSpans: Array<{
    resource: { attributes: OtlpKeyValue[] };
    scopeSpans: Array<{
      scope: { name: string; version: string };
      spans: OtlpSpan[];
    }>;
  }>;
}

export interface OtlpExportResult {
  ok: boolean;
  status?: number;
  error?: string;
}

/** Convert primitive values into OTLP `KeyValue[]`, skipping undefined/null. */
export function toOtlpAttributes(
  record: Record<string, string | number | boolean | undefined | null>,
): OtlpKeyValue[] {
  const attrs: OtlpKeyValue[] = [];
  for (const [key, val] of Object.entries(record)) {
    if (val === undefined || val === null) continue;
    if (typeof val === 'string') {
      attrs.push({ key, value: { stringValue: val } });
    } else if (typeof val === 'boolean') {
      attrs.push({ key, value: { boolValue: val } });
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      if (Number.isInteger(val)) {
        attrs.push({ key, value: { intValue: String(val) } });
      } else {
        attrs.push({ key, value: { doubleValue: val } });
      }
    }
  }
  return attrs;
}

/** Convert a millisecond epoch timestamp to OTLP uint64 nanosecond string. */
export function msToUnixNano(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms >= 0 ? Math.trunc(ms) : Date.now();
  return (BigInt(safeMs) * 1_000_000n).toString();
}

function isoToMs(ts: string | undefined, fallback: number): number {
  if (!ts) return fallback;
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Wrap spans in a spec-compliant OTLP `ExportTraceServiceRequest` envelope. */
export function buildOtlpTracePayload(
  spans: OtlpSpan[],
  options: {
    serviceName: string;
    serviceVersion: string;
    resourceAttributes?: Record<string, string>;
  },
): OtlpTracePayload {
  const resourceAttrs = toOtlpAttributes({
    'service.name': options.serviceName,
    'service.version': options.serviceVersion,
    'telemetry.sdk.name': 'calliope-otel',
    'telemetry.sdk.language': 'nodejs',
    ...(options.resourceAttributes ?? {}),
  });

  return {
    resourceSpans: [
      {
        resource: { attributes: resourceAttrs },
        scopeSpans: [
          {
            scope: {
              name: 'calliope-cli',
              version: options.serviceVersion,
            },
            spans,
          },
        ],
      },
    ],
  };
}

export interface RunLogToOtlpOptions {
  traceId?: string;
  parentSpanId?: string;
  serviceName?: string;
  serviceVersion?: string;
  resourceAttributes?: Record<string, string>;
  captureContent?: boolean;
}

/**
 * Deterministically convert an array of Calliope `RunLogLine` events (live or
 * replayed from `~/.calliope-cli/runs/<session>.jsonl`) into an OTLP GenAI
 * trace payload with `invoke_agent`, `chat`, and `execute_tool` spans.
 */
export function runLogLinesToOtlpTraces(
  lines: readonly RunLogLine[],
  options: RunLogToOtlpOptions = {},
): { traceId: string; rootSpanId: string; spanCount: number; payload: OtlpTracePayload } {
  const traceId = options.traceId || generateTraceId();
  const rootSpanId = generateSpanId();
  const captureContent = options.captureContent === true;
  const nowMs = Date.now();

  const firstMs = lines.length > 0 ? isoToMs(lines[0]?.ts, nowMs) : nowMs;
  const lastMs = lines.length > 0 ? isoToMs(lines[lines.length - 1]?.ts, firstMs) : firstMs;

  let sessionId = 'unknown';
  let provider = 'unknown';
  let model = 'unknown';
  let mode = 'interactive';
  let exitReason = 'completed';
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCost = 0;
  let toolCount = 0;

  const rootEvents: OtlpSpanEvent[] = [];
  const childSpans: OtlpSpan[] = [];
  const pendingTools = new Map<string, { name: string; startMs: number; args?: Record<string, unknown> }>();
  let lastTurnStartMs = firstMs;

  for (const line of lines) {
    const tsMs = isoToMs(line.ts, lastTurnStartMs);
    switch (line.type) {
      case 'run_start': {
        sessionId = String(line.session ?? sessionId);
        provider = String(line.provider ?? provider);
        model = String(line.model ?? model);
        if (typeof line.mode === 'string' && line.mode) mode = line.mode;
        break;
      }
      case 'user_prompt': {
        lastTurnStartMs = tsMs;
        rootEvents.push({
          timeUnixNano: msToUnixNano(tsMs),
          name: 'gen_ai.user.message',
          attributes: captureContent
            ? toOtlpAttributes({ 'gen_ai.input.messages': String(line.text ?? '') })
            : toOtlpAttributes({ 'calliope.prompt.length': String(line.text ?? '').length }),
        });
        break;
      }
      case 'assistant_message': {
        const tokens = (line.tokens as { input?: number; output?: number } | undefined) ?? {};
        const inputTok = Number(tokens.input ?? 0);
        const outputTok = Number(tokens.output ?? 0);
        const cost = Number(line.cost ?? 0);
        totalInputTokens += inputTok;
        totalOutputTokens += outputTok;
        totalCost += cost;

        const startMs = Math.min(lastTurnStartMs, tsMs);
        childSpans.push({
          traceId,
          spanId: generateSpanId(),
          parentSpanId: rootSpanId,
          name: `chat ${model}`,
          kind: 3, // CLIENT
          startTimeUnixNano: msToUnixNano(startMs),
          endTimeUnixNano: msToUnixNano(Math.max(tsMs, startMs + 1)),
          attributes: toOtlpAttributes({
            'gen_ai.operation.name': 'chat',
            'gen_ai.system': provider,
            'gen_ai.request.model': model,
            'gen_ai.usage.input_tokens': inputTok,
            'gen_ai.usage.output_tokens': outputTok,
            'calliope.cost.usd': cost,
            'calliope.cost.source': typeof line.costSource === 'string' ? line.costSource : undefined,
            ...(captureContent
              ? { 'gen_ai.output.messages': String(line.content ?? '') }
              : { 'calliope.response.length': String(line.content ?? '').length }),
          }),
          status: { code: 1 },
        });
        lastTurnStartMs = tsMs;
        break;
      }
      case 'tool_call': {
        const id = String(line.id ?? '');
        const name = String(line.name ?? 'unknown');
        toolCount += 1;
        pendingTools.set(id, {
          name,
          startMs: tsMs,
          args: (line.args as Record<string, unknown> | undefined) ?? undefined,
        });
        break;
      }
      case 'tool_result': {
        const id = String(line.id ?? '');
        const durationMs = Math.max(0, Number(line.durationMs ?? 0));
        const isError = Boolean(line.isError);
        const pending = pendingTools.get(id);
        pendingTools.delete(id);

        const toolName = pending?.name ?? 'unknown';
        const endMs = tsMs;
        const startMs = pending ? pending.startMs : Math.max(firstMs, endMs - durationMs);
        childSpans.push({
          traceId,
          spanId: generateSpanId(),
          parentSpanId: rootSpanId,
          name: `execute_tool ${toolName}`,
          kind: 1, // INTERNAL
          startTimeUnixNano: msToUnixNano(Math.min(startMs, endMs)),
          endTimeUnixNano: msToUnixNano(Math.max(endMs, startMs + durationMs)),
          attributes: toOtlpAttributes({
            'gen_ai.operation.name': 'execute_tool',
            'gen_ai.tool.name': toolName,
            'gen_ai.tool.call.id': id,
            'calliope.tool.duration_ms': durationMs,
            'calliope.tool.is_error': isError,
            ...(captureContent && pending?.args
              ? { 'gen_ai.tool.call.arguments': JSON.stringify(pending.args) }
              : {}),
            ...(captureContent
              ? { 'gen_ai.tool.call.result': String(line.result ?? '') }
              : {}),
          }),
          status: isError
            ? { code: 2, message: `tool ${toolName} returned an error` }
            : { code: 1 },
        });
        lastTurnStartMs = endMs;
        break;
      }
      case 'policy_event': {
        rootEvents.push({
          timeUnixNano: msToUnixNano(tsMs),
          name: 'calliope.policy',
          attributes: toOtlpAttributes({
            'gen_ai.tool.name': String(line.tool ?? ''),
            'calliope.policy.decision': String(line.decision ?? ''),
            'calliope.policy.source': String(line.source ?? ''),
            'calliope.policy.reason': typeof line.reason === 'string' ? line.reason : undefined,
          }),
        });
        break;
      }
      case 'budget_event': {
        rootEvents.push({
          timeUnixNano: msToUnixNano(tsMs),
          name: 'calliope.budget',
          attributes: toOtlpAttributes({
            'calliope.budget.scope': String(line.scope ?? ''),
            'calliope.budget.kind': String(line.kind ?? ''),
            'calliope.budget.spent': Number(line.spent ?? 0),
            'calliope.budget.cap': Number(line.cap ?? 0),
          }),
        });
        break;
      }
      case 'run_end': {
        exitReason = String(line.exitReason ?? exitReason);
        const totals = line.totals as
          | { inputTokens?: number; outputTokens?: number; cost?: number; toolCalls?: number }
          | undefined;
        if (totals) {
          if (typeof totals.inputTokens === 'number') totalInputTokens = Math.max(totalInputTokens, totals.inputTokens);
          if (typeof totals.outputTokens === 'number') totalOutputTokens = Math.max(totalOutputTokens, totals.outputTokens);
          if (typeof totals.cost === 'number') totalCost = Math.max(totalCost, totals.cost);
          if (typeof totals.toolCalls === 'number') toolCount = Math.max(toolCount, totals.toolCalls);
        }
        break;
      }
      default:
        break;
    }
  }

  const isFailed = exitReason === 'error' || exitReason === 'budget_exceeded';
  const rootSpan: OtlpSpan = {
    traceId,
    spanId: rootSpanId,
    ...(options.parentSpanId ? { parentSpanId: options.parentSpanId } : {}),
    name: 'invoke_agent calliope',
    kind: 1,
    startTimeUnixNano: msToUnixNano(firstMs),
    endTimeUnixNano: msToUnixNano(Math.max(lastMs, firstMs + 1)),
    attributes: toOtlpAttributes({
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.agent.name': 'calliope',
      'gen_ai.system': provider,
      'gen_ai.request.model': model,
      'gen_ai.usage.input_tokens': totalInputTokens,
      'gen_ai.usage.output_tokens': totalOutputTokens,
      'calliope.session.id': sessionId,
      'calliope.mode': mode,
      'calliope.cost.usd': totalCost,
      'calliope.tool_calls': toolCount,
      'calliope.exit_reason': exitReason,
    }),
    ...(rootEvents.length > 0 ? { events: rootEvents } : {}),
    status: isFailed ? { code: 2, message: exitReason } : { code: 1 },
  };

  const spans = [rootSpan, ...childSpans];
  const payload = buildOtlpTracePayload(spans, {
    serviceName: options.serviceName ?? 'calliope-cli',
    serviceVersion: options.serviceVersion ?? '0.0.0',
    resourceAttributes: options.resourceAttributes,
  });

  return { traceId, rootSpanId, spanCount: spans.length, payload };
}

/** POST an OTLP JSON payload (traces or metrics) with bounded timeout; never throws. */
export async function exportOtlpJson(
  url: string,
  payload: unknown,
  headers: Record<string, string> = {},
  timeoutMs = 5000,
): Promise<OtlpExportResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ok: false, status: res.status, error: `HTTP ${res.status} ${res.statusText}`.trim() };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}
