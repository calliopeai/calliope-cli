/**
 * Batched-watermark stale tool-output pruning for long-horizon agent turns.
 *
 * Keeps the most recent tool messages verbatim and collapses older bulky tool
 * outputs into compact structural stubs (head/tail lines, exit status, size,
 * and tool-call reference) in fixed-size batches so provider prompt-cache
 * prefixes remain stable across turns instead of invalidating on every step.
 *
 * Pure and non-destructive: returns a new Message[] array for outbound
 * provider requests without mutating persisted conversation history.
 */

import type { Message } from '../types.js';
type ContentBlock = Extract<Message['content'], readonly unknown[]>[number];

export interface ToolPruningOptions {
  /** Number of most-recent tool messages to keep verbatim (default: 8). */
  keepRecentTools?: number;
  /** Maximum number of most-recent inline image blocks in tool messages to keep verbatim (default: 2). */
  keepRecentImages?: number;
  /** Prune older eligible tool messages in batches of this size for cache stability (default: 40). */
  batchStride?: number;
  /** Minimum character length for a text tool result to be pruned (default: 12000). */
  minCharsToPrune?: number;
  /** Minimum total characters saved before mutating the message prefix (default: 40000). */
  minTotalSavedChars?: number;
  /** Number of leading and trailing lines retained in pruned stubs (default: 4). */
  keepEdgeLines?: number;
}

export interface ToolPruningResult {
  messages: Message[];
  prunedCount: number;
  savedChars: number;
}

const DEFAULT_KEEP_RECENT = 8;
const DEFAULT_KEEP_RECENT_IMAGES = 2;
const DEFAULT_BATCH_STRIDE = 40;
const DEFAULT_MIN_CHARS = 12000;
const DEFAULT_MIN_TOTAL_SAVED_CHARS = 40000;
const DEFAULT_KEEP_EDGE_LINES = 4;
const MAX_EDGE_CHARS = 320;

function isPruningDisabledByEnv(): boolean {
  const raw = process.env.CALLIOPE_TOOL_PRUNING?.trim().toLowerCase();
  return raw === '0' || raw === 'off' || raw === 'false' || raw === 'none';
}

function summarizeTextOutput(text: string, toolCallId: string | undefined, keepEdgeLines: number): string {
  const lines = text.split('\n');
  const totalLines = lines.length;
  const totalChars = text.length;
  const exitMatch = /^(Exit code \d+)/.exec(text);
  const exitInfo = exitMatch ? `, ${exitMatch[1]}` : '';

  const headLines = lines.slice(0, keepEdgeLines).join('\n').slice(0, MAX_EDGE_CHARS).trimEnd();
  const tailLines = totalLines > keepEdgeLines
    ? lines.slice(-keepEdgeLines).join('\n').slice(-MAX_EDGE_CHARS).trimStart()
    : '';

  const ref = toolCallId ? ` | id=${toolCallId}` : '';
  const parts = [
    `[pruned tool output: ${totalLines} lines, ${totalChars} chars${exitInfo}${ref}]`,
  ];
  if (headLines) parts.push(`--- head ---\n${headLines}`);
  if (tailLines && tailLines !== headLines) parts.push(`--- tail ---\n${tailLines}`);
  parts.push('[Re-read file or re-run command if full prior output is needed.]');
  return parts.join('\n');
}

function pruneToolContent(
  content: Message['content'],
  toolCallId: string | undefined,
  minChars: number,
  keepEdgeLines: number,
): { content: Message['content']; pruned: boolean; savedChars: number } {
  if (typeof content === 'string') {
    if (content.length < minChars) {
      return { content, pruned: false, savedChars: 0 };
    }
    const stub = summarizeTextOutput(content, toolCallId, keepEdgeLines);
    if (stub.length >= content.length) {
      return { content, pruned: false, savedChars: 0 };
    }
    return { content: stub, pruned: true, savedChars: content.length - stub.length };
  }

  if (!Array.isArray(content)) {
    return { content, pruned: false, savedChars: 0 };
  }

  let changed = false;
  let savedChars = 0;
  const nextBlocks: ContentBlock[] = [];

  for (const block of content) {
    if (block.type === 'image') {
      changed = true;
      const notice = `[pruned prior image attachment (${block.mediaType}); re-read file if visual inspection is needed]`;
      savedChars += Math.max(0, (block.data?.length ?? 0) - notice.length);
      nextBlocks.push({ type: 'text', text: notice });
    } else if (block.type === 'text' && block.text.length >= minChars) {
      const stub = summarizeTextOutput(block.text, toolCallId, keepEdgeLines);
      if (stub.length < block.text.length) {
        changed = true;
        savedChars += block.text.length - stub.length;
        nextBlocks.push({ type: 'text', text: stub });
      } else {
        nextBlocks.push(block);
      }
    } else {
      nextBlocks.push(block);
    }
  }

  return { content: changed ? nextBlocks : content, pruned: changed, savedChars };
}

