#!/usr/bin/env node
/**
 * Calliope CLI - Main Entry Point
 *
 * Multi-model AI agent CLI with autonomous agent loops.
 * Run `calliope` to start an interactive session.
 */

import * as config from './config.js';
import { getVersion, checkForUpdates, getLatestVersion, performUpgrade } from './version-check.js';
import { colors } from './styles.js';
import { getPaletteColor } from './hud/api.js';
import { loadStartupEnvironment } from './env-files.js';

// Private standalone credential worker: inherit the caller's environment before
// any project/global env loading. It is only callable through an IPC channel.
if(process.argv[2]==='--internal-aws-credentials') {
  if(!process.send)process.exit(2);
  await (await import('./providers/bedrock-credential-worker.js')).runBedrockCredentialWorker();
  process.exit(0);
}

loadStartupEnvironment();

// Suppress OpenAI/third-party SDK verbose debug output triggered by DEBUG=true
// (JupyterHub sets DEBUG=true in the container environment which causes OpenAI SDK
// to dump full HTTP request/response bodies to stdout)
if (process.env.DEBUG === 'true' && !process.env.CALLIOPE_DEBUG) {
  delete process.env.DEBUG;
}

// Handle CLI flags
const rawArgs = process.argv.slice(2);
const delimiter = rawArgs.indexOf('--');
const args = delimiter < 0 ? rawArgs : rawArgs.slice(0, delimiter);

export type StartupPermissionMode = 'auto' | 'auto-safe' | 'confirm';

/**
 * Parse a permission mode string from `CALLIOPE_PERMISSION_MODE` or config.
 * Throws on invalid values so misconfigured environments fail closed.
 */
export function parsePermissionModeValue(raw: string): StartupPermissionMode {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'auto' || normalized === 'allow-critical' || normalized === 'god-mode') return 'auto';
  if (normalized === 'auto-safe' || normalized === 'confirm-critical') return 'auto-safe';
  if (normalized === 'confirm' || normalized === 'no-auto') return 'confirm';
  throw new Error(
    `Invalid CALLIOPE_PERMISSION_MODE "${raw}". Expected one of: auto, auto-safe (or confirm-critical), confirm (or no-auto).`
  );
}

/**
 * Resolve the interactive/headless permission mode.
 * Precedence: explicit CLI flags (last flag wins) > `CALLIOPE_PERMISSION_MODE` > config `permissionMode` > `'auto'`.
 * Invalid `CALLIOPE_PERMISSION_MODE` fails closed by throwing an error.
 */
export function resolvePermissionMode(
  argv: readonly string[],
  options?: { env?: NodeJS.ProcessEnv; configDefault?: StartupPermissionMode },
): StartupPermissionMode {
  let flagMode: StartupPermissionMode | undefined;
  for (const arg of argv) {
    if (arg === '--confirm' || arg === '--no-auto') flagMode = 'confirm';
    else if (arg === '--auto-safe' || arg === '--confirm-critical') flagMode = 'auto-safe';
    else if (arg === '--god-mode' || arg === '-g' || arg === '--auto' || arg === '--allow-critical') flagMode = 'auto';
  }
  const envRaw = options?.env?.CALLIOPE_PERMISSION_MODE;
  const envMode = envRaw !== undefined && envRaw.trim() !== ''
    ? parsePermissionModeValue(envRaw)
    : undefined;
  if (flagMode !== undefined) return flagMode;
  if (envMode !== undefined) return envMode;
  if (options?.configDefault) return options.configDefault;
  return 'auto';
}

/**
 * Resolve whether interactive confirmation prompts are skipped.
 * Auto mode is the default; `--confirm` / `--no-auto` opt into confirmation prompts.
 */
export function resolveSkipPermissions(
  argv: readonly string[],
  options?: { env?: NodeJS.ProcessEnv; configDefault?: StartupPermissionMode },
): boolean {
  return resolvePermissionMode(argv, options) !== 'confirm';
}

function safeStartupPermissionMode(): StartupPermissionMode {
  try {
    return resolvePermissionMode(args, { env: process.env, configDefault: config.get('permissionMode') });
  } catch {
    return 'confirm'; // Fail closed for module-level snapshot if CALLIOPE_PERMISSION_MODE is invalid; main() exits 2.
  }
}

// Auto mode is enabled by default (skip permission prompts unless --confirm / --no-auto / env / config)
const startupPermissionMode = safeStartupPermissionMode();
const skipPermissions = startupPermissionMode !== 'confirm';
const confirmCritical = startupPermissionMode === 'auto-safe';

// Check for multi-agent orchestration mode

const LEDGER_FLAGS = ['--ledger-url', '--ledger-token-file', '--ledger-agent'];
// Check for headless mode (no-TTY agent orchestration)
const useHeadless = args.includes('--headless') || !process.stdout.isTTY;

// --debug enables verbose file logging to /tmp/calliope-debug.log
// (console output would corrupt Ink rendering, so we log to file).
if (args.includes('--debug')) {
  process.env.CALLIOPE_DEBUG = '1';
}

