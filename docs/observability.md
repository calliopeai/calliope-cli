# Observability: OpenTelemetry, Prometheus, and Astrolift

Calliope CLI includes a zero-dependency observability layer for **OpenTelemetry (OTLP/HTTP)** agent traces, **Prometheus** metrics, and **Astrolift** collector integration. It is **off by default** (zero cold-start or runtime overhead until configured) and **privacy-first** (prompts, completions, and tool arguments are excluded unless explicitly opted in).

## Quick Start

### OpenTelemetry Collector (OTLP/HTTP)

Point Calliope at any OTLP/HTTP collector (`:4318`) via standard environment variables or `--otel-endpoint`:

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT="http://localhost:4318"
export OTEL_SERVICE_NAME="calliope-cli"
calliope --headless "run the test suite and summarize failures"
```

Or per-invocation:

```bash
calliope --otel-endpoint http://localhost:4318 --headless "audit package.json"
```

### Prometheus Metrics

Three modes are supported:

1. **OTLP Metrics push** (automatic whenever `OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` is set) — best for short-lived CLI and CI runs flowing through an OTel Collector into Prometheus.
2. **Local `/metrics` HTTP scrape endpoint** — best for long-running interactive sessions, ACP editor servers, fleet workers, or Kubernetes pods:

   ```bash
   calliope --metrics-port 9464
   # curl http://127.0.0.1:9464/metrics
   # Set CALLIOPE_METRICS_HOST=0.0.0.0 inside containers for PodMonitor scraping.
   ```

3. **Prometheus Pushgateway** — push metrics on session exit:

   ```bash
   export CALLIOPE_PROMETHEUS_PUSHGATEWAY="http://pushgateway.monitoring:9091"
   calliope --headless "fix lint errors"
   ```

### Retroactive Export from Local Audit Logs

Any existing hash-chained JSONL audit trace in `~/.calliope-cli/runs/<sessionId>.jsonl` can be exported to an OTel Collector or Tempo backend after the fact:

```bash
calliope replay <sessionId|path.jsonl> --export-otlp http://localhost:4318
```

## Astrolift Native Integration

Astrolift ships an OpenTelemetry Collector (`otel-collector` listening on `:4318` HTTP / `:4317` gRPC) feeding **Grafana Tempo** (traces), **kube-prometheus-stack** (Prometheus metrics), and **Loki** (logs).

- **Collector endpoint**: Set `OTEL_EXPORTER_OTLP_ENDPOINT` to your cluster's OTel Collector HTTP endpoint (for example `http://otel-collector.astrolift-system.svc.cluster.local:4318`).
- **Tempo trace compatibility**: Calliope emits W3C 32-character lowercase hex `traceId` and 16-character lowercase hex `spanId` values compatible with Astrolift's `astroliftAppTracePage` and `astroliftTraceSpansResult` GraphQL queries.
- **Trusted collector attribution (`collector-resource-v1`)**: Set `ASTROLIFT_TRUST_COLLECTOR=1` when running inside an Astrolift workload so Calliope strips any caller-supplied `astrolift.*` resource attributes and lets the cluster collector authoritatively stamp `astrolift.organization.id`, `astrolift.app.id`, `astrolift.environment.id`, `astrolift.cluster.id`, and `k8s.namespace.name`.
- **Distributed trace chaining (`TRACEPARENT`)**: Calliope reads inbound `TRACEPARENT`/`TRACESTATE` to attach agent sessions as child spans of upstream Astrolift or CI traces, and exposes active context for propagation into child tools and subagents.

## Span Model (OTel GenAI Conventions)

- `invoke_agent calliope` (root span) — `gen_ai.operation.name`, `gen_ai.agent.name`, `gen_ai.system`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `calliope.session.id`, `calliope.mode`, `calliope.cost.usd`, `calliope.tool_calls`, `calliope.exit_reason`.
- `chat <model>` (child CLIENT span) — per assistant turn token usage and accounted spend.
- `execute_tool <name>` (child INTERNAL span) — `gen_ai.tool.name`, `gen_ai.tool.call.id`, `calliope.tool.duration_ms`, `calliope.tool.is_error`.
- Span events on root span for `calliope.policy` and `calliope.budget` decisions.

Prompt, response, and tool payload capture is **disabled by default**. Opt in explicitly with:

```bash
export OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true
```

## Prometheus Metrics Reference

| Metric | Type | Labels |
|---|---|---|
| `calliope_turns_total` | counter | `mode`, `status` |
| `calliope_llm_requests_total` | counter | `provider`, `model`, `status` |
| `calliope_tokens_total` | counter | `provider`, `model`, `direction` (`input`\|`output`) |
| `calliope_cost_usd_total` | counter | `provider`, `model` |
| `calliope_tool_calls_total` | counter | `tool`, `status` (`ok`\|`error`) |
| `calliope_tool_duration_seconds` | histogram | `tool` |
| `calliope_turn_duration_seconds` | histogram | `mode` |
| `calliope_policy_decisions_total` | counter | `tool`, `decision`, `source` |
| `calliope_budget_events_total` | counter | `scope`, `kind` |
| `calliope_active_sessions` | gauge | — |
| `calliope_active_agents` | gauge | — |

## Security & Trust Boundary

`telemetry` is in `SECURITY_LOCKED_SETTINGS` (`src/trust.ts`): untrusted project repositories cannot override your OTLP endpoint, headers, or Prometheus settings.
