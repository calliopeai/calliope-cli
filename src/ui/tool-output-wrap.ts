import stringWidth from 'string-width';

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const PURE_ASCII = /^[\x20-\x7e]*$/;

/** Wrap display text at grapheme boundaries; leave the stored record unchanged. */
export function wrapToolOutput(text: string, columns: number): string[] {
  if (!Number.isFinite(columns)) throw new Error('Invalid tool output width');
  const width = Math.max(2, Math.min(1000, Math.floor(columns)));
  const rows: string[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.includes('\t') ? rawLine.replace(/\t/g, '    ') : rawLine;
    if (PURE_ASCII.test(line)) {
      if (line.length <= width) {
        rows.push(line);
      } else {
        for (let i = 0; i < line.length; i += width) {
          rows.push(line.slice(i, i + width));
        }
      }
      continue;
    }
    let row = '', used = 0;
    for (const { segment } of GRAPHEME_SEGMENTER.segment(line)) {
      const size = stringWidth(segment);
      if (used + size > width && row) { rows.push(row); row = ''; used = 0; }
      row += segment; used += size;
    }
    rows.push(row);
  }
  return rows;
}