// Optional observability flags (#581): --otel-endpoint <url>, --metrics-port <port>
{
  const otelIdx = args.indexOf('--otel-endpoint');
  if (otelIdx !== -1 && args[otelIdx + 1] && !args[otelIdx + 1]!.startsWith('-')) {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = args[otelIdx + 1]!;
  }
  const metricsIdx = args.indexOf('--metrics-port');
  if (metricsIdx !== -1 && args[metricsIdx + 1] && !args[metricsIdx + 1]!.startsWith('-')) {
    process.env.CALLIOPE_METRICS_PORT = args[metricsIdx + 1]!;
  }
}

// Parse --max-retries <N> flag (default 3), also honour CALLIOPE_MAX_RETRIES env var
function parseMaxRetries(): number {
  const envVal = process.env.CALLIOPE_MAX_RETRIES;
  if (envVal !== undefined) {
    const parsed = parseInt(envVal, 10);
    if (!isNaN(parsed) && parsed >= 0) return parsed;
  }
  const flagIdx = args.indexOf('--max-retries');
  if (flagIdx !== -1 && args[flagIdx + 1] !== undefined) {
    const parsed = parseInt(args[flagIdx + 1]!, 10);
    if (!isNaN(parsed) && parsed >= 0) return parsed;
  }
  return 3;
}
const maxRetries = parseMaxRetries();

// Export for CLI to access
export { skipPermissions, confirmCritical, useHeadless, maxRetries };

// ---------------------------------------------------------------------------
// Graceful shutdown + top-level error handling
//
// Without signal handlers
// Ctrl-C (SIGINT) or SIGTERM would drop
// the caffeinate sleep guard without cleanup. We install a single
// idempotent shutdown path and wire it to process signals and to top-level
// async error handlers (which main().catch() does not cover post-startup).
// ---------------------------------------------------------------------------

let shuttingDown = false;
let headlessCancellation: AbortController | undefined;

/**
 * Run cleanup exactly once, then exit. Re-entrant calls (e.g. a second Ctrl-C
 * mid-shutdown) are ignored so cleanup never double-runs.
 * stopPreventSleep() is a safe no-op when nothing was started.
 */
export async function shutdown(exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    const { stopPreventSleep } = await import('./prevent-sleep.js');
    stopPreventSleep();
  } catch {
    // Best-effort cleanup — never let a teardown error block exit.
  }
  try {
    const { stopAllStdioServers } = await import('./mcp.js');
    stopAllStdioServers();
  } catch {
    // Best-effort MCP stdio teardown.
  }
  try {
    const { telemetry } = await import('./telemetry/runtime.js');
    await telemetry.shutdown();
  } catch {
    // Best-effort telemetry flush + metrics server close.
  }
  process.exit(exitCode);
}

/** Register signal + top-level error handlers. Idempotent. */
export function registerProcessHandlers(): void {
  process.on('SIGINT', () => { if (headlessCancellation) headlessCancellation.abort(); else void shutdown(0); });
  process.on('SIGTERM', () => { if (headlessCancellation) headlessCancellation.abort(); else void shutdown(0); });
  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled rejection:', reason instanceof Error ? reason.message : reason);
    void shutdown(1);
  });
  process.on('uncaughtException', (err) => {
    console.error('Uncaught exception:', err instanceof Error ? err.message : err);
    void shutdown(1);
  });
}

/** Let pending pipe writes finish instead of truncating headless JSON at exit. */
function completeCommand(exitCode: number): void {
  headlessCancellation = undefined;
  process.exitCode = exitCode;
}

