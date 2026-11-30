import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { diagnoseProjectReadiness, formatProjectReadiness, runDoctor } from '../src/doctor.js';

describe('Wave C DX upgrades', () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('produces a structured local project readiness report', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'calliope-readiness-'));
    dirs.push(tmp);
    fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"demo"}\n');
    fs.writeFileSync(path.join(tmp, 'AGENTS.md'), '# Agents\n');
    fs.mkdirSync(path.join(tmp, '.calliope'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.calliope', 'brain.db'), '');

    const report = diagnoseProjectReadiness(tmp);
    expect(report.version).toBe(1);
    expect(report.type).toBe('project-readiness');
    expect(report.cwd).toBe(path.resolve(tmp));
    expect(report.git.isRepo).toBe(false);
    expect(report.workspace.manifests).toContain('package.json');
    expect(report.workspace.agentDocs).toContain('AGENTS.md');
    expect(report.workspace.hasCalliopeDir).toBe(true);
    expect(report.workspace.hasProjectBrain).toBe(true);
    expect(report.nextSteps.some(s => s.includes('git init'))).toBe(true);

    const formatted = formatProjectReadiness(report);
    expect(formatted).toContain('Project readiness:');
    expect(formatted).toContain('package.json');
    expect(formatted).toContain('AGENTS.md');
    expect(formatted).toContain('Project Brain: present');
  });

  it('supports `runDoctor(["project", "--json"])` cleanly', async () => {
    const writes: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    const code = await runDoctor(['project', '--json']);
    expect([0, 1]).toContain(code);
    const parsed = JSON.parse(writes.join('')) as { type: string; version: number };
    expect(parsed.type).toBe('project-readiness');
    expect(parsed.version).toBe(1);
  });

  it('prints focused subcommand help for `printHelp(topic)`', async () => {
    const prevNoAutorun = process.env.CALLIOPE_NO_AUTORUN;
    process.env.CALLIOPE_NO_AUTORUN = '1';
    try {
      const { printHelp } = await import('../src/bin.js');
      const logs: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });

      printHelp('auth');
      expect(logs[0]).toContain('calliope auth');
      expect(logs[0]).toContain('calliope auth google adc|login');
      expect(logs[0]).not.toContain('ENVIRONMENT VARIABLES');

      logs.length = 0;
      printHelp('doctor');
      expect(logs[0]).toContain('calliope doctor project');

      logs.length = 0;
      printHelp();
      expect(logs[0]).toContain('ENVIRONMENT VARIABLES');
      expect(logs[0]).toContain('calliope help <command>');
    } finally {
      if (prevNoAutorun === undefined) delete process.env.CALLIOPE_NO_AUTORUN;
      else process.env.CALLIOPE_NO_AUTORUN = prevNoAutorun;
    }
  });
});
