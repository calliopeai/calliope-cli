import { describe, it, expect } from 'vitest';
import {
  parseBugCommand,
  redactBugTelemetry,
  buildBugReportIssue,
} from '../src/bug-report.js';

describe('/bug command & telemetry redaction', () => {
  it('parses report summary, default telemetry, and per-submission overrides', () => {
    const basic = parseBugCommand('"Crash on resize"', 'standard');
    expect(basic).toEqual({
      kind: 'report',
      title: 'Crash on resize',
      level: 'standard',
      crash: false,
      submit: false,
    });

    const override = parseBugCommand('Table wrapping bug --telemetry full --crash --submit', 'minimal');
    expect(override).toEqual({
      kind: 'report',
      title: 'Table wrapping bug',
      level: 'full',
      crash: true,
      submit: true,
    });
  });

  it('parses /bug config <level> and rejects invalid levels', () => {
    expect(parseBugCommand('config full')).toEqual({ kind: 'config', level: 'full' });
    expect(parseBugCommand('config invalid').kind).toBe('error');
    expect(parseBugCommand('bug --telemetry nope').kind).toBe('error');
  });

  it('allows --crash without explicit title', () => {
    const parsed = parseBugCommand('--crash --submit', 'minimal');
    expect(parsed).toEqual({
      kind: 'report',
      title: 'Crash report',
      level: 'minimal',
      crash: true,
      submit: true,
    });
  });

  it('redacts API keys, bearer tokens, and home paths', () => {
    const raw = 'Error in /home/alice/project: Bearer tok_1234567890abcdef sk-ant-api03-secretvalue123456 AIzaSyD1234567890123456789012345';
    const scrubbed = redactBugTelemetry(raw);
    expect(scrubbed).not.toContain('/home/alice');
    expect(scrubbed).not.toContain('tok_1234567890abcdef');
    expect(scrubbed).not.toContain('sk-ant-api03-secretvalue123456');
    expect(scrubbed).not.toContain('AIzaSyD1234567890123456789012345');
    expect(scrubbed).toContain('~/project');
    expect(scrubbed).toContain('[REDACTED]');
  });

  it('respects telemetry tiers when building GitHub issues', () => {
    const base = {
      version: '3.20.0',
      provider: 'openai',
      model: 'gpt-5.4',
      mode: 'work',
      title: 'Streaming stalled',
      stats: { inputTokens: 12000, outputTokens: 500, cost: 0.04, messageCount: 6 },
      recentErrors: ['Error at /Users/bob/app.ts with key sk-1234567890abcdef12345'],
      recentTools: ['shell: npm test'],
    };

    const minimal = buildBugReportIssue({ ...base, telemetry: 'minimal' });
    expect(minimal.title).toBe('[Bug] Streaming stalled');
    expect(minimal.body).toContain('v3.20.0');
    expect(minimal.body).not.toContain('Session Stats');
    expect(minimal.body).not.toContain('Recent Errors');
    expect(minimal.body).not.toContain('Recent Tool Activity');

    const standard = buildBugReportIssue({ ...base, telemetry: 'standard' });
    expect(standard.body).toContain('Session Stats');
    expect(standard.body).toContain('Recent Errors');
    expect(standard.body).not.toContain('/Users/bob');
    expect(standard.body).not.toContain('sk-1234567890abcdef12345');
    expect(standard.body).not.toContain('Recent Tool Activity');

    const full = buildBugReportIssue({ ...base, telemetry: 'full', crash: true });
    expect(full.title).toBe('[Crash] Streaming stalled');
    expect(full.labels).toEqual(['bug', 'crash']);
    expect(full.body).toContain('Recent Tool Activity');
    expect(full.body).toContain('shell: npm test');
    expect(full.url).toContain('https://github.com/calliopeai/calliope-cli/issues/new?');
  });
});
