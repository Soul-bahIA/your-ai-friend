// Control Center (CC LOT 1) — exécution et lecture des ressources d'administration : session perdue (expirée,
// révoquée, rôle retiré) → onSessionLost (retour à la connexion) ; refus → message précis du serveur.
import { useCallback, useEffect, useState } from "react";
import { useToast } from "@/hooks/use-toast";
import { isAbortError } from "@/lib/api";
import { adminErrorMessage, isAdminSessionRequired } from "@/lib/controlCenter";

/**
 * Exécute une action d'administration : renvoie son résultat, ou null en cas d'échec (déjà signalé).
 * Session d'administration perdue (expirée, révoquée, rôle retiré) → onSessionLost (retour à la connexion).
 */
export function useAdminAction(onSessionLost: () => void) {
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const run = useCallback(
    async <T,>(fn: () => Promise<T>, success?: (r: T) => string | null, onError?: (err: unknown) => void): Promise<T | null> => {
      setBusy(true);
      try {
        const r = await fn();
        const msg = success?.(r);
        if (msg) toast({ title: msg });
        return r;
      } catch (err) {
        if (isAdminSessionRequired(err)) {
          toast({ title: "Session d'administration terminée", description: adminErrorMessage(err), variant: "destructive" });
          onSessionLost();
        } else {
          toast({ title: "Action refusée", description: adminErrorMessage(err), variant: "destructive" });
        }
        onError?.(err);
        return null;
      } finally {
        setBusy(false);
      }
    },
    [onSessionLost, toast],
  );
  return { run, busy };
}

/** Lecture d'une ressource d'administration (session perdue → onSessionLost). */
export function useAdminData<T>(fetcher: (signal: AbortSignal) => Promise<T>, onSessionLost: () => void) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    fetcher(controller.signal)
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((err) => {
        if (isAbortError(err)) return;
        if (isAdminSessionRequired(err)) onSessionLost();
        else setError(adminErrorMessage(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
    // fetcher : fonction stable du module (lib/controlCenter) ; tick : rechargement demandé.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, loading, reload };
}
