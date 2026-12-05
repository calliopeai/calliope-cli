/**
 * UI state - model / provider / mode
 *
 * The active provider, model, mode, and the routing/breaker flags shown in the
 * status bar. Explicit session choices outrank environment and trusted project
 * defaults; reset() restores the startup choices.
 */

import { useState, useCallback } from 'react';
import * as config from '../../config.js';
import type { LLMProvider, Mode } from '../../types.js';
import { resolvePreferences, type ModelPreference, type ResolvedPreference } from '../../preferences/index.js';

type BreakerHealth = 'ok' | 'warning' | 'tripped';

function initialSmartRoute(): boolean {
  return config.get('routing')?.enabled ?? false;
}

interface ExecutionModeState {
  mode: Mode;
  confirmMode: boolean;
  confirmCritical: boolean;
}

function initialExecutionMode(skipPermissions: boolean, confirmCritical = false): ExecutionModeState {
  if (!skipPermissions) return { mode: 'hybrid', confirmMode: true, confirmCritical: false };
  return { mode: 'work', confirmMode: false, confirmCritical };
}

export interface ModelStateHook {
  provider: LLMProvider;
  setProvider: React.Dispatch<React.SetStateAction<LLMProvider>>;
  model: string | undefined;
  setModel: React.Dispatch<React.SetStateAction<string | undefined>>;
  mode: Mode;
  setMode: React.Dispatch<React.SetStateAction<Mode>>;
  confirmMode: boolean;
  setConfirmMode: React.Dispatch<React.SetStateAction<boolean>>;
  confirmCritical: boolean;
  setConfirmCritical: React.Dispatch<React.SetStateAction<boolean>>;
  cycleMode: () => void;
  autoRoute: boolean;
  setAutoRoute: React.Dispatch<React.SetStateAction<boolean>>;
  smartRouteActive: boolean;
  setSmartRouteActive: React.Dispatch<React.SetStateAction<boolean>>;
  breakerHealth: BreakerHealth;
  setBreakerHealth: React.Dispatch<React.SetStateAction<BreakerHealth>>;
  reset: () => void;
  sources: ResolvedPreference['sources'];
  warnings: string[];
  reload: (cwd: string) => void;
}

export function useModelState(initial?: ModelPreference, skipPermissions = true, initialConfirmCritical = false): ModelStateHook {
  const [choice, setChoice] = useState(() => resolvePreferences(process.cwd(), { session: initial }));
  const { provider, model, sources, warnings } = choice;
  const setProvider: ModelStateHook['setProvider'] = useCallback(value => setChoice(previous => {
    const provider = typeof value === 'function' ? value(previous.provider) : value;
    return { ...previous, provider, model: provider === previous.provider ? previous.model : undefined,
      sources: { provider: 'session', model: provider === previous.provider ? previous.sources.model : null } };
  }), []);
  const setModel: ModelStateHook['setModel'] = useCallback(value => setChoice(previous => {
    const model = typeof value === 'function' ? value(previous.model) : value;
    return { ...previous, model, sources: { ...previous.sources, model: model ? 'session' : null } };
  }), []);
  const [executionMode, setExecutionMode] = useState<ExecutionModeState>(() => initialExecutionMode(skipPermissions, initialConfirmCritical));
  const { mode, confirmMode, confirmCritical } = executionMode;
  const setMode: ModelStateHook['setMode'] = useCallback(value => setExecutionMode(previous => ({
    ...previous,
    mode: typeof value === 'function' ? value(previous.mode) : value,
  })), []);
  const setConfirmMode: ModelStateHook['setConfirmMode'] = useCallback(value => setExecutionMode(previous => ({
    ...previous,
    confirmMode: typeof value === 'function' ? value(previous.confirmMode) : value,
  })), []);
  const setConfirmCritical: ModelStateHook['setConfirmCritical'] = useCallback(value => setExecutionMode(previous => ({
    ...previous,
    confirmCritical: typeof value === 'function' ? value(previous.confirmCritical) : value,
  })), []);
  // Cycle monotonically from most restrictive to least restrictive:
  // plan -> hybrid -> work -> auto-safe -> auto -> plan
  const cycleMode = useCallback(() => {
    setExecutionMode(previous => {
      if (!previous.confirmMode) {
        if (previous.confirmCritical) return { mode: 'work', confirmMode: false, confirmCritical: false };
        return { mode: 'plan', confirmMode: true, confirmCritical: false };
      }
      if (previous.mode === 'plan') return { mode: 'hybrid', confirmMode: true, confirmCritical: false };
      if (previous.mode === 'hybrid') return { mode: 'work', confirmMode: true, confirmCritical: false };
      return { mode: 'work', confirmMode: false, confirmCritical: true };
    });
  }, []);
  const [autoRoute, setAutoRoute] = useState<boolean>(false);    // Auto model routing
  const [smartRouteActive, setSmartRouteActive] = useState<boolean>(initialSmartRoute);
  const [breakerHealth, setBreakerHealth] = useState<BreakerHealth>('ok');
  const reload = useCallback((cwd: string) => setChoice(previous => resolvePreferences(cwd, { session: {
    ...(['session', 'turn'].includes(previous.sources.provider) ? { provider: previous.provider, model: null } : {}),
    ...(previous.sources.model && ['session', 'turn'].includes(previous.sources.model) ? { model: previous.model } : {}),
  } })), []);

  const reset = useCallback(() => {
    setChoice(resolvePreferences(process.cwd(), { session: initial }));
    setExecutionMode(initialExecutionMode(skipPermissions, initialConfirmCritical));
    setAutoRoute(false);
    setSmartRouteActive(initialSmartRoute());
    setBreakerHealth('ok');
  }, [initial, skipPermissions, initialConfirmCritical]);

  return {
    reload, sources, warnings, provider, setProvider,
    model, setModel,
    mode, setMode,
    confirmMode, setConfirmMode,
    confirmCritical, setConfirmCritical,
    cycleMode,
    autoRoute, setAutoRoute,
    smartRouteActive, setSmartRouteActive,
    breakerHealth, setBreakerHealth,
    reset,
  };
}
