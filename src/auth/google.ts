/**
 * Official Google Sign-In for Calliope CLI via Google Cloud Application Default
 * Credentials (ADC) and Vertex AI (`@google/genai` native `vertexai: true` mode),
 * plus clean switching to Google AI Studio API keys (`GOOGLE_API_KEY` / `GEMINI_API_KEY`).
 */

import { spawn, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as config from '../config.js';
import { throwIfCancelled } from '../cancellation.js';

export const GOOGLE_AI_STUDIO_KEY_URL = 'https://aistudio.google.com/apikey';
export const GOOGLE_ADC_DOCS_URL = 'https://docs.cloud.google.com/docs/authentication/set-up-adc-local-dev-environment';
export const DEFAULT_VERTEX_LOCATION = 'us-central1';

export class GoogleAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GoogleAuthError';
  }
}

export function defaultAdcPath(): string {
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    return process.env.GOOGLE_APPLICATION_CREDENTIALS;
  }
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'gcloud', 'application_default_credentials.json');
  }
  return path.join(os.homedir(), '.config', 'gcloud', 'application_default_credentials.json');
}

export interface AdcFileMetadata {
  type: string;
  quotaProject?: string;
}

export function readGoogleAdcMetadata(): AdcFileMetadata | undefined {
  const file = defaultAdcPath();
  try {
    const raw = fs.readFileSync(file, 'utf-8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
      return undefined;
    }
    const quotaProject = typeof parsed.quota_project_id === 'string' && parsed.quota_project_id.trim()
      ? parsed.quota_project_id.trim()
      : undefined;
    return { type: parsed.type, ...(quotaProject ? { quotaProject } : {}) };
  } catch {
    return undefined;
  }
}

export function hasGoogleAdcCredentials(): boolean {
  return !!readGoogleAdcMetadata();
}

export function googleAdcSelected(): boolean {
  try {
    const cred = config.getProviderCred('google');
    return cred.accessMethod === 'google-adc' && !!cred.project && hasGoogleAdcCredentials();
  } catch {
    return false;
  }
}

