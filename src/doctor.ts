/** Local provider diagnostics and project readiness report; network discovery requires an explicit --probe. */
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as config from './config.js';
import { googleAdcSelected } from './auth/google.js';
import { diagnoseProviderQuotas, formatQuotaReport } from './usage/quota.js';
import { getAvailableModels } from './model-detection.js';
import { HealthStore, providerTarget, summarizeHealth, healthOutcome, healthFailure, healthRemediation,
  type HealthProvider, type HealthSettings, type HealthSnapshot, type HealthTarget } from './health/index.js';

export interface ProjectReadinessReport {
  version: 1;
  type: 'project-readiness';
  generatedAt: string;
  cwd: string;
  ready: boolean;
  git: {
    isRepo: boolean;
    branch?: string;
    dirtyFiles?: number;
  };
  credentials: {
    configuredProviders: string[];
    googleAdc: boolean;
    envFilesFound: string[];
  };
  workspace: {
    manifests: string[];
    agentDocs: string[];
    hasCalliopeDir: boolean;
    hasProjectBrain: boolean;
  };
  sandbox: {
    platform: string;
    configuredMode: string;
    nativeAvailable: boolean;
    dockerAvailable: boolean;
  };
  nextSteps: string[];
}

export interface ProviderDiagnostic extends HealthSnapshot {
  endpoint: string;
  protocol: string;
  credentials: HealthTarget['credentials'];
  remediation: string[];
}
export interface DoctorReport {
  version: 1;
  type: 'provider-health';
  generatedAt: string;
  localOnly: boolean;
  settings?: HealthSettings;
  providers: ProviderDiagnostic[];
  action?: 'reset' | 'export' | 'import';
  imported?: number;
  error?: 'invalid-arguments' | 'diagnostics-unavailable' | 'cancelled' | 'probe-failed';
}
export interface DoctorOptions {
  store?: HealthStore;
  signal?: AbortSignal;
  onProgress?: (provider: HealthProvider) => void;
}
const USAGE = 'calliope doctor [providers|provider <name>|project|readiness] [--json] [--probe] [--timeout-ms <100..60000>] | doctor provider <name> --reset | doctor --export <file> | doctor --import <file>';

export function diagnoseProjectReadiness(cwd: string = process.cwd()): ProjectReadinessReport {
  const absCwd = path.resolve(cwd);
  const exists = (p: string) => {
    try { return fs.existsSync(p); } catch { return false; }
  };

  // 1) Git status (local only, bounded timeout)
  let isRepo = false;
  let branch: string | undefined;
  let dirtyFiles: number | undefined;
  try {
    const inside = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: absCwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
    }).trim();
    isRepo = inside === 'true';
    if (isRepo) {
      branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: absCwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
      }).trim() || undefined;
      const porcelain = execFileSync('git', ['status', '--porcelain'], {
        cwd: absCwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
      });
      dirtyFiles = porcelain ? porcelain.trim().split('\n').filter(Boolean).length : 0;
    }
  } catch {
    isRepo = false;
  }

  // 2) Credentials & env files (existence only; never read secret values)
  const configuredProviders = config.getConfiguredProviders();
  const googleAdc = googleAdcSelected();
  const envCandidates = [
    path.join(absCwd, '.env'),
    path.join(absCwd, 'cli.env'),
    path.join(os.homedir(), '.config', 'calliope', 'cli.env'),
  ];
  const envFilesFound = envCandidates.filter(exists);

  // 3) Workspace manifests, agent instructions, and Project Brain
  const manifests = ['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'Makefile']
    .filter(f => exists(path.join(absCwd, f)));
  const agentDocs = ['AGENTS.md', 'CLAUDE.md', 'bootstrap.md']
    .filter(f => exists(path.join(absCwd, f)));
  const hasCalliopeDir = exists(path.join(absCwd, '.calliope'));
  const hasProjectBrain = exists(path.join(absCwd, '.calliope', 'brain.db'))
    || exists(path.join(absCwd, '.calliope', 'brain.sqlite'));

  // 4) Sandbox availability
  const platform = process.platform;
  const nativeAvailable = platform === 'darwin' && exists('/usr/bin/sandbox-exec');
  let dockerAvailable = false;
  try {
    execFileSync('docker', ['--version'], { stdio: 'ignore', timeout: 1000 });
    dockerAvailable = true;
  } catch {
    dockerAvailable = false;
  }
  const configuredMode = String(config.get('sandboxMode') ?? 'auto');

  const ready = configuredProviders.length > 0 || googleAdc;
  const nextSteps: string[] = [];
  if (!ready) {
    nextSteps.push("Configure a provider: run 'calliope --setup', 'calliope auth google adc', or set an API key in .env / cli.env.");
  }
  if (!isRepo) {
    nextSteps.push("Initialize git ('git init') to enable automatic pre-edit checkpoints and /rewind.");
  }
  if (!hasProjectBrain) {
    nextSteps.push("Optional: run 'calliope brain init' to index project knowledge locally.");
  }
  nextSteps.push("Run 'calliope doctor --probe' to verify live provider connectivity and model discovery.");

  return {
    version: 1,
    type: 'project-readiness',
    generatedAt: new Date().toISOString(),
    cwd: absCwd,
    ready,
    git: { isRepo, ...(branch ? { branch } : {}), ...(dirtyFiles !== undefined ? { dirtyFiles } : {}) },
    credentials: { configuredProviders, googleAdc, envFilesFound },
    workspace: { manifests, agentDocs, hasCalliopeDir, hasProjectBrain },
    sandbox: { platform, configuredMode, nativeAvailable, dockerAvailable },
    nextSteps,
  };
}

