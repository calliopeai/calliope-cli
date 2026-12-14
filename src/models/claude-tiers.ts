import type { ModelInfo } from './index.js';

export const CLAUDE_TIERS = ['haiku', 'sonnet', 'opus'] as const;
export type ClaudeTier = (typeof CLAUDE_TIERS)[number];

/** Normalize a Claude tier name (`haiku`, `sonnet`, `opus`), or undefined if not a tier. */
export function normalizeClaudeTier(value: string | undefined | null): ClaudeTier | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  return (CLAUDE_TIERS as readonly string[]).includes(normalized) ? (normalized as ClaudeTier) : undefined;
}

/** True when `value` is a Claude tier name (`haiku`, `sonnet`, `opus`). */
export function isClaudeTier(value: string | undefined | null): value is ClaudeTier {
  return normalizeClaudeTier(value) !== undefined;
}

interface ParsedClaudeTierModel {
  isProfile: boolean;
  hasExtraColon: boolean;
  major: number;
  minor: number;
  rollingRank: number;
  date: number;
  bedrockRev: number;
  geoRank: number;
}

function bedrockGeoRank(geoPrefix: string, region: string): number {
  const r = region.toLowerCase();
  if (r.startsWith('eu-')) {
    if (geoPrefix === 'eu') return 4;
    if (geoPrefix === 'global') return 3;
    if (geoPrefix === 'us') return 2;
    return geoPrefix ? 1 : 0;
  }
  if (r.startsWith('ap-')) {
    if (geoPrefix === 'apac' || geoPrefix === 'ap') return 4;
    if (geoPrefix === 'jp') return 3;
    if (geoPrefix === 'global') return 2;
    return geoPrefix ? 1 : 0;
  }
  if (geoPrefix === 'us') return 4;
  if (geoPrefix === 'global') return 3;
  if (geoPrefix === 'eu') return 2;
  return geoPrefix ? 1 : 0;
}

function parseClaudeTierModel(
  modelId: string,
  tier: ClaudeTier,
  provider: 'anthropic' | 'bedrock',
  bedrockRegion: string,
): ParsedClaudeTierModel | null {
  let core: string;
  let isProfile = false;
  let geoPrefix = '';

  if (provider === 'bedrock') {
    const profileMatch = /^([a-z0-9-]+)\.anthropic\.(claude-.+)$/i.exec(modelId);
    if (profileMatch) {
      isProfile = true;
      geoPrefix = profileMatch[1]!.toLowerCase();
      core = profileMatch[2]!.toLowerCase();
    } else {
      const foundationMatch = /^anthropic\.(claude-.+)$/i.exec(modelId);
      if (!foundationMatch) return null;
      core = foundationMatch[1]!.toLowerCase();
    }
  } else {
    if (!modelId.toLowerCase().startsWith('claude-')) return null;
    core = modelId.toLowerCase();
  }

  const hasExtraColon = /:\d+:.+$/.test(core);
  const revMatch = /-v(\d+)(?::\d+)*(?::.*)?$/.exec(core);
  const bedrockRev = revMatch ? Number(revMatch[1]) : 0;
  const stripped = core.replace(/-v\d+(?::.*)?$/, '');

  const modern = new RegExp(`^claude-${tier}-(\\d+)(?:-(\\d{1,2})(?=-|$))?(?:-(\\d{8})(?=-|$))?(?:-(.+))?$`).exec(stripped);
  const legacy = !modern
    ? new RegExp(`^claude-(\\d+)(?:-(\\d{1,2})(?=-|$))?-${tier}(?:-(\\d{8})(?=-|$))?(?:-(.+))?$`).exec(stripped)
    : null;
  const match = modern ?? legacy;
  if (!match) return null;

  const major = Number(match[1]);
  const minor = match[2] ? Number(match[2]) : 0;
  const date = match[3] ? Number(match[3]) : 0;
  const suffix = match[4] ?? '';
  const rollingRank = !date && !suffix ? 3 : suffix === 'latest' ? 2 : date > 0 ? 1 : 0;

  return {
    isProfile,
    hasExtraColon,
    major,
    minor,
    rollingRank,
    date,
    bedrockRev,
    geoRank: provider === 'bedrock' ? bedrockGeoRank(geoPrefix, bedrockRegion) : 0,
  };
}

/** True when `modelId` belongs to the given Claude tier on Anthropic or Bedrock. */
export function matchesClaudeTier(modelId: string, tier: ClaudeTier, provider: 'anthropic' | 'bedrock' = 'anthropic'): boolean {
  return parseClaudeTierModel(modelId, tier, provider, 'us-east-1') !== null;
}

/** Return discovered models in the requested Claude tier ranked newest-first (without mutating input). */
export function rankClaudeTierModels(
  models: readonly ModelInfo[],
  tier: ClaudeTier,
  provider: 'anthropic' | 'bedrock',
  bedrockRegion = 'us-east-1',
): ModelInfo[] {
  const ranked: Array<{ model: ModelInfo; parsed: ParsedClaudeTierModel; index: number }> = [];
  for (let index = 0; index < models.length; index++) {
    const model = models[index]!;
    if (model.capabilities?.chat === false) continue;
    const parsed = parseClaudeTierModel(model.id, tier, provider, bedrockRegion);
    if (parsed) ranked.push({ model, parsed, index });
  }
  ranked.sort((a, b) =>
    Number(b.parsed.isProfile) - Number(a.parsed.isProfile)
    || Number(!b.parsed.hasExtraColon) - Number(!a.parsed.hasExtraColon)
    || b.parsed.major - a.parsed.major
    || b.parsed.minor - a.parsed.minor
    || b.parsed.rollingRank - a.parsed.rollingRank
    || b.parsed.date - a.parsed.date
    || b.parsed.bedrockRev - a.parsed.bedrockRev
    || b.parsed.geoRank - a.parsed.geoRank
    || a.index - b.index
  );
  return ranked.map(entry => entry.model);
}

/** Resolve a Claude tier name (`haiku`, `sonnet`, `opus`) to the newest discovered model. */
export function resolveClaudeTierModel(
  models: readonly ModelInfo[],
  tier: ClaudeTier,
  provider: 'anthropic' | 'bedrock',
  bedrockRegion = 'us-east-1',
): ModelInfo | undefined {
  return rankClaudeTierModels(models, tier, provider, bedrockRegion)[0];
}
