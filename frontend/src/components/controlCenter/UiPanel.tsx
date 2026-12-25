// Control Center (CC LOT 5) — écrans et parcours d'un projet : routes des frontends (chemin complet, écran, fichier,
// contrôle d'accès relevé), appels d'API reliés aux endpoints du graphe, navigation entre écrans, et la
// reconstitution d'un parcours (« paiement », « canal ») avec TOUS ses fichiers : écrans, code de l'interface,
// gestionnaires d'API, code du backend traversé, migrations des tables.
//  - Admin et plus. Lecture seule, hors ligne : tout est relevé par l'indexation du code (onglet Code).
//  - Une correspondance appel → endpoint obtenue par une règle (fin de chemin, méthode supposée, ambiguë) est signalée.
//  - Les résultats affichés portent la question qui les a produits.
import { useEffect, useState } from "react";
import { LayoutTemplate, RefreshCw, Route as RouteIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import ErrorState from "@/components/ErrorState";
import { fetchProjects } from "@/lib/projects";
import { textProblem } from "@/lib/graph";
import {
  FILE_GROUPS,
  MATCH_LABELS,
  USAGE_LABELS,
  accessLabel,
  endpointAuthLabel,
  fetchUiFlow,
  fetchUiOverview,
  fetchUiRoutes,
  fetchUiScreen,
  flowProblem,
  flowSummary,
  num,
  surfaceShort,
  uncertainMatch,
  type UiEndpoint,
  type UiFlowFound,
  type UiFlowResponse,
  type UiOverview,
  type UiRoute,
  type UiRoutesResponse,
  type UiScreenResponse,
} from "@/lib/ui";
import { ToneBadge } from "./shared";
import { useAdminData } from "./useAdmin";
import { useLoad } from "./useLoad";

const ROUTES_SHOWN = 300;
const ENDPOINT_TABLES_SHOWN = 12;

const At = ({ file, line }: { file: string | null; line?: number | null }) =>
  file ? (
    <span className="break-all font-mono text-[11px] text-muted-foreground">
      {file}
      {line ? `:${line}` : ""}
    </span>
  ) : null;

/** Contrôle d'accès d'une route : connexion, permissions, gardes relevées (nom et origine). */
const Access = ({ r }: { r: UiRoute }) => {
  const a = accessLabel(r);
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <ToneBadge tone={a.tone}>{a.text}</ToneBadge>
      {r.permissions.map((p) => (
        <ToneBadge key={p} tone="primary">
          permission « {p} »
        </ToneBadge>
      ))}
      {r.guards.length ? <span className="text-[11px] text-muted-foreground">par {r.guards.map((g) => `${g.name}${g.source === "parent" ? " (route parente)" : ""}`).join(", ")}</span> : null}
    </span>
  );
};

const Endpoint = ({ e }: { e: UiEndpoint }) => {
  const auth = endpointAuthLabel(e.auth_required);
  const rule = uncertainMatch(e.match);
  return (
    <li className="space-y-0.5 rounded-md border border-border p-2" data-testid="ui-endpoint">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-[11px] font-semibold">
          {e.method} {e.path}
        </span>
        <ToneBadge tone={auth.tone}>{auth.text}</ToneBadge>
        {rule ? (
          <ToneBadge tone="warning">
            {e.match
              .filter((m) => m !== "exact" && m !== "param")
              .map((m) => MATCH_LABELS[m]?.text ?? m)
              .join(", ")}{" "}
            — à vérifier
          </ToneBadge>
        ) : null}
        <span className="text-[11px] text-muted-foreground">{e.service}</span>
      </div>
      <p className="text-[11px]">
        appelé en <At file={e.call?.file ?? null} line={e.call?.line} />
        {e.via.length ? (
          <span className="text-muted-foreground">
            {" "}
            depuis <span className="font-mono">{e.via.map((v) => v.name).join(" › ")}</span>
          </span>
        ) : null}
      </p>
      {e.handler ? (
        <p className="text-[11px]">
          traité par <At file={e.handler.file} line={e.handler.line} />
        </p>
      ) : null}
      {e.tables.length ? (
        <p className="text-[11px]" data-testid="ui-endpoint-tables">
          tables : {e.tables.slice(0, ENDPOINT_TABLES_SHOWN).map((t) => `${t.name} (${USAGE_LABELS[t.usage] ?? t.usage})`).join(", ")}
          {e.tables.length > ENDPOINT_TABLES_SHOWN ? ` … et ${num(e.tables.length - ENDPOINT_TABLES_SHOWN)} autre(s)` : ""}
        </p>
      ) : null}
      {e.sql_functions.length ? <p className="text-[11px]">fonctions SQL : {e.sql_functions.map((f) => f.name).join(", ")}</p> : null}
      {e.backend_files.length ? <p className="break-all text-[11px] text-muted-foreground">code traversé : {e.backend_files.join(", ")}</p> : null}
    </li>
  );
};