export function formatProjectReadiness(report: ProjectReadinessReport): string {
  const lines = [
    `Project readiness: ${report.ready ? 'READY' : 'NEEDS SETUP'} (${report.cwd})`,
    `  Git: ${report.git.isRepo ? `repo (branch: ${report.git.branch ?? 'detached'}, dirty: ${report.git.dirtyFiles ?? 0})` : 'not a git repository'}`,
    `  Providers: ${report.credentials.configuredProviders.length ? report.credentials.configuredProviders.join(', ') : 'none configured'}${report.credentials.googleAdc ? ' (Google ADC active)' : ''}`,
    `  Env files: ${report.credentials.envFilesFound.length ? report.credentials.envFilesFound.join(', ') : 'none found'}`,
    `  Manifests: ${report.workspace.manifests.length ? report.workspace.manifests.join(', ') : 'none detected'}`,
    `  Agent docs: ${report.workspace.agentDocs.length ? report.workspace.agentDocs.join(', ') : 'none'}`,
    `  Project Brain: ${report.workspace.hasProjectBrain ? 'present' : 'not initialized'}`,
    `  Sandbox: mode=${report.sandbox.configuredMode}, native=${report.sandbox.nativeAvailable ? 'available' : 'unavailable'}, docker=${report.sandbox.dockerAvailable ? 'available' : 'unavailable'}`,
  ];
  if (report.nextSteps.length) {
    lines.push('  Next steps:');
    for (const step of report.nextSteps) lines.push(`    - ${step}`);
  }
  return lines.join('\n');
}

export async function diagnoseProviders(args: string[], options: DoctorOptions = {}): Promise<{ report: DoctorReport; exitCode: number }> {
  let network = false;
  const errorReport = (error: DoctorReport['error'], exitCode: number) => ({ exitCode, report: {
    version: 1 as const, type: 'provider-health' as const, generatedAt: new Date().toISOString(), localOnly: !network, providers: [], error,
  } });
  let parsed: ReturnType<typeof parseArgs>;
  try { parsed = parseArgs({ args, allowPositionals: true, options: {
    json: { type: 'boolean' }, probe: { type: 'boolean' }, reset: { type: 'boolean' },
    export: { type: 'string' }, import: { type: 'string' }, 'timeout-ms': { type: 'string' },
  } }); } catch { return errorReport('invalid-arguments', 2); }
  const { values, positionals } = parsed;
  let names = config.getProviderNames();
  if (positionals.length) {
    if (positionals[0] === 'provider' && positionals.length === 2 && names.includes(positionals[1] as HealthProvider)) names = [positionals[1] as HealthProvider];
    else if (!(positionals[0] === 'providers' && positionals.length === 1)) return errorReport('invalid-arguments', 2);
  }
  const mutations = [values.reset, values.export, values.import].filter(Boolean).length;
  if (mutations > 1 || (mutations && values.probe) || (values.reset && names.length !== 1) ||
      (values['timeout-ms'] !== undefined && !values.probe) || ((values.export || values.import) && positionals.length)) return errorReport('invalid-arguments', 2);
  const rawTimeout = values['timeout-ms'];
  if (rawTimeout !== undefined && (typeof rawTimeout !== 'string' || !/^\d+$/.test(rawTimeout) || Number(rawTimeout) < 100 || Number(rawTimeout) > 60000)) return errorReport('invalid-arguments', 2);
  try {
    if (options.signal?.aborted) return errorReport('cancelled', 130);
    const store = options.store ?? new HealthStore();
    const targets = names.map(providerTarget);
    const report: DoctorReport = { version: 1, type: 'provider-health', generatedAt: new Date().toISOString(), localOnly: true, settings: store.settings, providers: [] };
    // Read/validate before any reset or import; never hide a corrupt history.
    store.read();
    if (values.reset) {
      store.append({ provider: targets[0]!.provider, target: targets[0]!.key, type: 'reset' }); report.action = 'reset';
    }
    if (typeof values.import === 'string') {
      if (fs.statSync(values.import).size > 10 * 1024 * 1024) throw new Error('Import too large');
      report.imported = store.import(JSON.parse(fs.readFileSync(values.import, 'utf8'))); report.action = 'import';
    }
    if (typeof values.export === 'string') {
      fs.writeFileSync(values.export, JSON.stringify(store.export(), null, 2) + '\n', { flag: 'wx', mode: 0o600 }); report.action = 'export';
    }
    let exitCode = 0;
    if (values.probe) {
      network = true; report.localOnly = false;
      // A whole invocation is bounded as well as each provider; cancelled probes
      // do not launch more traffic, and inference is never used by doctor.
      const overall = AbortSignal.timeout(60000);
      for (const target of targets) {
        if (options.signal?.aborted || overall.aborted) { exitCode = options.signal?.aborted ? 130 : 1; break; }
        if (target.credentials === 'missing') { exitCode = 1; continue; }
        options.onProgress?.(target.provider);
        const deadline = AbortSignal.timeout(rawTimeout ? Number(rawTimeout) : store.settings.probeTimeoutMs);
        const signal = AbortSignal.any([deadline, overall, ...(options.signal ? [options.signal] : [])]);
        const started = Date.now();
        try {
          const models = await getAvailableModels(target.provider, { signal, throwOnError: true, quiet: true });
          store.append({ provider: target.provider, target: target.key, type: 'discovery', outcome: 'success', durationMs: Date.now() - started, modelCount: models.length });
        } catch (error) {
          const outcome = healthOutcome(error, signal);
          store.append({ provider: target.provider, target: target.key, type: 'discovery', outcome, durationMs: Math.min(86400000, Date.now() - started),
            ...(outcome === 'cancelled' ? {} : { ...healthFailure(error), ...(outcome === 'timeout' ? { failure: 'timeout' as const } : {}) }) });
          exitCode = options.signal?.aborted ? 130 : 1;
        }
      }
    }
    const events = store.read();
    report.providers = targets.map(target => {
      const health = summarizeHealth(events, target, store.settings);
      return { ...health, endpoint: target.endpoint, protocol: target.protocol, credentials: target.credentials, remediation: healthRemediation(target, health) };
    });
    report.generatedAt = new Date().toISOString();
    if (exitCode) report.error = exitCode === 130 ? 'cancelled' : 'probe-failed';
    return { report, exitCode };
  } catch { return errorReport('diagnostics-unavailable', 1); }
}