function detectGcloudProject(): string | undefined {
  if (process.env.GOOGLE_CLOUD_PROJECT) return process.env.GOOGLE_CLOUD_PROJECT;
  if (process.env.GCLOUD_PROJECT) return process.env.GCLOUD_PROJECT;
  const adcMeta = readGoogleAdcMetadata();
  if (adcMeta?.quotaProject) return adcMeta.quotaProject;
  try {
    const out = execFileSync('gcloud', ['config', 'get-value', 'project'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
    if (out && out !== '(unset)') return out;
  } catch {
    // gcloud not installed or project unset
  }
  return undefined;
}

function runGcloudInteractive(args: string[], signal?: AbortSignal): Promise<void> {
  throwIfCancelled(signal);
  return new Promise((resolve, reject) => {
    const child = spawn('gcloud', args, { stdio: 'inherit' });
    const onAbort = () => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      reject(new GoogleAuthError('Google sign-in cancelled.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.once('error', (err: NodeJS.ErrnoException) => {
      signal?.removeEventListener('abort', onAbort);
      if (err.code === 'ENOENT') {
        reject(new GoogleAuthError(
          `gcloud CLI not found. Install Google Cloud SDK (https://cloud.google.com/sdk/docs/install) to set up ADC (${GOOGLE_ADC_DOCS_URL}), or use an API key from ${GOOGLE_AI_STUDIO_KEY_URL}.`,
        ));
      } else {
        reject(new GoogleAuthError(`Failed to run gcloud: ${err.message}`));
      }
    });
    child.once('exit', code => {
      signal?.removeEventListener('abort', onAbort);
      if (code === 0) resolve();
      else reject(new GoogleAuthError(`gcloud exited with status ${code ?? 'unknown'}.`));
    });
  });
}

export interface GoogleAuthStatus {
  accessMethod: 'api-key' | 'google-adc';
  apiKeyConfigured: boolean;
  adcConfigured: boolean;
  adcPath: string;
  adcType?: string;
  quotaProject?: string;
  project?: string;
  location: string;
  adcDocsUrl: string;
}

export function googleAuthStatus(): GoogleAuthStatus {
  const cred = config.getProviderCred('google');
  const adcMeta = readGoogleAdcMetadata();
  return {
    accessMethod: cred.accessMethod === 'google-adc' ? 'google-adc' : 'api-key',
    apiKeyConfigured: !!cred.apiKey,
    adcConfigured: !!adcMeta,
    adcPath: defaultAdcPath(),
    ...(adcMeta?.type ? { adcType: adcMeta.type } : {}),
    ...(adcMeta?.quotaProject ? { quotaProject: adcMeta.quotaProject } : {}),
    ...(cred.project ? { project: cred.project } : {}),
    location: cred.region || DEFAULT_VERTEX_LOCATION,
    adcDocsUrl: GOOGLE_ADC_DOCS_URL,
  };
}

export async function loginGoogle(options: {
  project?: string;
  location?: string;
  noBrowser?: boolean;
  reuse?: boolean;
  signal?: AbortSignal;
} = {}): Promise<GoogleAuthStatus> {
  throwIfCancelled(options.signal);
  const reuseExisting = Boolean(options.reuse && hasGoogleAdcCredentials());
  if (!reuseExisting) {
    const loginArgs = [
      'auth',
      'application-default',
      'login',
      '--scopes=https://www.googleapis.com/auth/cloud-platform',
    ];
    if (options.noBrowser) loginArgs.push('--no-launch-browser');
    await runGcloudInteractive(loginArgs, options.signal);
  }
  const project = options.project || detectGcloudProject();
  if (!project) {
    throw new GoogleAuthError(
      'Google ADC credentials are present, but no GCP project is configured. Re-run with: calliope auth google adc --project <your-gcp-project-id>',
    );
  }
  // Ensure ADC quota project is configured (matches Google's setup_adc.sh flow)
  const adcMeta = readGoogleAdcMetadata();
  if (adcMeta?.type === 'authorized_user' && (options.project || !adcMeta.quotaProject)) {
    try {
      await runGcloudInteractive(
        ['auth', 'application-default', 'set-quota-project', project, '--quiet'],
        options.signal,
      );
    } catch {
      // Non-fatal if gcloud quota-project update fails (e.g. billing/API not yet enabled)
    }
  }
  const location = options.location || config.getProviderCred('google').region || DEFAULT_VERTEX_LOCATION;
  config.setProviderCred('google', { accessMethod: 'google-adc', project, region: location });
  config.markSetupComplete();
  return googleAuthStatus();
}

export async function logoutGoogle(revoke = false, signal?: AbortSignal): Promise<void> {
  if (revoke) {
    await runGcloudInteractive(['auth', 'application-default', 'revoke', '--quiet'], signal);
  }
  config.setProviderCred('google', { accessMethod: 'api-key' });
}

const USAGE = 'Usage: calliope auth google adc|login [--project <id>] [--location <region>] [--no-browser] [--reuse] | status | api-key | logout [--revoke]';

export async function runGoogleAuthCommand(args: string[], signal?: AbortSignal): Promise<void> {
  const action = args[0];
  if (action === 'login' || action === 'adc') {
    let project: string | undefined;
    let location: string | undefined;
    let noBrowser = false;
    let reuse = false;
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--project' && args[i + 1]) { project = args[++i]; }
      else if (args[i] === '--location' && args[i + 1]) { location = args[++i]; }
      else if (args[i] === '--no-browser') { noBrowser = true; }
      else if (args[i] === '--reuse') { reuse = true; }
      else throw new GoogleAuthError(USAGE);
    }
    const status = await loginGoogle({ project, location, noBrowser, reuse, signal });
    console.log(`Google Cloud ADC connected (project: ${status.project}, location: ${status.location}). Vertex AI access selected for Google.`);
    return;
  }
  if (action === 'status') {
    if (args.length > 1) throw new GoogleAuthError(USAGE);
    console.log(JSON.stringify(googleAuthStatus(), null, 2));
    return;
  }
  if (action === 'api-key') {
    if (args.length > 1) throw new GoogleAuthError(USAGE);
    config.setProviderCred('google', { accessMethod: 'api-key' });
    const hasKey = !!config.getApiKey('google');
    console.log(hasKey
      ? 'Google API-key access selected.'
      : `Google API-key access selected. Set GEMINI_API_KEY or GOOGLE_API_KEY (get a key at ${GOOGLE_AI_STUDIO_KEY_URL}).`);
    return;
  }
  if (action === 'logout') {
    const revoke = args.includes('--revoke');
    if (args.length > (revoke ? 2 : 1)) throw new GoogleAuthError(USAGE);
    await logoutGoogle(revoke, signal);
    console.log(revoke ? 'Google ADC credentials revoked and disconnected.' : 'Google ADC disconnected locally. API-key access selected.');
    return;
  }
  throw new GoogleAuthError(USAGE);
}
