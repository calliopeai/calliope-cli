/**
 * Calliope CLI - Markdown Rendering
 *
 * Simple markdown to ANSI terminal rendering with syntax highlighting.
 */

import { colors as COLORS } from './styles.js';
import { getPaletteColor } from './hud/api.js';
import type { SemanticColorKey } from './hud/types.js';

// The syntax patterns name a colour; the current palette paints it.
const CODE_ROLE: Record<string, SemanticColorKey> = {
  magenta: 'codeKeyword',
  green: 'codeString',
  cyan: 'codeNumber',
  gray: 'codeComment',
  yellow: 'codeFunction',
  white: 'text',
};

// Language-specific syntax patterns
const SYNTAX_PATTERNS: Record<string, Array<{ pattern: RegExp; color: string }>> = {
  javascript: [
    { pattern: /\b(const|let|var|function|return|if|else|for|while|class|import|export|from|async|await|try|catch|throw|new|this|typeof|instanceof)\b/g, color: 'magenta' },
    { pattern: /\b(true|false|null|undefined|NaN|Infinity)\b/g, color: 'yellow' },
    { pattern: /(["'`])(?:(?!\1)[^\\]|\\.)*\1/g, color: 'green' },
    { pattern: /\/\/.*$/gm, color: 'gray' },
    { pattern: /\/\*[\s\S]*?\*\//g, color: 'gray' },
    { pattern: /\b\d+\.?\d*\b/g, color: 'cyan' },
    { pattern: /[{}[\]();,]/g, color: 'white' },
  ],
  typescript: [
    { pattern: /\b(const|let|var|function|return|if|else|for|while|class|import|export|from|async|await|try|catch|throw|new|this|typeof|instanceof|interface|type|enum|implements|extends|public|private|protected|readonly|as|is)\b/g, color: 'magenta' },
    { pattern: /\b(true|false|null|undefined|NaN|Infinity)\b/g, color: 'yellow' },
    { pattern: /:\s*(string|number|boolean|void|any|never|unknown|object)\b/g, color: 'cyan' },
    { pattern: /(["'`])(?:(?!\1)[^\\]|\\.)*\1/g, color: 'green' },
    { pattern: /\/\/.*$/gm, color: 'gray' },
    { pattern: /\/\*[\s\S]*?\*\//g, color: 'gray' },
    { pattern: /\b\d+\.?\d*\b/g, color: 'cyan' },
  ],
  python: [
    { pattern: /\b(def|class|return|if|elif|else|for|while|import|from|as|try|except|finally|raise|with|lambda|yield|pass|break|continue|and|or|not|in|is|None|True|False|self)\b/g, color: 'magenta' },
    { pattern: /(["'])(?:(?!\1)[^\\]|\\.)*\1/g, color: 'green' },
    { pattern: /"""[\s\S]*?"""|'''[\s\S]*?'''/g, color: 'green' },
    { pattern: /#.*$/gm, color: 'gray' },
    { pattern: /\b\d+\.?\d*\b/g, color: 'cyan' },
    { pattern: /@\w+/g, color: 'yellow' },
  ],
  bash: [
    { pattern: /\b(if|then|else|elif|fi|for|while|do|done|case|esac|function|return|exit|echo|read|local|export|source)\b/g, color: 'magenta' },
    { pattern: /(["'])(?:(?!\1)[^\\]|\\.)*\1/g, color: 'green' },
    { pattern: /#.*$/gm, color: 'gray' },
    { pattern: /\$\w+|\$\{[^}]+\}/g, color: 'cyan' },
    { pattern: /\b\d+\b/g, color: 'cyan' },
  ],
  json: [
    { pattern: /"[^"]*"\s*:/g, color: 'cyan' },
    { pattern: /:\s*"[^"]*"/g, color: 'green' },
    { pattern: /\b(true|false|null)\b/g, color: 'yellow' },
    { pattern: /\b-?\d+\.?\d*\b/g, color: 'magenta' },
  ],
  rust: [
    { pattern: /\b(fn|let|mut|const|struct|enum|impl|trait|pub|use|mod|match|if|else|for|while|loop|return|break|continue|self|Self|where|async|await|move|ref|static|unsafe|extern)\b/g, color: 'magenta' },
    { pattern: /\b(true|false|None|Some|Ok|Err)\b/g, color: 'yellow' },
    { pattern: /(["'])(?:(?!\1)[^\\]|\\.)*\1/g, color: 'green' },
    { pattern: /\/\/.*$/gm, color: 'gray' },
    { pattern: /\b\d+\.?\d*\b/g, color: 'cyan' },
  ],
  go: [
    { pattern: /\b(func|return|if|else|for|range|switch|case|default|var|const|type|struct|interface|package|import|go|defer|chan|select|make|new|nil|true|false)\b/g, color: 'magenta' },
    { pattern: /(["'`])(?:(?!\1)[^\\]|\\.)*\1/g, color: 'green' },
    { pattern: /\/\/.*$/gm, color: 'gray' },
    { pattern: /\b\d+\.?\d*\b/g, color: 'cyan' },
  ],
};

// Map common language aliases
const LANGUAGE_ALIASES: Record<string, string> = {
  js: 'javascript',
  ts: 'typescript',
  py: 'python',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  rs: 'rust',
  golang: 'go',
};

/**
 * Apply syntax highlighting to code
 */
function highlightCode(code: string, language: string): string {
  const lang = LANGUAGE_ALIASES[language.toLowerCase()] || language.toLowerCase();
  const patterns = SYNTAX_PATTERNS[lang];

  if (!patterns) {
    // No highlighting for unknown languages - just dim it slightly
    return `${getPaletteColor('text')}${code}${COLORS.reset}`;
  }

  // Collect every match (start/end/color/priority) against the RAW code, never
  // against intermediate colored output, so regexes can never run over an
  // already-emitted ANSI escape sequence.
  const ranges: { start: number; end: number; color: string; priority: number }[] = [];
  patterns.forEach(({ pattern, color }, priority) => {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(code)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      if (end > start) ranges.push({ start, end, color, priority });
      // Guard against zero-width matches causing an infinite loop.
      if (match[0].length === 0) pattern.lastIndex++;
    }
  });

  // Merge into non-overlapping spans: earlier pattern (lower priority index)
  // wins on conflict; ties broken by earlier start, then longer span.
  ranges.sort((a, b) =>
    a.priority - b.priority ||
    a.start - b.start ||
    b.end - a.end,
  );
  const spans: { start: number; end: number; color: string }[] = [];
  for (const r of ranges) {
    if (spans.some(s => r.start < s.end && r.end > s.start)) continue;
    spans.push({ start: r.start, end: r.end, color: r.color });
  }
  spans.sort((a, b) => a.start - b.start);

  // Single left-to-right pass; color + reset only at span boundaries.
  let result = '';
  let cursor = 0;
  for (const { start, end, color } of spans) {
    if (start > cursor) result += code.slice(cursor, start);
    const colorCode = getPaletteColor(CODE_ROLE[color] ?? 'text');
    result += colorCode + code.slice(start, end) + COLORS.reset;
    cursor = end;
  }
  if (cursor < code.length) result += code.slice(cursor);

  return result;
}

const ANSI_RE = /\x1b\[[0-9;]*m/g;

function visibleLength(str: string): number {
  return str.replace(ANSI_RE, '').length;
}

/**
 * Format inline markdown spans (code, bold, italic, links) without heavy background pills.
 */
function formatInline(line: string): string {
  let formattedLine = line;

  // Inline code — subtle foreground accent, no loud background pill
  formattedLine = formattedLine.replace(/`([^`]+)`/g, `${getPaletteColor('accent')}$1${COLORS.reset}`);

  // Bold
  formattedLine = formattedLine.replace(/\*\*([^*]+)\*\*/g, `${COLORS.bold}$1${COLORS.reset}`);
  formattedLine = formattedLine.replace(/__([^_]+)__/g, `${COLORS.bold}$1${COLORS.reset}`);

  // Italic
  formattedLine = formattedLine.replace(/\*([^*]+)\*/g, `${COLORS.italic}$1${COLORS.reset}`);
  formattedLine = formattedLine.replace(/_([^_]+)_/g, `${COLORS.italic}$1${COLORS.reset}`);

  // Links [text](url)
  formattedLine = formattedLine.replace(/\[([^\]]+)\]\(([^)]+)\)/g, `${COLORS.underline}${getPaletteColor('primary')}$1${COLORS.reset}${COLORS.dim} ($2)${COLORS.reset}`);

  return formattedLine;
}

function isTableRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.indexOf('|', 1) !== -1;
}

function isTableSeparator(line: string): boolean {
  if (!isTableRow(line)) return false;
  const cells = parseTableRow(line);
  return cells.length > 0 && cells.every(cell => /^:?-{2,}:?$/.test(cell));
}

function parseTableRow(line: string): string[] {
  return line.trim().slice(1, -1).split('|').map(cell => cell.trim());
}

function renderTable(tableLines: string[]): string[] {
  const rows = tableLines.map(parseTableRow);
  const hasSeparator = tableLines.length >= 2 && isTableSeparator(tableLines[1]!);
  const dataRows = hasSeparator ? [rows[0]!, ...rows.slice(2)] : rows;
  const colCount = Math.max(...dataRows.map(r => r.length));

  const formattedRows = dataRows.map((row, rowIdx) =>
    Array.from({ length: colCount }, (_, colIdx) => {
      const raw = row[colIdx] ?? '';
      return rowIdx === 0 && hasSeparator
        ? `${COLORS.bold}${formatInline(raw)}${COLORS.reset}`
        : formatInline(raw);
    }),
  );

  const widths = Array.from({ length: colCount }, (_, colIdx) =>
    Math.max(1, ...formattedRows.map(row => visibleLength(row[colIdx]!))),
  );

  const padCell = (cell: string, width: number) => {
    const pad = Math.max(0, width - visibleLength(cell));
    return cell + ' '.repeat(pad);
  };

  const out: string[] = [];
  formattedRows.forEach((row, rowIdx) => {
    out.push(row.map((cell, colIdx) => padCell(cell, widths[colIdx]!)).join('  '));
    if (rowIdx === 0 && hasSeparator) {
      out.push(`${COLORS.dim}${widths.map(w => '─'.repeat(w)).join('  ')}${COLORS.reset}`);
    }
  });
  return out;
}

/**
 * Render markdown to ANSI terminal output
 */
export function renderMarkdown(text: string): string {
  const lines = text.split('\n');
  const result: string[] = [];
  let inCodeBlock = false;
  let codeBlockLang = '';
  let codeBlockContent: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    // Code block handling
    if (line.startsWith('```')) {
      if (inCodeBlock) {
        // End of code block - render it
        const code = codeBlockContent.join('\n');
        const highlighted = highlightCode(code, codeBlockLang);
        if (codeBlockLang) {
          result.push(`${COLORS.dim}${codeBlockLang}${COLORS.reset}`);
        }
        for (const codeLine of highlighted.split('\n')) {
          result.push(`${COLORS.dim}│${COLORS.reset} ${codeLine}`);
        }
        inCodeBlock = false;
        codeBlockContent = [];
        codeBlockLang = '';
      } else {
        // Start of code block
        inCodeBlock = true;
        codeBlockLang = line.slice(3).trim();
      }
      continue;
    }

    if (inCodeBlock) {
      codeBlockContent.push(line);
      continue;
    }

    // Markdown pipe table (header + separator + body rows)
    if (isTableRow(line) && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const tableLines: string[] = [line, lines[i + 1]!];
      let j = i + 2;
      while (j < lines.length && isTableRow(lines[j]!)) {
        tableLines.push(lines[j]!);
        j++;
      }
      result.push(...renderTable(tableLines));
      i = j - 1;
      continue;
    }

    // Headers
    if (line.startsWith('### ')) {
      result.push(`${COLORS.bold}${getPaletteColor('primary')}${formatInline(line.slice(4))}${COLORS.reset}`);
      continue;
    }
    if (line.startsWith('## ')) {
      result.push(`${COLORS.bold}${getPaletteColor('primary')}${formatInline(line.slice(3))}${COLORS.reset}`);
      continue;
    }
    if (line.startsWith('# ')) {
      result.push(`${COLORS.bold}${getPaletteColor('primary')}${COLORS.underline}${formatInline(line.slice(2))}${COLORS.reset}`);
      continue;
    }

    // Horizontal rule
    if (/^[-*_]{3,}$/.test(line.trim())) {
      result.push(`${COLORS.dim}${'─'.repeat(40)}${COLORS.reset}`);
      continue;
    }

    // Blockquote
    if (line.startsWith('> ')) {
      result.push(`${COLORS.dim}│${COLORS.reset} ${COLORS.italic}${formatInline(line.slice(2))}${COLORS.reset}`);
      continue;
    }

    // Lists
    if (/^[\s]*[-*+]\s/.test(line)) {
      const indent = line.match(/^(\s*)/)?.[1] || '';
      const content = line.replace(/^[\s]*[-*+]\s/, '');
      result.push(`${indent}${getPaletteColor('primary')}•${COLORS.reset} ${formatInline(content)}`);
      continue;
    }
    if (/^[\s]*\d+\.\s/.test(line)) {
      const match = line.match(/^(\s*)(\d+)\.\s(.*)$/);
      if (match) {
        result.push(`${match[1]}${getPaletteColor('primary')}${match[2]}.${COLORS.reset} ${formatInline(match[3]!)}`);
        continue;
      }
    }

    result.push(formatInline(line));
  }

  // Handle unclosed code block
  if (inCodeBlock && codeBlockContent.length > 0) {
    const code = codeBlockContent.join('\n');
    const highlighted = highlightCode(code, codeBlockLang);
    if (codeBlockLang) {
      result.push(`${COLORS.dim}${codeBlockLang}${COLORS.reset}`);
    }
    for (const codeLine of highlighted.split('\n')) {
      result.push(`${COLORS.dim}│${COLORS.reset} ${codeLine}`);
    }
  }

  return result.join('\n');
}

/**
 * Strip markdown formatting (for plain text output)
 */
export function stripMarkdown(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, (match) => {
      // Keep code content, remove backticks
      return match.replace(/```\w*\n?/g, '').trim();
    })
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#+\s+/gm, '')
    .replace(/^>\s+/gm, '')
    .replace(/^[-*+]\s+/gm, '• ')
    .replace(/^\d+\.\s+/gm, (match) => match);
}
