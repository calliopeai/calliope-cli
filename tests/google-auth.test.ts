import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as config from '../src/config.js';
import {
  defaultAdcPath,
  hasGoogleAdcCredentials,
  googleAdcSelected,
  googleAuthStatus,
  runGoogleAuthCommand,
  GoogleAuthError,
} from '../src/auth/google.js';

describe('Google ADC & API-key auth', () => {
  let tmpDir: string;
  const savedAdc = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const savedProject = process.env.GOOGLE_CLOUD_PROJECT;
  const savedLocation = process.env.GOOGLE_CLOUD_LOCATION;
  const savedGoogleKey = process.env.GOOGLE_API_KEY;
  const savedGeminiKey = process.env.GEMINI_API_KEY;

  beforeEach(() => {
    config.resetConfig();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calliope-google-auth-'));
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    delete process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.GOOGLE_CLOUD_LOCATION;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    config.resetConfig();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (savedAdc !== undefined) process.env.GOOGLE_APPLICATION_CREDENTIALS = savedAdc; else delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    if (savedProject !== undefined) process.env.GOOGLE_CLOUD_PROJECT = savedProject; else delete process.env.GOOGLE_CLOUD_PROJECT;
    if (savedLocation !== undefined) process.env.GOOGLE_CLOUD_LOCATION = savedLocation; else delete process.env.GOOGLE_CLOUD_LOCATION;
    if (savedGoogleKey !== undefined) process.env.GOOGLE_API_KEY = savedGoogleKey; else delete process.env.GOOGLE_API_KEY;
    if (savedGeminiKey !== undefined) process.env.GEMINI_API_KEY = savedGeminiKey; else delete process.env.GEMINI_API_KEY;
  });

  it('detects valid ADC credentials and selects google-adc when project is configured', () => {
    const adcFile = path.join(tmpDir, 'adc.json');
    process.env.GOOGLE_APPLICATION_CREDENTIALS = adcFile;
    expect(defaultAdcPath()).toBe(adcFile);
    expect(hasGoogleAdcCredentials()).toBe(false);

    fs.writeFileSync(adcFile, JSON.stringify({ type: 'authorized_user', client_id: 'test' }));
    expect(hasGoogleAdcCredentials()).toBe(true);

    config.setProviderCred('google', { accessMethod: 'google-adc', project: 'my-gcp-project', region: 'us-east1' });
    expect(googleAdcSelected()).toBe(true);

    const status = googleAuthStatus();
    expect(status).toMatchObject({
      accessMethod: 'google-adc',
      adcConfigured: true,
      project: 'my-gcp-project',
      location: 'us-east1',
    });
  });

  it('switches to api-key mode and reports status cleanly via CLI command', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    config.setProviderCred('google', { accessMethod: 'google-adc', project: 'proj-1' });

    await runGoogleAuthCommand(['api-key']);
    expect(config.getProviderCred('google').accessMethod).toBe('api-key');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('aistudio.google.com/apikey'));

    await runGoogleAuthCommand(['status']);
    const parsed = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(parsed.accessMethod).toBe('api-key');

    await runGoogleAuthCommand(['logout']);
    expect(config.getProviderCred('google').accessMethod).toBe('api-key');
  });

  it('supports `auth google adc --reuse` reading quota_project_id directly from ADC JSON', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const adcFile = path.join(tmpDir, 'adc.json');
    process.env.GOOGLE_APPLICATION_CREDENTIALS = adcFile;
    fs.writeFileSync(adcFile, JSON.stringify({
      type: 'authorized_user',
      client_id: 'test-client',
      quota_project_id: 'calliope-prod-gcp',
    }));

    await runGoogleAuthCommand(['adc', '--reuse', '--location', 'us-west1']);
    expect(googleAdcSelected()).toBe(true);
    const status = googleAuthStatus();
    expect(status).toMatchObject({
      accessMethod: 'google-adc',
      adcConfigured: true,
      adcType: 'authorized_user',
      quotaProject: 'calliope-prod-gcp',
      project: 'calliope-prod-gcp',
      location: 'us-west1',
    });
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('calliope-prod-gcp'));
  });

  it('rejects invalid auth google subcommands with usage error', async () => {
    await expect(runGoogleAuthCommand(['bogus'])).rejects.toThrow(GoogleAuthError);
    await expect(runGoogleAuthCommand(['status', 'extra'])).rejects.toThrow(GoogleAuthError);
  });
});
