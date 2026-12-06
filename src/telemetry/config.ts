/**
 * Telemetry Configuration & Environment Resolution (#581)
 *
 * Resolves OpenTelemetry (OTLP/HTTP) and Prometheus settings from:
 *   CLI flags / env vars > global user config (`telemetry.*`).
 *
 * Privacy-first: prompt/completion/tool bodies are excluded by default unless
 * explicitly opted in via `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true`
 * or `telemetry.captureContent: true`.
 */

import * as config from '../config.js';
import type { TelemetryConfig } from '../config.js';

export interface ResolvedTelemetryConfig {
  enabled: boolean;
  serviceName: string;
  serviceVersion: string;
  tracesEndpoint?: string;
  metricsEndpoint?: string;
  headers: Record<string, string>;
  resourceAttributes: Record<string, string>;
  captureContent: boolean;
  metricsPort?: number;
  metricsHost: string;
  pushgatewayUrl?: string;
  pushJobName: string;
}

/** Parse OTel key=value comma-separated header/attribute lists (percent-decoded per spec). */
export function parseOtelKeyValues(raw?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || !raw.trim()) return out;
  for (const part of raw.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

function normalizeOtlpSignalUrl(baseOrFull: string, signalPath: '/v1/traces' | '/v1/metrics'): string {
  const trimmed = baseOrFull.trim().replace(/\/+$/, '');
  if (trimmed.endsWith(signalPath)) return trimmed;
  return `${trimmed}${signalPath}`;
}

function parseBool(val?: string): boolean | undefined {
  if (val === undefined) return undefined;
  const lower = val.trim().toLowerCase();
  if (lower === '1' || lower === 'true' || lower === 'yes') return true;
  if (lower === '0' || lower === 'false' || lower === 'no') return false;
  return undefined;
}

function parsePort(val?: string | number): number | undefined {
  if (val === undefined || val === '') return undefined;
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isInteger(n) || n < 0 || n > 65535) return undefined;
  return n;
}

/**
 * Resolve effective telemetry settings. Returns `enabled: false` (zero runtime
 * overhead) when no OTLP endpoint, Prometheus scrape port, or Pushgateway URL
 * is configured, or when `OTEL_SDK_DISABLED=true`.
 */
export function resolveTelemetryConfig(
  env: NodeJS.ProcessEnv = process.env,
  configOverride?: TelemetryConfig,
  serviceVersion = '0.0.0',
): ResolvedTelemetryConfig {
  const cfg: TelemetryConfig = configOverride ?? config.get('telemetry') ?? {};

  if (parseBool(env.OTEL_SDK_DISABLED) === true || cfg.enabled === false) {
    return {
      enabled: false,
      serviceName: env.OTEL_SERVICE_NAME?.trim() || cfg.serviceName?.trim() || 'calliope-cli',
      serviceVersion,
      headers: {},
      resourceAttributes: {},
      captureContent: false,
      metricsHost: '127.0.0.1',
      pushJobName: 'calliope_cli',
    };
  }

  const baseOtlp = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || cfg.otelEndpoint?.trim();
  const tracesRaw =
    env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim() ||
    cfg.otelTracesEndpoint?.trim() ||
    (baseOtlp ? normalizeOtlpSignalUrl(baseOtlp, '/v1/traces') : undefined);
  const metricsRaw =
    env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT?.trim() ||
    cfg.otelMetricsEndpoint?.trim() ||
    (baseOtlp ? normalizeOtlpSignalUrl(baseOtlp, '/v1/metrics') : undefined);

  const headers: Record<string, string> = {
    ...(cfg.otelHeaders ?? {}),
    ...parseOtelKeyValues(env.OTEL_EXPORTER_OTLP_HEADERS),
  };

  const resourceAttributes: Record<string, string> = {
    ...parseOtelKeyValues(env.OTEL_RESOURCE_ATTRIBUTES),
  };

  // Astrolift collector-resource-v1 contract: when running inside an Astrolift
  // cluster with trusted collector attribution, never send caller-spoofed
  // `astrolift.*` resource attributes (the collector stamps those authoritatively).
  if (parseBool(env.ASTROLIFT_TRUST_COLLECTOR) === true) {
    for (const key of Object.keys(resourceAttributes)) {
      if (key.startsWith('astrolift.')) {
        delete resourceAttributes[key];
      }
    }
  }

  const serviceName =
    env.OTEL_SERVICE_NAME?.trim() ||
    resourceAttributes['service.name'] ||
    cfg.serviceName?.trim() ||
    'calliope-cli';

  const captureContent =
    parseBool(env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT) ??
    cfg.captureContent ??
    false;

  const metricsPort = parsePort(env.CALLIOPE_METRICS_PORT ?? cfg.metricsPort);
  const metricsHost = env.CALLIOPE_METRICS_HOST?.trim() || cfg.metricsHost?.trim() || '127.0.0.1';
  const pushgatewayUrl =
    env.CALLIOPE_PROMETHEUS_PUSHGATEWAY?.trim() || cfg.pushgatewayUrl?.trim() || undefined;
  const pushJobName = env.CALLIOPE_PROMETHEUS_JOB?.trim() || 'calliope_cli';

  const enabled = Boolean(
    tracesRaw || metricsRaw || metricsPort !== undefined || pushgatewayUrl,
  );

  return {
    enabled,
    serviceName,
    serviceVersion,
    ...(tracesRaw ? { tracesEndpoint: tracesRaw } : {}),
    ...(metricsRaw ? { metricsEndpoint: metricsRaw } : {}),
    headers,
    resourceAttributes,
    captureContent,
    ...(metricsPort !== undefined ? { metricsPort } : {}),
    metricsHost,
    ...(pushgatewayUrl ? { pushgatewayUrl } : {}),
    pushJobName,
  };
}
