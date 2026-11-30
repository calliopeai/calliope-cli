/**
 * UI region - transcript
 *
 * Splits into two zones:
 *  - STATIC ZONE: completed messages, rendered write-once via <StaticScrollback>
 *    (Ink <Static>) so history is emitted to stdout once and never re-traversed
 *    on streaming/stats updates or scrollback growth.
 *  - LIVE ZONE: the processing/thinking/streaming indicators, the streaming
 *    response block, the state transition, and the optional debug overlay — the
 *    only things that change per token/tick.
 *
 * Owns the state-transition tracking (derived purely from the processing props)
 * so that logic lives with the only region that renders it.
 *
 * Memoized: a keystroke never changes these props, so typing does not re-render
 * the transcript. Streaming/stats updates flow in as prop changes and re-render
 * this region's live zone only — the memoized StaticScrollback skips re-render
 * because its `messages`/`collapseSettings` props are unchanged.
 */

import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { Box, Text } from 'ink';
import { getInkColor } from '../../hud/api.js';
import type { UIMessage, CollapseSettings, ThinkingState, ActivityState } from '../types.js';
import type { Mode } from '../../types.js';
import { StaticScrollback } from './static-scrollback.js';
import { ThinkingDisplay, ProcessingIndicator, StreamingIndicator, StateTransition } from '../components.js';
import { probeRender } from './render-probe.js';
import { ToolActivity } from './tool-activity.js';

type ProcPhase = 'idle' | 'thinking' | 'streaming' | 'done';

/** Prefix used on synthetic collapsed tool-burst summary messages. */
export const TOOL_BURST_PREFIX = '▸ ';

/**
 * Determine whether a tool UIMessage represents an error/failure.
 * Matches MessageItem's authoritative `isError` flag + conservative leading-marker fallback.
 */
export function isToolMessageError(msg: UIMessage): boolean {
  if (msg.toolOutput?.record.isError) return true;
  if (msg.isError !== undefined) return Boolean(msg.isError);
  const firstLine = msg.content.split('\n', 1)[0] ?? '';
  return /^(error[:!]|✗|🛑)/i.test(firstLine.trimStart());
}

/**
 * Extract a concise tool name from a tool UIMessage for burst summaries.
 */
export function extractToolName(msg: UIMessage): string {
  if (msg.toolOutput?.record.tool) return msg.toolOutput.record.tool;
  const callMatch = /^⚡\s*([\w.-]+)\s*:/.exec(msg.content);
  if (callMatch) return callMatch[1]!;
  if (msg.content.startsWith('DIFF:')) return 'write_file';
  const prefixMatch = /^([\w.-]+)\s*:/.exec(msg.content);
  if (prefixMatch) return prefixMatch[1]!;
  return 'tool';
}

const MAX_BURST_NAMES = 6;

/**
 * Format a run of completed tool messages into a crisp 1-line summary
 * (e.g. `Tools (3): read_file · grep · shell`).
 */
export function summarizeToolBurst(messages: UIMessage[]): string {
  const names = messages.map(extractToolName);
  const shown = names.slice(0, MAX_BURST_NAMES);
  const extra = names.length - shown.length;
  const list = extra > 0 ? `${shown.join(' · ')} · +${extra} more` : shown.join(' · ');
  return `Tools (${messages.length}): ${list}`;
}

/**
 * Collapse runs of 2+ consecutive non-error completed `tool` messages into a
 * single 1-line summary pill when `expanded` is false, while preserving single
 * tool messages and error tool messages individually.
 */
export function groupTranscriptMessages(messages: UIMessage[], expanded = false): UIMessage[] {
  if (expanded || messages.length < 2) return messages;

  const grouped: UIMessage[] = [];
  let burst: UIMessage[] = [];

  const flushBurst = () => {
    if (burst.length === 0) return;
    if (burst.length === 1) {
      grouped.push(burst[0]!);
    } else {
      grouped.push({
        id: `tool-burst:${burst[0]!.id}:${burst.length}`,
        type: 'tool',
        content: `${TOOL_BURST_PREFIX}${summarizeToolBurst(burst)}`,
        isError: false,
      });
    }
    burst = [];
  };

  for (const msg of messages) {
    if (msg.type === 'tool' && !isToolMessageError(msg)) {
      burst.push(msg);
    } else {
      flushBurst();
      grouped.push(msg);
    }
  }
  flushBurst();

  return grouped;
}

