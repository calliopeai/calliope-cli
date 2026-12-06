/**
 * Live Telemetry Runtime Controller (#581)
 *
 * Passive observer wired into `RunLog`:
 *   - Zero overhead when unconfigured (`enabled === false`).
 *   - Tracks active session trace context (`TRACEPARENT` inbound + outbound).
 *   - Updates the shared `PrometheusRegistry` live for `/metrics` scraping.
 *   - Flushes OTLP traces (`/v1/traces`), OTLP metrics (`/v1/metrics`), and
 *     optional Prometheus Pushgateway on `run_end`, `flush()`, or `shutdown()`.
 */

import type { RunLogLine } from '../runlog.js';
import { resolveTelemetryConfig, type ResolvedTelemetryConfig } from './config.js';
import {
  generateSpanId,
  generateTraceId,
  parseTraceparent,
  getPropagationEnv,
  getPropagationHeaders,
  type TraceContext,
} from './context.js';
import {
  exportOtlpJson,
  runLogLinesToOtlpTraces,
  type OtlpExportResult,
} from './otlp.js';
import {
  PrometheusRegistry,
  pushPrometheusMetrics,
  startMetricsServer,
  type MetricsServerHandle,
} from './prometheus.js';

export interface TelemetryStatusSnapshot {
  enabled: boolean;
  serviceName: string;
  tracesEndpoint?: string;
  metricsEndpoint?: string;
  metricsServerUrl?: string;
  pushgatewayUrl?: string;
  captureContent: boolean;
  activeTraceId?: string;
}

class SessionTracker {
  readonly sessionId: string;
  readonly traceId: string;
  readonly parentSpanId?: string;
  readonly rootSpanId: string;
  readonly lines: RunLogLine[] = [];
  provider = 'unknown';
  model = 'unknown';
  mode = 'interactive';
  readonly toolNames = new Map<string, string>();
  flushed = false;

  constructor(sessionId: string, parent?: TraceContext | null) {
    this.sessionId = sessionId;
    this.traceId = parent?.traceId ?? generateTraceId();
    this.parentSpanId = parent?.spanId;
    this.rootSpanId = generateSpanId();
  }

  get traceContext(): TraceContext {
    return {
      traceId: this.traceId,
      spanId: this.rootSpanId,
      traceFlags: '01',
    };
  }
}

export class TelemetryController {
  readonly registry = new PrometheusRegistry();
  private readonly sessions = new Map<string, SessionTracker>();
  private metricsServer: MetricsServerHandle | null = null;
  private activeSessionId: string | null = null;
  private configOverride?: ResolvedTelemetryConfig;
  private pendingFlushes: Array<Promise<unknown>> = [];

  /** Resolve current config dynamically so env/CLI flag changes apply cleanly. */
  getConfig(serviceVersion = '0.0.0'): ResolvedTelemetryConfig {
    if (this.configOverride) return this.configOverride;
    return resolveTelemetryConfig(process.env, undefined, serviceVersion);
  }

  /** Override resolved config (primarily for tests or programmatic embedding). */
  setConfigForTesting(cfg?: ResolvedTelemetryConfig): void {
    this.configOverride = cfg;
  }

  /** Start the optional Prometheus `/metrics` scrape server if configured. */
  async ensureMetricsServer(): Promise<MetricsServerHandle | null> {
    const cfg = this.getConfig();
    if (!cfg.enabled || cfg.metricsPort === undefined) return null;
    if (this.metricsServer) return this.metricsServer;
    try {
      this.metricsServer = await startMetricsServer({
        port: cfg.metricsPort,
        host: cfg.metricsHost,
        registry: this.registry,
      });
      return this.metricsServer;
    } catch {
      return null;
    }
  }

  /** Record a single `RunLogLine` event; no-ops immediately when telemetry is off. */
  recordRunLogLine(sessionId: string, line: RunLogLine): void {
    const cfg = this.getConfig();
    if (!cfg.enabled) return;

    let session = this.sessions.get(sessionId);
    if (!session) {
      const inbound = parseTraceparent(process.env.TRACEPARENT, process.env.TRACESTATE);
      session = new SessionTracker(sessionId, inbound);
      this.sessions.set(sessionId, session);
      this.registry.incGauge('calliope_active_sessions', {}, 1);
    }
    this.activeSessionId = sessionId;
    session.lines.push(line);

    switch (line.type) {
      case 'run_start': {
        session.provider = String(line.provider ?? session.provider);
        session.model = String(line.model ?? session.model);
        if (typeof line.mode === 'string' && line.mode) session.mode = line.mode;
        break;
      }
      case 'assistant_message': {
        const tokens = (line.tokens as { input?: number; output?: number } | undefined) ?? {};
        const inputTok = Number(tokens.input ?? 0);
        const outputTok = Number(tokens.output ?? 0);
        const cost = Number(line.cost ?? 0);
        const labels = { provider: session.provider, model: session.model };
        this.registry.incCounter('calliope_llm_requests_total', { ...labels, status: 'ok' }, 1);
        if (inputTok > 0) this.registry.incCounter('calliope_tokens_total', { ...labels, direction: 'input' }, inputTok);
        if (outputTok > 0) this.registry.incCounter('calliope_tokens_total', { ...labels, direction: 'output' }, outputTok);
        if (cost > 0) this.registry.incCounter('calliope_cost_usd_total', labels, cost);
        break;
      }
      case 'tool_call': {
        const id = String(line.id ?? '');
        const name = String(line.name ?? 'unknown');
        if (id) session.toolNames.set(id, name);
        break;
      }
      case 'tool_result': {
        const id = String(line.id ?? '');
        const tool = session.toolNames.get(id) ?? 'unknown';
        session.toolNames.delete(id);
        const status = line.isError ? 'error' : 'ok';
        const durationSec = Math.max(0, Number(line.durationMs ?? 0)) / 1000;
        this.registry.incCounter('calliope_tool_calls_total', { tool, status }, 1);
        this.registry.observeHistogram('calliope_tool_duration_seconds', durationSec, { tool });
        break;
      }
      case 'policy_event': {
        this.registry.incCounter('calliope_policy_decisions_total', {
          tool: String(line.tool ?? 'unknown'),
          decision: String(line.decision ?? 'unknown'),
          source: String(line.source ?? 'unknown'),
        }, 1);
        break;
      }
      case 'budget_event': {
        this.registry.incCounter('calliope_budget_events_total', {
          scope: String(line.scope ?? 'run'),
          kind: String(line.kind ?? 'cost'),
        }, 1);
        break;
      }
      case 'run_end': {
        const exitReason = String(line.exitReason ?? 'completed');
        const totals = line.totals as { durationMs?: number } | undefined;
        const durationSec = Math.max(0, Number(totals?.durationMs ?? 0)) / 1000;
        this.registry.incCounter('calliope_turns_total', { mode: session.mode, status: exitReason }, 1);
        this.registry.observeHistogram('calliope_turn_duration_seconds', durationSec, { mode: session.mode });
        this.registry.incGauge('calliope_active_sessions', {}, -1);
        const p = this.flushSession(sessionId);
        this.pendingFlushes.push(p);
        void p.finally(() => {
          this.pendingFlushes = this.pendingFlushes.filter((x) => x !== p);
        });
        break;
      }
      default:
        break;
    }
  }

