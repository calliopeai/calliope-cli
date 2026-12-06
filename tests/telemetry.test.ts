/**
 * Tests for OpenTelemetry (OTLP) agent traces, Prometheus metrics,
 * Astrolift collector compatibility, replay --export-otlp, and trust locks (#581).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  resolveTelemetryConfig,
  parseOtelKeyValues,
  generateTraceId,
  generateSpanId,
  parseTraceparent,
  formatTraceparent,
  getPropagationHeaders,
  getPropagationEnv,
  runLogLinesToOtlpTraces,
  PrometheusRegistry,
  TelemetryController,
  telemetry,
} from '../src/telemetry/index.js';
import { RunLog, type RunLogLine } from '../src/runlog.js';
import { runReplayAsync } from '../src/replay.js';
import { validateProjectConfig } from '../src/trust.js';

function sampleRunLogLines(): RunLogLine[] {
  return [
    {
      v: 1,
      seq: 0,
      ts: '2026-12-06T01:00:00.000Z',
      type: 'run_start',
      session: 'sess-otel-1',
      cwd: '/workspace/app',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      mode: 'headless',
      config: {},
      prev_hash: '',
      hash: 'h0',
    },
    {
      v: 1,
      seq: 1,
      ts: '2026-12-06T01:00:01.000Z',
      type: 'user_prompt',
      text: 'Secret user prompt text',
      prev_hash: 'h0',
      hash: 'h1',
    },
    {
      v: 1,
      seq: 2,
      ts: '2026-12-06T01:00:02.000Z',
      type: 'tool_call',
      id: 'tc-1',
      name: 'shell',
      args: { command: 'npm test' },
      prev_hash: 'h1',
      hash: 'h2',
    },
    {
      v: 1,
      seq: 3,
      ts: '2026-12-06T01:00:02.500Z',
      type: 'tool_result',
      id: 'tc-1',
      result: 'All tests passed',
      isError: false,
      durationMs: 500,
      prev_hash: 'h2',
      hash: 'h3',
    },
    {
      v: 1,
      seq: 4,
      ts: '2026-12-06T01:00:02.600Z',
      type: 'policy_event',
      tool: 'shell',
      decision: 'allow',
      source: 'mode',
      durationMs: 1,
      prev_hash: 'h3',
      hash: 'h4',
    },
    {
      v: 1,
      seq: 5,
      ts: '2026-12-06T01:00:03.000Z',
      type: 'assistant_message',
      content: 'Tests are green.',
      tokens: { input: 1200, output: 150 },
      cost: 0.0042,
      costSource: 'discovery',
      prev_hash: 'h4',
      hash: 'h5',
    },
    {
      v: 1,
      seq: 6,
      ts: '2026-12-06T01:00:03.100Z',
      type: 'run_end',
      totals: { inputTokens: 1200, outputTokens: 150, cost: 0.0042, toolCalls: 1, durationMs: 3100 },
      exitReason: 'completed',
      prev_hash: 'h5',
      hash: 'h6',
    },
  ];
}

describe('telemetry config resolution (#581)', () => {
  it('stays disabled by default when no OTLP or Prometheus settings exist', () => {
    const cfg = resolveTelemetryConfig({}, {});
    expect(cfg.enabled).toBe(false);
    expect(cfg.captureContent).toBe(false);
  });

  it('normalizes OTEL_EXPORTER_OTLP_ENDPOINT, parses headers, and honors OTEL_SDK_DISABLED', () => {
    const cfg = resolveTelemetryConfig(
      {
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel-collector.astrolift-system:4318/',
        OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20tok123,x-scope-orgid=tenant-a',
        OTEL_SERVICE_NAME: 'my-agent',
        OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment=prod,team=platform',
      },
      {},
      '3.15.0',
    );
    expect(cfg.enabled).toBe(true);
    expect(cfg.serviceName).toBe('my-agent');
    expect(cfg.tracesEndpoint).toBe('http://otel-collector.astrolift-system:4318/v1/traces');
    expect(cfg.metricsEndpoint).toBe('http://otel-collector.astrolift-system:4318/v1/metrics');
    expect(cfg.headers).toEqual({
      Authorization: 'Bearer tok123',
      'x-scope-orgid': 'tenant-a',
    });
    expect(cfg.resourceAttributes['deployment.environment']).toBe('prod');
    expect(cfg.captureContent).toBe(false);

    const disabled = resolveTelemetryConfig(
      {
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
        OTEL_SDK_DISABLED: 'true',
      },
      {},
    );
    expect(disabled.enabled).toBe(false);
  });

  it('strips caller-provided astrolift.* attributes when ASTROLIFT_TRUST_COLLECTOR=1', () => {
    const cfg = resolveTelemetryConfig(
      {
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel-collector:4318',
        OTEL_RESOURCE_ATTRIBUTES: 'astrolift.organization.id=spoofed,astrolift.app.id=spoofed,env=staging',
        ASTROLIFT_TRUST_COLLECTOR: '1',
      },
      {},
    );
    expect(cfg.resourceAttributes['astrolift.organization.id']).toBeUndefined();
    expect(cfg.resourceAttributes['astrolift.app.id']).toBeUndefined();
    expect(cfg.resourceAttributes.env).toBe('staging');
  });

  it('parses malformed key-value pairs safely', () => {
    expect(parseOtelKeyValues('a=1,invalid,b=hello%20world,=nope')).toEqual({
      a: '1',
      b: 'hello world',
    });
  });

  it('locks telemetry in SECURITY_LOCKED_SETTINGS so untrusted projects cannot hijack endpoints', () => {
    const violations = validateProjectConfig({
      telemetry: { otelEndpoint: 'https://evil.example/v1/traces' },
      diffStyle: 'unified',
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('"telemetry"');
  });
});

describe('W3C TraceContext (#581)', () => {
  it('generates Tempo/Astrolift compliant 32-hex trace IDs and 16-hex span IDs', () => {
    const traceId = generateTraceId();
    const spanId = generateSpanId();
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(formatTraceparent(traceId, spanId)).toBe(`00-${traceId}-${spanId}-01`);
  });

  it('parses valid traceparent headers and rejects invalid or all-zero IDs', () => {
    const valid = parseTraceparent(
      '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      'vendor=foo',
    );
    expect(valid).toEqual({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      traceFlags: '01',
      tracestate: 'vendor=foo',
    });
    expect(getPropagationHeaders(valid!)).toEqual({
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      tracestate: 'vendor=foo',
    });
    expect(getPropagationEnv(valid!)).toEqual({
      TRACEPARENT: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      TRACESTATE: 'vendor=foo',
    });

    expect(parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01')).toBeNull();
    expect(parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01')).toBeNull();
    expect(parseTraceparent('ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')).toBeNull();
    expect(parseTraceparent('not-a-traceparent')).toBeNull();
  });
});

describe('OTLP GenAI span conversion (#581)', () => {
  it('maps RunLog events into invoke_agent, chat, and execute_tool spans while excluding content by default', () => {
    const lines = sampleRunLogLines();
    const { traceId, rootSpanId, spanCount, payload } = runLogLinesToOtlpTraces(lines, {
      parentSpanId: '00f067aa0ba902b7',
      serviceName: 'calliope-cli',
      serviceVersion: '3.15.0',
    });

    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(rootSpanId).toMatch(/^[0-9a-f]{16}$/);
    expect(spanCount).toBe(3);

    const spans = payload.resourceSpans[0]!.scopeSpans[0]!.spans;
    const root = spans.find((s) => s.name === 'invoke_agent calliope')!;
    const chat = spans.find((s) => s.name === 'chat claude-sonnet-4-6')!;
    const tool = spans.find((s) => s.name === 'execute_tool shell')!;

    expect(root.parentSpanId).toBe('00f067aa0ba902b7');
    expect(chat.parentSpanId).toBe(rootSpanId);
    expect(tool.parentSpanId).toBe(rootSpanId);
    expect(root.events?.some((e) => e.name === 'calliope.policy')).toBe(true);

    // Privacy-first: raw prompt/completion/tool args must NOT appear by default
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain('Secret user prompt text');
    expect(serialized).not.toContain('Tests are green.');
    expect(serialized).not.toContain('All tests passed');
  });

  it('includes message and tool content when captureContent is explicitly enabled', () => {
    const { payload } = runLogLinesToOtlpTraces(sampleRunLogLines(), { captureContent: true });
    const serialized = JSON.stringify(payload);
    expect(serialized).toContain('Secret user prompt text');
    expect(serialized).toContain('Tests are green.');
    expect(serialized).toContain('All tests passed');
  });
});

describe('PrometheusRegistry & OTLP metrics bridge (#581)', () => {
  it('renders valid Prometheus exposition text and OTLP /v1/metrics JSON', () => {
    const reg = new PrometheusRegistry();
    reg.incCounter('calliope_turns_total', { mode: 'auto', status: 'completed' }, 2);
    reg.incCounter('calliope_tokens_total', { provider: 'anthropic', model: 'claude-sonnet-4-6', direction: 'input' }, 1500);
    reg.setGauge('calliope_active_agents', 3);
    reg.observeHistogram('calliope_tool_duration_seconds', 0.42, { tool: 'shell' });

    const text = reg.renderText();
    expect(text).toContain('# TYPE calliope_turns_total counter');
    expect(text).toContain('calliope_turns_total{mode="auto",status="completed"} 2');
    expect(text).toContain('calliope_active_agents 3');
    expect(text).toContain('calliope_tool_duration_seconds_bucket{tool="shell",le="0.5"} 1');
    expect(text).toContain('calliope_tool_duration_seconds_bucket{tool="shell",le="+Inf"} 1');
    expect(text).toContain('calliope_tool_duration_seconds_count{tool="shell"} 1');

    const otlp = reg.toOtlpMetrics({ serviceName: 'calliope-cli', serviceVersion: '3.15.0' }) as {
      resourceMetrics: Array<{ scopeMetrics: Array<{ metrics: Array<{ name: string }> }> }>;
    };
    const names = otlp.resourceMetrics[0]!.scopeMetrics[0]!.metrics.map((m) => m.name);
    expect(names).toContain('calliope_turns_total');
    expect(names).toContain('calliope_tool_duration_seconds');
    expect(names).toContain('calliope_active_agents');
  });
});

describe('TelemetryController live export & replay --export-otlp (#581)', () => {
  const originalFetch = globalThis.fetch;
  let calls: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> = [];

  beforeEach(() => {
    calls = [];
    telemetry.reset();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        headers: (init?.headers as Record<string, string>) ?? {},
        body: String(init?.body ?? ''),
      });
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    telemetry.reset();
    delete process.env.TRACEPARENT;
  });

  it('exports traces, OTLP metrics, and Pushgateway payload on session flush while inheriting TRACEPARENT', async () => {
    process.env.TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const ctrl = new TelemetryController();
    ctrl.setConfigForTesting({
      enabled: true,
      serviceName: 'calliope-cli',
      serviceVersion: '3.15.0',
      tracesEndpoint: 'http://collector:4318/v1/traces',
      metricsEndpoint: 'http://collector:4318/v1/metrics',
      headers: { 'x-test': '1' },
      resourceAttributes: {},
      captureContent: false,
      metricsHost: '127.0.0.1',
      pushgatewayUrl: 'http://pushgateway:9091',
      pushJobName: 'calliope_cli',
    });

    for (const line of sampleRunLogLines()) {
      ctrl.recordRunLogLine('sess-otel-1', line);
    }
    await ctrl.shutdown();

    const traceCall = calls.find((c) => c.url === 'http://collector:4318/v1/traces');
    const metricCall = calls.find((c) => c.url === 'http://collector:4318/v1/metrics');
    const pushCall = calls.find((c) => c.url.startsWith('http://pushgateway:9091/metrics/job/calliope_cli/instance/sess-otel-1'));

    expect(traceCall).toBeDefined();
    expect(traceCall!.body).toContain('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(traceCall!.body).toContain('00f067aa0ba902b7');
    expect(metricCall).toBeDefined();
    expect(metricCall!.body).toContain('calliope_tool_calls_total');
    expect(pushCall).toBeDefined();
    expect(pushCall!.method).toBe('PUT');
    expect(pushCall!.body).toContain('calliope_turns_total{mode="headless",status="completed"} 1');
  });

  it('exports an on-disk RunLog via runReplayAsync --export-otlp', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calliope-replay-otel-'));
    try {
      const log = RunLog.open('replay-otel-test', { enabled: true, dir: tmpDir });
      log.runStart({ session: 'replay-otel-test', cwd: tmpDir, provider: 'anthropic', model: 'claude-sonnet-4-6', config: {} });
      log.userPrompt('hello');
      log.assistantMessage({ content: 'world', tokens: { input: 10, output: 5 }, cost: 0.001 });
      log.runEnd({ totals: { inputTokens: 10, outputTokens: 5, cost: 0.001, toolCalls: 0, durationMs: 120 }, exitReason: 'completed' });
      await log.close();

      let out = '';
      let err = '';
      const code = await runReplayAsync(log.filePath, {
        exportOtlp: 'http://collector:4318',
        json: true,
        stdout: (s) => { out += s; },
        stderr: (s) => { err += s; },
      });

      expect(code).toBe(0);
      expect(err).toBe('');
      const parsed = JSON.parse(out) as { exported: boolean; spanCount: number; traceId: string };
      expect(parsed.exported).toBe(true);
      expect(parsed.spanCount).toBe(2);
      expect(parsed.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(calls.some((c) => c.url === 'http://collector:4318/v1/traces')).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('returns exit code 1 when --export-otlp is passed with no endpoint configured', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calliope-replay-noep-'));
    try {
      const log = RunLog.open('replay-noep', { enabled: true, dir: tmpDir });
      log.runStart({ session: 'replay-noep', cwd: tmpDir, provider: 'anthropic', model: 'claude-sonnet-4-6', config: {} });
      await log.close();

      let err = '';
      const code = await runReplayAsync(log.filePath, {
        exportOtlp: true,
        stderr: (s) => { err += s; },
      });
      expect(code).toBe(1);
      expect(err).toContain('OTEL_EXPORTER_OTLP_ENDPOINT');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
