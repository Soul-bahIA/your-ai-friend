// Control Center — rôles d'administration. Lecture : tout admin. Attribution / retrait : PDG seulement, code TOTP,
// raison ; jamais le rôle PDG (commande locale), jamais ses propres rôles ; un rôle retiré ferme aussitôt les
// sessions d'administration du compte.
import { useState } from "react";
import { RefreshCw, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import ErrorState from "@/components/ErrorState";
import {
  BOOTSTRAP_COMMAND,
  ROLE_LABELS,
  cleanReason,
  fetchRoles,
  grantRole,
  permissionsFor,
  revokeRole,
  type RoleAssignment,
  SELECT_CLASS,
  fmtDate,
} from "@/lib/controlCenter";
import { ReasonField, TotpField, ToneBadge } from "./shared";
import { useAdminAction, useAdminData } from "./useAdmin";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RolesPanel = ({ topRole, selfId, onSessionLost }: { topRole: string | null; selfId: string; onSessionLost: () => void }) => {
  const perms = permissionsFor(topRole);
  const { data, error, loading, reload } = useAdminData(fetchRoles, onSessionLost);
  const { run, busy } = useAdminAction(onSessionLost);
  const [userId, setUserId] = useState("");
  const [role, setRole] = useState<"admin" | "super_admin">("admin");
  const [reason, setReason] = useState("");
  const [totp, setTotp] = useState("");
  const [revoking, setRevoking] = useState<RoleAssignment | null>(null);

  const reset = () => {
    setReason("");
    setTotp("");
  };

  const grant = async () => {
    const r = cleanReason(reason);
    if (!r || !UUID_RE.test(userId.trim())) return;
    const out = await run(() => grantRole(userId, role, r, totp), (o) =>
      `Rôle ${ROLE_LABELS[o.role]} attribué${o.second_factor_enrolled ? "" : " — second facteur à inscrire par la commande locale"}`);
    if (out) {
      setUserId("");
      reset();
      reload();
    }
  };

  const revoke = async () => {
    const r = cleanReason(reason);
    if (!revoking || !r) return;
    const out = await run(() => revokeRole(revoking.user_id, revoking.role, r, totp), (o) =>
      `Rôle retiré${o.revoked_sessions ? ` — ${o.revoked_sessions} session(s) d'administration fermée(s)` : ""}`);
    if (out) {
      setRevoking(null);
      reset();
      reload();
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <Users className="h-4 w-4 text-primary" aria-hidden="true" /> Rôles d'administration
        </CardTitle>
        <Button size="sm" variant="ghost" className="gap-1" onClick={reload} disabled={loading} aria-label="Actualiser les rôles">
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" /> Actualiser
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        {error ? (
          <ErrorState compact message="Rôles illisibles" detail={error} onRetry={reload} />
        ) : !data ? (
          <p className="text-xs text-muted-foreground">Chargement…</p>
        ) : (
          <ul className="divide-y divide-border">
            {data.map((a) => (
              <li key={`${a.user_id}-${a.role}`} className="flex flex-wrap items-center gap-2 py-2 text-sm" data-testid="role-row">
                <ToneBadge tone={a.role === "pdg" ? "destructive" : a.role === "super_admin" ? "warning" : "primary"}>{ROLE_LABELS[a.role] ?? a.role}</ToneBadge>
                <span>{a.email ?? a.user_id}</span>
                {a.user_id === selfId ? <span className="text-[10px] text-muted-foreground">(vous)</span> : null}
                <span className="text-[10px] text-muted-foreground">
                  depuis le {fmtDate(a.created_at)} · second facteur {a.second_factor_enrolled ? "inscrit" : "NON inscrit"}
                </span>
                {perms.roles && a.role !== "pdg" && a.user_id !== selfId ? (
                  <Button size="sm" variant="outline" className="ml-auto h-7" disabled={busy} onClick={() => { setRevoking(a); reset(); }}>
                    Retirer
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}

        {revoking ? (
          <div className="space-y-3 rounded-md border border-destructive/40 p-3" data-testid="revoke-form">
            <p className="text-sm">Retirer le rôle {ROLE_LABELS[revoking.role]} de {revoking.email ?? revoking.user_id} ?</p>
            <ReasonField id="revoke-reason" value={reason} onChange={setReason} />
            <TotpField id="revoke-totp" value={totp} onChange={setTotp} />
            <div className="flex gap-2">
              <Button size="sm" variant="destructive" disabled={busy || cleanReason(reason) === null} onClick={() => void revoke()}>
                Retirer le rôle
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRevoking(null)}>
                Annuler
              </Button>
            </div>
          </div>
        ) : null}

        {perms.roles && !revoking ? (
          <div className="space-y-3 rounded-md border border-border p-3" data-testid="grant-form">
            <p className="text-sm font-medium">Attribuer un rôle</p>
            <div className="space-y-1">
              <Label htmlFor="grant-user" className="text-xs">Identifiant du compte (uuid)</Label>
              <Input id="grant-user" value={userId} className="font-mono" onChange={(e) => setUserId(e.target.value)} />
            </div>
            <label className="flex items-center gap-2 text-xs">
              Rôle
              <select className={SELECT_CLASS} value={role} onChange={(e) => setRole(e.target.value as "admin" | "super_admin")} aria-label="Rôle à attribuer">
                <option value="admin">Admin</option>
                <option value="super_admin">Super Admin</option>
              </select>
            </label>
            <ReasonField id="grant-reason" value={reason} onChange={setReason} />
            <TotpField id="grant-totp" value={totp} onChange={setTotp} />
            <Button size="sm" disabled={busy || cleanReason(reason) === null || !UUID_RE.test(userId.trim())} onClick={() => void grant()}>
              Attribuer
            </Button>
            <p className="text-[10px] text-muted-foreground">
              Le rôle PDG ne s'attribue jamais ici : commande locale sur la machine du Trusted Core (<code>{BOOTSTRAP_COMMAND}</code>). Le
              nouveau compte inscrit ensuite son second facteur par la même commande, sans <code>--role</code>.
            </p>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
};

export default RolesPanel;