  /** Export spans and metrics for one session to configured OTLP / Pushgateway endpoints. */
  async flushSession(sessionId: string): Promise<{ traces?: OtlpExportResult; metrics?: OtlpExportResult; pushgateway?: OtlpExportResult }> {
    const cfg = this.getConfig();
    const session = this.sessions.get(sessionId);
    if (!cfg.enabled || !session || session.flushed || session.lines.length === 0) return {};
    session.flushed = true;

    const results: { traces?: OtlpExportResult; metrics?: OtlpExportResult; pushgateway?: OtlpExportResult } = {};

    if (cfg.tracesEndpoint) {
      const { payload } = runLogLinesToOtlpTraces(session.lines, {
        traceId: session.traceId,
        parentSpanId: session.parentSpanId,
        serviceName: cfg.serviceName,
        serviceVersion: cfg.serviceVersion,
        resourceAttributes: cfg.resourceAttributes,
        captureContent: cfg.captureContent,
      });
      results.traces = await exportOtlpJson(cfg.tracesEndpoint, payload, cfg.headers);
    }

    if (cfg.metricsEndpoint) {
      const payload = this.registry.toOtlpMetrics({
        serviceName: cfg.serviceName,
        serviceVersion: cfg.serviceVersion,
        resourceAttributes: cfg.resourceAttributes,
      });
      results.metrics = await exportOtlpJson(cfg.metricsEndpoint, payload, cfg.headers);
    }

    if (cfg.pushgatewayUrl) {
      results.pushgateway = await pushPrometheusMetrics(
        cfg.pushgatewayUrl,
        this.registry,
        cfg.pushJobName,
        session.sessionId,
      );
    }

    return results;
  }

  /** Flush all open sessions and close the optional Prometheus scrape server. */
  async shutdown(): Promise<void> {
    await Promise.allSettled(this.pendingFlushes);
    for (const sessionId of [...this.sessions.keys()]) {
      await this.flushSession(sessionId);
    }
    this.sessions.clear();
    this.activeSessionId = null;
    if (this.metricsServer) {
      const srv = this.metricsServer;
      this.metricsServer = null;
      await srv.close();
    }
  }

  /** Return the active W3C TraceContext (if a telemetry session is running). */
  getActiveTraceContext(): TraceContext | null {
    if (!this.activeSessionId) return null;
    return this.sessions.get(this.activeSessionId)?.traceContext ?? null;
  }

  /** Return propagation env vars (`TRACEPARENT`/`TRACESTATE`) for child processes. */
  getChildPropagationEnv(): Record<string, string> {
    const ctx = this.getActiveTraceContext();
    return ctx ? getPropagationEnv(ctx) : {};
  }

  /** Return propagation HTTP headers (`traceparent`/`tracestate`) for outbound requests. */
  getOutboundPropagationHeaders(): Record<string, string> {
    const ctx = this.getActiveTraceContext();
    return ctx ? getPropagationHeaders(ctx) : {};
  }

  /** Return a human- and machine-readable snapshot for `/status` and diagnostics. */
  getStatus(): TelemetryStatusSnapshot {
    const cfg = this.getConfig();
    const active = this.getActiveTraceContext();
    return {
      enabled: cfg.enabled,
      serviceName: cfg.serviceName,
      ...(cfg.tracesEndpoint ? { tracesEndpoint: cfg.tracesEndpoint } : {}),
      ...(cfg.metricsEndpoint ? { metricsEndpoint: cfg.metricsEndpoint } : {}),
      ...(this.metricsServer ? { metricsServerUrl: this.metricsServer.url } : {}),
      ...(cfg.pushgatewayUrl ? { pushgatewayUrl: cfg.pushgatewayUrl } : {}),
      captureContent: cfg.captureContent,
      ...(active ? { activeTraceId: active.traceId } : {}),
    };
  }

  /** Clear state (primarily for tests). */
  reset(): void {
    this.sessions.clear();
    this.activeSessionId = null;
    this.registry.reset();
    this.configOverride = undefined;
  }
}

/** Shared singleton telemetry controller. */
export const telemetry = new TelemetryController();
