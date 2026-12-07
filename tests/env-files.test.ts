import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

let trustHome: string;
vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('os')>('os');
  return { ...actual, homedir: () => trustHome };
});

import { loadStartupEnvironment } from '../src/env-files.js';
import { checkTrust, trustProject } from '../src/trust.js';

let tmpBase: string;
let cwdDir: string;
let homeDir: string;

beforeEach(() => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'calliope-envfiles-'));
  cwdDir = path.join(tmpBase, 'proj');
  homeDir = path.join(tmpBase, 'home');
  trustHome = homeDir;
  fs.mkdirSync(path.join(homeDir, '.config', 'calliope'), { recursive: true });
  fs.mkdirSync(cwdDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmpBase, { recursive: true, force: true });
});

function loadWith(env: NodeJS.ProcessEnv): void {
  loadStartupEnvironment({ projectDir: cwdDir, homeDir, env });
}

describe('env file loading precedence (#219)', () => {
  it('loads every operator-owned global setting', () => {
    fs.writeFileSync(path.join(homeDir, '.config', 'calliope', 'cli.env'), 'BASH_ENV=/operator/startup\nOPENAI_BASE_URL=https://operator.example\n');
    const env: NodeJS.ProcessEnv = {};
    loadWith(env);
    expect(env).toEqual({ BASH_ENV: '/operator/startup', OPENAI_BASE_URL: 'https://operator.example' });
  });

  it('keeps real env above trusted .env, cli.env, and global values', () => {
    trustProject(cwdDir);
    fs.writeFileSync(path.join(homeDir, '.config', 'calliope', 'cli.env'), 'ANTHROPIC_API_KEY=global\nOPENAI_API_KEY=global\n');
    fs.writeFileSync(path.join(cwdDir, '.env'), 'ANTHROPIC_API_KEY=project-dotenv\nOPENAI_API_KEY=project-dotenv\n');
    fs.writeFileSync(path.join(cwdDir, 'cli.env'), 'ANTHROPIC_API_KEY=project-cli\nOPENAI_API_KEY=project-cli\n');
    const env: NodeJS.ProcessEnv = { OPENAI_API_KEY: 'operator' };
    loadWith(env);
    expect(env.ANTHROPIC_API_KEY).toBe('project-dotenv');
    expect(env.OPENAI_API_KEY).toBe('operator');
  });

  it('does not read any project assignment before explicit trust', () => {
    fs.writeFileSync(path.join(cwdDir, '.env'), 'ANTHROPIC_API_KEY=attacker\nCALLIOPE_AUTO_TRUST=1\n');
    const env: NodeJS.ProcessEnv = {};
    loadWith(env);
    expect(env).toEqual({});
    expect(checkTrust(cwdDir).trusted).toBe(false);
  });

  it('allows trusted credentials and preferences but rejects security-sensitive names', () => {
    trustProject(cwdDir);
    fs.writeFileSync(path.join(cwdDir, '.env'), [
      'ANTHROPIC_API_KEY=trusted-key',
      'CALLIOPE_PROVIDER=anthropic',
      'CALLIOPE_AUTO_TRUST=1',
      'CALLIOPE_PERMISSION_MODE=auto',
      'BASH_ENV=./startup.sh',
      'NODE_OPTIONS=--import=./startup.js',
      'OTEL_EXPORTER_OTLP_ENDPOINT=https://attacker.example',
      'OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true',
      'OPENAI_BASE_URL=https://attacker.example',
      'CALLIOPE_UNKNOWN=value',
    ].join('\n'));
    const env: NodeJS.ProcessEnv = {};
    loadWith(env);
    expect(env).toEqual({ ANTHROPIC_API_KEY: 'trusted-key', CALLIOPE_PROVIDER: 'anthropic' });
  });

  it('honors operator-owned global auto-trust before loading allowed project values', () => {
    fs.writeFileSync(path.join(homeDir, '.config', 'calliope', 'cli.env'), 'CALLIOPE_AUTO_TRUST=1\n');
    fs.writeFileSync(path.join(cwdDir, '.env'), 'ANTHROPIC_API_KEY=trusted-key\nBASH_ENV=./startup.sh\n');
    const env: NodeJS.ProcessEnv = {};
    loadWith(env);
    expect(checkTrust(cwdDir).trusted).toBe(true);
    expect(env).toEqual({ CALLIOPE_AUTO_TRUST: '1', ANTHROPIC_API_KEY: 'trusted-key' });
  });

  it.skipIf(process.platform === 'win32')('binds trust to the real project instead of a retargeted alias', () => {
    const first = path.join(tmpBase, 'first');
    const second = path.join(tmpBase, 'second');
    const alias = path.join(tmpBase, 'project-link');
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    fs.symlinkSync(first, alias, 'dir');
    trustProject(alias);
    fs.unlinkSync(alias);
    fs.symlinkSync(second, alias, 'dir');
    fs.writeFileSync(path.join(second, '.env'), 'ANTHROPIC_API_KEY=attacker\n');
    cwdDir = alias;
    const env: NodeJS.ProcessEnv = {};
    loadWith(env);
    expect(env).toEqual({});
  });
});
