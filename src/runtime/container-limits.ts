import * as fs from 'fs';

export interface ContainerResourceLimits {
  /** Effective CPU count from cgroup v2/v1 quota, when constrained. */
  cpus?: number;
  /** Effective memory limit in MiB from cgroup v2/v1, when constrained. */
  memoryMiB?: number;
  /** Recommended safe parallelism (-j) to avoid cgroup OOM kills during native builds. */
  safeJobs: number;
}

type FileReader = (filePath: string) => string | undefined;

const defaultReadFile: FileReader = (filePath) => {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return undefined;
  }
};

// Ignore unrealistic kernel sentinel limits (e.g. 2^63-4096 in cgroup v1 when unconstrained).
const MAX_PLAUSIBLE_MEMORY_BYTES = 1024 * 1024 * 1024 * 1024; // 1 TiB

/**
 * Inspect Linux cgroup v2 (with v1 fallback) CPU and memory limits.
 * Returns undefined when no cgroup resource cap is detected.
 */
export function detectContainerLimits(readFile: FileReader = defaultReadFile): ContainerResourceLimits | undefined {
  let cpus: number | undefined;
  let memoryMiB: number | undefined;

  // 1. CPU limit: cgroup v2 (/sys/fs/cgroup/cpu.max -> "<quota> <period>")
  const cpuMax = readFile('/sys/fs/cgroup/cpu.max');
  if (cpuMax) {
    const [quotaStr, periodStr] = cpuMax.split(/\s+/);
    const quota = quotaStr && quotaStr !== 'max' ? Number(quotaStr) : NaN;
    const period = periodStr ? Number(periodStr) : NaN;
    if (Number.isFinite(quota) && quota > 0 && Number.isFinite(period) && period > 0) {
      cpus = Math.max(1, Math.floor(quota / period));
    }
  } else {
    // cgroup v1 fallback
    const quotaStr = readFile('/sys/fs/cgroup/cpu/cpu.cfs_quota_us');
    const periodStr = readFile('/sys/fs/cgroup/cpu/cpu.cfs_period_us');
    const quota = quotaStr ? Number(quotaStr) : NaN;
    const period = periodStr ? Number(periodStr) : NaN;
    if (Number.isFinite(quota) && quota > 0 && Number.isFinite(period) && period > 0) {
      cpus = Math.max(1, Math.floor(quota / period));
    }
  }

  // 2. Memory limit: cgroup v2 (/sys/fs/cgroup/memory.max) or v1 fallback
  const memRaw = readFile('/sys/fs/cgroup/memory.max') ?? readFile('/sys/fs/cgroup/memory/memory.limit_in_bytes');
  if (memRaw && memRaw !== 'max') {
    const bytes = Number(memRaw);
    if (Number.isFinite(bytes) && bytes > 0 && bytes < MAX_PLAUSIBLE_MEMORY_BYTES) {
      memoryMiB = Math.max(1, Math.floor(bytes / (1024 * 1024)));
    }
  }

  if (cpus === undefined && memoryMiB === undefined) return undefined;

  // Native compilers (g++/clang++/rustc/coqc/ocamlopt) routinely peak at ~1-1.5 GiB per worker.
  const memJobs = memoryMiB !== undefined ? Math.max(1, Math.floor(memoryMiB / 1536)) : undefined;
  const safeJobs = Math.max(1, Math.min(cpus ?? memJobs ?? 1, memJobs ?? cpus ?? 1));

  return {
    ...(cpus !== undefined ? { cpus } : {}),
    ...(memoryMiB !== undefined ? { memoryMiB } : {}),
    safeJobs,
  };
}

/**
 * Format a concise container-limit advisory for system prompts when cgroup caps exist.
 */
export function formatContainerLimitsNote(limits?: ContainerResourceLimits): string {
  if (!limits) return '';
  const parts: string[] = [];
  if (limits.cpus !== undefined) {
    parts.push(`${limits.cpus} vCPU${limits.cpus === 1 ? '' : 's'}`);
  }
  if (limits.memoryMiB !== undefined) {
    const gib = limits.memoryMiB / 1024;
    parts.push(gib >= 1 ? `${gib.toFixed(1)} GiB RAM` : `${limits.memoryMiB} MiB RAM`);
  }
  return ` Container cgroup limits: ${parts.join(', ')}. Note that nproc reports host cores rather than your cgroup quota; cap parallel builds and compilers (make -j, opam -j, cargo -j, cmake --build -j) to -j${limits.safeJobs} to prevent cgroup OOM kills.`;
}