async function main(): Promise<void> {
  // Check Node.js version — the supported floor is Node 24 (current openai SDK needs >=22; 20 is EOL)
  const [nodeMaj = 0] = process.versions.node.split('.').map(Number);
  if (nodeMaj < 24) {
    console.error(`calliope requires Node.js 24 or later (you have ${process.versions.node})`);
    console.error('Upgrade: https://nodejs.org/en/download  or  nvm install 24');
    process.exit(1);
  }

  // Handle --help / -h (supports progressive `calliope <command> --help` and `calliope help <command>`)
  if (args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    const topic = args[0] === 'help'
      ? args[1]
      : args.find(a => !a.startsWith('-'));
    printHelp(topic);
    process.exit(0);
  }

  if (args[0] === 'auth') {
    const controller = new AbortController(); headlessCancellation = controller;
    try { await (await import('./auth/cli.js')).runAuthCommand(args.slice(1), controller.signal); return completeCommand(0); }
    catch (error) { console.error(error instanceof Error ? error.message : 'Authentication failed.'); return completeCommand(controller.signal.aborted ? 130 : 1); }
  }

  // Handle --version
  if (args.includes('--version') || args.includes('-v')) {
    // Embedders check compatibility before spawning `calliope acp`; offline, no update check.
    if (args.includes('--json')) {
      const { PROTOCOL_VERSION } = await import('@agentclientprotocol/sdk');
      console.log(JSON.stringify({ version: getVersion(), acp: PROTOCOL_VERSION, headless: { protocol: 1, delegation: 1, workspaceBinding: 1 } }));
      return completeCommand(0);
    }
    console.log(`calliope v${getVersion()}`);
    await checkForUpdates();
    process.exit(0);
  }

  if (args[0] === 'claude') {
    const controller = new AbortController(); headlessCancellation = controller;
    try { return completeCommand(await (await import('./delegation/index.js')).runClaudeCommand(rawArgs.slice(1), controller.signal)); }
    catch (error) { console.error(error instanceof Error ? error.message : 'Claude delegation failed.'); return completeCommand(controller.signal.aborted ? 130 : 1); }
  }

  // Local diagnostics run before setup and do not require provider credentials.
  if (args[0] === 'doctor') {
    headlessCancellation = new AbortController();
    const { runDoctor } = await import('./doctor.js');
    return completeCommand(await runDoctor(args.slice(1), { signal: headlessCancellation.signal }));
  }

  if (args[0] === 'permissions') {
    headlessCancellation = new AbortController();
    const { runPermissions } = await import('./approvals/index.js');
    return completeCommand(await runPermissions(args.slice(1), { signal: headlessCancellation.signal }));
  }

  if (args[0] === 'brain' || args[0] === 'kg') {
    headlessCancellation = new AbortController();
    const { runBrainCommand } = await import('./brain/index.js');
    return completeCommand(await runBrainCommand(rawArgs.slice(1), { kg:args[0] === 'kg', signal:headlessCancellation.signal }));
  }

  if (args[0] === 'migration') {
    headlessCancellation = new AbortController();
    const { runMigrationCommand } = await import('./migration/index.js');
    return completeCommand(await runMigrationCommand(rawArgs.slice(1), { signal: headlessCancellation.signal }));
  }

  if (args[0] === 'brain-proposals') {
    headlessCancellation = new AbortController();
    const { runBrainProposalsCommand } = await import('./brain-proposals.js');
    return completeCommand(await runBrainProposalsCommand(rawArgs.slice(1), { signal: headlessCancellation.signal }));
  }

  if (args[0] === 'improve') {
    headlessCancellation = new AbortController();
    const { runImprovementCommand } = await import('./improvement/index.js');
    return completeCommand(await runImprovementCommand(rawArgs.slice(1), { signal: headlessCancellation.signal }));
  }

  if (args[0] === 'ledger') {
    const { runLedgerCommand } = await import('./execution/ledger-cli.js');
    return completeCommand(await runLedgerCommand(rawArgs.slice(1)));
  }

  if (args[0] === 'goal') {
    headlessCancellation = new AbortController();
    const { runGoalCliCommand } = await import('./headless-goal.js');
    return completeCommand(await runGoalCliCommand(rawArgs.slice(1), {
      signal: headlessCancellation.signal,
      confirmCritical,
      maxRetries,
    }));
  }

  if (args[0] === 'orchestrate') {
    headlessCancellation = new AbortController();
    const { runGoalCommand } = await import('./goals/index.js');
    return completeCommand(await runGoalCommand(rawArgs.slice(1), { signal: headlessCancellation.signal }));
  }

  if (args[0] === 'run' || args[0] === 'agents' || args[0] === 'tasks') {
    headlessCancellation = new AbortController();
    const { runOrchestrationCommand } = await import('./orchestration/index.js');
    return completeCommand(await runOrchestrationCommand(args[0], rawArgs.slice(1), { signal: headlessCancellation.signal }));
  }

  // Typed judgments run before the setup/TUI gates: they need a provider, but
  // never an interactive session, and the module is loaded only on demand.
  if (args[0] === 'judge') {
    headlessCancellation = new AbortController();
    const { runJudge } = await import('./judgment/index.js');
    return completeCommand(await runJudge(rawArgs.slice(1), { signal: headlessCancellation.signal }));
  }

  if (args[0] === 'session') {
    headlessCancellation = new AbortController();
    const { runSessionCommand } = await import('./session-management/cli.js');
    return completeCommand(await runSessionCommand(args.slice(1), { signal: headlessCancellation.signal }));
  }

  // Handle `replay` before setup/config gates: an audit trail needs no provider.
  if (args[0] === 'replay') {
    const { runReplayAsync } = await import('./replay.js');
    const replayArgs = args.slice(1);
    const exportIdx = replayArgs.indexOf('--export-otlp');
    let exportOtlp: string | boolean | undefined;
    const consumedIndices = new Set<number>();
    if (exportIdx !== -1) {
      consumedIndices.add(exportIdx);
      const next = replayArgs[exportIdx + 1];
      if (next && !next.startsWith('-')) {
        exportOtlp = next;
        consumedIndices.add(exportIdx + 1);
      } else {
        exportOtlp = true;
      }
    }
    const target = replayArgs.find((a, idx) => !a.startsWith('-') && !consumedIndices.has(idx));
    const code = await runReplayAsync(target, {
      json: replayArgs.includes('--json'),
      ...(exportOtlp !== undefined ? { exportOtlp } : {}),
      ...(replayArgs.includes('--capture-content') ? { captureContent: true } : {}),
    });
    return completeCommand(code);
  }

  // Handle `cost` subcommand — spend + tool-usage report over the audit run
  // logs. Read-only sibling of `replay`, loaded lazily so the default path pays
  // nothing for it, and it runs before the setup/TUI gates (needs no provider).
  if (args[0] === 'cost') {
    const { runCost } = await import('./cost.js');
    const code = await runCost(args.slice(1));
    return completeCommand(code);
  }

  // Handle `attach` subcommand — follow a session on an agent host over the
  // Agent Host Protocol and answer its tool confirmations (#378). Runs before
  // the setup/TUI gates; loaded lazily so the default path pays nothing.
  if (args[0] === 'attach') {
    const { runAttach } = await import('./attach.js');
    return completeCommand(await runAttach(args.slice(1)));
  }

  // Handle `acp` subcommand — run as an Agent Client Protocol agent over stdio
  // JSON-RPC (Zed, JetBrains, Neovim, …). Runs before the setup/TUI gates and
  // never touches Ink: stdio carries the protocol, so an interactive prompt
  // would corrupt it. The module (and the ACP SDK) is loaded lazily here so the
  // default path pays nothing for it.
  if (args[0] === 'acp') {
    const { runAcpAgent } = await import('./acp.js');
    const { parseDelegatedExecutionOptions } = await import('./execution/delegated.js');
    let ledger: ReturnType<typeof parseDelegatedExecutionOptions>;
    try { ledger = parseDelegatedExecutionOptions(args.slice(1)); }
    catch (error) { process.stderr.write(String((error as Error).message) + '\n'); return completeCommand(2); }
    const code = await runAcpAgent({ ledger });
    return completeCommand(code);
  }

  // Handle --upgrade
  if (args.includes('--upgrade') || args.includes('-u')) {
    const current = getVersion();
    console.log(`Current version: v${current}`);
    console.log('Checking for updates...');

    const latest = await getLatestVersion();
    if (!latest) {
      console.log('Could not check for updates.');
      process.exit(1);
    }

    const [cMaj = 0, cMin = 0, cPat = 0] = current.split('.').map(Number);
    const [lMaj = 0, lMin = 0, lPat = 0] = latest.split('.').map(Number);
    const hasUpdate = lMaj > cMaj || (lMaj === cMaj && lMin > cMin) || (lMaj === cMaj && lMin === cMin && lPat > cPat);

    if (!hasUpdate) {
      console.log(`${getPaletteColor('success')}✓${colors.reset} Already on latest version (v${current})`);
      process.exit(0);
    }

    console.log(`${getPaletteColor('warning')}→${colors.reset} New version available: v${latest}`);
    console.log('Upgrading...');

    const success = await performUpgrade();
    if (success) {
      console.log(`${getPaletteColor('success')}✓${colors.reset} Upgraded to v${latest}`);
      process.exit(0);
    } else {
      console.log(`${getPaletteColor('error')}✗${colors.reset} Upgrade failed. Try: npm install -g @calliopelabs/cli@latest`);
      process.exit(1);
    }
  }

  // Handle --setup (force reconfigure)
  if (args.includes('--setup')) {
    const { runSetup } = await import('./setup.js');
    await runSetup(true);
    return startCLI({ skipPermissions, confirmCritical });
  }

  // Handle --reset (clear config)
  if (args.includes('--reset')) {
    config.resetConfig();
    console.log('Configuration reset. Run `calliope` to set up again.');
    process.exit(0);
  }

  // Handle --config (show config path)
  if (args.includes('--config')) {
    console.log(`Config file: ${config.getConfigPath()}`);
    const providers = config.getConfiguredProviders();
    console.log(`Configured providers: ${providers.length > 0 ? providers.join(', ') : 'none'}`);
    console.log(`Default provider: ${config.get('defaultProvider')}`);
    console.log(`Setup complete: ${config.isSetupComplete()}`);
    process.exit(0);
  }

  // Validate permission mode from CLI flags > CALLIOPE_PERMISSION_MODE > config.permissionMode (fail closed on invalid env)
  let resolvedPermissionMode: StartupPermissionMode;
  try {
    resolvedPermissionMode = resolvePermissionMode(args, { env: process.env, configDefault: config.get('permissionMode') });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid permission mode';
    if (useHeadless && args.includes('--json')) console.log(JSON.stringify({ type: 'error', timestamp: new Date().toISOString(), data: { message } }));
    else console.error(message);
    return completeCommand(2);
  }
  const effectiveSkipPermissions = resolvedPermissionMode !== 'confirm';
  const effectiveConfirmCritical = resolvedPermissionMode === 'auto-safe';

  // Headless startup never opens interactive setup or writes banner text to JSON.
  if (useHeadless) return startCLI({ skipPermissions: effectiveSkipPermissions, confirmCritical: effectiveConfirmCritical });

  // Show notice when explicit god-mode flag is passed (status bar always indicates * Auto)
  if (effectiveSkipPermissions && (args.includes('--god-mode') || args.includes('-g'))) {
    console.log(`${getPaletteColor('accent')}* AUTO MODE ENABLED${colors.reset}`);
    console.log(`${colors.dim}   Tools execute without confirmation. Use wisely.${colors.reset}`);
    console.log();
  }

  // Check if setup is needed
  if (!config.isSetupComplete()) {
    // Check if we have any API keys from environment
    const hasEnvKeys = process.env.ANTHROPIC_API_KEY ||
                       process.env.GOOGLE_API_KEY ||
                       process.env.GEMINI_API_KEY ||
                       process.env.OPENAI_API_KEY ||
                       process.env.OPENROUTER_API_KEY ||
                       process.env.TOGETHER_API_KEY ||
                       process.env.GROQ_API_KEY ||
                       process.env.FIREWORKS_API_KEY ||
                       process.env.MISTRAL_API_KEY ||
                       process.env.OLLAMA_BASE_URL ||
                       process.env.HUGGINGFACE_API_KEY ||
                       process.env.DEEPSEEK_API_KEY ||
                       process.env.XAI_API_KEY ||
                       process.env.CEREBRAS_API_KEY ||
                       process.env.BEDROCK_API_KEY ||
                       process.env.BEDROCK_BASE_URL ||
                       process.env.OPENAI_COMPAT_BASE_URL;

    if (hasEnvKeys) {
      // Skip setup if env keys present
      config.markSetupComplete();
    } else {
      // Run interactive setup
      const { runSetup } = await import('./setup.js');
      const success = await runSetup();
      if (!success) {
        console.error('Setup cancelled.');
        process.exit(1);
      }
    }
  }

  // Start the CLI
  await startCLI({ skipPermissions: effectiveSkipPermissions, confirmCritical: effectiveConfirmCritical });
}

