/**
 * Calliope CLI On-Boot Living-ASCII Splash & Editorial Header
 *
 * Inspired by Calliope's living-ASCII brand identity:
 *   - 3-stop brand gradient: #4086dd (blue) -> #3abced (cyan) -> #0af0cf (teal)
 *   - Left-to-right staggered scramble-to-resolve animation (~520ms, skippable)
 *   - Responsive layout: Emblem + Wordmark + Muse tablet (wide), Emblem + Wordmark
 *     (standard), or compact 2-line badge (narrow)
 *   - Zero cold-start regression: never animates in non-TTY, CI, NO_COLOR, or
 *     when CALLIOPE_NO_SPLASH=1.
 */

import { colorDepth, sgr, type ColorDepth } from '../hud/terminal-theme.js';

export const BRAND_COLORS = {
  primary: '#4086dd',
  accent: '#3abced',
  teal: '#0af0cf',
  text: '#e6e8ee',
  muted: '#7d8496',
  divider: '#3b4661',
  shadow: '#284d8a',
} as const;

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const HIDE_CURSOR = '\x1b[?25l';
const SHOW_CURSOR = '\x1b[?25h';

const SCRAMBLE_CHARS = '01/\\|_<>[]{}*+:=~^#%&@◈◇·';

// 6-row geometric Calliope emblem (ring + inner chevron peak + teal crescent)
// Zone map per character: R = ring, P = peak, T = teal crescent, ' ' = empty
const EMBLEM_ART = [
  '   ▄▄████▄▄   ',
  ' ▄█▀  ▄▄  ▀█▄ ',
  '██   ▄██▄   ██',
  '██  █▀  ▀█  ██',
  ' ▀█▄      ▄█▀ ',
  '   ▀▀████▀▀   ',
];

const EMBLEM_ZONES = [
  '   RRRRRRRR   ',
  ' RRR  PP  RRR ',
  'RR   PPPP   TT',
  'RR  PP  PP  TT',
  ' RRR      TTT ',
  '   RRTTTTTT   ',
];

// 6-row CALLIOPE wordmark (exact 60-col width)
const WORDMARK_ART = [
  ' ██████╗ █████╗ ██╗     ██╗     ██╗ ██████╗ ██████╗ ███████╗',
  '██╔════╝██╔══██╗██║     ██║     ██║██╔═══██╗██╔══██╗██╔════╝',
  '██║     ███████║██║     ██║     ██║██║   ██║██████╔╝█████╗  ',
  '██║     ██╔══██║██║     ██║     ██║██║   ██║██╔═══╝ ██╔══╝  ',
  '╚██████╗██║  ██║███████╗███████╗██║╚██████╔╝██║     ███████╗',
  ' ╚═════╝╚═╝  ╚═╝╚══════╝╚══════╝╚═╝ ╚═════╝ ╚═╝     ╚══════╝',
];

// 6-row high-resolution Unicode Braille rendering of the Calliope Muse & Tablet
// (rasterized directly from the Calliope Muse sculpture; 2x4 subpixels per cell).
// Empty braille cells (U+2800) are rendered as spaces for crisp alignment.
const MUSE_ART = [
  '      ⠷⢵⣕⣅⢊⢐⠆   ',
  '      ⠈⠙⠏⡮⣗⣆⣀   ',
  '     ⣠⢲⡼⣲⣿⣾⢟⣏⣳⣕⠄',
  '⠐⢖⣄⢀⣰⡯⣾⡯⣯⣷⢿⢝⣼⢞⡮⠊',
  ' ⢴⢑⢧⣻⢼⣕⣏⡗⡏⡎⣞⢯⡯⠍⡆',
  '  ⠈⠊⢊⢌⢢⢣⢫⡛⡛⠟⠯⡫⠪⠃',
];

const SHADOW_CHARS = new Set(['╗', '╔', '═', '║', '╚', '╝']);

export interface BootSplashOptions {
  /** Terminal column width (defaults to process.stdout.columns || 80). */
  width?: number;
  /** Override detected color depth (useful for tests & HTML preview). */
  depth?: ColorDepth;
  /** Show the stippled Muse & tablet motif on wide terminals (default: true). */
  showMuse?: boolean;
}

export interface BootFooterOptions {
  version: string;
  provider: string;
  model: string;
  providerNote?: string;
  branch?: string;
  tagline?: string;
  width?: number;
  depth?: ColorDepth;
}

interface RGB {
  r: number;
  g: number;
  b: number;
}

function hexToRgb(hex: string): RGB {
  const clean = hex.replace('#', '');
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}

