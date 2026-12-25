// Control Center — historique de l'état du système : ancienne valeur, nouvelle, auteur, raison.
import { History, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import ErrorState from "@/components/ErrorState";
import {
  SWITCH_LABELS,
  actorLabel,
  fetchHistory,
  formatSwitchValue,
  type SwitchName,
  fmtDate,
} from "@/lib/controlCenter";
import { useAdminData } from "./useAdmin";

const FIELD_LABELS: Record<string, string> = { emergency_stop: "STOP SOULBAH", safe_mode: "SAFE MODE", ...SWITCH_LABELS };

const HistoryPanel = ({ onSessionLost }: { onSessionLost: () => void }) => {
  const { data, error, loading, reload } = useAdminData((signal) => fetchHistory(100, signal), onSessionLost);
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <History className="h-4 w-4 text-primary" aria-hidden="true" /> Historique des changements
        </CardTitle>
        <Button size="sm" variant="ghost" className="gap-1" onClick={reload} disabled={loading} aria-label="Actualiser l'historique">
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" /> Actualiser
        </Button>
      </CardHeader>
      <CardContent>
        {error ? (
          <ErrorState compact message="Historique illisible" detail={error} onRetry={reload} />
        ) : !data ? (
          <p className="text-xs text-muted-foreground">Chargement…</p>
        ) : data.length === 0 ? (
          <p className="text-xs text-muted-foreground">Aucun changement enregistré.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-border text-left text-muted-foreground">
                  <th className="py-2 pr-3 font-medium">Date</th>
                  <th className="py-2 pr-3 font-medium">Réglage</th>
                  <th className="py-2 pr-3 font-medium">Ancien → nouveau</th>
                  <th className="py-2 pr-3 font-medium">Auteur</th>
                  <th className="py-2 font-medium">Raison</th>
                </tr>
              </thead>
              <tbody>
                {data.map((e, i) => (
                  <tr key={`${e.version}-${e.switch}-${i}`} className="border-b border-border/50 align-top" data-testid="history-row">
                    <td className="py-2 pr-3 whitespace-nowrap">{fmtDate(e.changed_at)}</td>
                    <td className="py-2 pr-3">{FIELD_LABELS[e.switch as SwitchName] ?? e.switch} <span className="text-muted-foreground">v{e.version}</span></td>
                    <td className="py-2 pr-3 font-mono">{formatSwitchValue(e.old)} → {formatSwitchValue(e.new)}</td>
                    <td className="py-2 pr-3">{actorLabel(e.changed_by)}</td>
                    <td className="py-2 break-words">{e.reason ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
};

export default HistoryPanel;