async function startCLI(options: { skipPermissions?: boolean; confirmCritical?: boolean } = {}): Promise<void> {
  const { parseModelFlags } = await import('./preferences/index.js');
  let parsed: ReturnType<typeof parseModelFlags>;
  try { parsed = parseModelFlags(rawArgs); }
  catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid provider/model options';
    if (useHeadless && args.includes('--json')) console.log(JSON.stringify({ type: 'error', timestamp: new Date().toISOString(), data: { message } }));
    else console.error(message);
    process.exit(2);
  }
  // Initialize HUD palette from the persisted theme (dark/light/no-color).
  const { applyCurrentTheme } = await import('./themes.js');
  applyCurrentTheme();

  // Start optional Prometheus /metrics scrape server if CALLIOPE_METRICS_PORT or --metrics-port is set.
  if (process.env.CALLIOPE_METRICS_PORT || config.get('telemetry')?.metricsPort !== undefined) {
    const { telemetry } = await import('./telemetry/runtime.js');
    await telemetry.ensureMetricsServer();
  }

  // Merge in global flags
  const fullOptions = {
    ...options,
    initialPreference: parsed.preference,
  };

  if (useHeadless) {
    // Use headless renderer (no-TTY, JSON/text output)
    const { runHeadless, parseHeadlessCaps, parseHeadlessEffort, parseHeadlessResume, parseHeadlessCouncil } = await import('./headless.js');
    let caps: ReturnType<typeof parseHeadlessCaps>;
    let reasoningEffort: ReturnType<typeof parseHeadlessEffort>;
    let resumeSessionId: ReturnType<typeof parseHeadlessResume>;
    let council: ReturnType<typeof parseHeadlessCouncil>;
    try {
      caps = parseHeadlessCaps(parsed.args);
      reasoningEffort = parseHeadlessEffort(parsed.args);
      resumeSessionId = parseHeadlessResume(parsed.args);
      council = parseHeadlessCouncil(parsed.args);
    }
    catch (error) {
      const message = (error as Error).message;
      if (args.includes('--json')) console.log(JSON.stringify({ type: 'error', timestamp: new Date().toISOString(), data: { message } }));
      else process.stderr.write(message + '\n');
      return completeCommand(2);
    }
    // Extract prompt from remaining args (non-flag args, skip flag values)
    const prompt = [...parsed.args.filter((a, i) => {
      if (a.startsWith('-')) return false;
      if (i > 0 && ['--max-retries', '--max-cost', '--max-time', '--reasoning-effort', '--resume', '--escalate-model', '--verify-model', '--otel-endpoint', '--metrics-port', ...LEDGER_FLAGS].includes(parsed.args[i - 1]!)) return false;
      return true;
    }), ...parsed.literal].join(' ');
    const { parseDelegatedExecutionOptions } = await import('./execution/delegated.js');
    let ledger: ReturnType<typeof parseDelegatedExecutionOptions>;
    try { ledger = parseDelegatedExecutionOptions(parsed.args); }
    catch (error) { process.stderr.write(String((error as Error).message) + '\n'); return completeCommand(2); }
    headlessCancellation = new AbortController();
    const exitCode = await runHeadless({
      signal: headlessCancellation.signal,
      provider: parsed.preference.provider,
      model: parsed.preference.model ?? undefined,
      prompt: prompt || undefined,
      outputMode: args.includes('--json') ? 'json' : 'text',
      maxRetries,
      ...(options.confirmCritical ? { confirmCritical: true } : {}),
      ...caps,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(resumeSessionId !== undefined ? { resumeSessionId } : {}),
      ...council,
      ...(ledger ? { ledger } : {}),
    });
    return completeCommand(exitCode);
  } else {
    // Use new ink-based UI
    const { startInkCLI } = await import('./ui/index.js');
    await startInkCLI(fullOptions);
  }
}