export function formatDoctor(report: DoctorReport): string {
  if (report.error && !report.providers.length) return report.error === 'invalid-arguments' ? USAGE
    : report.error === 'cancelled' ? 'Provider diagnostics cancelled.' : 'Provider diagnostics unavailable. Check health history integrity, local file permissions and configuration; no history was reset.';
  const rate = (value: number | null) => value === null ? 'unknown' : `${(value * 100).toFixed(1)}%`;
  const lines = ['Provider health (local observations; unknown means unverified)'];
  for (const p of report.providers) {
    lines.push(`\n${p.provider}: ${p.credentials}${p.quarantine.active ? `; QUARANTINED (${p.quarantine.reason}) until ${p.quarantine.expiresAt}` : ''}`,
      `  ${p.endpoint} | ${p.protocol}`,
      `  Discovery: ${p.discovery.status}${p.discovery.at ? ` at ${p.discovery.at} (${p.discovery.modelCount ?? 'unknown'} models)` : ''}`,
      `  Last successful conformance probe: ${p.lastSuccessfulConformanceAt ?? 'unknown'}`,
      `  Latency: ${p.latencyMs === null ? 'unknown' : `${p.latencyMs}ms`}; timeouts ${rate(p.timeoutRate)}; retries ${rate(p.retryRate)}; errors ${rate(p.errorRate)} (${p.sampleCount} attempts)`,
      `  Tools: ${p.capabilities.tools}; streaming: ${p.capabilities.streaming}; cancellation: ${p.capabilities.cancellation}; usage: ${p.capabilities.usage}`,
      `  Last failure: ${p.lastFailure ? `${p.lastFailure.kind} at ${p.lastFailure.at}` : 'none recorded'}; imported diagnostic events: ${p.importedEvents}`,
      ...p.remediation.map(step => `  ${step}`));
  }
  if (report.error) lines.push(`\nProbe status: ${report.error}.`);
  return lines.join('\n');
}
export async function runDoctor(args: string[], options: DoctorOptions = {}): Promise<number> {
  if (args[0] === 'project' || args[0] === 'readiness') {
    const json = args.includes('--json');
    const report = diagnoseProjectReadiness(process.cwd());
    process.stdout.write((json ? JSON.stringify(report) : formatProjectReadiness(report)) + '\n');
    return report.ready ? 0 : 1;
  }
  if (args[0] === 'usage' || args[0] === 'quota') {
    const json = args.includes('--json');
    const probe = args.includes('--probe');
    const report = await diagnoseProviderQuotas({ probe, signal: options.signal, healthStore: options.store });
    process.stdout.write((json ? JSON.stringify(report) : formatQuotaReport(report)) + '\n');
    const anyDepleted = report.providers.some(p => p.status === 'depleted');
    return anyDepleted ? 1 : 0;
  }
  const result = await diagnoseProviders(args, options);
  process.stdout.write((args.includes('--json') ? JSON.stringify(result.report) : formatDoctor(result.report)) + '\n');
  return result.exitCode;
}
