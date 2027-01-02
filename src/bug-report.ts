/**
 * Bug & Crash Report Builder (`/bug` in REPL)
 *
 * Builds privacy-first, redacted GitHub issues with opt-in telemetry tiers
 * configurable globally (`bugReportTelemetry` in config) or per submission
 * (`--telemetry minimal|standard|full`). Never uploads anything without
 * explicit user action (`--submit` via `gh`, or opening the pre-filled URL).
 */

import { execFileSync } from 'node:child_process';
import * as os from 'node:os';

export type BugTelemetryLevel = 'minimal' | 'standard' | 'full';

export const DEFAULT_BUG_REPO = 'calliopeai/calliope-cli';
export const VALID_TELEMETRY_LEVELS: readonly BugTelemetryLevel[] = ['minimal', 'standard', 'full'];

export interface ParsedBugCommand {
  kind: 'usage' | 'config' | 'report' | 'error';
  level?: BugTelemetryLevel;
  title?: string;
  crash?: boolean;
  submit?: boolean;
  message?: string;
}

export interface BugReportContext {
  version: string;
  provider?: string;
  model?: string;
  mode?: string;
  telemetry: BugTelemetryLevel;
  crash?: boolean;
  title: string;
  stats?: {
    inputTokens: number;
    outputTokens: number;
    cost: number;
    messageCount: number;
  };
  recentErrors?: string[];
  recentTools?: string[];
}

export const BUG_REPL_USAGE = [
  'Usage:',
  '  /bug "<summary>" [--telemetry minimal|standard|full] [--crash] [--submit]',
  '  /bug config <minimal|standard|full>   Set global default opt-in telemetry level',
  '',
  'Telemetry tiers (all secrets & home paths are always redacted):',
  '  minimal  (default) CLI version, OS/arch, Node version, active provider/model',
  '  standard           + session stats (tokens/cost) and recent error messages',
  '  full               + redacted recent tool activity summary',
  '',
  'Without --submit, previews the issue and prints a pre-filled GitHub URL.',
  'With --submit, files directly via `gh issue create` (falls back to URL if `gh` is unavailable).',
].join('\n');

/**
 * Scrub API keys, tokens, authorization headers, and local user home paths.
 */