const SUBCOMMAND_HELP: Record<string, string> = {
  auth: `
${bold('calliope auth')} - Manage provider sign-in and credentials

${bold('USAGE')}
  calliope auth google adc|login [--project <id>] [--location <region>] [--no-browser] [--reuse]
  calliope auth google status | api-key | logout [--revoke]
  calliope auth chatgpt login [client-id] | status | use <client-id> | logout | api-key | fallback

${bold('EXAMPLES')}
  calliope auth google adc --project my-gcp-project
  calliope auth google adc --reuse --location global
  calliope auth google status
  calliope auth chatgpt login
`,
  doctor: `
${bold('calliope doctor')} - Local provider health and project readiness diagnostics

${bold('USAGE')}
  calliope doctor [providers|provider <name>] [--json] [--probe] [--timeout-ms <100..60000>]
  calliope doctor project [--json]        Inspect current workspace readiness (git, env, config, sandbox)
  calliope doctor readiness [--json]      Alias for 'doctor project'
  calliope doctor usage|quota [--probe] [--json]  Check OpenAI, Anthropic, and Google account/quota status
  calliope doctor provider <name> --reset Reset recorded provider health history
  calliope doctor --export <file>         Export local health history
  calliope doctor --import <file>         Import local health history

${bold('EXAMPLES')}
  calliope doctor project
  calliope doctor --probe
  calliope doctor provider google --probe --json
`,
  goal: `
${bold('calliope goal')} - Run a free-form autonomous goal until verified complete

${bold('USAGE')}
  calliope goal "<free-form goal>" [--verify "<cmd>"] [--max-rounds N] [--max-cost USD] [--max-time SEC]
    [--provider NAME] [--model ID] [--reasoning-effort LEVEL] [--json]

${bold('EXAMPLES')}
  calliope goal "Fix all failing tests and clean up lint warnings" --verify "npm test"
  calliope goal "Migrate the API layer to v2" --max-rounds 20 --max-cost 5 --max-time 7200 --json
`,
  orchestrate: `
${bold('calliope orchestrate')} - Propose, review, and supervise bounded multi-agent goals

${bold('USAGE')}
  calliope orchestrate <goal> [--tokens N] [--cost USD] [--json]
  calliope orchestrate <goal> --supervise --isolation-image sha256:ID [--principle robustness]
    [--controller-provider NAME --controller-model ID] [--supervision-reviewer-provider NAME --supervision-reviewer-model ID]
  calliope orchestrate approve <goal-id> <proposal-hash> [--allow-mutations] [--json]
  calliope orchestrate status|proposal|replay|resume|cancel <goal-id> [--json]
  calliope orchestrate revise <goal-id> <plan.json> [--json]
`,
  run: `
${bold('calliope run')} - Validate, prepare, and execute reviewed orchestration task graphs

${bold('USAGE')}
  calliope run <plan> --dry-run [--json]
  calliope run prepare <plan> [--json]
  calliope run <plan> [--allow-mutations] [--json]
  calliope run execute|resume <id> [--allow-mutations] [--json]
  calliope run retry|accept <id> <task> [--json]
  calliope run status|approve|cancel <id> [--json]
`,
  agents: `
${bold('calliope agents')} - Inspect and control bounded subagents in a run

${bold('USAGE')}
  calliope agents --tree [--run <id>] [--json]
  calliope agents stop|retry <agent> --run <id> [--json]
  calliope agents spawn <children.json> --run <id> [--approve <hash>] [--json]
  calliope agents spawn --resume <hash> --run <id> [--json]
`,
  brain: `
${bold('calliope brain')} - Local Project Brain knowledge store

${bold('USAGE')}
  calliope brain init|ingest|search|entity|neighbors|path|export [--json]
`,
  migration: `
${bold('calliope migration')} - Pinned migration inventory, verification, and assessment

${bold('USAGE')}
  calliope migration inventory --repository <root> --revision <commit> [--json]
  calliope migration review-verification|verify --plan <file> [--repository <root> --approve <digest>] [--json]
  calliope migration assess --request <file> --repository <root> [--json]
`,
  improve: `
${bold('calliope improve')} - Inspect or run bounded self-improvement proposals

${bold('USAGE')}
  calliope improve capabilities|history|propose|run|rollback [--run <id>] [--json]
`,
  session: `
${bold('calliope session')} - Manage private session history without inference

${bold('USAGE')}
  calliope session <action> [args] [--json]
`,
  judge: `
${bold('calliope judge')} - Typed judgments and pre-tool policy evaluation

${bold('USAGE')}
  calliope judge --request <file|-> [--provider <name>|typesafe] [--model <id>] [--json]
  calliope judge --policy <rules.json>
`,
  permissions: `
${bold('calliope permissions')} - Inspect or revoke saved approval grants

${bold('USAGE')}
  calliope permissions [list|reset|revoke <id>] [--json]
`,
  replay: `
${bold('calliope replay')} - Render or export an audit run-log trace

${bold('USAGE')}
  calliope replay <path|sessionId> [--json] [--export-otlp [url]] [--capture-content]
`,
  cost: `
${bold('calliope cost')} - Report spend and tool usage from run logs

${bold('USAGE')}
  calliope cost [sessionId] [--json] [--dir <path>]
`,
  attach: `
${bold('calliope attach')} - Follow an agent host session and answer tool approvals

${bold('USAGE')}
  calliope attach (--url <ws-url> | --hub <url> --user <name>) [session-uri] [--read-only] [--once]
`,
  acp: `
${bold('calliope acp')} - Run Calliope as an Agent Client Protocol (ACP) server over stdio

${bold('USAGE')}
  calliope acp
`,
};

