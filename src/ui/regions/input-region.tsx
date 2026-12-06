/**
 * UI region - input
 *
 * Owns every input-widget concern: the current value, tab-completion
 * suggestions, up/down history navigation, and submit (which records history
 * and clears the line before delegating message processing to the parent).
 *
 * This is where keystroke isolation lives. The value is held in a ref for the
 * synchronous-paint pattern ChatInput relies on, and a version counter bumps on
 * every change so ONLY this region re-renders while typing — the parent, the
 * transcript, and the status bar are untouched.
 */

import React, { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import { useInput } from 'ink';
import * as fs from 'fs';
import type { LLMProvider, Mode } from '../../types.js';
import * as modelDetection from '../../model-detection.js';
import { ChatInput } from '../chat-input.js';
import {
  extractAtMention,
  getLiveSlashSuggestions,
  getModelCompletions,
  getWorkspaceFileMentions,
  PATH_COMMANDS,
} from '../completions.js';
import { probeRender } from './render-probe.js';

export interface InputRegionProps {
  /** Process a submitted, trimmed, non-empty message (command/shell/agent routing). */
  onSubmitMessage: (trimmed: string) => void;
  /** Populated with the full submit fn (records history, clears, routes) so the
   *  parent can drive submissions from outside the widget (e.g. fleet polling). */
  submitRef?: React.MutableRefObject<((value: string) => void) | null>;
  disabled: boolean;
  isProcessing: boolean;
  queuedCount: number;
  queuedMessages: string[];
  editingQueueIndex: number | null;
  onQueueMessage: (msg: string) => void;
  onEditQueuedMessage: (index: number, msg: string) => void;
  onSetEditingQueueIndex: (index: number | null) => void;
  onDirectSend: (msg: string) => void;
  onEscape: () => void;
  onExit: () => void;
  onCycleMode: () => void;
  currentMode: Mode;
  activeProvider?: LLMProvider;
  contextPercentage: number;
  cwd: string;
}

function InputRegionInner(props: InputRegionProps) {
  probeRender('input');

  const {
    onSubmitMessage, submitRef, disabled, isProcessing, queuedCount, queuedMessages,
    editingQueueIndex, onQueueMessage, onEditQueuedMessage, onSetEditingQueueIndex,
    onDirectSend, onEscape, onExit, onCycleMode, currentMode, activeProvider, contextPercentage, cwd,
  } = props;

  // Input value is held in a ref for ChatInput's synchronous-paint pattern; the
  // version counter bumps on every change so this region re-renders on a
  // keystroke while the rest of the tree stays put.
  const inputRef = useRef('');
  const [inputVersion, setInputVersion] = useState(0);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const warmingProvidersRef = useRef<Set<string>>(new Set());

  // Input history for up/down arrow navigation
  const [inputHistory, setInputHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [savedInput, setSavedInput] = useState(''); // Save current input when navigating

  const [hasGitRepo] = useState(() => {
    try {
      return fs.existsSync('.git') || fs.existsSync('../.git');
    } catch {
      return false;
    }
  });

  const recentCommands = useMemo(
    () => inputHistory.filter(cmd => cmd.startsWith('/')).slice(-10),
    [inputHistory]
  );

  const setInputValue = useCallback((value: string) => {
    inputRef.current = value;
    setInputVersion(v => v + 1);
  }, []);

  // Typing: keep the ref canonical without bumping inputVersion (ChatInput already
  // repaints locally; bumping inputVersion is reserved for external updates).
  const handleInputChange = useCallback((newValue: string) => {
    inputRef.current = newValue;
    const mention = extractAtMention(newValue);
    if (mention) {
      const matches = getWorkspaceFileMentions(mention.query, cwd);
      setSuggestions(matches);
    } else if (newValue.startsWith('/') && !isProcessing) {
      const matches = getLiveSlashSuggestions(newValue, {
        hasGitRepo,
        contextPercentage,
        currentMode,
        activeProvider,
        recentCommands,
        isProcessing,
      });
      setSuggestions(matches);

      // If user typed `/model ...` and we don't have cached live models for the
      // active provider yet, trigger one non-blocking background fetch and refresh
      // suggestions once models arrive.
      if (
        newValue.toLowerCase().startsWith('/model ') &&
        activeProvider &&
        activeProvider !== 'auto' &&
        typeof modelDetection.getDiscoveredModels === 'function' &&
        typeof modelDetection.getAvailableModels === 'function' &&
        !modelDetection.getDiscoveredModels(activeProvider)?.length &&
        !warmingProvidersRef.current.has(activeProvider)
      ) {
        warmingProvidersRef.current.add(activeProvider);
        void modelDetection
          .getAvailableModels(activeProvider, { signal: AbortSignal.timeout(10000) })
          .then(() => {
            if (inputRef.current.toLowerCase().startsWith('/model ')) {
              setSuggestions(
                getModelCompletions(activeProvider, inputRef.current.slice('/model '.length), 6),
              );
            }
          })
          .catch(() => { /* best-effort background warm-up */ })
          .finally(() => {
            warmingProvidersRef.current.delete(activeProvider);
          });
      }
    } else {
      setSuggestions(prev => prev.length > 0 ? [] : prev);
    }
    setHistoryIndex(prev => prev === -1 ? prev : -1);
  }, [cwd, hasGitRepo, contextPercentage, currentMode, activeProvider, recentCommands, isProcessing]);

  // Tab completion for active `@file` workspace mentions.
  // Non-Tab keystrokes return immediately without touching state so keystroke
  // latency and render isolation are unaffected.
  useInput((_input, key) => {
    if (!key.tab || key.shift || disabled || isProcessing) return;
    const currentValue = inputRef.current;
    const firstWord = currentValue.split(/\s+/)[0]?.toLowerCase() ?? '';
    if (PATH_COMMANDS.includes(firstWord)) return;

    const mention = extractAtMention(currentValue);
    if (!mention) return;

    const matches = getWorkspaceFileMentions(mention.query, cwd);
    if (matches.length === 0) {
      setSuggestions(prev => prev.length > 0 ? [] : prev);
      return;
    }

    const prefix = currentValue.slice(0, mention.start);
    if (matches.length === 1) {
      setInputValue(`${prefix}${matches[0]} `);
      setSuggestions([]);
      return;
    }

    // If all matches share a common prefix strictly longer than `@query`,
    // expand to that prefix and keep suggestions visible; otherwise complete
    // the top-ranked fuzzy match directly.
    const typedToken = `@${mention.query}`;
    let commonPrefix = matches[0]!;
    for (const m of matches) {
      while (commonPrefix.length > 0 && !m.startsWith(commonPrefix)) {
        commonPrefix = commonPrefix.slice(0, -1);
      }
    }
    if (commonPrefix.length > typedToken.length && commonPrefix.startsWith(typedToken)) {
      setInputValue(`${prefix}${commonPrefix}`);
      setSuggestions(matches);
    } else {
      setInputValue(`${prefix}${matches[0]} `);
      setSuggestions([]);
    }
  }, { isActive: !disabled && !isProcessing });

  // Navigate input history
  const navigateHistory = useCallback((direction: 'up' | 'down') => {
    if (inputHistory.length === 0) return;

    if (direction === 'up') {
      if (historyIndex === -1) {
        // Save current input before navigating
        setSavedInput(inputRef.current);
        setHistoryIndex(inputHistory.length - 1);
        setInputValue(inputHistory[inputHistory.length - 1]!);
      } else if (historyIndex > 0) {
        setHistoryIndex(historyIndex - 1);
        setInputValue(inputHistory[historyIndex - 1]!);
      }
    } else {
      if (historyIndex === -1) return;
      if (historyIndex < inputHistory.length - 1) {
        setHistoryIndex(historyIndex + 1);
        setInputValue(inputHistory[historyIndex + 1]!);
      } else {
        // Return to saved input
        setHistoryIndex(-1);
        setInputValue(savedInput);
      }
    }
  }, [inputHistory, historyIndex, savedInput, setInputValue]);

  // Add to history when submitting
  const addToHistory = useCallback((value: string) => {
    if (value.trim() && (inputHistory.length === 0 || inputHistory[inputHistory.length - 1] !== value)) {
      setInputHistory(prev => [...prev.slice(-100), value]); // Keep last 100 entries
    }
    setHistoryIndex(-1);
    setSavedInput('');
  }, [inputHistory]);

  // Submit: record history, clear the line, then hand off routing to the parent.
  // (ChatInput queues rather than submitting while processing, and fleet checks
  // isProcessingRef before calling, so the value is only ever submitted idle.)
  const handleSubmit = useCallback((value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    addToHistory(trimmed);
    setSuggestions(prev => prev.length > 0 ? [] : prev);
    setInputValue('');
    onSubmitMessage(trimmed);
  }, [addToHistory, setInputValue, onSubmitMessage]);

  // Expose the full submit to the parent (fleet polling drives it directly).
  useEffect(() => {
    if (submitRef) {
      submitRef.current = handleSubmit;
      return () => { submitRef.current = null; };
    }
    return undefined;
  }, [submitRef, handleSubmit]);

  return (
    <ChatInput
      value={inputRef.current}
      valueVersion={inputVersion}
      onChange={handleInputChange}
      onSubmit={handleSubmit}
      onEscape={onEscape}
      onExit={onExit}
      onCycleMode={onCycleMode}
      disabled={disabled}
      isProcessing={isProcessing}
      queuedCount={queuedCount}
      queuedMessages={queuedMessages}
      editingQueueIndex={editingQueueIndex}
      onQueueMessage={onQueueMessage}
      onEditQueuedMessage={onEditQueuedMessage}
      onSetEditingQueueIndex={onSetEditingQueueIndex}
      onDirectSend={onDirectSend}
      cwd={cwd}
      suggestions={suggestions}
      onSuggestionsChange={setSuggestions}
      onNavigateHistory={navigateHistory}
      // Smart suggestions context
      currentMode={currentMode}
      activeProvider={activeProvider}
      contextPercentage={contextPercentage}
      recentCommands={recentCommands}
      hasGitRepo={hasGitRepo}
    />
  );
}

export const InputRegion = React.memo(InputRegionInner);
