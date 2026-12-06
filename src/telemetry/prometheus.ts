/**
 * Zero-Dependency Prometheus Metrics Registry, `/metrics` Scrape Server,
 * Pushgateway Exporter, and OTLP `/v1/metrics` Bridge (#581)
 *
 * Works seamlessly in three deployment topologies:
 *   1. Short-lived CLI & CI runs -> OTLP `/v1/metrics` to Astrolift's otel-collector
 *   2. Long-running sessions / ACP / fleet pods -> HTTP `/metrics` scrape server
 *   3. Standalone Prometheus -> Pushgateway push on exit
 */

import * as http from 'node:http';
import { msToUnixNano, toOtlpAttributes, type OtlpExportResult } from './otlp.js';

export type MetricLabels = Record<string, string>;

interface MetricMeta {
  name: string;
  help: string;
  type: 'counter' | 'gauge' | 'histogram';
}

interface HistogramObservation {
  counts: number[]; // one per bucket + +Inf
  sum: number;
  count: number;
}

const DEFAULT_TOOL_BUCKETS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];
const DEFAULT_TURN_BUCKETS = [0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300];

function escapeLabelValue(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function labelKey(labels: MetricLabels): string {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return '';
  return keys.map((k) => `${k}="${escapeLabelValue(labels[k] ?? '')}"`).join(',');
}

function parseLabelKey(key: string): MetricLabels {
  if (!key) return {};
  const out: MetricLabels = {};
  const re = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:\\.|[^"\\])*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(key)) !== null) {
    out[m[1]!] = m[2]!.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return out;
}

function formatLabels(key: string): string {
  return key ? `{${key}}` : '';
}

export class PrometheusRegistry {
  private readonly meta = new Map<string, MetricMeta>();
  private readonly counters = new Map<string, Map<string, number>>();
  private readonly gauges = new Map<string, Map<string, number>>();
  private readonly histograms = new Map<string, { buckets: number[]; series: Map<string, HistogramObservation> }>();
  private readonly startTimeUnixNano = msToUnixNano(Date.now());

  constructor() {
    this.defineCounter('calliope_turns_total', 'Total completed Calliope agent sessions/turns.');
    this.defineCounter('calliope_llm_requests_total', 'Total LLM assistant responses recorded.');
    this.defineCounter('calliope_tokens_total', 'Total LLM tokens consumed by direction (input/output).');
    this.defineCounter('calliope_cost_usd_total', 'Cumulative accounted LLM spend in USD.');
    this.defineCounter('calliope_tool_calls_total', 'Total tool calls executed.');
    this.defineCounter('calliope_policy_decisions_total', 'Total policy decisions by tool, decision, and source.');
    this.defineCounter('calliope_budget_events_total', 'Total budget events by scope and kind.');
    this.defineGauge('calliope_active_sessions', 'Currently active Calliope agent sessions.');
    this.defineGauge('calliope_active_agents', 'Currently active Calliope agents/subagents.');
    this.defineHistogram('calliope_tool_duration_seconds', 'Tool execution duration in seconds.', DEFAULT_TOOL_BUCKETS);
    this.defineHistogram('calliope_turn_duration_seconds', 'Session/turn duration in seconds.', DEFAULT_TURN_BUCKETS);
  }

  defineCounter(name: string, help: string): void {
    this.meta.set(name, { name, help, type: 'counter' });
    if (!this.counters.has(name)) this.counters.set(name, new Map());
  }

  defineGauge(name: string, help: string): void {
    this.meta.set(name, { name, help, type: 'gauge' });
    if (!this.gauges.has(name)) this.gauges.set(name, new Map());
  }

  defineHistogram(name: string, help: string, buckets: number[]): void {
    this.meta.set(name, { name, help, type: 'histogram' });
    if (!this.histograms.has(name)) {
      this.histograms.set(name, { buckets: [...buckets].sort((a, b) => a - b), series: new Map() });
    }
  }

  incCounter(name: string, labels: MetricLabels = {}, amount = 1): void {
    if (!Number.isFinite(amount) || amount < 0) return;
    let map = this.counters.get(name);
    if (!map) {
      this.defineCounter(name, name);
      map = this.counters.get(name)!;
    }
    const key = labelKey(labels);
    map.set(key, (map.get(key) ?? 0) + amount);
  }

  setGauge(name: string, value: number, labels: MetricLabels = {}): void {
    if (!Number.isFinite(value)) return;
    let map = this.gauges.get(name);
    if (!map) {
      this.defineGauge(name, name);
      map = this.gauges.get(name)!;
    }
    map.set(labelKey(labels), value);
  }

  incGauge(name: string, labels: MetricLabels = {}, delta = 1): void {
    let map = this.gauges.get(name);
    if (!map) {
      this.defineGauge(name, name);
      map = this.gauges.get(name)!;
    }
    const key = labelKey(labels);
    map.set(key, Math.max(0, (map.get(key) ?? 0) + delta));
  }

  observeHistogram(name: string, value: number, labels: MetricLabels = {}): void {
    if (!Number.isFinite(value) || value < 0) return;
    let hist = this.histograms.get(name);
    if (!hist) {
      this.defineHistogram(name, name, DEFAULT_TOOL_BUCKETS);
      hist = this.histograms.get(name)!;
    }
    const key = labelKey(labels);
    let obs = hist.series.get(key);
    if (!obs) {
      obs = { counts: new Array<number>(hist.buckets.length + 1).fill(0), sum: 0, count: 0 };
      hist.series.set(key, obs);
    }
    obs.sum += value;
    obs.count += 1;
    let placed = false;
    for (let i = 0; i < hist.buckets.length; i++) {
      if (value <= hist.buckets[i]!) {
        obs.counts[i] = (obs.counts[i] ?? 0) + 1;
        placed = true;
        break;
      }
    }
    if (!placed) {
      obs.counts[hist.buckets.length] = (obs.counts[hist.buckets.length] ?? 0) + 1;
    }
  }

  /** Render all metrics in standard Prometheus Exposition Format (`text/plain; version=0.0.4`). */
  renderText(): string {
    const lines: string[] = [];

    for (const [name, meta] of this.meta.entries()) {
      if (meta.type === 'counter') {
        const series = this.counters.get(name);
        if (!series || series.size === 0) continue;
        lines.push(`# HELP ${name} ${meta.help}`);
        lines.push(`# TYPE ${name} counter`);
        for (const [k, val] of series.entries()) {
          lines.push(`${name}${formatLabels(k)} ${val}`);
        }
      } else if (meta.type === 'gauge') {
        const series = this.gauges.get(name);
        if (!series || series.size === 0) continue;
        lines.push(`# HELP ${name} ${meta.help}`);
        lines.push(`# TYPE ${name} gauge`);
        for (const [k, val] of series.entries()) {
          lines.push(`${name}${formatLabels(k)} ${val}`);
        }
      } else if (meta.type === 'histogram') {
        const hist = this.histograms.get(name);
        if (!hist || hist.series.size === 0) continue;
        lines.push(`# HELP ${name} ${meta.help}`);
        lines.push(`# TYPE ${name} histogram`);
        for (const [k, obs] of hist.series.entries()) {
          let cumulative = 0;
          for (let i = 0; i < hist.buckets.length; i++) {
            cumulative += obs.counts[i] ?? 0;
            const leLabel = k ? `${k},le="${hist.buckets[i]}"` : `le="${hist.buckets[i]}"`;
            lines.push(`${name}_bucket{${leLabel}} ${cumulative}`);
          }
          cumulative += obs.counts[hist.buckets.length] ?? 0;
          const infLabel = k ? `${k},le="+Inf"` : `le="+Inf"`;
          lines.push(`${name}_bucket{${infLabel}} ${cumulative}`);
          lines.push(`${name}_sum${formatLabels(k)} ${obs.sum}`);
          lines.push(`${name}_count${formatLabels(k)} ${obs.count}`);
        }
      }
    }

    return lines.length > 0 ? lines.join('\n') + '\n' : '';
  }

  /** Build an OTLP `/v1/metrics` JSON payload so OTel Collectors route metrics straight to Prometheus. */
  toOtlpMetrics(options: {
    serviceName: string;
    serviceVersion: string;
    resourceAttributes?: Record<string, string>;
  }): Record<string, unknown> {
    const nowNano = msToUnixNano(Date.now());
    const metrics: Array<Record<string, unknown>> = [];

    for (const [name, meta] of this.meta.entries()) {
      if (meta.type === 'counter') {
        const series = this.counters.get(name);
        if (!series || series.size === 0) continue;
        metrics.push({
          name,
          description: meta.help,
          sum: {
            aggregationTemporality: 2, // CUMULATIVE
            isMonotonic: true,
            dataPoints: [...series.entries()].map(([k, val]) => ({
              attributes: toOtlpAttributes(parseLabelKey(k)),
              startTimeUnixNano: this.startTimeUnixNano,
              timeUnixNano: nowNano,
              ...(Number.isInteger(val) ? { asInt: String(val) } : { asDouble: val }),
            })),
          },
        });
      } else if (meta.type === 'gauge') {
        const series = this.gauges.get(name);
        if (!series || series.size === 0) continue;
        metrics.push({
          name,
          description: meta.help,
          gauge: {
            dataPoints: [...series.entries()].map(([k, val]) => ({
              attributes: toOtlpAttributes(parseLabelKey(k)),
              timeUnixNano: nowNano,
              ...(Number.isInteger(val) ? { asInt: String(val) } : { asDouble: val }),
            })),
          },
        });
      } else if (meta.type === 'histogram') {
        const hist = this.histograms.get(name);
        if (!hist || hist.series.size === 0) continue;
        metrics.push({
          name,
          description: meta.help,
          histogram: {
            aggregationTemporality: 2, // CUMULATIVE
            dataPoints: [...hist.series.entries()].map(([k, obs]) => ({
              attributes: toOtlpAttributes(parseLabelKey(k)),
              startTimeUnixNano: this.startTimeUnixNano,
              timeUnixNano: nowNano,
              count: String(obs.count),
              sum: obs.sum,
              bucketCounts: obs.counts.map((c) => String(c)),
              explicitBounds: hist.buckets,
            })),
          },
        });
      }
    }

    return {
      resourceMetrics: [
        {
          resource: {
            attributes: toOtlpAttributes({
              'service.name': options.serviceName,
              'service.version': options.serviceVersion,
              'telemetry.sdk.name': 'calliope-otel',
              'telemetry.sdk.language': 'nodejs',
              ...(options.resourceAttributes ?? {}),
            }),
          },
          scopeMetrics: [
            {
              scope: { name: 'calliope-cli', version: options.serviceVersion },
              metrics,
            },
          ],
        },
      ],
    };
  }

  reset(): void {
    for (const m of this.counters.values()) m.clear();
    for (const m of this.gauges.values()) m.clear();
    for (const h of this.histograms.values()) h.series.clear();
  }
}

export interface MetricsServerHandle {
  port: number;
  host: string;
  url: string;
  close: () => Promise<void>;
}

/** Start a lightweight Prometheus `/metrics` scrape HTTP server. */
export function startMetricsServer(options: {
  port: number;
  host?: string;
  registry: PrometheusRegistry;
}): Promise<MetricsServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const server = http.createServer((req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && urlPath === '/metrics') {
      const body = options.registry.renderText();
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
      res.end(body);
      return;
    }
    if (req.method === 'GET' && urlPath === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('ok\n');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found\n');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, host, () => {
      server.unref();
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : options.port;
      resolve({
        port: boundPort,
        host,
        url: `http://${host}:${boundPort}/metrics`,
        close: () =>
          new Promise<void>((resClose) => {
            server.close(() => resClose());
          }),
      });
    });
  });
}

/** Push current Prometheus exposition text to a Prometheus Pushgateway; never throws. */
export async function pushPrometheusMetrics(
  pushgatewayUrl: string,
  registry: PrometheusRegistry,
  jobName = 'calliope_cli',
  instance?: string,
  timeoutMs = 5000,
): Promise<OtlpExportResult> {
  const body = registry.renderText();
  if (!body) return { ok: true, status: 204 };

  const base = pushgatewayUrl.trim().replace(/\/+$/, '');
  const instancePart = instance ? `/instance/${encodeURIComponent(instance)}` : '';
  const target = `${base}/metrics/job/${encodeURIComponent(jobName)}${instancePart}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(target, {
      method: 'PUT',
      headers: { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' },
      body,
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