export function pruneStaleToolOutputs(
  messages: Message[],
  opts: ToolPruningOptions = {},
): ToolPruningResult {
  if (isPruningDisabledByEnv() || messages.length === 0) {
    return { messages, prunedCount: 0, savedChars: 0 };
  }

  const keepRecent = Math.max(1, opts.keepRecentTools ?? DEFAULT_KEEP_RECENT);
  const keepRecentImages = Math.max(0, opts.keepRecentImages ?? DEFAULT_KEEP_RECENT_IMAGES);
  const batchStride = Math.max(1, opts.batchStride ?? DEFAULT_BATCH_STRIDE);
  const minChars = Math.max(256, opts.minCharsToPrune ?? DEFAULT_MIN_CHARS);
  const minTotalSavedChars = Math.max(0, opts.minTotalSavedChars ?? DEFAULT_MIN_TOTAL_SAVED_CHARS);
  const keepEdgeLines = Math.max(1, opts.keepEdgeLines ?? DEFAULT_KEEP_EDGE_LINES);

  const toolIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]!.role === 'tool') toolIndices.push(i);
  }

  const eligibleCount = Math.max(0, toolIndices.length - keepRecent);
  // Watermark rounding: only advance the pruning cutoff in batchStride steps
  // so the prompt prefix stays byte-identical between batches (prompt-cache friendly).
  const pruneLimit = Math.floor(eligibleCount / batchStride) * batchStride;
  const indicesToPrune = new Set(pruneLimit > 0 ? toolIndices.slice(0, pruneLimit) : []);
  let prunedCount = 0;
  let savedChars = 0;
  let copied: Message[] | null = null;

  for (const idx of indicesToPrune) {
    const msg = messages[idx]!;
    const res = pruneToolContent(msg.content, msg.toolCallId, minChars, keepEdgeLines);
    if (res.pruned) {
      if (!copied) copied = messages.slice();
      copied[idx] = { ...msg, content: res.content };
      prunedCount++;
      savedChars += res.savedChars;
    }
  }

  // Independently cap inline base64 images retained across recent tool messages
  // so multimodal tasks (e.g. reading many video frames) do not replay megabytes
  // of stale base64 images on every turn.
  const working = copied ?? messages;
  let seenImages = 0;
  for (let i = toolIndices.length - 1; i >= 0; i--) {
    const idx = toolIndices[i]!;
    const msg = working[idx]!;
    if (!Array.isArray(msg.content)) continue;
    let msgChanged = false;
    let msgSaved = 0;
    const nextBlocks: ContentBlock[] = new Array(msg.content.length);
    for (let b = msg.content.length - 1; b >= 0; b--) {
      const block = msg.content[b]!;
      if (block.type === 'image') {
        seenImages++;
        if (seenImages > keepRecentImages) {
          msgChanged = true;
          const notice = `[pruned prior image attachment (${block.mediaType}); re-read file if visual inspection is needed]`;
          msgSaved += Math.max(0, (block.data?.length ?? 0) - notice.length);
          nextBlocks[b] = { type: 'text', text: notice };
          continue;
        }
      }
      nextBlocks[b] = block;
    }
    if (msgChanged) {
      if (!copied) copied = messages.slice();
      copied[idx] = { ...msg, content: nextBlocks };
      if (!indicesToPrune.has(idx)) prunedCount++;
      savedChars += msgSaved;
    }
  }

  if (savedChars < minTotalSavedChars) {
    return { messages, prunedCount: 0, savedChars: 0 };
  }

  return {
    messages: copied ?? messages,
    prunedCount,
    savedChars,
  };
}
