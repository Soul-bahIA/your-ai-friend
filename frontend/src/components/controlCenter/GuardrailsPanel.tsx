// Control Center — garde-fous : visibles, versionnés, protégés.
//  - Critique ou immuable : « Protégé par le Trusted Core », jamais modifiable par l'API (tentative tracée).
//  - Autres : PDG / Super Admin + justification + code TOTP ; chaque modification crée une version.
import { useState } from "react";
import { Lock, RefreshCw, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import ErrorState from "@/components/ErrorState";
import {
  GUARDRAIL_LEVELS,
  actorLabel,
  cleanReason,
  fetchGuardrails,
  parseGuardrailValue,
  patchGuardrail,
  permissionsFor,
  type Guardrail,
  SELECT_CLASS,
  fmtDate,
} from "@/lib/controlCenter";
import { ReasonField, TotpField, ToneBadge } from "./shared";
import { useAdminAction, useAdminData } from "./useAdmin";

const preview = (v: unknown) => {
  const s = JSON.stringify(v);
  return s.length > 160 ? `${s.slice(0, 160)}…` : s;
};

const GuardrailsPanel = ({ topRole, onSessionLost }: { topRole: string | null; onSessionLost: () => void }) => {
  const perms = permissionsFor(topRole);
  const { data, error, loading, reload } = useAdminData(fetchGuardrails, onSessionLost);
  const { run, busy } = useAdminAction(onSessionLost);
  const [editing, setEditing] = useState<Guardrail | null>(null);
  const [level, setLevel] = useState("");
  const [valueText, setValueText] = useState("");
  const [justification, setJustification] = useState("");
  const [totp, setTotp] = useState("");

  const edit = (g: Guardrail) => {
    setEditing(g);
    setLevel(g.level);
    setValueText(JSON.stringify(g.value, null, 2));
    setJustification("");
    setTotp("");
  };

  const parsed = editing ? parseGuardrailValue(valueText) : null;
  const save = async () => {
    const j = cleanReason(justification);
    if (!editing || !j || !parsed?.ok) return;
    const out = await run(
      () => patchGuardrail(editing.key, { level, value: parsed.value }, j, totp),
      (o) => (o.changed ? `Garde-fou « ${editing.name} » modifié (version ${o.guardrail.version})` : "Aucun changement"),
    );
    if (out) {
      setEditing(null);
      reload();
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <ShieldCheck className="h-4 w-4 text-primary" aria-hidden="true" /> Garde-fous
        </CardTitle>
        <Button size="sm" variant="ghost" className="gap-1" onClick={reload} disabled={loading} aria-label="Actualiser les garde-fous">
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" /> Actualiser
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        {error ? (
          <ErrorState compact message="Garde-fous illisibles" detail={error} onRetry={reload} />
        ) : !data ? (
          <p className="text-xs text-muted-foreground">Chargement…</p>
        ) : (
          <>
            {data.guardrails.length === 0 ? <p className="text-xs text-muted-foreground">Aucun garde-fou enregistré.</p> : null}
            <ul className="space-y-2">
              {data.guardrails.map((g) => (
                <li key={g.id} className="rounded-md border border-border p-3" data-testid={`guardrail-${g.key}`}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{g.name}</span>
                    <span className="font-mono text-[10px] text-muted-foreground">{g.key}</span>
                    <ToneBadge tone="primary">{g.level}</ToneBadge>
                    <span className="text-[10px] text-muted-foreground">{g.category} · v{g.version}</span>
                    {g.protected ? (
                      <ToneBadge tone="warning">
                        <Lock className="mr-1 h-3 w-3" aria-hidden="true" /> Protégé par le Trusted Core
                      </ToneBadge>
                    ) : perms.guardrails ? (
                      <Button size="sm" variant="outline" className="ml-auto h-7" onClick={() => edit(g)} disabled={busy}>
                        Modifier
                      </Button>
                    ) : null}
                  </div>
                  <p className="mt-1 text-[11px] text-muted-foreground">{g.description}</p>
                  <p className="mt-1 break-all font-mono text-[10px] text-muted-foreground">{preview(g.value)}</p>
                  {g.versions.length ? (
                    <p className="mt-1 text-[10px] text-muted-foreground">
                      Dernière version : {fmtDate(g.versions[0].changed_at)} par {actorLabel(g.versions[0].changed_by)}
                      {g.versions[0].justification ? ` — ${g.versions[0].justification}` : ""}
                    </p>
                  ) : null}
                  {editing?.id === g.id ? (
                    <div className="mt-3 space-y-3 rounded-md border border-border p-3" data-testid="guardrail-form">
                      <label className="flex items-center gap-2 text-xs">
                        Niveau
                        <select className={SELECT_CLASS} value={level} onChange={(e) => setLevel(e.target.value)} aria-label="Niveau du garde-fou">
                          {GUARDRAIL_LEVELS.map((l) => (
                            <option key={l} value={l}>{l}</option>
                          ))}
                        </select>
                      </label>
                      <div className="space-y-1">
                        <label htmlFor={`gr-value-${g.id}`} className="text-xs">Valeur (JSON, 8 Ko au plus)</label>
                        <Textarea id={`gr-value-${g.id}`} value={valueText} rows={6} className="font-mono text-xs" onChange={(e) => setValueText(e.target.value)} />
                        {parsed && !parsed.ok ? <p className="text-[11px] text-destructive">{parsed.error}</p> : null}
                      </div>
                      <ReasonField id={`gr-just-${g.id}`} label="Justification (obligatoire)" value={justification} onChange={setJustification} />
                      <TotpField id={`gr-totp-${g.id}`} value={totp} onChange={setTotp} />
                      <div className="flex gap-2">
                        <Button size="sm" disabled={busy || !parsed?.ok || cleanReason(justification) === null} onClick={() => void save()}>
                          Enregistrer une nouvelle version
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setEditing(null)} disabled={busy}>
                          Annuler
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
            {data.events.length ? (
              <div>
                <p className="mb-2 text-xs font-medium">Derniers événements</p>
                <ul className="space-y-1">
                  {data.events.slice(0, 20).map((e) => (
                    <li key={String(e.id)} className="text-[11px] text-muted-foreground">
                      {fmtDate(e.created_at)} · <span className={e.kind === "denied" ? "text-destructive" : ""}>{e.kind}</span> ·{" "}
                      {data.guardrails.find((g) => g.id === e.guardrail_id)?.key ?? e.guardrail_id}
                      {e.principal_type ? ` · ${e.principal_type}` : ""}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
};

export default GuardrailsPanel;
