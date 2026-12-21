import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Message } from '../src/types.js';
import { pruneStaleToolOutputs } from '../src/runtime/tool-pruning.js';
import { readConversation, writeConversation } from '../src/sessions/index.js';

describe('Phase 2.2 multimodal image pruning and recovery snapshot compaction', () => {
  it('caps recent inline image attachments in tool messages to keepRecentImages even inside keepRecentTools', () => {
    const bigBase64 = 'A'.repeat(200_000);
    const messages: Message[] = [
      { role: 'user', content: 'inspect 5 frames' },
      ...Array.from({ length: 5 }, (_, i): Message => ({
        role: 'tool',
        toolCallId: `img-${i}`,
        content: [
          { type: 'text', text: `[image: /app/frame_${i}.png]` },
          { type: 'image', mediaType: 'image/png', data: bigBase64 },
        ],
      })),
    ];

    const res = pruneStaleToolOutputs(messages, { keepRecentTools: 8, batchStride: 6 });
    expect(res.prunedCount).toBe(3);
    expect(res.savedChars).toBeGreaterThan(500_000);

    // First 3 tool messages have their image blocks pruned; last 2 retain verbatim images
    for (let i = 0; i < 3; i++) {
      const blocks = res.messages[i + 1]!.content as Array<{ type: string; text?: string }>;
      expect(blocks.some(b => b.type === 'image')).toBe(false);
      expect(blocks.some(b => b.type === 'text' && b.text?.includes('pruned prior image attachment'))).toBe(true);
    }
    for (let i = 3; i < 5; i++) {
      const blocks = res.messages[i + 1]!.content as Array<{ type: string }>;
      expect(blocks.some(b => b.type === 'image')).toBe(true);
    }
  });

  it('compacts inline base64 images out of recovery snapshots when the serialized snapshot would exceed 16 MiB', () => {
    const root = fs.mkdtempSync(join(tmpdir(), 'calliope-snap-img-'));
    const dir = join(root, 'session');
    fs.mkdirSync(dir, { mode: 0o700 });
    try {
      const frameBase64 = 'B'.repeat(1_000_000); // ~1 MB each
      const messages: Message[] = [
        { role: 'user', content: 'analyze video frames' },
        {
          role: 'assistant',
          content: '',
          toolCalls: Array.from({ length: 20 }, (_, i) => ({
            id: `frame-${i}`,
            name: 'read_file',
            arguments: { path: `/app/frame_${i}.png` },
          })),
        },
        ...Array.from({ length: 20 }, (_, i): Message => ({
          role: 'tool',
          toolCallId: `frame-${i}`,
          content: [
            { type: 'text', text: `frame_${i}.png` },
            { type: 'image', mediaType: 'image/png', data: frameBase64 },
          ],
        })),
      ];

      const snap = writeConversation(dir, 'img-session', messages, {
        expectedRevision: null,
        status: 'active',
      });
      expect(snap.messages.length).toBe(22);
      const reloaded = readConversation(dir, 'img-session');
      expect(reloaded.revision).toBe(snap.revision);
      const firstToolBlocks = reloaded.messages[2]!.content as Array<{ type: string; text?: string }>;
      expect(firstToolBlocks.some(b => b.type === 'image')).toBe(false);
      expect(firstToolBlocks.some(b => b.type === 'text' && b.text?.includes('pruned image attachment'))).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
