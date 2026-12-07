/** Trust-aware dotenv-style startup environment loading. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { autoTrustIfNew, checkTrust } from './trust.js';

// Project files may provide credentials and non-authority presentation/routing
// preferences. Endpoints, telemetry, permission controls, process loaders, and
// unknown variables remain operator-owned through the real or global environment.
const PROJECT_ENV_KEYS = new Set([
  'ANTHROPIC_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'TOGETHER_API_KEY',
  'OPENROUTER_API_KEY',
  'GROQ_API_KEY',
  'FIREWORKS_API_KEY',
  'MISTRAL_API_KEY',
  'HUGGINGFACE_API_KEY',
  'DEEPSEEK_API_KEY',
  'XAI_API_KEY',
  'CEREBRAS_API_KEY',
  'BEDROCK_API_KEY',
  'OPENAI_COMPAT_API_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'CALLIOPE_PROVIDER',
  'CALLIOPE_MODEL',
  'CALLIOPE_THEME',
]);

interface LoadEnvFileOptions {
  env: NodeJS.ProcessEnv;
  allowedKeys?: ReadonlySet<string>;
  protectedKeys?: ReadonlySet<string>;
  loadedKeys?: Set<string>;
  projectRoot?: string;
}

function projectEnvSource(filePath: string, projectRoot: string): string | undefined {
  const source = fs.realpathSync(filePath);
  const relative = path.relative(projectRoot, source);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
  if (!fs.statSync(source).isFile()) return undefined;
  return source;
}

/** Load one dotenv-style file without replacing an operator-provided value. */
function loadEnvFile(filePath: string, options: LoadEnvFileOptions): void {
  try {
    if (!fs.existsSync(filePath)) return;
    const source = options.projectRoot ? projectEnvSource(filePath, options.projectRoot) : filePath;
    if (!source) return;
    const content = fs.readFileSync(source, 'utf-8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const assignment = trimmed.replace(/^export\s+/, '');
      const eqIndex = assignment.indexOf('=');
      if (eqIndex === -1) continue;
      const key = assignment.slice(0, eqIndex).trim();
      if (options.allowedKeys && !options.allowedKeys.has(key)) continue;
      if (options.protectedKeys?.has(key) || options.loadedKeys?.has(key)) continue;
      let value = assignment.slice(eqIndex + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      // Project values replace lower-priority global-file values, but an empty
      // project assignment still falls through to a nonempty global value.
      if (!value && options.env[key]) continue;
      if (!options.env[key] || options.loadedKeys) {
        options.env[key] = value;
        if (value) options.loadedKeys?.add(key);
      }
    }
  } catch {
    // Preserve the existing silent behavior for missing or unreadable files.
  }
}

export interface StartupEnvironmentOptions {
  projectDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Load operator and project env files in startup precedence order.
 *
 * The global file is operator-owned and may contain any variable. Project files
 * require canonical project trust and can only set PROJECT_ENV_KEYS.
 */
export function loadStartupEnvironment(options: StartupEnvironmentOptions = {}): void {
  const env = options.env ?? process.env;
  const projectDir = options.projectDir ?? process.cwd();
  const homeDir = options.homeDir ?? os.homedir();
  const inheritedKeys = new Set(
    Object.entries(env).filter(([, value]) => Boolean(value)).map(([key]) => key),
  );

  // Read the operator-owned file first so its explicit CALLIOPE_AUTO_TRUST opt-in
  // can authorize this project. Allowed project values still outrank this file.
  loadEnvFile(path.join(homeDir, '.config', 'calliope', 'cli.env'), { env });

  let projectRoot: string;
  try {
    projectRoot = fs.realpathSync(projectDir);
    if (!fs.statSync(projectRoot).isDirectory()) return;
  } catch {
    return;
  }

  autoTrustIfNew(projectRoot, { env });
  if (!checkTrust(projectRoot).trusted) return;

  const loadedKeys = new Set<string>();
  const projectOptions = {
    env,
    allowedKeys: PROJECT_ENV_KEYS,
    protectedKeys: inheritedKeys,
    loadedKeys,
    projectRoot,
  };
  loadEnvFile(path.join(projectRoot, '.env'), projectOptions);
  loadEnvFile(path.join(projectRoot, 'cli.env'), projectOptions);
}
