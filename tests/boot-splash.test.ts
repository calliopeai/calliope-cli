import { describe, it, expect } from 'vitest';
import {
  BRAND_COLORS,
  brandGradientHex,
  renderBootSplashFrame,
  renderBootFooter,
  shouldAnimateBootSplash,
} from '../src/ui/boot-splash.js';

function stripAnsi(input: string): string {
  return input.replace(/\x1b\[[0-9;]*m/g, '');
}

describe('boot-splash', () => {
  it('interpolates the 3-stop brand gradient from primary blue to cyan to electric teal', () => {
    expect(brandGradientHex(0)).toBe(BRAND_COLORS.primary);
    expect(brandGradientHex(0.55)).toBe(BRAND_COLORS.accent);
    expect(brandGradientHex(1)).toBe(BRAND_COLORS.teal);
  });

  it('renders wide layout with Emblem, CALLIOPE AI™ wordmark', () => {
    const lines = renderBootSplashFrame({ width: 110, depth: 'truecolor' }, 1);
    expect(lines).toHaveLength(6);
    const plain = lines.map(stripAnsi).join('\n');
    expect(plain).toContain('▄▄████▄▄');
    expect(plain).toContain('™');
    expect(lines.join('\n')).toContain('\x1b[38;2;');
  });

  it('renders standard layout with CALLIOPE AI™ without emblem when width is 84', () => {
    const lines = renderBootSplashFrame({ width: 84, depth: 'truecolor' }, 1);
    expect(lines).toHaveLength(6);
    const plain = lines.map(stripAnsi).join('\n');
    expect(plain).toContain('™');
    expect(plain).not.toContain('▄▄████▄▄');
  });

  it('renders compact 2-line badge on narrow terminals (< 78 cols)', () => {
    const lines = renderBootSplashFrame({ width: 64, depth: 'truecolor' }, 1);
    expect(lines).toHaveLength(2);
    const plain = lines.map(stripAnsi).join('\n');
    expect(plain).toContain('CALLIOPE AI™');
    expect(plain).toContain('Secure Private Intelligence');
  });

  it('emits zero ANSI escape codes when depth is none', () => {
    const splash = renderBootSplashFrame({ width: 110, depth: 'none' }, 1).join('\n');
    const footer = renderBootFooter({
      version: '0.9.50',
      provider: 'google',
      model: 'gemini-2.5-pro',
      width: 110,
      depth: 'none',
    }).join('\n');
    expect(splash).not.toContain('\x1b[');
    expect(footer).not.toContain('\x1b[');
    expect(footer).toContain('CALLIOPE // v0.9.50');
    expect(footer).toContain('google:gemini-2.5-pro');
    expect(footer).toContain('SECURE PRIVATE INTELLIGENCE');
  });

  it('produces animated scramble-to-resolve frames for intermediate progress', () => {
    const early = renderBootSplashFrame({ width: 100, depth: 'none' }, 0.25).join('\n');
    const final = renderBootSplashFrame({ width: 100, depth: 'none' }, 1).join('\n');
    expect(early).not.toBe(final);
  });

  it('disables animation under CI, NO_COLOR, or CALLIOPE_NO_SPLASH=1', () => {
    expect(shouldAnimateBootSplash({ CI: 'true' })).toBe(false);
    expect(shouldAnimateBootSplash({ NO_COLOR: '1' })).toBe(false);
    expect(shouldAnimateBootSplash({ CALLIOPE_NO_SPLASH: '1' })).toBe(false);
  });
});
