// Control Center — chargement d'une ressource d'administration liée à une clé (projet, question posée).
import { useEffect, useRef, useState } from "react";
import { isAbortError } from "@/lib/api";
import { adminErrorMessage, isAdminSessionRequired } from "@/lib/controlCenter";

/**
 * Requête en cours annulée au changement ; session perdue remontée ; erreur affichée. `refresh` qui change :
 * même question reposée, la réponse précédente reste affichée pendant le chargement.
 */
export function useLoad<T>(key: string | null, load: (signal: AbortSignal) => Promise<T>, onSessionLost: () => void, refresh = 0) {
  const [data, setData] = useState<{ key: string; value: T } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [nonce, setNonce] = useState(0);
  const loader = useRef(load);
  loader.current = load;
  const lost = useRef(onSessionLost);
  lost.current = onSessionLost;
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    // Réponse et fin du chargement posées ensemble (un seul rendu) ; réponse d'une requête annulée ignorée.
    loader
      .current(controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return;
        setData({ key, value });
        setLoading(false);
      })
      .catch((err) => {
        if (controller.signal.aborted || isAbortError(err)) return;
        setLoading(false);
        if (isAdminSessionRequired(err)) lost.current();
        else setError(adminErrorMessage(err));
      });
    return () => controller.abort();
  }, [key, nonce, refresh]);
  return { data: data && data.key === key ? data.value : null, error, loading, reload: () => setNonce((n) => n + 1) };
}