function rgbToHex({ r, g, b }: RGB): string {
  const h = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

function lerpRgb(a: RGB, b: RGB, t: number): RGB {
  const clamped = Math.max(0, Math.min(1, t));
  return {
    r: a.r + (b.r - a.r) * clamped,
    g: a.g + (b.g - a.g) * clamped,
    b: a.b + (b.b - a.b) * clamped,
  };
}

const C_PRIMARY = hexToRgb(BRAND_COLORS.primary);
const C_ACCENT = hexToRgb(BRAND_COLORS.accent);
const C_TEAL = hexToRgb(BRAND_COLORS.teal);

/** 3-stop horizontal brand gradient: #4086dd -> #3abced -> #0af0cf. */
export function brandGradientHex(t: number): string {
  const clamped = Math.max(0, Math.min(1, t));
  if (clamped <= 0.55) {
    return rgbToHex(lerpRgb(C_PRIMARY, C_ACCENT, clamped / 0.55));
  }
  return rgbToHex(lerpRgb(C_ACCENT, C_TEAL, (clamped - 0.55) / 0.45));
}

function fg(hex: string, depth: ColorDepth): string {
  if (depth === 'none') return '';
  return sgr(hex, depth, 'fg');
}

function hash2(x: number, y: number): number {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

interface CompositeCell {
  ch: string;
  hex: string;
  bold?: boolean;
  dim?: boolean;
}

function buildStandardGrid(includeMuse: boolean): CompositeCell[][] {
  const rows = WORDMARK_ART.length;
  const grid: CompositeCell[][] = [];

  for (let r = 0; r < rows; r++) {
    const row: CompositeCell[] = [];
    // 2-space left margin
    row.push({ ch: ' ', hex: '' }, { ch: ' ', hex: '' });

    // 1) Emblem
    const embLine = EMBLEM_ART[r] ?? '';
    const embZone = EMBLEM_ZONES[r] ?? '';
    for (let c = 0; c < embLine.length; c++) {
      const ch = embLine[c]!;
      const z = embZone[c] ?? ' ';
      let hex: string = BRAND_COLORS.primary;
      let bold = false;
      if (z === 'P') {
        hex = BRAND_COLORS.text;
        bold = true;
      } else if (z === 'T') {
        hex = BRAND_COLORS.teal;
        bold = true;
      } else if (z === 'R') {
        hex = brandGradientHex(c / Math.max(1, embLine.length - 1) * 0.5);
      }
      row.push({ ch, hex, bold });
    }

    // 2-space gap
    row.push({ ch: ' ', hex: '' }, { ch: ' ', hex: '' });

    // 2) Wordmark
    const wordLine = WORDMARK_ART[r] ?? '';
    const wordLen = Math.max(1, wordLine.length - 1);
    for (let c = 0; c < wordLine.length; c++) {
      const ch = wordLine[c]!;
      if (ch === ' ') {
        row.push({ ch: ' ', hex: '' });
      } else if (SHADOW_CHARS.has(ch)) {
        row.push({ ch, hex: BRAND_COLORS.shadow, dim: true });
      } else {
        row.push({ ch, hex: brandGradientHex(c / wordLen) });
      }
    }

    // 3) Optional high-res Braille Muse & glowing teal tablet on wide terminals
    if (includeMuse) {
      row.push({ ch: ' ', hex: '' }, { ch: ' ', hex: '' }, { ch: ' ', hex: '' });
      const museLine = MUSE_ART[r] ?? '';
      const museCols = Math.max(1, museLine.length - 1);
      const v = r / Math.max(1, rows - 1);
      for (let c = 0; c < museLine.length; c++) {
        const ch = museLine[c]!;
        if (ch === ' ' || ch === '\u2800') {
          row.push({ ch: ' ', hex: '' });
          continue;
        }
        const u = c / museCols;
        // Glowing teal tablet hotspot (lower-left of sculpture, matching calliope-intro.html)
        const hd = Math.hypot(u - 0.16, v - 0.72);
        if (hd < 0.28) {
          row.push({ ch, hex: BRAND_COLORS.teal, bold: hd < 0.18 });
        } else {
          // Classical blue -> cyan -> soft highlight across the sculpture
          const t = Math.min(1, (1 - u) * 0.65 + (1 - v) * 0.25);
          row.push({ ch, hex: brandGradientHex(t) });
        }
      }
    }

    grid.push(row);
  }

  return grid;
}

/**
 * Render a single frame of the Calliope living-ASCII boot splash.
 *
 * @param options Layout and color depth options
 * @param progress Animation progress in [0, 1] (1 = final crisp resolved state)
 */
export function renderBootSplashFrame(
  options: BootSplashOptions = {},
  progress: number = 1,
): string[] {
  const width = options.width ?? (process.stdout.columns || 80);
  const depth = options.depth ?? colorDepth();
  const p = Math.max(0, Math.min(1, progress));
  const useColor = depth !== 'none';

  // Narrow terminal fallback (< 78 cols): crisp 2-line emblem + wordmark badge
  if (width < 78) {
    const badge = '◈ CALLIOPE';
    const resolved = p >= 1
      ? badge
      : badge
          .split('')
          .map((ch, idx) => {
            if (ch === ' ') return ' ';
            const thresh = idx / badge.length;
            if (p >= thresh + 0.15) return ch;
            const scIdx = Math.floor((hash2(idx, Math.floor(p * 20)) * SCRAMBLE_CHARS.length)) % SCRAMBLE_CHARS.length;
            return SCRAMBLE_CHARS[scIdx]!;
          })
          .join('');
    if (!useColor) {
      return [`  ${resolved}`, '  Secure Private Intelligence'];
    }
    const line1 = `  ${fg(BRAND_COLORS.teal, depth)}${BOLD}${resolved.slice(0, 1)}${RESET}${fg(BRAND_COLORS.accent, depth)}${BOLD}${resolved.slice(1)}${RESET}`;
    const line2 = `  ${fg(BRAND_COLORS.muted, depth)}Secure Private Intelligence${RESET}`;
    return [line1, line2];
  }

  const includeMuse = (options.showMuse ?? true) && width >= 98;
  const grid = buildStandardGrid(includeMuse);
  const totalCols = grid[0]?.length ?? 1;
  const tick = Math.floor(p * 30);

  return grid.map((row, rIdx) => {
    let out = '';
    for (let cIdx = 0; cIdx < row.length; cIdx++) {
      const cell = row[cIdx]!;
      if (cell.ch === ' ') {
        out += ' ';
        continue;
      }

      if (p >= 1) {
        if (!useColor) {
          out += cell.ch;
        } else {
          const prefix = `${cell.bold ? BOLD : ''}${cell.dim ? DIM : ''}${fg(cell.hex, depth)}`;
          out += `${prefix}${cell.ch}${RESET}`;
        }
        continue;
      }

      // Left-to-right staggered reveal with deterministic organic jitter
      const u = cIdx / Math.max(1, totalCols - 1);
      const jitter = hash2(cIdx, rIdx) * 0.22;
      const startAt = u * 0.62 + jitter * 0.55;
      const lockAt = startAt + 0.20;

      if (p < startAt) {
        // Subtle ambient dot field before wave reaches this column
        if (hash2(cIdx + tick, rIdx) > 0.92) {
          out += useColor ? `${fg(BRAND_COLORS.divider, depth)}·${RESET}` : '·';
        } else {
          out += ' ';
        }
      } else if (p < lockAt) {
        // Active scramble wavefront in electric teal / cyan
        const scIdx = Math.floor(hash2(cIdx + tick * 3, rIdx + tick) * SCRAMBLE_CHARS.length) % SCRAMBLE_CHARS.length;
        const glyph = SCRAMBLE_CHARS[scIdx]!;
        if (!useColor) {
          out += glyph;
        } else {
          const waveHex = (lockAt - p) < 0.08 ? BRAND_COLORS.teal : BRAND_COLORS.accent;
          out += `${fg(waveHex, depth)}${glyph}${RESET}`;
        }
      } else {
        // Locked into final glyph
        if (!useColor) {
          out += cell.ch;
        } else {
          const prefix = `${cell.bold ? BOLD : ''}${cell.dim ? DIM : ''}${fg(cell.hex, depth)}`;
          out += `${prefix}${cell.ch}${RESET}`;
        }
      }
    }
    return out;
  });
}

/**
 * Render the editorial boot footer (hairline divider, teal status dot,
 * version/provider/model line, and quiet BROCS / keybinding hints).
 */
export function renderBootFooter(options: BootFooterOptions): string[] {
  const width = Math.max(40, options.width ?? (process.stdout.columns || 80));
  const depth = options.depth ?? colorDepth();
  const useColor = depth !== 'none';
  const ruleWidth = Math.min(width - 4, 92);
  const rule = '─'.repeat(Math.max(20, ruleWidth));

  const providerSpec = `${options.provider}:${options.model}${options.providerNote ?? ''}`;
  const branchSegment = options.branch ? `  ·  ${options.branch}` : '';
  const tagline = options.tagline || 'SECURE PRIVATE INTELLIGENCE';
  const hints = '/help · /panel · Shift+Tab mode · Esc exit';

  if (!useColor) {
    const lines = [
      `  ${rule}`,
      `  * CALLIOPE // v${options.version}  |  ${providerSpec}${branchSegment}`,
      `  ${tagline}  |  ${hints}`,
    ];
    return lines;
  }

  const cDivider = fg(BRAND_COLORS.divider, depth);
  const cTeal = fg(BRAND_COLORS.teal, depth);
  const cAccent = fg(BRAND_COLORS.accent, depth);
  const cText = fg(BRAND_COLORS.text, depth);
  const cMuted = fg(BRAND_COLORS.muted, depth);

  const lineRule = `  ${cDivider}${rule}${RESET}`;
  const lineStatus =
    `  ${cTeal}●${RESET} ` +
    `${cText}${BOLD}CALLIOPE${RESET} ` +
    `${cMuted}//${RESET} ` +
    `${cText}v${options.version}${RESET}  ` +
    `${cDivider}·${RESET}  ` +
    `${cAccent}${providerSpec}${RESET}` +
    (options.branch ? `  ${cDivider}·${RESET}  ${cMuted}${options.branch}${RESET}` : '');

  // Right-align hints when wide enough, otherwise join with a subtle divider
  const plainLeft = tagline.length;
  const plainRight = hints.length;
  const gap = ruleWidth - plainLeft - plainRight;
  const lineHints = gap >= 4
    ? `  ${cMuted}${tagline}${' '.repeat(gap)}${hints}${RESET}`
    : `  ${cMuted}${tagline}  ·  ${hints}${RESET}`;

  return [lineRule, lineStatus, lineHints];
}

/**
 * Whether the on-boot scramble-to-resolve animation should run.
 * Always disabled for pipes, CI, NO_COLOR, CALLIOPE_NO_SPLASH=1, or none color depth.
 */
export function shouldAnimateBootSplash(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!process.stdout.isTTY) return false;
  if (env.CI || env.NO_COLOR || env.CALLIOPE_NO_SPLASH === '1') return false;
  if (colorDepth() === 'none') return false;
  return true;
}

/**
 * Play the living-ASCII boot splash to stdout (pre-Ink).
 * Runs in ~520ms on interactive TTYs, skippable on any keypress,
 * or prints the crisp static final frame instantaneously otherwise.
 */
export async function playBootSplash(
  options: BootSplashOptions = {},
  footer?: BootFooterOptions,
): Promise<void> {
  const animate = shouldAnimateBootSplash();
  const width = options.width ?? (process.stdout.columns || 80);
  const depth = options.depth ?? colorDepth();

  process.stdout.write('\n');

  if (!animate) {
    const finalLines = renderBootSplashFrame({ ...options, width, depth }, 1);
    for (const line of finalLines) {
      process.stdout.write(`${line}\n`);
    }
  } else {
    const totalFrames = 16;
    const frameMs = 32; // ~512ms total
    let skipped = false;
    let onKey: (() => void) | undefined;
    const stdin = process.stdin;
    const canListen = Boolean(stdin.isTTY && typeof stdin.setRawMode === 'function');
    const prevRaw = canListen ? Boolean((stdin as NodeJS.ReadStream).isRaw) : false;

    if (canListen) {
      try {
        (stdin as NodeJS.ReadStream).setRawMode(true);
        stdin.resume();
        onKey = () => { skipped = true; };
        stdin.once('data', onKey);
      } catch {
        // Ignore raw mode failures on exotic terminals
      }
    }

    let renderedRows = 0;
    process.stdout.write(HIDE_CURSOR);
    try {
      for (let i = 1; i <= totalFrames; i++) {
        const progress = skipped || i === totalFrames ? 1 : i / totalFrames;
        const lines = renderBootSplashFrame({ ...options, width, depth }, progress);

        if (renderedRows > 0) {
          process.stdout.write(`\x1b[${renderedRows}A`);
        }
        for (const line of lines) {
          process.stdout.write(`\r\x1b[2K${line}\n`);
        }
        renderedRows = lines.length;

        if (skipped || i === totalFrames) break;
        await new Promise(resolve => setTimeout(resolve, frameMs));
      }
    } finally {
      process.stdout.write(SHOW_CURSOR);
      if (canListen) {
        try {
          if (onKey) stdin.off('data', onKey);
          (stdin as NodeJS.ReadStream).setRawMode(prevRaw);
          if (!prevRaw) stdin.pause();
        } catch {
          // Ignore restore errors
        }
      }
    }
  }

  if (footer) {
    process.stdout.write('\n');
    const footerLines = renderBootFooter({ ...footer, width, depth });
    for (const line of footerLines) {
      process.stdout.write(`${line}\n`);
    }
  }
  process.stdout.write('\n');
}
