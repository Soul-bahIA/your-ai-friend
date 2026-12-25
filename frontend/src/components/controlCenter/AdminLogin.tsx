// Control Center — ouverture de la session d'administration (code TOTP ou code de secours).
import { useState, type FormEvent } from "react";
import { KeyRound, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  adminErrorMessage,
  openAdminSession,
  type AdminMe,
  ROLE_LABELS,
  fmtDate,
} from "@/lib/controlCenter";

const AdminLogin = ({ me, onOpened }: { me: AdminMe; onOpened: () => void }) => {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const locked = me.second_factor.locked_until && new Date(me.second_factor.locked_until).getTime() > Date.now();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!code.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await openAdminSession(code);
      setCode("");
      onOpened();
    } catch (err) {
      setError(adminErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="max-w-md">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <KeyRound className="h-4 w-4 text-primary" aria-hidden="true" /> Ouvrir la session d'administration
        </CardTitle>
      </CardHeader>
      <CardContent>
        <p className="mb-4 text-xs text-muted-foreground">
          Compte {me.email ?? me.user_id} · rôle {ROLE_LABELS[me.top_role ?? ""] ?? me.top_role}. La session expire après 15 min
          d'inactivité et 60 min au plus. Codes de secours restants : {me.second_factor.recovery_codes_remaining}.
        </p>
        {locked ? (
          <p role="alert" className="mb-3 text-xs text-destructive">
            Compte verrouillé jusqu'au {fmtDate(me.second_factor.locked_until)} après des codes faux répétés.
          </p>
        ) : null}
        <form onSubmit={submit} className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="admin-code" className="text-xs">Code TOTP (6 chiffres) ou code de secours</Label>
            <Input
              id="admin-code"
              value={code}
              autoComplete="one-time-code"
              inputMode="text"
              maxLength={20}
              className="font-mono"
              placeholder="123456"
              onChange={(e) => setCode(e.target.value)}
              disabled={busy}
            />
          </div>
          {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
          <Button type="submit" disabled={busy || !code.trim()} className="gap-2">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null} Ouvrir la session
          </Button>
        </form>
      </CardContent>
    </Card>
  );
};

export default AdminLogin;
