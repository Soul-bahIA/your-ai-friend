// Control Center (CC LOT 1) — interface d'administration de Soulbah : arrêt d'urgence, SAFE MODE, interrupteurs
// maîtres, santé, garde-fous, historique, rôles, projets (CC LOT 2), index du code (CC LOT 3). Accès : PDG / Super Admin / Admin, session d'administration
// ouverte par un code TOTP local. Le serveur reste seul juge des droits : l'interface ne fait que les refléter.
import { useCallback, useEffect, useState } from "react";
import { Gauge, LogOut, Lock, Terminal } from "lucide-react";
import DashboardLayout from "@/components/DashboardLayout";
import ErrorState from "@/components/ErrorState";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAuth } from "@/hooks/useAuth";
import { useToast } from "@/hooks/use-toast";
import { useSystemState } from "@/hooks/useSystemState";
import { ApiError } from "@/lib/api";
import {
  BOOTSTRAP_COMMAND,
  ROLE_LABELS,
  adminErrorMessage,
  closeAdminSession,
  fetchAdminMe,
  permissionsFor,
  type AdminMe,
  fmtDate,
} from "@/lib/controlCenter";
import AdminLogin from "@/components/controlCenter/AdminLogin";
import EmergencyPanel from "@/components/controlCenter/EmergencyPanel";
import SwitchesPanel from "@/components/controlCenter/SwitchesPanel";
import HealthPanel from "@/components/controlCenter/HealthPanel";
import GuardrailsPanel from "@/components/controlCenter/GuardrailsPanel";
import HistoryPanel from "@/components/controlCenter/HistoryPanel";
import RolesPanel from "@/components/controlCenter/RolesPanel";
import ProjectsPanel from "@/components/controlCenter/ProjectsPanel";
import CodePanel from "@/components/controlCenter/CodePanel";
import GraphPanel from "@/components/controlCenter/GraphPanel";
import UiPanel from "@/components/controlCenter/UiPanel";

const Notice = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <Card className="max-w-2xl" data-testid="cc-notice">
    <CardHeader>
      <CardTitle className="flex items-center gap-2 text-base">
        <Lock className="h-4 w-4 text-muted-foreground" aria-hidden="true" /> {title}
      </CardTitle>
    </CardHeader>
    <CardContent className="space-y-3 text-sm text-muted-foreground">{children}</CardContent>
  </Card>
);

const Command = ({ children }: { children: string }) => (
  <pre className="flex items-start gap-2 overflow-x-auto rounded-md border border-border bg-secondary/40 p-3 font-mono text-xs text-foreground">
    <Terminal className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
    {children}
  </pre>
);

