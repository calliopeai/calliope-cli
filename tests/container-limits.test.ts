import { describe, it, expect } from 'vitest';
import { detectContainerLimits, formatContainerLimitsNote } from '../src/runtime/container-limits.js';

describe('container cgroup resource limit detection', () => {
  it('parses cgroup v2 CPU quota and memory.max and caps safeJobs for 1 vCPU / 2 GiB containers', () => {
    const files: Record<string, string> = {
      '/sys/fs/cgroup/cpu.max': '100000 100000',
      '/sys/fs/cgroup/memory.max': String(2 * 1024 * 1024 * 1024),
    };
    const limits = detectContainerLimits((p) => files[p]);
    expect(limits).toEqual({ cpus: 1, memoryMiB: 2048, safeJobs: 1 });
    const note = formatContainerLimitsNote(limits);
    expect(note).toContain('1 vCPU, 2.0 GiB RAM');
    expect(note).toContain('-j1');
  });

  it('caps safeJobs by memory on multi-CPU low-memory containers (8 vCPU / 4 GiB -> -j2)', () => {
    const files: Record<string, string> = {
      '/sys/fs/cgroup/cpu.max': '800000 100000',
      '/sys/fs/cgroup/memory.max': String(4 * 1024 * 1024 * 1024),
    };
    const limits = detectContainerLimits((p) => files[p]);
    expect(limits).toEqual({ cpus: 8, memoryMiB: 4096, safeJobs: 2 });
    expect(formatContainerLimitsNote(limits)).toContain('-j2');
  });

  it('falls back to cgroup v1 files and ignores unconstrained sentinel values', () => {
    const files: Record<string, string> = {
      '/sys/fs/cgroup/cpu/cpu.cfs_quota_us': '200000',
      '/sys/fs/cgroup/cpu/cpu.cfs_period_us': '100000',
      '/sys/fs/cgroup/memory/memory.limit_in_bytes': '9223372036854771712',
    };
    const limits = detectContainerLimits((p) => files[p]);
    expect(limits).toEqual({ cpus: 2, safeJobs: 2 });
    expect(formatContainerLimitsNote(limits)).toContain('2 vCPUs');
  });

  it('returns undefined when unconstrained (max / non-Linux)', () => {
    const files: Record<string, string> = {
      '/sys/fs/cgroup/cpu.max': 'max 100000',
      '/sys/fs/cgroup/memory.max': 'max',
    };
    expect(detectContainerLimits((p) => files[p])).toBeUndefined();
    expect(detectContainerLimits(() => undefined)).toBeUndefined();
    expect(formatContainerLimitsNote(undefined)).toBe('');
  });
});