export function redactBugTelemetry(input: string): string {
  let out = input;
  const home = os.homedir();
  if (home && home.length > 1) {
    out = out.split(home).join('~');
  }
  out = out
    .replace(/\/(?:home|Users)\/[A-Za-z0-9._-]+/g, '~')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}/gi, '$1[REDACTED]')
    .replace(/((?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*["']?)[A-Za-z0-9._\-+/=]{8,}/gi, '$1[REDACTED]')
    .replace(/\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{16,}|gsk_[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED]');
  return out;
}

export function isBugTelemetryLevel(value: string): value is BugTelemetryLevel {
  return (VALID_TELEMETRY_LEVELS as readonly string[]).includes(value);
}

/**
 * Parse `/bug ...` arguments.
 */
export function parseBugCommand(rawArgs: string, defaultLevel: BugTelemetryLevel = 'minimal'): ParsedBugCommand {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { kind: 'usage' };

  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let started = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        tokens.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }
  if (quote) return { kind: 'error', message: `Unterminated ${quote} quote in /bug command.` };
  if (started) tokens.push(current);

  if (tokens[0]?.toLowerCase() === 'config') {
    const level = tokens[1]?.toLowerCase();
    if (!level || !isBugTelemetryLevel(level)) {
      return { kind: 'error', message: `Usage: /bug config <${VALID_TELEMETRY_LEVELS.join('|')}>` };
    }
    return { kind: 'config', level };
  }

  let level: BugTelemetryLevel = defaultLevel;
  let crash = false;
  let submit = false;
  const titleParts: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const eq = tok.indexOf('=');
    const flag = eq >= 0 ? tok.slice(0, eq) : tok;
    const inline = eq >= 0 ? tok.slice(eq + 1) : undefined;

    if (flag === '--telemetry' || flag === '-t') {
      const val = (inline ?? tokens[++i])?.toLowerCase();
      if (!val || !isBugTelemetryLevel(val)) {
        return { kind: 'error', message: `--telemetry must be one of: ${VALID_TELEMETRY_LEVELS.join(', ')}` };
      }
      level = val;
      continue;
    }
    if (flag === '--crash') {
      crash = true;
      continue;
    }
    if (flag === '--submit') {
      submit = true;
      continue;
    }
    titleParts.push(tok);
  }

  const title = titleParts.join(' ').trim() || (crash ? 'Crash report' : '');
  if (!title) return { kind: 'usage' };

  return { kind: 'report', title, level, crash, submit };
}

/**
 * Format a GitHub issue title + redacted markdown body.
 */
export function buildBugReportIssue(ctx: BugReportContext): {
  title: string;
  body: string;
  labels: string[];
  url: string;
} {
  const prefix = ctx.crash ? '[Crash]' : '[Bug]';
  const cleanTitle = redactBugTelemetry(ctx.title).slice(0, 120);
  const fullTitle = cleanTitle.toLowerCase().startsWith('[bug]') || cleanTitle.toLowerCase().startsWith('[crash]')
    ? cleanTitle
    : `${prefix} ${cleanTitle}`;

  const sections: string[] = [
    '## Summary',
    redactBugTelemetry(ctx.title),
    '',
    `## Environment (telemetry: \`${ctx.telemetry}\`)`,
    `- **Calliope CLI:** \`v${ctx.version}\``,
    `- **OS / Arch:** \`${process.platform} ${process.arch}\``,
    `- **Node.js:** \`${process.version}\``,
  ];

  if (ctx.provider) {
    sections.push(`- **Provider / Model:** \`${ctx.provider}${ctx.model ? `:${ctx.model}` : ''}\``);
  }
  if (ctx.mode) {
    sections.push(`- **Mode:** \`${ctx.mode}\``);
  }

  if (ctx.telemetry === 'standard' || ctx.telemetry === 'full') {
    if (ctx.stats) {
      sections.push(
        '',
        '## Session Stats',
        `- Messages: ${ctx.stats.messageCount}`,
        `- Tokens: ${ctx.stats.inputTokens.toLocaleString('en-US')} in / ${ctx.stats.outputTokens.toLocaleString('en-US')} out`,
        `- Estimated Cost: $${ctx.stats.cost.toFixed(4)}`,
      );
    }
    if (ctx.recentErrors && ctx.recentErrors.length > 0) {
      sections.push(
        '',
        '## Recent Errors (redacted)',
        '```text',
        ...ctx.recentErrors.slice(-5).map(e => redactBugTelemetry(e).slice(0, 400)),
        '```',
      );
    }
  }

  if (ctx.telemetry === 'full' && ctx.recentTools && ctx.recentTools.length > 0) {
    sections.push(
      '',
      '## Recent Tool Activity (redacted)',
      '```text',
      ...ctx.recentTools.slice(-10).map(t => redactBugTelemetry(t).slice(0, 240)),
      '```',
    );
  }

  sections.push('', '## Steps to Reproduce', '1. ');

  const body = sections.join('\n');
  const labels = ctx.crash ? ['bug', 'crash'] : ['bug'];
  const params = new URLSearchParams({
    title: fullTitle,
    body: body.slice(0, 6000),
    labels: labels.join(','),
  });
  const url = `https://github.com/${DEFAULT_BUG_REPO}/issues/new?${params.toString()}`;

  return { title: fullTitle, body, labels, url };
}

/**
 * Attempt to file directly via GitHub CLI (`gh issue create`).
 */
export function submitBugReportViaGh(
  issue: { title: string; body: string; labels: string[] },
  repo: string = DEFAULT_BUG_REPO,
): { ok: true; issueUrl: string } | { ok: false; error: string } {
  try {
    const args = ['issue', 'create', '--repo', repo, '--title', issue.title, '--body', issue.body];
    for (const label of issue.labels) {
      args.push('--label', label);
    }
    const output = execFileSync('gh', args, { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    return { ok: true, issueUrl: output };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg.slice(0, 240) };
  }
}