const ControlCenter = () => {
  const { user } = useAuth();
  const { toast } = useToast();
  const [me, setMe] = useState<AdminMe | null>(null);
  const [meError, setMeError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [loading, setLoading] = useState(true);
  const system = useSystemState(!!user && !!me?.session?.active, 10_000);

  const loadMe = useCallback(async () => {
    setLoading(true);
    try {
      setMe(await fetchAdminMe());
      setMeError(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) setUnavailable(true);
      else setMeError(adminErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const userId = user?.id;
  useEffect(() => {
    if (userId) void loadMe();
  }, [userId, loadMe]);

  const logout = async () => {
    try {
      await closeAdminSession();
    } catch (err) {
      // Jeton déjà oublié localement ; on dit que le serveur n'a pas confirmé (la session expirera seule).
      toast({
        title: "Session fermée sur cet appareil seulement",
        description: `Le serveur n'a pas confirmé la fermeture (${adminErrorMessage(err)}) : elle expirera d'elle-même (15 min d'inactivité).`,
        variant: "destructive",
      });
    }
    void loadMe();
  };

  const header = (
    <div className="mb-6 flex flex-wrap items-center gap-3">
      <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10">
        <Gauge className="h-5 w-5 text-primary" aria-hidden="true" />
      </div>
      <div>
        <h1 className="text-xl font-bold tracking-tight">Control Center</h1>
        <p className="text-xs text-muted-foreground">Gouvernance de Soulbah IA — Trusted Core</p>
      </div>
      {me?.session?.active ? (
        <div className="ml-auto flex items-center gap-3 text-xs text-muted-foreground">
          <span data-testid="cc-role">
            {ROLE_LABELS[me.top_role ?? ""] ?? me.top_role} · session jusqu'à {new Date(me.session.effective_expires_at).toLocaleTimeString("fr-FR")}
          </span>
          <Button size="sm" variant="outline" className="gap-1" onClick={() => void logout()}>
            <LogOut className="h-3.5 w-3.5" aria-hidden="true" /> Fermer la session
          </Button>
        </div>
      ) : null}
    </div>
  );

  let body: React.ReactNode;
  if (loading && !me) {
    body = <p className="text-sm text-muted-foreground">Chargement…</p>;
  } else if (unavailable) {
    body = <Notice title="Control Center indisponible">Ce serveur ne connaît pas encore le Trusted Core (API antérieure au CC LOT 1).</Notice>;
  } else if (meError || !me) {
    body = <ErrorState message="Impossible de lire votre accès d'administration" detail={meError} onRetry={() => void loadMe()} />;
  } else if (!me.is_admin) {
    body = (
      <Notice title="Accès réservé">
        <p>Le Control Center est réservé aux rôles PDG, Super Admin et Admin. Votre compte n'en a aucun.</p>
        <p>
          Premier PDG : sur la machine du Trusted Core, avec la connexion d'administration de la base (votre identifiant de compte :{" "}
          <code className="font-mono text-foreground">{me.user_id}</code>) :
        </p>
        <Command>{BOOTSTRAP_COMMAND.replace("<votre-uuid>", me.user_id)}</Command>
        <p>La commande affiche une seule fois le secret TOTP (à scanner) et 10 codes de secours.</p>
      </Notice>
    );
  } else if (!me.trusted_core_ready) {
    body = (
      <Notice title="Trusted Core non initialisé">
        <p>{me.trusted_core_reason}</p>
        <p>Toute l'administration est refusée tant que la clé locale du Trusted Core est absente. Elle est créée par :</p>
        <Command>{BOOTSTRAP_COMMAND.replace("<votre-uuid>", me.user_id)}</Command>
      </Notice>
    );
  } else if (!me.second_factor.enrolled) {
    body = (
      <Notice title="Second facteur à inscrire">
        <p>Votre rôle ({ROLE_LABELS[me.top_role ?? ""] ?? me.top_role}) est attribué, mais aucun code TOTP n'est inscrit pour ce compte.</p>
        <Command>{`cd backend/node-api && npm run admin:bootstrap -- --user ${me.user_id}`}</Command>
      </Notice>
    );
  } else if (!me.session?.active) {
    body = <AdminLogin me={me} onOpened={() => void loadMe()} />;
  } else {
    const perms = permissionsFor(me.top_role);
    const state = system.state;
    body = (
      <div className="space-y-6">
        <EmergencyPanel
          state={state}
          stateError={system.error}
          onRetry={system.refresh}
          topRole={me.top_role}
          onState={system.setState}
          onSessionLost={() => void loadMe()}
        />
        <Tabs defaultValue="health">
          <TabsList className="flex-wrap">
            <TabsTrigger value="health">Santé</TabsTrigger>
            <TabsTrigger value="switches">Interrupteurs</TabsTrigger>
            <TabsTrigger value="guardrails">Garde-fous</TabsTrigger>
            <TabsTrigger value="history">Historique</TabsTrigger>
            <TabsTrigger value="roles">Rôles</TabsTrigger>
            <TabsTrigger value="projects">Projets</TabsTrigger>
            <TabsTrigger value="code">Code</TabsTrigger>
            <TabsTrigger value="graph">Graphe</TabsTrigger>
            <TabsTrigger value="ui">Écrans</TabsTrigger>
          </TabsList>
          <TabsContent value="health">
            <HealthPanel onSessionLost={() => void loadMe()} />
          </TabsContent>
          <TabsContent value="switches">
            {state ? <SwitchesPanel state={state} topRole={me.top_role} onState={system.setState} onSessionLost={() => void loadMe()} /> : null}
          </TabsContent>
          <TabsContent value="guardrails">
            <GuardrailsPanel topRole={me.top_role} onSessionLost={() => void loadMe()} />
          </TabsContent>
          <TabsContent value="history">
            <HistoryPanel onSessionLost={() => void loadMe()} />
          </TabsContent>
          <TabsContent value="roles">
            <RolesPanel topRole={me.top_role} selfId={me.user_id} onSessionLost={() => void loadMe()} />
          </TabsContent>
          <TabsContent value="projects">
            <ProjectsPanel topRole={me.top_role} onSessionLost={() => void loadMe()} />
          </TabsContent>
          <TabsContent value="code">
            <CodePanel onSessionLost={() => void loadMe()} />
          </TabsContent>
          <TabsContent value="graph">
            <GraphPanel onSessionLost={() => void loadMe()} />
          </TabsContent>
          <TabsContent value="ui">
            <UiPanel onSessionLost={() => void loadMe()} />
          </TabsContent>
        </Tabs>
        <p className="text-[11px] text-muted-foreground">
          Second facteur inscrit le {fmtDate(me.second_factor.enrolled_at)} · {me.second_factor.recovery_codes_remaining} code(s) de secours restant(s)
          {perms.roles ? "" : " · la gestion des rôles est réservée au PDG"}.
        </p>
      </div>
    );
  }

  return (
    <DashboardLayout>
      <div className="p-4 md:p-8">
        {header}
        {body}
      </div>
    </DashboardLayout>
  );
};

export default ControlCenter;