const Endpoints = ({ list }: { list: UiEndpoint[] }) =>
  list.length ? (
    <ul className="space-y-1">
      {list.map((e, i) => (
        <Endpoint key={`${e.method} ${e.path} ${e.service} ${e.call?.file ?? ""}:${e.call?.line ?? 0}:${i}`} e={e} />
      ))}
    </ul>
  ) : (
    <p className="text-[11px] text-muted-foreground">Aucun appel d'API relevé depuis cet écran.</p>
  );

const Overview = ({ o }: { o: UiOverview }) => (
  <section className="space-y-2" aria-labelledby="ui-overview-title">
    <h3 id="ui-overview-title" className="text-sm font-semibold">
      Interfaces relevées
    </h3>
    {o.surfaces.length ? (
      <table className="text-[11px]" data-testid="ui-surfaces">
        <caption className="sr-only">Pages, contrôles d'accès et appels par interface</caption>
        <thead>
          <tr className="text-left text-muted-foreground">
            <th className="pr-4 font-normal">Interface</th>
            <th className="pr-4 font-normal">Pages</th>
            <th className="pr-4 font-normal">Connexion exigée</th>
            <th className="pr-4 font-normal">Avec permission</th>
            <th className="pr-4 font-normal">Écran non résolu</th>
            <th className="pr-4 font-normal">Appels d'API</th>
            <th className="pr-4 font-normal">Sans endpoint</th>
            <th className="font-normal">Navigations</th>
          </tr>
        </thead>
        <tbody>
          {o.surfaces.map((s) => (
            <tr key={s.id}>
              <td className="pr-4 font-mono">{s.name}</td>
              <td className="pr-4">{num(s.pages)}</td>
              <td className="pr-4">{num(s.auth_required)}</td>
              <td className="pr-4">{num(s.with_permission)}</td>
              <td className="pr-4">{num(s.unresolved)}</td>
              <td className="pr-4">{num(s.api_calls)}</td>
              <td className="pr-4">{num(s.api_unmatched)}</td>
              <td>{num(s.navigations)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    ) : (
      <p className="text-xs text-muted-foreground">Aucune interface relevée : pas de routeur reconnu dans les dépôts autorisés (ou projet pas encore indexé, onglet Code).</p>
    )}
    <p className="text-[11px] text-muted-foreground" data-testid="ui-endpoints-called">
      Endpoints appelés par une interface : {num(o.endpoints.called_from_ui)} sur {num(o.endpoints.total)} ({num(o.endpoints.not_called_from_ui)} jamais appelé(s) par un frontend relevé).
    </p>
    {o.unmatched_calls.length ? (
      <details data-testid="ui-unmatched">
        <summary className="cursor-pointer text-xs">Appels d'API sans endpoint correspondant ({o.unmatched_calls.length >= o.listed_max ? `${num(o.listed_max)} premiers` : num(o.unmatched_calls.length)})</summary>
        <ul className="mt-1 space-y-0.5 text-[11px]">
          {o.unmatched_calls.map((c, i) => (
            <li key={`${c.file}:${c.line}:${c.path}:${i}`} className="flex flex-wrap items-center gap-2">
              <span className="font-mono">
                {c.method ?? "?"} {c.path}
              </span>
              <At file={c.file} line={c.line} />
            </li>
          ))}
        </ul>
        <p className="mt-1 text-[11px] text-muted-foreground">Service externe, route d'un backend non indexé, ou chemin construit autrement : rien n'est relié au hasard.</p>
      </details>
    ) : null}
  </section>
);

interface FlowAsked {
  slug: string;
  q: string;
}

const FlowResults = ({ f, stale }: { f: UiFlowFound; stale: boolean }) => (
  <div className={`space-y-4 ${stale ? "opacity-60" : ""}`} data-testid="ui-flow-results" aria-busy={stale}>
    <p className="text-xs font-medium" data-testid="ui-flow-summary">
      Parcours « {f.query.text} » : {flowSummary(f)}
    </p>
    <ol className="space-y-2" aria-label="Étapes du parcours">
      {f.steps.map((s) => (
        <li key={s.id} className="space-y-1 rounded-md border border-border p-3 text-xs" data-testid={`ui-flow-step-${s.position}`}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold">{s.position}.</span>
            <ToneBadge tone="muted">{surfaceShort(s.surface)}</ToneBadge>
            <span className="font-mono text-sm">{s.path}</span>
            {s.screen ? <span className="font-medium">{s.screen}</span> : <ToneBadge tone="warning">écran non résolu</ToneBadge>}
            {s.lazy ? <span className="text-[11px] text-muted-foreground">chargé à la demande</span> : null}
          </div>
          <At file={s.screen_file} line={s.screen_line} />
          <Access r={s} />
          {s.entered_from.length || s.leads_to.length ? (
            <p className="text-[11px] text-muted-foreground">
              {s.entered_from.length ? `atteint depuis l'étape ${s.entered_from.join(", ")}` : ""}
              {s.entered_from.length && s.leads_to.length ? " · " : ""}
              {s.leads_to.length ? `mène à l'étape ${s.leads_to.join(", ")}` : ""}
            </p>
          ) : null}
          <details>
            <summary className="cursor-pointer text-[11px]">{num(s.endpoints.length)} endpoint(s) appelé(s)</summary>
            <div className="mt-1">
              <Endpoints list={s.endpoints} />
            </div>
          </details>
        </li>
      ))}
    </ol>
    {f.around.length ? (
      <section className="space-y-1" aria-labelledby="ui-flow-around-title">
        <h4 id="ui-flow-around-title" className="text-xs font-semibold">
          Autour du parcours (écrans liés qui n'en portent pas les mots)
        </h4>
        <ul className="space-y-0.5 text-[11px]" data-testid="ui-flow-around">
          {f.around.map((a) => (
            <li key={`${a.surface}:${a.path}`} className="flex flex-wrap items-center gap-2">
              <span className="font-mono">{a.path}</span>
              {a.screen ? <span>{a.screen}</span> : null}
              <span className="text-muted-foreground">
                {a.relation === "links_to" ? "atteint depuis" : "mène à"} l'étape {a.step}
              </span>
            </li>
          ))}
        </ul>
      </section>
    ) : null}
    <section className="space-y-1" aria-labelledby="ui-flow-files-title">
      <h4 id="ui-flow-files-title" className="text-xs font-semibold">
        Fichiers du parcours
      </h4>
      {FILE_GROUPS.map((g) => (
        <details key={g.key} data-testid={`ui-flow-files-${g.key}`}>
          <summary className="cursor-pointer text-[11px]">
            {g.label} ({num(f.files[g.key].length)}
            {f.files[g.key].length >= f.listed_max.files_per_group ? " au moins" : ""})
          </summary>
          <ul className="mt-1 space-y-0.5">
            {f.files[g.key].map((p) => (
              <li key={p} className="break-all font-mono text-[11px] text-muted-foreground">
                {p}
              </li>
            ))}
          </ul>
        </details>
      ))}
    </section>
  </div>
);

const Flow = ({ slug, tick, onSessionLost }: { slug: string; tick: number; onSessionLost: () => void }) => {
  const [text, setText] = useState("");
  const [asked, setAsked] = useState<FlowAsked | null>(null);
  const problem = text.trim() ? flowProblem(text) : null;
  const current = asked && asked.slug === slug ? asked : null;
  const { data, error, loading, reload } = useLoad<UiFlowResponse>(current ? `${current.slug}\u0000${current.q}` : null, (signal) => fetchUiFlow(current!.slug, current!.q, signal), onSessionLost, tick);
  const announce = loading ? "Reconstitution du parcours…" : data ? (data.found ? flowSummary(data) : "Aucun écran ne porte ces mots") : "";
  return (
    <section className="space-y-3" aria-labelledby="ui-flow-title">
      <h3 id="ui-flow-title" className="text-sm font-semibold">
        Reconstituer un parcours
      </h3>
      <form
        className="flex flex-wrap items-end gap-2"
        role="search"
        aria-label="Reconstituer un parcours"
        onSubmit={(e) => {
          e.preventDefault();
          if (!problem && text.trim()) setAsked({ slug, q: text.trim() });
        }}
      >
        <div className="min-w-[16rem] flex-1 space-y-1">
          <Label htmlFor="ui-flow-q" className="text-xs">
            Mots du parcours (français ou anglais, pluriels compris)
          </Label>
          <Input id="ui-flow-q" value={text} maxLength={120} placeholder="paiement payment" aria-invalid={!!problem} aria-describedby={problem ? "ui-flow-q-error" : undefined} onChange={(e) => setText(e.target.value)} />
        </div>
        <Button type="submit" size="sm" className="gap-1" disabled={!!problem || !text.trim() || loading}>
          <RouteIcon className="h-3.5 w-3.5" aria-hidden="true" /> {loading ? "Reconstitution…" : "Reconstituer"}
        </Button>
      </form>
      {problem ? (
        <p id="ui-flow-q-error" className="text-[11px] text-destructive">
          {problem}
        </p>
      ) : null}
      <p className="text-[11px] text-muted-foreground">
        Étapes : les pages dont le chemin, le nom de l'écran ou le fichier porte un des mots, dans l'ordre de la navigation relevée. Pour chacune : contrôle d'accès, endpoints appelés (appel et chaîne
        depuis l'écran), gestionnaire, code du backend traversé, tables et migrations. Rien n'est deviné ni relu sur disque.
      </p>
      <p className="sr-only" role="status" data-testid="ui-flow-status">
        {announce}
      </p>
      {error ? <ErrorState compact message="Parcours impossible à reconstituer" detail={error} onRetry={reload} /> : null}
      {data && !data.found ? (
        <p className="text-xs text-muted-foreground" data-testid="ui-flow-not-found">
          « {current?.q} » : aucune page ne porte ces mots (projet indexé ? autre mot, singulier ou pluriel, français ou anglais ?).
        </p>
      ) : null}
      {data && data.found ? <FlowResults f={data} stale={loading} /> : null}
    </section>
  );
};

const Screen = ({ slug, surface, path, onSessionLost, onClose }: { slug: string; surface: string; path: string; onSessionLost: () => void; onClose: () => void }) => {
  const { data, error, reload } = useLoad<UiScreenResponse>(`${slug}\u0000${surface}\u0000${path}`, (signal) => fetchUiScreen(slug, surface, path, signal), onSessionLost);
  return (
    <section className="space-y-2 rounded-md border border-primary/40 p-3" aria-labelledby="ui-screen-title" data-testid="ui-screen">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 id="ui-screen-title" className="text-xs font-semibold">
          Écran <span className="font-mono">{path}</span> ({surfaceShort(surface)})
        </h4>
        <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-[11px]" onClick={onClose}>
          Fermer
        </Button>
      </div>
      {error ? <ErrorState compact message="Écran illisible" detail={error} onRetry={reload} /> : null}
      {!data && !error ? <p className="text-[11px] text-muted-foreground">Chargement…</p> : null}
      {data && !data.found ? <p className="text-[11px] text-muted-foreground">Écran introuvable (projet réindexé entre-temps ?).</p> : null}
      {data && data.found ? (
        <div className="space-y-2 text-xs">
          <p>
            {data.route.screen ?? "écran non résolu"} — <At file={data.route.screen_file} line={data.route.screen_line} />
          </p>
          {data.route.declared_in ? (
            <p className="text-[11px] text-muted-foreground">
              route déclarée en <At file={data.route.declared_in.file} line={data.route.declared_in.line} />
              {data.route.layouts.length ? ` · gabarits : ${data.route.layouts.join(", ")}` : ""}
            </p>
          ) : null}
          <Access r={data.route} />
          <Endpoints list={data.endpoints} />
          {data.navigates_to.length ? <p className="text-[11px]">mène à : {data.navigates_to.map((n) => n.path).join(", ")}</p> : null}
          {data.reached_from.length ? <p className="text-[11px] text-muted-foreground">atteint depuis : {data.reached_from.map((n) => n.path).join(", ")}</p> : null}
        </div>
      ) : null}
    </section>
  );
};

const Routes = ({ slug, surfaces, tick, onSessionLost }: { slug: string; surfaces: string[]; tick: number; onSessionLost: () => void }) => {
  const [text, setText] = useState("");
  const [filter, setFilter] = useState<string | null>(null);
  const [surface, setSurface] = useState<string | null>(null);
  const [open, setOpen] = useState<{ surface: string; path: string } | null>(null);
  const problem = text.trim() ? textProblem(text) : null;
  const { data, error, loading, reload } = useLoad<UiRoutesResponse>(`${slug}\u0000${filter ?? ""}\u0000${surface ?? ""}`, (signal) => fetchUiRoutes(slug, filter, surface, signal), onSessionLost, tick);
  const rows = data?.routes ?? [];
  return (
    <section className="space-y-2" aria-labelledby="ui-routes-title">
      <h3 id="ui-routes-title" className="text-sm font-semibold">
        Routes (chemin complet)
      </h3>
      <form
        className="flex flex-wrap items-end gap-2"
        role="search"
        aria-label="Filtrer les routes"
        onSubmit={(e) => {
          e.preventDefault();
          if (!problem) setFilter(text.trim() || null);
        }}
      >
        <div className="min-w-[14rem] flex-1 space-y-1">
          <Label htmlFor="ui-routes-q" className="text-xs">
            Filtrer par chemin, écran ou fichier
          </Label>
          <Input id="ui-routes-q" value={text} maxLength={200} placeholder="/compte" className="font-mono" aria-invalid={!!problem} aria-describedby={problem ? "ui-routes-q-error" : undefined} onChange={(e) => setText(e.target.value)} />
        </div>
        <Button type="submit" size="sm" variant="outline" disabled={!!problem || loading}>
          Filtrer
        </Button>
      </form>
      {problem ? (
        <p id="ui-routes-q-error" className="text-[11px] text-destructive">
          {problem}
        </p>
      ) : null}
      {surfaces.length > 1 ? (
        <div className="flex flex-wrap gap-1" role="group" aria-label="Interfaces">
          {[null, ...surfaces].map((s) => (
            <Button key={s ?? "*"} type="button" size="sm" variant={surface === s ? "default" : "outline"} className="h-6 px-2 text-[11px]" aria-pressed={surface === s} onClick={() => setSurface(s)}>
              {s ? surfaceShort(s) : "Toutes"}
            </Button>
          ))}
        </div>
      ) : null}
      {error ? <ErrorState compact message="Routes illisibles" detail={error} onRetry={reload} /> : null}
      {open ? <Screen key={`${open.surface}:${open.path}`} slug={slug} surface={open.surface} path={open.path} onSessionLost={onSessionLost} onClose={() => setOpen(null)} /> : null}
      {data ? (
        <>
          <p className="text-[11px] text-muted-foreground" role="status" data-testid="ui-routes-count">
            {data.total > data.routes.length ? `${num(data.routes.length)} route(s) sur ${num(data.total)}` : `${num(data.total)} route(s)`}
            {rows.length > ROUTES_SHOWN ? ` — ${num(ROUTES_SHOWN)} affichées, filtrez pour voir les autres` : ""}
          </p>
          <ul className={`space-y-1 ${loading ? "opacity-60" : ""}`} data-testid="ui-routes">
            {rows.slice(0, ROUTES_SHOWN).map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-2 text-[11px]">
                <ToneBadge tone="muted">{surfaceShort(r.surface)}</ToneBadge>
                <span className="font-mono font-semibold">{r.path}</span>
                {r.role === "redirect" ? (
                  <span className="text-muted-foreground">redirige vers {r.redirect_to ?? "?"}</span>
                ) : (
                  <>
                    <span>{r.screen ?? "écran non résolu"}</span>
                    <Access r={r} />
                    <span className="text-muted-foreground">
                      {num(r.endpoints)} endpoint(s) · {num(r.navigations)} navigation(s)
                    </span>
                    <Button type="button" size="sm" variant="outline" className="h-6 px-2 text-[11px]" aria-label={`Détail de l'écran ${r.path}`} onClick={() => setOpen({ surface: r.surface, path: r.path })}>
                      Détail
                    </Button>
                  </>
                )}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
};

const UiPanel = ({ onSessionLost }: { onSessionLost: () => void }) => {
  const list = useAdminData(fetchProjects, onSessionLost);
  const [slug, setSlug] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const projects = list.data?.projects ?? [];
  const fallback = projects.find((p) => p.repositories.length)?.slug ?? projects[0]?.slug ?? null;
  useEffect(() => {
    if (slug === null && fallback) setSlug(fallback);
  }, [slug, fallback]);
  const current = slug ?? fallback;
  const overview = useLoad<UiOverview>(current, (signal) => fetchUiOverview(current!, signal), onSessionLost, tick);
  const shown = overview.data && overview.data.project.slug === current ? overview.data : null;

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <LayoutTemplate className="h-4 w-4 text-primary" aria-hidden="true" /> Écrans et parcours
        </CardTitle>
        <Button size="sm" variant="ghost" className="gap-1" onClick={() => setTick((t) => t + 1)} disabled={overview.loading} aria-label="Actualiser les écrans">
          <RefreshCw className={`h-3.5 w-3.5 ${overview.loading ? "animate-spin" : ""}`} aria-hidden="true" /> Actualiser
        </Button>
      </CardHeader>
      <CardContent className="space-y-5">
        {list.error ? (
          <ErrorState compact message="Registre des projets illisible" detail={list.error} onRetry={list.reload} />
        ) : !list.data ? (
          <p className="text-xs text-muted-foreground">Chargement…</p>
        ) : (
          <>
            <div className="flex flex-wrap gap-2" role="group" aria-label="Projets">
              {projects.map((p) => (
                <button
                  key={p.slug}
                  type="button"
                  aria-pressed={p.slug === current}
                  data-testid={`ui-project-${p.slug}`}
                  onClick={() => setSlug(p.slug)}
                  className={`rounded-md border px-3 py-2 text-left text-xs transition-colors ${p.slug === current ? "border-primary bg-primary/10" : "border-border hover:bg-secondary/50"}`}
                >
                  <span className="block text-sm font-medium">{p.name}</span>
                  <span className="text-muted-foreground">{p.repositories.length} dépôt(s)</span>
                </button>
              ))}
            </div>
            <p className="text-[11px] text-muted-foreground">
              Lecture seule, hors ligne : routes, écrans et appels sont relevés par l'indexation du code (onglet Code), sans exécuter le projet ni ouvrir ses pages.
            </p>
            {overview.error ? <ErrorState compact message="Écrans illisibles" detail={overview.error} onRetry={overview.reload} /> : null}
            {!current ? (
              <p className="text-xs text-muted-foreground">Aucun projet enregistré.</p>
            ) : (
              <div className="space-y-6">
                {shown ? (
                  <div data-testid="ui-overview" aria-busy={overview.loading}>
                    <Overview o={shown} />
                  </div>
                ) : overview.error ? null : (
                  <p className="text-xs text-muted-foreground">Chargement des écrans…</p>
                )}
                {/* Hors de la vue d'ensemble : « Actualiser » n'efface ni le parcours ni le filtre. */}
                <Flow key={`flow:${current}`} slug={current} tick={tick} onSessionLost={onSessionLost} />
                <Routes key={`routes:${current}`} slug={current} surfaces={shown?.surfaces.map((s) => s.name) ?? []} tick={tick} onSessionLost={onSessionLost} />
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
};

export default UiPanel;
