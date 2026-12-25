// Control Center — interrupteurs maîtres (persistés, versionnés, audités côté serveur).
//  - Fermer (plus prudent) : tout admin + raison.
//  - Ouvrir (moins prudent) : PDG / Super Admin + raison + code TOTP (ou confirmation < 5 min).
//  - Valeurs proposées : les valeurs prudentes de ce lot seulement (le serveur refuse les autres).
import { useEffect, useState } from "react";
import { ToggleLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  LOT1_ALLOWED,
  SWITCH_HELP,
  SWITCH_LABELS,
  SWITCH_NAMES,
  cleanReason,
  formatSwitchValue,
  isBooleanSwitch,
  isOpening,
  isStepUpRequired,
  permissionsFor,
  setSwitch,
  type SwitchName,
  type SystemStateView,
  SELECT_CLASS,
} from "@/lib/controlCenter";
import { ReasonField, TotpField, ToneBadge } from "./shared";
import { useAdminAction } from "./useAdmin";

interface Props {
  state: SystemStateView;
  topRole: string | null;
  onState: (s: SystemStateView) => void;
  onSessionLost: () => void;
}

const valueTone = (v: unknown) => (v === true ? "success" : v === false || v === "OFF" ? "muted" : "primary") as "success" | "muted" | "primary";

const SwitchesPanel = ({ state, topRole, onState, onSessionLost }: Props) => {
  const perms = permissionsFor(topRole);
  const { run, busy } = useAdminAction(onSessionLost);
  const [pending, setPending] = useState<{ name: SwitchName; to: boolean | string } | null>(null);
  const [reason, setReason] = useState("");
  const [totp, setTotp] = useState("");
  const [enumChoice, setEnumChoice] = useState<Partial<Record<SwitchName, string>>>({});
  // Le serveur décide d'après la base : s'il réclame un code (état local périmé), le champ apparaît.
  const [codeRequested, setCodeRequested] = useState(false);

  // Nouvel état (autre admin, action, lecture périodique) : les choix non appliqués sont abandonnés.
  useEffect(() => {
    setEnumChoice({});
  }, [state.version]);

  const propose = (name: SwitchName, to: boolean | string) => {
    setPending({ name, to });
    setReason("");
    setTotp("");
    setCodeRequested(false);
  };

  const apply = async () => {
    const r = cleanReason(reason);
    if (!pending || !r) return;
    const needsCode = codeRequested || isOpening(pending.name, state.switches[pending.name], pending.to);
    const out = await run(
      () => setSwitch(pending.name, pending.to, r, needsCode ? totp : undefined),
      (o) => {
        if (!o.changed) return "Aucun changement (déjà à cette valeur)";
        const extra = o.paused_tasks ? ` — ${o.paused_tasks} tâche(s) arrêtée(s)` : o.resumed_tasks ? ` — ${o.resumed_tasks} tâche(s) reprise(s)` : "";
        return `${SWITCH_LABELS[pending.name]} : ${formatSwitchValue(o.from)} → ${formatSwitchValue(o.to)}${extra}`;
      },
      (err) => {
        if (isStepUpRequired(err)) setCodeRequested(true);
      },
    );
    if (out) {
      onState(out.state);
      setPending(null);
    }
  };

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <ToggleLeft className="h-4 w-4 text-primary" aria-hidden="true" /> Interrupteurs maîtres
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-2">
        <p className="text-xs text-muted-foreground">
          Effet réel immédiat, chaque changement est versionné et audité (ancienne valeur, nouvelle, auteur, raison). Ouvrir exige
          le rôle Super Admin ou PDG et un code TOTP ; fermer est permis à tout admin.
        </p>
        {!perms.openSwitch ? (
          <p className="text-xs text-warning" data-testid="switch-open-restricted">
            Votre rôle permet de fermer un interrupteur, pas de l'ouvrir : les boutons d'ouverture sont désactivés.
          </p>
        ) : null}
        <ul className="divide-y divide-border">
          {SWITCH_NAMES.map((name) => {
            const cur = state.switches[name];
            const isPending = pending?.name === name;
            const opening = isPending && isOpening(name, cur, pending!.to);
            const showCode = isPending && (opening || codeRequested);
            return (
              <li key={name} className="py-3" data-testid={`switch-${name}`}>
                <div className="flex flex-wrap items-center gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium">{SWITCH_LABELS[name]}</p>
                    <p className="text-[11px] text-muted-foreground">{SWITCH_HELP[name]}</p>
                  </div>
                  <ToneBadge tone={valueTone(cur)}>{formatSwitchValue(cur)}</ToneBadge>
                  {isBooleanSwitch(name) ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy || (cur !== true && !perms.openSwitch) || !perms.closeSwitch}
                      title={cur !== true && !perms.openSwitch ? "Ouvrir exige Super Admin ou PDG" : undefined}
                      onClick={() => propose(name, cur !== true)}
                    >
                      {cur === true ? "Couper" : "Activer"}
                    </Button>
                  ) : (
                    <span className="flex items-center gap-2">
                      <select
                        aria-label={`Nouvelle valeur : ${SWITCH_LABELS[name]}`}
                        className={SELECT_CLASS}
                        value={enumChoice[name] ?? String(cur)}
                        disabled={busy || !perms.closeSwitch}
                        onChange={(e) => setEnumChoice((c) => ({ ...c, [name]: e.target.value }))}
                      >
                        {LOT1_ALLOWED[name].map((v) => (
                          <option key={v} value={v}>{v}</option>
                        ))}
                      </select>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || (enumChoice[name] ?? String(cur)) === String(cur) || (isOpening(name, cur, enumChoice[name]) && !perms.openSwitch)}
                        onClick={() => propose(name, enumChoice[name] ?? String(cur))}
                      >
                        Appliquer
                      </Button>
                    </span>
                  )}
                </div>
                {isPending ? (
                  <form
                    className="mt-3 space-y-3 rounded-md border border-border p-3"
                    data-testid="switch-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!busy && cleanReason(reason) !== null) void apply();
                    }}
                  >
                    <p className="text-sm">
                      {SWITCH_LABELS[name]} : <strong>{formatSwitchValue(cur)}</strong> → <strong>{formatSwitchValue(pending!.to)}</strong>{" "}
                      {opening ? <ToneBadge tone="warning">ouverture</ToneBadge> : <ToneBadge tone="success">plus prudent</ToneBadge>}
                    </p>
                    <ReasonField id={`switch-reason-${name}`} value={reason} onChange={setReason} autoFocus />
                    {showCode ? <TotpField id={`switch-totp-${name}`} value={totp} onChange={setTotp} /> : null}
                    <div className="flex gap-2">
                      <Button type="submit" size="sm" disabled={busy || cleanReason(reason) === null}>
                        Confirmer
                      </Button>
                      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setPending(null)}>
                        Annuler
                      </Button>
                    </div>
                  </form>
                ) : null}
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
};

export default SwitchesPanel;