export interface TranscriptRegionProps {
  messages: UIMessage[];
  collapseSettings: CollapseSettings;
  /** Monotonic counter bumped when `messages` is cleared/replaced non-append.
   *  Used as the StaticScrollback `key` so Static remounts (fresh emitted-count)
   *  instead of desyncing against a truncated list. */
  clearCount: number;
  isProcessing: boolean;
  thinkingState: ThinkingState | null;
  streamingResponse: string;
  activityState: ActivityState | null;
  debugEnabled: boolean;
  mode: Mode;
  queuedCount: number;
}

function TranscriptRegionInner({
  messages,
  collapseSettings,
  clearCount,
  isProcessing,
  thinkingState,
  streamingResponse,
  activityState,
  debugEnabled,
  mode,
  queuedCount,
}: TranscriptRegionProps) {
  probeRender('transcript');

  // State transition tracking (moved here from the parent — this is the only
  // place the transition is rendered).
  const prevProcessingState = useRef<ProcPhase>('idle');
  const [transition, setTransition] = useState<{ from: string; to: string } | null>(null);

  useEffect(() => {
    const current: ProcPhase =
      isProcessing && thinkingState && !streamingResponse ? 'thinking' :
      isProcessing && streamingResponse ? 'streaming' :
      !isProcessing && prevProcessingState.current !== 'idle' ? 'done' : 'idle';

    if (current !== prevProcessingState.current) {
      const from = prevProcessingState.current;
      // Only show transitions for meaningful state changes
      if (from !== 'idle' || current !== 'idle') {
        setTransition({ from, to: current });
      }
      prevProcessingState.current = current;
    }
  }, [isProcessing, thinkingState, streamingResponse]);

  const handleTransitionComplete = useCallback(() => setTransition(null), []);

  // Streaming response block (memoized split to avoid recreating arrays on unrelated live updates)
  const streamingLines = useMemo(
    () => (streamingResponse ? streamingResponse.split('\n') : []),
    [streamingResponse],
  );
  const StreamingResponseBox = streamingResponse ? (
    <Box flexDirection="column">
      <Text color={getInkColor('assistant')}>✧ Calliope:</Text>
      {streamingLines.map((line, i) => (
        <Text key={i}><Text color={getInkColor('border')}>│</Text> {line}</Text>
      ))}
      <Text color={getInkColor('primary')}>▌</Text>
    </Box>
  ) : null;

  // Thinking/Processing indicator with state transitions
  const ProcessingBox = (
    <>
      {transition && (
        <StateTransition
          from={transition.from as ProcPhase}
          to={transition.to as ProcPhase}
          onComplete={handleTransitionComplete}
        />
      )}
      {isProcessing && activityState?.tools && <ToolActivity activity={activityState} />}
      {isProcessing && thinkingState && !streamingResponse && !activityState?.tools && <ThinkingDisplay state={thinkingState} />}
      {isProcessing && !thinkingState && !streamingResponse && !activityState?.tools && <ProcessingIndicator label="Waiting for response" />}
      {isProcessing && streamingResponse && <StreamingIndicator activity={activityState ?? undefined} />}
    </>
  );

  // Collapse runs of 2+ consecutive completed tool messages when collapseTools is enabled.
  // When collapseTools is false (default), returns `messages` directly (same reference).
  const displayMessages = useMemo(
    () => groupTranscriptMessages(messages, !collapseSettings.collapseTools),
    [messages, collapseSettings.collapseTools],
  );

  return (
    <>
      {/* Completed history (write-once), then the live processing indicator and
          streaming response. `key={clearCount}` remounts Static on clear/reset. */}
      <StaticScrollback key={clearCount} messages={displayMessages} collapseSettings={collapseSettings} />
      {ProcessingBox}
      {StreamingResponseBox}

      {/* Debug overlay when debug mode is enabled */}
      {debugEnabled && (
        <Box marginY={0}>
          <Text dimColor>[dbg] proc={isProcessing ? 'Y' : 'N'} think={thinkingState ? 'Y' : 'N'} stream={streamingResponse.length} mode={mode} queue={queuedCount} activity={activityState?.action || 'none'}</Text>
        </Box>
      )}
    </>
  );
}

export const TranscriptRegion = React.memo(TranscriptRegionInner);
