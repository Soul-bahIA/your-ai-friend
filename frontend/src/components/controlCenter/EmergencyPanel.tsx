// Control Center — STOP SOULBAH et SAFE MODE.
//  - STOP : tout admin, SANS code (doit être immédiat) ; raison pré-remplie, modifiable.
//  - SAFE MODE : tout admin, sans code.
//  - Levée de l'un ou l'autre : PDG / Super Admin + raison + code TOTP (ou confirmation < 5 min).
//  - État illisible (réseau, limite de débit…) : le bouton STOP reste disponible (il ne dépend pas de l'état).
import { useState } from "react";
import { OctagonX, ShieldAlert, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  cleanReason,
  emergencyStop,
  enableSafeMode,
  liftEmergencyStop,
  liftSafeMode,
  permissionsFor,
  type SystemStateView,
  fmtDate,
} from "@/lib/controlCenter";
import { ReasonField, TotpField, ToneBadge } from "./shared";
import { useAdminAction } from "./useAdmin";

interface Props {
  state: SystemStateView | null;
  /** Lecture de l'état en échec : affichée, sans retirer STOP. */
  stateError?: string | null;
  onRetry?: () => void;
  topRole: string | null;
  onState: (s: SystemStateView) => void;
  onSessionLost: () => void;
}

type Form = null | "stop" | "safe" | "lift-stop" | "lift-safe";

const EmergencyPanel = ({ state, stateError = null, onRetry, topRole, onState, onSessionLost }: Props) => {
  const perms = permissionsFor(topRole);
  const { run, busy } = useAdminAction(onSessionLost);
  const [form, setForm] = useState<Form>(null);
  const [reason, setReason] = useState("");
  const [totp, setTotp] = useState("");

  const open = (f: Form, defaultReason = "") => {
    setForm(f);
    setReason(defaultReason);
    setTotp("");
  };
  const reasonOk = cleanReason(reason) !== null;

  const submit = async () => {
    const r = cleanReason(reason);
    if (!r || !form) return;
    const out =
      form === "stop"
        ? await run(() => emergencyStop(r), (o) => `STOP SOULBAH activé — ${o.stopped_tasks} tâche(s) arrêtée(s)`)
        : form === "safe"
          ? await run(() => enableSafeMode(r), (o) => `SAFE MODE activé — ${o.stopped_tasks} tâche(s) d'écriture arrêtée(s)`)
          : form === "lift-stop"
            ? await run(() => liftEmergencyStop(r, totp), (o) => `STOP levé — ${o.resumed_tasks} tâche(s) reprise(s)`)
            : await run(() => liftSafeMode(r, totp), (o) => `SAFE MODE levé — ${o.resumed_tasks} tâche(s) reprise(s)`);
    if (out) {
      onState(out.state);
      setForm(null);
    }
  };

  const lifting = form === "lift-stop" || form === "lift-safe";
  const stopOn = state?.emergency_stop === true;
  const safeOn = state?.safe_mode === true;

  return (
    <Card className={stopOn ? "border-destructive/60" : safeOn ? "border-warning/60" : ""}>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <OctagonX className="h-4 w-4 text-destructive" aria-hidden="true" /> Arrêt d'urgence
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {state ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {state.emergency_stop ? (
            <ToneBadge tone="destructive" testId="stop-status">STOP SOULBAH ACTIF</ToneBadge>
          ) : (
            <ToneBadge tone="success" testId="stop-status">Agents autorisés</ToneBadge>
          )}
          {state.safe_mode ? <ToneBadge tone="warning" testId="safe-status">SAFE MODE (lecture seule)</ToneBadge> : null}
          <span className="text-xs text-muted-foreground">
            Mode {state.effective.mode} · Internet {state.effective.internet ? "ouvert" : "fermé"} · IA externes{" "}
            {state.effective.external_ai ? "ouvertes" : "fermées"} · état v{state.version}
          </span>
        </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2 text-sm" data-testid="state-unknown">
            <ToneBadge tone="warning" testId="stop-status">État du système inconnu</ToneBadge>
            <span className="text-xs text-muted-foreground">
              {stateError ? `Lecture impossible : ${stateError}. ` : "Lecture en cours… "}Le STOP reste disponible.
            </span>
            {stateError && onRetry ? (
              <Button type="button" size="sm" variant="ghost" onClick={onRetry}>
                Réessayer
              </Button>
            ) : null}
          </div>
        )}
        {state?.emergency_stop ? (
          <p className="text-xs text-destructive">
            Depuis le {fmtDate(state.emergency_stop_at)} — {state.emergency_stop_reason ?? "sans raison"}. Aucun bail, aucune action,
            aucune création de tâche ; les tâches en cours ont été arrêtées et reprendront à la levée.
          </p>
        ) : null}
        {state?.safe_mode ? <p className="text-xs text-warning">SAFE MODE — {state.safe_mode_reason ?? "sans raison"}. Toute écriture est refusée.</p> : null}

        {form === null ? (
          <div className="flex flex-wrap gap-2">
            {!stopOn && perms.stop ? (
              <Button variant="destructive" className="gap-2" onClick={() => open("stop", "Arrêt d'urgence depuis le Control Center")}>
                <OctagonX className="h-4 w-4" aria-hidden="true" /> STOP SOULBAH
              </Button>
            ) : null}
            {!safeOn && perms.safeMode ? (
              <Button variant="outline" className="gap-2 border-warning/50 text-warning" onClick={() => open("safe", "Passage en lecture seule")}>
                <ShieldAlert className="h-4 w-4" aria-hidden="true" /> Activer SAFE MODE
              </Button>
            ) : null}
            {stopOn && perms.lift ? (
              <Button variant="outline" className="gap-2" onClick={() => open("lift-stop")}>
                <ShieldCheck className="h-4 w-4" aria-hidden="true" /> Lever le STOP
              </Button>
            ) : null}
            {safeOn && perms.lift ? (
              <Button variant="outline" className="gap-2" onClick={() => open("lift-safe")}>
                <ShieldCheck className="h-4 w-4" aria-hidden="true" /> Lever le SAFE MODE
              </Button>
            ) : null}
            {(stopOn || safeOn) && !perms.lift ? (
              <p className="text-xs text-muted-foreground">La levée est réservée au PDG et au Super Admin.</p>
            ) : null}
          </div>
        ) : (
          <form
            className="space-y-3 rounded-md border border-border p-3"
            data-testid="emergency-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy && reasonOk) void submit();
            }}
          >
            <p className="text-sm font-medium">
              {form === "stop"
                ? "Arrêter immédiatement tous les agents ?"
                : form === "safe"
                  ? "Passer Soulbah en lecture seule ?"
                  : form === "lift-stop"
                    ? "Lever le STOP : les tâches arrêtées reprendront."
                    : "Lever le SAFE MODE : les écritures redeviennent possibles."}
            </p>
            <ReasonField id="emergency-reason" value={reason} onChange={setReason} autoFocus />
            {lifting ? <TotpField id="emergency-totp" value={totp} onChange={setTotp} /> : null}
            <div className="flex gap-2">
              <Button type="submit" variant={form === "stop" ? "destructive" : "default"} disabled={busy || !reasonOk}>
                {form === "stop" ? "Confirmer l'arrêt" : form === "safe" ? "Activer" : "Lever"}
              </Button>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => setForm(null)}>
                Annuler
              </Button>
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  );
};

export default EmergencyPanel;
