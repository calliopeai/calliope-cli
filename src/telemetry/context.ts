/**
 * W3C TraceContext helpers (`traceparent` / `tracestate`) (#581)
 *
 * Generates Tempo / Astrolift compatible 32-hex lowercase trace IDs and
 * 16-hex lowercase span IDs, parses inbound `TRACEPARENT`, and formats
 * outbound headers/env vars for subagents, child processes, and MCP calls.
 */

import { randomBytes } from 'node:crypto';

export interface TraceContext {
  traceId: string;
  spanId: string;
  traceFlags: string;
  tracestate?: string;
}

const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const ZERO_TRACE_ID = '0'.repeat(32);
const ZERO_SPAN_ID = '0'.repeat(16);

/** Generate a W3C / Tempo compliant 32-character lowercase hex trace ID. */
export function generateTraceId(): string {
  let id = randomBytes(16).toString('hex');
  while (id === ZERO_TRACE_ID) {
    id = randomBytes(16).toString('hex');
  }
  return id;
}

/** Generate a W3C / Tempo compliant 16-character lowercase hex span ID. */
export function generateSpanId(): string {
  let id = randomBytes(8).toString('hex');
  while (id === ZERO_SPAN_ID) {
    id = randomBytes(8).toString('hex');
  }
  return id;
}

/**
 * Parse a W3C `traceparent` header (`00-<traceId>-<spanId>-<flags>`).
 * Returns null if missing, malformed, or containing all-zero IDs.
 */
export function parseTraceparent(header?: string, tracestate?: string): TraceContext | null {
  if (!header || !header.trim()) return null;
  const parts = header.trim().toLowerCase().split('-');
  if (parts.length !== 4) return null;
  const [version, traceId, spanId, flags] = parts as [string, string, string, string];
  if (version === 'ff' || !/^[0-9a-f]{2}$/.test(version)) return null;
  if (!TRACE_ID_RE.test(traceId) || traceId === ZERO_TRACE_ID) return null;
  if (!SPAN_ID_RE.test(spanId) || spanId === ZERO_SPAN_ID) return null;
  if (!/^[0-9a-f]{2}$/.test(flags)) return null;
  return {
    traceId,
    spanId,
    traceFlags: flags,
    ...(tracestate?.trim() ? { tracestate: tracestate.trim() } : {}),
  };
}

/** Format a W3C `traceparent` header string. */
export function formatTraceparent(traceId: string, spanId: string, sampled = true): string {
  return `00-${traceId}-${spanId}-${sampled ? '01' : '00'}`;
}

/** Build HTTP propagation headers for outbound MCP / provider / service requests. */
export function getPropagationHeaders(ctx: TraceContext): Record<string, string> {
  const headers: Record<string, string> = {
    traceparent: `00-${ctx.traceId}-${ctx.spanId}-${ctx.traceFlags || '01'}`,
  };
  if (ctx.tracestate) headers.tracestate = ctx.tracestate;
  return headers;
}

/** Build child-process environment variables for subagents and shell commands. */
export function getPropagationEnv(ctx: TraceContext): Record<string, string> {
  const env: Record<string, string> = {
    TRACEPARENT: `00-${ctx.traceId}-${ctx.spanId}-${ctx.traceFlags || '01'}`,
  };
  if (ctx.tracestate) env.TRACESTATE = ctx.tracestate;
  return env;
}
