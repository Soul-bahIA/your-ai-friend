// CC LOT 1 — état du Trusted Core (STOP SOULBAH, SAFE MODE, interrupteurs) lu périodiquement ; arrêt sur 404
// (serveur antérieur au Control Center).
//
// Un seul instantané PARTAGÉ par tous les composants (bandeau, Control Center) : l'état renvoyé par une action
// s'affiche partout tout de suite. Un instantané plus ancien (version inférieure, par exemple une lecture partie
// avant l'action et revenue après) est ignoré : l'écran ne revient jamais en arrière.
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, errorMessage, isAbortError } from "@/lib/api";
import { fetchSystemState, type SystemStateView } from "@/lib/controlCenter";

let shared: SystemStateView | null = null;
const listeners = new Set<(s: SystemStateView) => void>();

/** Publie un état à tous les abonnés, sauf s'il est plus ancien que celui déjà connu. */
export function publishSystemState(next: SystemStateView): void {
  if (shared && next.version < shared.version) return;
  shared = next;
  for (const l of listeners) l(next);
}

/** Tests : oublie l'état partagé. */
export function resetSystemStateStore(): void {
  shared = null;
}

export interface UseSystemState {
  state: SystemStateView | null;
  error: string | null;
  unavailable: boolean;
  refresh: () => void;
  /** Applique tout de suite l'état renvoyé par une action (sans attendre la prochaine lecture), partout. */
  setState: (s: SystemStateView) => void;
}

export function useSystemState(enabled: boolean, intervalMs = 10_000): UseSystemState {
  const [state, setLocal] = useState<SystemStateView | null>(shared);
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [tick, setTick] = useState(0);
  const stopped = useRef(false);

  useEffect(() => {
    listeners.add(setLocal);
    if (shared) setLocal(shared);
    return () => {
      listeners.delete(setLocal);
    };
  }, []);

  useEffect(() => {
    if (!enabled || stopped.current) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;
    const run = async () => {
      controller = new AbortController();
      try {
        const s = await fetchSystemState(controller.signal);
        if (cancelled) return;
        publishSystemState(s);
        setError(null);
      } catch (err) {
        if (cancelled || isAbortError(err)) return;
        if (err instanceof ApiError && err.status === 404) {
          stopped.current = true;
          setUnavailable(true);
          return;
        }
        setError(errorMessage(err));
      }
      if (!cancelled && intervalMs > 0) timer = setTimeout(run, intervalMs);
    };
    void run();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      controller?.abort();
    };
  }, [enabled, intervalMs, tick]);

  const refresh = useCallback(() => setTick((t) => t + 1), []);
  return { state, error, unavailable, refresh, setState: publishSystemState };
}
