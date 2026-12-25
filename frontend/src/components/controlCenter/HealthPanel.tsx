// Control Center — tableau de santé (base, python-ia, serveurs de modèles, PC exécutants, scheduler, Trusted
// Core). Chaque lecture est aussi enregistrée côté serveur (soulbah.system_health).
import { Activity, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import ErrorState from "@/components/ErrorState";
import {
  COMPONENT_LABELS,
  HEALTH_LABELS,
  HEALTH_TONE,
  fetchHealth,
  healthSummary,
  fmtDate,
} from "@/lib/controlCenter";
import { ToneBadge } from "./shared";
import { useAdminData } from "./useAdmin";

const HealthPanel = ({ onSessionLost }: { onSessionLost: () => void }) => {
  const { data, error, loading, reload } = useAdminData(fetchHealth, onSessionLost);
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <Activity className="h-4 w-4 text-primary" aria-hidden="true" /> Santé du système
        </CardTitle>
        <Button size="sm" variant="ghost" className="gap-1" onClick={reload} disabled={loading} aria-label="Actualiser la santé">
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" /> Actualiser
        </Button>
      </CardHeader>
      <CardContent>
        {error ? (
          <ErrorState compact message="Relevé de santé impossible" detail={error} onRetry={reload} />
        ) : !data ? (
          <p className="text-xs text-muted-foreground">Relevé en cours…</p>
        ) : (
          <>
            <div className="mb-3 flex items-center gap-2 text-xs text-muted-foreground">
              Global : <ToneBadge tone={HEALTH_TONE[data.status]} testId="health-overall">{HEALTH_LABELS[data.status]}</ToneBadge>
              <span>relevé du {fmtDate(data.checked_at)}</span>
            </div>
            <ul className="grid gap-2 sm:grid-cols-2">
              {data.components.map((c) => (
                <li key={c.component} className="rounded-md border border-border p-3" data-testid={`health-${c.component}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium">{COMPONENT_LABELS[c.component] ?? c.component}</span>
                    <ToneBadge tone={HEALTH_TONE[c.status]}>{HEALTH_LABELS[c.status]}</ToneBadge>
                  </div>
                  <p className="mt-1 text-[11px] text-muted-foreground">{healthSummary(c)}</p>
                </li>
              ))}
            </ul>
          </>
        )}
      </CardContent>
    </Card>
  );
};

export default HealthPanel;
