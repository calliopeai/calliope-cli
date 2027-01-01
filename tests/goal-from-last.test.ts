import { describe, it, expect } from 'vitest';
import {
  parseGoalCommand,
  extractLastAssistantText,
  resolveGoalFromLast,
} from '../src/goal-mode.js';

describe('/goal --last / /goal last', () => {
  it('parses /goal --last without extra text', () => {
    const parsed = parseGoalCommand('--last');
    expect(parsed.kind).toBe('start');
    if (parsed.kind === 'start') {
      expect(parsed.fromLast).toBe(true);
      expect(parsed.goal).toBe('');
    }
  });

  it('parses /goal last alias with flags and optional addendum', () => {
    const parsed = parseGoalCommand('last --max-rounds 12 --verify "npm test" skip step 4');
    expect(parsed.kind).toBe('start');
    if (parsed.kind === 'start') {
      expect(parsed.fromLast).toBe(true);
      expect(parsed.goal).toBe('skip step 4');
      expect(parsed.options.maxRounds).toBe(12);
      expect(parsed.options.verify).toBe('npm test');
    }
  });

  it('rejects --last=value', () => {
    const parsed = parseGoalCommand('--last=foo');
    expect(parsed.kind).toBe('error');
  });

  it('extracts the verbatim last non-empty assistant message, skipping tool-only turns', () => {
    const plan = '1. Migrate schema\n2. Update API\n3. Run tests';
    const text = extractLastAssistantText([
      { role: 'user', content: 'plan this' },
      { role: 'assistant', content: plan },
      { role: 'user', content: 'looks good' },
      { role: 'assistant', content: '   ' },
      { role: 'tool', content: 'ok' },
    ]);
    expect(text).toBe(plan);
  });

  it('extracts text from structured assistant content blocks', () => {
    const text = extractLastAssistantText([
      { role: 'assistant', content: [{ type: 'text', text: 'Step 1' }, { type: 'text', text: 'Step 2' }] },
    ]);
    expect(text).toBe('Step 1\nStep 2');
  });

  it('returns null when no assistant message exists', () => {
    expect(extractLastAssistantText([{ role: 'user', content: 'hello' }])).toBeNull();
  });

  it('resolves verbatim goal with optional addendum', () => {
    expect(resolveGoalFromLast('Step 1\nStep 2')).toBe('Step 1\nStep 2');
    expect(resolveGoalFromLast('Step 1\nStep 2', 'skip step 2')).toBe(
      'Step 1\nStep 2\n\nAdditional instructions:\nskip step 2',
    );
  });
});