export function printHelp(topic?: string): void {
  const key = topic?.trim().toLowerCase();
  if (key && SUBCOMMAND_HELP[key]) {
    console.log(SUBCOMMAND_HELP[key]);
    return;
  }
  console.log(`
${bold('calliope')} - Multi-model AI agent CLI

${bold('USAGE')}
  calliope [options] [prompt]
  calliope help <command> | calliope <command> --help   Focused help for a subcommand
  calliope auth chatgpt login [client-id] | status | use <client-id> | logout | api-key
  calliope auth google adc|login [--project <id>] [--location <region>] [--no-browser] [--reuse] | status | api-key | logout [--revoke]
  calliope permissions [list|reset|revoke <id>] [--json]   Inspect/revoke approvals
  calliope brain init|ingest|search|entity|neighbors|path|export [--json]   Local project knowledge
  calliope kg search|graph [--json]   Knowledge graph
  calliope migration inventory --repository <root> --revision <commit> [--json]   Inspect pinned migration inputs
  calliope migration review-verification|verify --plan <file> [--repository <root> --approve <digest>] [--json]   Verify pinned CLI behavior
  calliope migration assess --request <file> --repository <root> [--json]   Prepare a read-only migration assessment
  calliope improve capabilities|history|propose|run|rollback [--run <id>] [--json]   Inspect or control bounded improvements
  calliope goal "<free-form goal>" [--verify "<cmd>"] [--max-rounds N] [--max-cost USD] [--max-time SEC] [--json]   Autonomous self-audited goal
  calliope orchestrate <goal> [--tokens N] [--cost USD] [--json]   Propose bounded work for review
  calliope orchestrate <goal> --supervise --isolation-image sha256:ID [--principle robustness]
    [--controller-provider NAME --controller-model ID] [--supervision-reviewer-provider NAME --supervision-reviewer-model ID]
  calliope orchestrate approve <goal-id> <proposal-hash> [--allow-mutations] [--json]
  calliope orchestrate status|proposal|replay|resume|cancel <goal-id> [--json]
  calliope orchestrate revise <goal-id> <plan.json> [--json]   Correct a proposed plan
  calliope run <plan> --dry-run [--json]   Validate an orchestration plan
  calliope run prepare <plan> [--json]     Prepare a durable inactive run
  calliope run <plan> [--allow-mutations] [--json]   Execute a reviewed task graph
  calliope run execute|resume <id> [--allow-mutations] [--json]   Start/resume workers
  calliope run retry|accept <id> <task> [--json]   Retry or accept recorded evidence
  calliope run status|approve|cancel <id> [--json]   Inspect or review a prepared run
  calliope agents --tree [--run <id>] [--json]   Inspect the declared agent hierarchy
  calliope agents stop|retry <agent> --run <id> [--json]   Control a bounded agent
  calliope agents spawn <children.json> --run <id> [--approve <hash>] [--json]
  calliope agents spawn --resume <hash> --run <id> [--json]   Recover child admission
  calliope tasks --graph [--run <id>] [--json]   Inspect task dependencies
  calliope session <action> [args] [--json]   Manage private session history without inference
  calliope judge --request <file|-> [--provider <name>|typesafe] [--model <id>] [--json]   Typed judgments (noul/choice/score)
  calliope judge --policy <rules.json>   Judgment-backed pre-tool policy engine (tool call on stdin)
  calliope replay <path|sessionId> [--json]   Render an audit run-log trace
  calliope cost [sessionId] [--json] [--dir <path>]   Report spend + tool usage from run logs
  calliope claude status | [--print] [--model <model>] [--permission-mode default|plan] [-- <prompt>]
  calliope acp                                 Run as an ACP agent over stdio (for editors)
  calliope attach (--url <ws-url> | --hub <url> --user <name>) [session-uri] [--read-only] [--once]
    Follow an agent host session and answer its tool approvals (no session-uri: list sessions)
  calliope doctor [providers|provider <name>] [--json] [--probe]   Inspect provider health
  calliope brain-proposals maintenance-report --root <path> --host-config <path> --actor <id> --request <path>
    Bind an adopted Project Brain's maintenance findings for independent review (never commits)
  calliope brain-proposals summary-plan --root <path> --host-config <path> --input <path>
    Preview a maintained-summary amendment against an adopted Project Brain (never proposes or commits)

${bold('OPTIONS')}
  -h, --help        Show this help message
  -v, --version     Show version (with --json: {"version","acp"} for embedders)
  -u, --upgrade     Upgrade to latest version
  --setup           Run setup wizard (reconfigure)
  --config          Show config file path and status
  --reset           Reset all configuration

  -g, --god-mode    Run tools without confirmation prompts (default)
                    Project policy, scope and sandbox rules still apply
  --auto            Start the interactive REPL in auto mode (default)
  --auto-safe       Auto mode, prompting (or denying in headless) on critical-risk operations
  --confirm-critical Alias for --auto-safe
  --allow-critical  Explicitly allow critical-risk operations (e.g. force-push/history cleanup)
  --confirm         Require confirmation prompts for risky/mutating tools
  --no-auto         Alias for --confirm (start in hybrid mode with prompts)
  --headless        Headless mode (JSON/text output, no TTY; auto-detected when piped)
  --json            Output JSON events (with --headless)
  --provider NAME  Select a provider for this invocation (or auto)
  --model ID       Select a live model for this invocation
  --otel-endpoint URL  Export OTLP agent traces & metrics to this collector
  --metrics-port PORT  Expose Prometheus /metrics scrape server on this port
  --               Treat following arguments as literal prompt text
  --max-retries N   Retry failed tool calls N times in headless mode (default 3)
  --max-cost USD    Headless: stop once recorded run spend reaches USD (exit 6)
  --max-time SECS   Headless: stop after SECS of wall-clock time (exit 6)
  --resume ID       Headless: continue a prior saved session conversation
  --reasoning-effort LEVEL  Headless: request a live-supported reasoning effort
  --debug           Verbose logging to /tmp/calliope-debug.log (input, provider, modals)

${bold('ENVIRONMENT VARIABLES')}
  Used as fallbacks when a provider is not configured via the setup wizard:
  GOOGLE_API_KEY        Google Gemini API key
  OPENAI_API_KEY        OpenAI API key
  XAI_API_KEY           xAI Grok API key
  ANTHROPIC_API_KEY     Anthropic Claude API key
  OLLAMA_BASE_URL       Ollama server URL (default: localhost:11434)
  BEDROCK_BASE_URL      AWS Bedrock gateway/proxy URL
  BEDROCK_API_KEY       AWS Bedrock gateway API key (if required)
  CEREBRAS_API_KEY      Cerebras API key
  DEEPSEEK_API_KEY      DeepSeek API key
  FIREWORKS_API_KEY     Fireworks AI API key
  GROQ_API_KEY          Groq API key
  HUGGINGFACE_API_KEY   HuggingFace API key
  MISTRAL_API_KEY       Mistral AI API key
  OPENAI_COMPAT_BASE_URL   Generic OpenAI-compatible server URL (e.g. http://localhost:1234/v1)
  OPENAI_COMPAT_API_KEY    API key for the OpenAI-compatible server (if required)
  OPENROUTER_API_KEY    OpenRouter API key
  TOGETHER_API_KEY      Together AI API key

  Variables load from, in priority order: the environment itself, then allowed
  credentials/preferences from trusted-project .env and cli.env files, then
  ~/.config/calliope/cli.env (global). Project files cannot set endpoints,
  permissions, telemetry, process-loader variables, or unknown names.

  CALLIOPE_PROVIDER / CALLIOPE_MODEL  Defaults below explicit session/turn choices
  CALLIOPE_PERMISSION_MODE  Default permission mode (auto | auto-safe | confirm)
  CALLIOPE_MAX_RETRIES  Override --max-retries default (headless mode)
  CALLIOPE_MAX_COST     Default for --max-cost when the flag is absent
  CALLIOPE_MAX_TIME     Default for --max-time when the flag is absent
  CALLIOPE_REASONING_EFFORT  Default headless effort when the flag is absent

${bold('INTERACTIVE COMMANDS')}
  /help             Show all commands
  /provider         Switch AI provider
  /model            Change model
  /loop             Start autonomous agent loop
  /exit             Exit

${bold('EXAMPLES')}
  calliope                    Start interactive session
  calliope "explain this"     Start with a prompt
  calliope --setup            Run setup wizard
  calliope --headless "fix lint" Non-interactive execution
  echo "review" | calliope    Pipe prompt via stdin
  calliope --headless --json  JSON event stream output

${bold('MORE INFO')}
  https://github.com/calliopeai/calliope-cli
`);
}

function bold(text: string): string {
  return `${colors.bold}${text}${colors.reset}`;
}

// Run
// CALLIOPE_NO_AUTORUN lets tests import this module to exercise the exported
// shutdown/handler logic without launching the CLI or registering signal
// handlers. It is never set in normal use.
if (!process.env.CALLIOPE_NO_AUTORUN) {
  registerProcessHandlers();
  main().catch((err) => {
    console.error('Error:', err.message);
    void shutdown(1);
  });
}
