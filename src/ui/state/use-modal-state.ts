/**
 * UI state - modal host
 *
 * The active modal plus every modal's pending payload (picker lists, pending
 * prompt, resume candidate, tool confirmation). reset() closes any open modal
 * and clears all payloads — this is what the full remount used to do for modal
 * state, now done in place.
 */

import { useState, useCallback, useMemo } from 'react';
import type { ModelInfo } from '../../model-detection.js';
import type { MessageContent } from '../../types.js';
import type { SessionInfo } from '../types.js';
import type { ProviderEntry } from '../modals/index.js';
import type { Submission } from '../../preferences/index.js';

export type ModalMode =
  | 'none' | 'model' | 'upgrade' | 'confirm' | 'session-resume'
  | 'tool-output' | 'complexity-warning' | 'keys' | 'sessions' | 'provider' | 'api-key-setup';

export interface PendingComplexPrompt {
  prompt: MessageContent;
  submission?: Submission;
  complexity: { isComplex: boolean; reason?: string };
}

export interface PreviousSessionInfo {
  projectName: string;
  lastAccessedAt: string;
  messageCount: number;
}

export interface ModalStateHook {
  toolOutput: import('../../sessions/index.js').CapturedToolOutput | null;
  setToolOutput: React.Dispatch<React.SetStateAction<import('../../sessions/index.js').CapturedToolOutput | null>>;
  modalMode: ModalMode;
  setModalMode: React.Dispatch<React.SetStateAction<ModalMode>>;
  providerEntries: ProviderEntry[];
  setProviderEntries: React.Dispatch<React.SetStateAction<ProviderEntry[]>>;
  pendingSetupProvider: ProviderEntry | null;
  setPendingSetupProvider: React.Dispatch<React.SetStateAction<ProviderEntry | null>>;
  pendingComplexPrompt: PendingComplexPrompt | null;
  setPendingComplexPrompt: React.Dispatch<React.SetStateAction<PendingComplexPrompt | null>>;
  previousSession: PreviousSessionInfo | null;
  setPreviousSession: React.Dispatch<React.SetStateAction<PreviousSessionInfo | null>>;
  availableModels: ModelInfo[];
  setAvailableModels: React.Dispatch<React.SetStateAction<ModelInfo[]>>;
  availableSessions: SessionInfo[];
  setAvailableSessions: React.Dispatch<React.SetStateAction<SessionInfo[]>>;
  latestVersion: string | null;
  setLatestVersion: React.Dispatch<React.SetStateAction<string | null>>;
  /** True only when modalMode has the payload required to render an interactive overlay. */
  hasRenderableModal: boolean;
  /** Close any active modal and clear all modal payloads. */
  closeModal: () => void;
  reset: () => void;
}

export function isModalRenderable(state: Pick<
  ModalStateHook,
  | 'modalMode'
  | 'toolOutput'
  | 'availableModels'
  | 'latestVersion'
  | 'previousSession'
  | 'pendingComplexPrompt'
  | 'providerEntries'
  | 'pendingSetupProvider'
>): boolean {
  switch (state.modalMode) {
    case 'none':
    case 'confirm':
      return false;
    case 'tool-output':
      return state.toolOutput !== null;
    case 'model':
      return state.availableModels.length > 0;
    case 'sessions':
    case 'keys':
      return true;
    case 'upgrade':
      return state.latestVersion !== null;
    case 'session-resume':
      return state.previousSession !== null;
    case 'complexity-warning':
      return state.pendingComplexPrompt !== null;
    case 'provider':
      return state.providerEntries.length > 0;
    case 'api-key-setup':
      return state.pendingSetupProvider !== null;
  }
}

export function useModalState(): ModalStateHook {
  const [toolOutput, setToolOutput] = useState<import('../../sessions/index.js').CapturedToolOutput | null>(null);
  const [modalMode, setModalMode] = useState<ModalMode>('none');
  const [providerEntries, setProviderEntries] = useState<ProviderEntry[]>([]);
  const [pendingSetupProvider, setPendingSetupProvider] = useState<ProviderEntry | null>(null);
  const [pendingComplexPrompt, setPendingComplexPrompt] = useState<PendingComplexPrompt | null>(null);
  const [previousSession, setPreviousSession] = useState<PreviousSessionInfo | null>(null);
  const [availableModels, setAvailableModels] = useState<ModelInfo[]>([]);
  const [availableSessions, setAvailableSessions] = useState<SessionInfo[]>([]);
  const [latestVersion, setLatestVersion] = useState<string | null>(null);

  const closeModal = useCallback(() => {
    setModalMode('none');
    setToolOutput(null);
    setProviderEntries([]);
    setPendingSetupProvider(null);
    setPendingComplexPrompt(null);
    setPreviousSession(null);
    setAvailableModels([]);
    setAvailableSessions([]);
    setLatestVersion(null);
  }, []);

  const hasRenderableModal = isModalRenderable({
    modalMode,
    toolOutput,
    availableModels,
    latestVersion,
    previousSession,
    pendingComplexPrompt,
    providerEntries,
    pendingSetupProvider,
  });

  return useMemo(() => ({
    modalMode, setModalMode, toolOutput, setToolOutput,
    providerEntries, setProviderEntries,
    pendingSetupProvider, setPendingSetupProvider,
    pendingComplexPrompt, setPendingComplexPrompt,
    previousSession, setPreviousSession,
    availableModels, setAvailableModels,
    availableSessions, setAvailableSessions,
    latestVersion, setLatestVersion,
    hasRenderableModal,
    closeModal,
    reset: closeModal,
  }), [
    modalMode, toolOutput, providerEntries, pendingSetupProvider,
    pendingComplexPrompt, previousSession, availableModels,
    availableSessions, latestVersion, hasRenderableModal, closeModal,
  ]);
}
