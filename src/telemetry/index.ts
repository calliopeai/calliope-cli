/**
 * Calliope CLI - OpenTelemetry (OTLP) & Prometheus Observability (#581)
 *
 * Public entrypoint for OTLP agent tracing, W3C TraceContext propagation,
 * Prometheus exposition/Pushgateway metrics, and Astrolift collector compatibility.
 */

export {
  resolveTelemetryConfig,
  parseOtelKeyValues,
  type ResolvedTelemetryConfig,
} from './config.js';
export {
  generateTraceId,
  generateSpanId,
  parseTraceparent,
  formatTraceparent,
  getPropagationHeaders,
  getPropagationEnv,
  type TraceContext,
} from './context.js';
export {
  toOtlpAttributes,
  msToUnixNano,
  buildOtlpTracePayload,
  runLogLinesToOtlpTraces,
  exportOtlpJson,
  type OtlpAttributeValue,
  type OtlpKeyValue,
  type OtlpSpan,
  type OtlpSpanEvent,
  type OtlpTracePayload,
  type OtlpExportResult,
  type RunLogToOtlpOptions,
} from './otlp.js';
export {
  PrometheusRegistry,
  startMetricsServer,
  pushPrometheusMetrics,
  type MetricLabels,
  type MetricsServerHandle,
} from './prometheus.js';
export {
  TelemetryController,
  telemetry,
  type TelemetryStatusSnapshot,
} from './runtime.js';
