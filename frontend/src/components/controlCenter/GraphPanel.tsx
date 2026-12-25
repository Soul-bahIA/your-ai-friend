// Control Center (CC LOT 4) — Code Knowledge Graph d'un projet : bases relevées en rejouant les migrations (tables,
// fonctions, politiques, déclencheurs, risques déclarés), services et endpoints à chemin complet (authentification
// déclarée), et l'analyse d'impact « si je change cette fonction ou cette table, qu'est-ce qui casse ? ».
//  - Admin et plus. Lecture seule, hors ligne : le graphe est construit par l'indexation (onglet Code).
//  - Un lien « par nom » (cible non résolue avec certitude) est toujours signalé comme à vérifier.
//  - Les résultats affichés portent la question qui les a produits.
import { useEffect, useRef, useState } from "react";
import { Network, RefreshCw, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import ErrorState from "@/components/ErrorState";
import { isAbortError } from "@/lib/api";
import { adminErrorMessage, fmtDate, isAdminSessionRequired } from "@/lib/controlCenter";
import { fetchProjects } from "@/lib/projects";
import { num } from "@/lib/code";
import {
  RISK_LABELS,
  TARGET_KIND_LABELS,
  USAGE_LABELS,
  authLabel,
  fetchEndpoints,
  fetchGraphOverview,
  fetchImpact,
  impactSummary,
  lineProblem,
  listedOf,
  textProblem,
  totalOf,
  type EndpointsResponse,
  type GraphOverview,
  type ImpactFound,
  type ImpactItem,
  type ImpactCandidate,
  type ImpactKind,
  type ImpactQuery,
  type ImpactResponse,
  type TotalKey,
} from "@/lib/graph";
import { ToneBadge } from "./shared";
import { useAdminData } from "./useAdmin";

const ENDPOINTS_SHOWN = 200;
const ITEMS_SHOWN = 100;

interface Asked {
  slug: string;
  q: ImpactQuery;
}

/**
 * Requête en cours annulée au changement ; session perdue remontée ; erreur affichée. `refresh` qui change :
 * même question reposée, la réponse précédente reste affichée pendant le chargement.
 */
function useLoad<T>(key: string | null, load: (signal: AbortSignal) => Promise<T>, onSessionLost: () => void, refresh = 0) {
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

const Where = ({ file, line }: { file: string | null; line: number | null }) =>
  file ? (
    <span className="break-all font-mono text-[11px] text-muted-foreground">
      {file}
      {line ? `:${line}` : ""}
    </span>
  ) : null;

const Certainty = ({ certain }: { certain: boolean }) => (certain ? null : <ToneBadge tone="warning">par nom, à vérifier</ToneBadge>);

const Via = ({ via }: { via: string[] }) =>
  via.length ? (
    <span className="text-[11px] text-muted-foreground">
      via <span className="font-mono">{via.join(" ‹ ")}</span>
    </span>
  ) : (
    <span className="text-[11px] text-muted-foreground">appel direct</span>
  );

const Databases = ({ o }: { o: GraphOverview }) => (
  <section className="space-y-2" aria-labelledby="graph-db-title">
    <h3 id="graph-db-title" className="text-sm font-semibold">
      Bases (relevées en rejouant les migrations, sans connexion)
    </h3>
    {!o.databases.length ? <p className="text-xs text-muted-foreground">Aucune base relevée : pas de dossier de migrations SQL indexé (ou projet pas encore indexé, onglet Code).</p> : null}
    {o.databases.map((d) => {
      const c = d.counts ?? {};
      return (
        <div key={d.id} className="space-y-1 rounded-md border border-border p-3 text-xs" data-testid={`graph-db-${d.name}`}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{d.name}</span>
            <ToneBadge tone="primary">{d.kind}</ToneBadge>
            {d.repository ? <span className="font-mono text-[11px] text-muted-foreground">{d.repository} › {d.migrations_path}</span> : null}
            {d.last_snapshot_at ? <span className="text-muted-foreground">relevé le {fmtDate(d.last_snapshot_at)}</span> : null}
          </div>
          <p data-testid="graph-db-counts">
            {num(c.migrations ?? 0)} migration(s) · {num(c.tables ?? 0)} table(s) · {num(c.views ?? 0)} vue(s) · {num(c.functions ?? 0)} fonction(s), dont {num(c.exposed_functions ?? 0)} appelable(s) par l'API · {num(c.policies ?? 0)} politique(s) ·{" "}
            {num(c.triggers ?? 0)} déclencheur(s) · {num(c.indexes ?? 0)} index
          </p>
          <p className="flex flex-wrap gap-2" data-testid="graph-db-risks">
            <ToneBadge tone={d.risky_functions ? "destructive" : "muted"}>{num(d.risky_functions)} fonction(s) à risque</ToneBadge>
            <ToneBadge tone={d.review_functions ? "warning" : "muted"}>{num(d.review_functions)} fonction(s) à revoir</ToneBadge>
            <ToneBadge tone={d.risky_policies ? "destructive" : "muted"}>{num(d.risky_policies)} politique(s) à risque</ToneBadge>
            <ToneBadge tone={d.review_policies ? "warning" : "muted"}>{num(d.review_policies)} politique(s) à revoir</ToneBadge>
            <ToneBadge tone={d.tables_without_rls ? "warning" : "muted"}>{num(d.tables_without_rls)} table(s) sans RLS</ToneBadge>
          </p>
          {c.unmodelled && Object.keys(c.unmodelled).length ? (
            <p className="text-[11px] text-muted-foreground">
              Non modélisé (jamais exécuté) : {Object.entries(c.unmodelled).map(([k, n]) => `${num(n)} ${k}`).join(", ")}
            </p>
          ) : null}
        </div>
      );
    })}
    <p className="text-[11px] text-muted-foreground">
      Règles explicites : fonction « à risque » = SECURITY DEFINER sans search_path fixé ; « à revoir » = SECURITY DEFINER appelable par un visiteur anonyme ; politique « à risque » = écriture
      ouverte à tous (true), « à revoir » = lecture ouverte à tous.
    </p>
    {o.risky_functions.length || o.policies_to_review.length ? (
      <details data-testid="graph-risks">
        <summary className="cursor-pointer text-xs">Détail des risques déclarés</summary>
        {o.risky_functions.length >= o.listed_max || o.policies_to_review.length >= o.listed_max ? (
          <p className="mt-1 text-[11px] text-muted-foreground" data-testid="graph-risks-limited">
            Listes coupées aux {num(o.listed_max)} premiers éléments (« à risque » d'abord) : les nombres par base ci-dessus sont complets.
          </p>
        ) : null}
        <ul className="mt-1 space-y-0.5 text-[11px]">
          {o.risky_functions.map((f) => (
            <li key={`f:${f.source}:${f.schema}.${f.name}(${f.args})`} className="flex flex-wrap items-center gap-2">
              <ToneBadge tone={RISK_LABELS[f.risk]?.tone ?? "muted"}>{RISK_LABELS[f.risk]?.text ?? f.risk}</ToneBadge>
              <span className="font-mono">
                {f.schema}.{f.name}({f.args})
              </span>
              <span className="text-muted-foreground">{f.source}</span>
            </li>
          ))}
          {o.policies_to_review.map((p) => (
            <li key={`p:${p.source}:${p.table}:${p.name}`} className="flex flex-wrap items-center gap-2">
              <ToneBadge tone={RISK_LABELS[p.risk]?.tone ?? "muted"}>{RISK_LABELS[p.risk]?.text ?? p.risk}</ToneBadge>
              <span className="font-mono">
                politique « {p.name} » sur {p.table} ({p.command})
              </span>
              <span className="text-muted-foreground">{p.source}</span>
            </li>
          ))}
        </ul>
      </details>
    ) : null}
  </section>
);

const Services = ({ o }: { o: GraphOverview }) => (
  <section className="space-y-2" aria-labelledby="graph-api-title">
    <h3 id="graph-api-title" className="text-sm font-semibold">
      Services et endpoints
    </h3>
    {o.services.length ? (
      <table className="text-[11px]" data-testid="graph-services">
        <caption className="sr-only">Endpoints par service</caption>
        <thead>
          <tr className="text-left text-muted-foreground">
            <th className="pr-4 font-normal">Service</th>
            <th className="pr-4 font-normal">Endpoints</th>
            <th className="pr-4 font-normal">Authentifiés</th>
            <th className="pr-4 font-normal">Ouverts</th>
            <th className="pr-4 font-normal">Auth. non reconnue</th>
            <th className="font-normal">Débit limité</th>
          </tr>
        </thead>
        <tbody>
          {o.services.map((s) => (
            <tr key={s.name}>
              <td className="pr-4 font-mono">{s.name}</td>
              <td className="pr-4">{num(s.endpoints)}</td>
              <td className="pr-4">{num(s.auth_required)}</td>
              <td className="pr-4">{num(s.open)}</td>
              <td className="pr-4">{num(s.auth_unknown)}</td>
              <td>{num(s.rate_limited)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    ) : (
      <p className="text-xs text-muted-foreground">Aucun endpoint relevé.</p>
    )}
    {o.table_usages.length ? (
      <p className="text-[11px] text-muted-foreground" data-testid="graph-usages">
        Usages de tables par le code : {o.table_usages.map((u) => `${num(u.n)} ${USAGE_LABELS[u.kind] ?? u.kind}`).join(" · ")}
      </p>
    ) : null}
  </section>
);

const Endpoints = ({ slug, tick, onSessionLost }: { slug: string; tick: number; onSessionLost: () => void }) => {
  const [text, setText] = useState("");
  const [filter, setFilter] = useState<string | null>(null);
  const problem = text.trim() ? textProblem(text) : null;
  const { data, error, loading, reload } = useLoad<EndpointsResponse>(`${slug}\u0000${filter ?? ""}`, (signal) => fetchEndpoints(slug, filter, signal), onSessionLost, tick);
  const rows = data?.endpoints ?? [];
  return (
    <section className="space-y-2" aria-labelledby="graph-endpoints-title">
      <h3 id="graph-endpoints-title" className="text-sm font-semibold">
        Endpoints (chemin complet)
      </h3>
      <form
        className="flex flex-wrap items-end gap-2"
        role="search"
        aria-label="Filtrer les endpoints"
        onSubmit={(e) => {
          e.preventDefault();
          if (!problem) setFilter(text.trim() || null);
        }}
      >
        <div className="min-w-[14rem] flex-1 space-y-1">
          <Label htmlFor="graph-endpoints-q" className="text-xs">
            Filtrer par chemin
          </Label>
          <Input id="graph-endpoints-q" value={text} maxLength={200} placeholder="/v1/posts" className="font-mono" aria-invalid={!!problem} aria-describedby={problem ? "graph-endpoints-q-error" : undefined} onChange={(e) => setText(e.target.value)} />
        </div>
        <Button type="submit" size="sm" variant="outline" disabled={!!problem || loading}>
          Filtrer
        </Button>
      </form>
      {problem ? (
        <p id="graph-endpoints-q-error" className="text-[11px] text-destructive">
          {problem}
        </p>
      ) : null}
      {error ? <ErrorState compact message="Endpoints illisibles" detail={error} onRetry={reload} /> : null}
      {data ? (
        <>
          <p className="text-[11px] text-muted-foreground" role="status" data-testid="graph-endpoints-count">
            {num(rows.length)}
            {data.limited ? "+" : ""} endpoint(s){filter ? ` contenant « ${filter} »` : ""}
            {rows.length > ENDPOINTS_SHOWN ? ` (${ENDPOINTS_SHOWN} affichés)` : ""}
          </p>
          <ul className="max-h-80 space-y-0.5 overflow-y-auto text-[11px]" data-testid="graph-endpoints">
            {rows.slice(0, ENDPOINTS_SHOWN).map((e) => {
              const a = authLabel(e.auth_required);
              return (
                <li key={`${e.service}:${e.method}:${e.path}`} className="flex flex-wrap items-center gap-2">
                  <span className="w-16 font-mono font-semibold">{e.method}</span>
                  <span className="font-mono">{e.path}</span>
                  <ToneBadge tone={a.tone}>{a.text}</ToneBadge>
                  {e.rate_limited ? <ToneBadge tone="muted">débit limité</ToneBadge> : null}
                  <span className="text-muted-foreground">
                    {num(e.tables)} table(s) · {num(e.db_functions)} fonction(s) SQL
                  </span>
                  <Where file={e.file} line={e.line} />
                </li>
              );
            })}
          </ul>
        </>
      ) : loading ? (
        <p className="text-xs text-muted-foreground">Chargement…</p>
      ) : null}
    </section>
  );
};

const ItemList = ({ title, items, total, testId, note }: { title: string; items: ImpactItem[]; total: number; testId: string; note?: string }) =>
  items.length ? (
    <section className="space-y-1" data-testid={testId}>
      <h5 className="font-semibold">
        {title} ({listedOf(Math.min(items.length, ITEMS_SHOWN), total)})
      </h5>
      {note ? <p className="text-[11px] text-muted-foreground">{note}</p> : null}
      <ul className="space-y-0.5">
        {items.slice(0, ITEMS_SHOWN).map((x) => (
          <li key={x.id} className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-[11px] font-semibold">{x.label}</span>
            <Certainty certain={x.certain} />
            <Where file={x.file} line={x.line} />
          </li>
        ))}
      </ul>
      {total > ITEMS_SHOWN ? <p className="text-muted-foreground">… {num(total - Math.min(items.length, ITEMS_SHOWN))} autre(s) non affiché(s)</p> : null}
    </section>
  ) : null;

const ImpactResults = ({ r, stale }: { r: ImpactFound; stale: boolean }) => {
  const total = (k: TotalKey) => totalOf(r, k);
  return (
  <div className={`space-y-4 text-xs ${stale ? "opacity-60" : ""}`} data-testid="impact-results" aria-busy={stale}>
    <div className="space-y-1">
      <h4 className="text-sm font-semibold" data-testid="impact-heading">
        Si je change <span className="font-mono">{r.target.label}</span>
        {stale ? " (nouvelle analyse en cours…)" : ""}
      </h4>
      <p className="flex flex-wrap items-center gap-2 text-muted-foreground">
        <ToneBadge tone="primary">{TARGET_KIND_LABELS[r.target.kind] ?? r.target.kind}</ToneBadge>
        <Where file={r.target.file} line={r.target.line} />
        {r.target.definitions > 1 ? <span>{r.target.definitions} définitions (surcharges)</span> : null}
      </p>
      <p data-testid="impact-summary">{impactSummary(r)}</p>
    </div>

    <section className="space-y-1" data-testid="impact-endpoints">
      <h5 className="font-semibold">Endpoints touchés ({listedOf(r.endpoints.length, total("endpoints"))})</h5>
      {r.endpoints.length ? (
        <ul className="space-y-1">
          {r.endpoints.map((e) => {
            const a = authLabel(e.auth);
            return (
              <li key={`${e.service}:${e.method}:${e.path}`} className="space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="w-16 font-mono font-semibold">{e.method}</span>
                  <span className="font-mono">{e.path}</span>
                  <ToneBadge tone={a.tone}>{a.text}</ToneBadge>
                  <Certainty certain={e.certain} />
                  <span className="text-muted-foreground">{e.service}</span>
                </div>
                <div className="flex flex-wrap items-center gap-2 pl-[4.5rem]">
                  <Via via={e.via} />
                  <Where file={e.file} line={null} />
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-muted-foreground">Aucun endpoint n'atteint cette cible dans le graphe.</p>
      )}
    </section>

    <ItemList title="Dépendants directs" items={r.direct} total={total("direct")} testId="impact-direct" note="Un pas : ce qui appelle, lit ou écrit la cible." />
    <ItemList title="Fonctions SQL" items={r.sql_functions} total={total("sql_functions")} testId="impact-sql" />
    <ItemList title="Vues" items={r.views} total={total("views")} testId="impact-views" />
    <ItemList title="Code" items={r.code} total={total("code")} testId="impact-code" />

    {r.policies.length ? (
      <section className="space-y-1" data-testid="impact-policies">
        <h5 className="font-semibold">Politiques ({listedOf(r.policies.length, total("policies"))})</h5>
        <ul className="space-y-0.5">
          {r.policies.map((p) => (
            <li key={`${p.table}:${p.name}:${p.file ?? ""}`} className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-[11px]">
                « {p.name} » sur {p.table}
                {p.command ? ` (${p.command})` : ""}
              </span>
              {p.risk ? <ToneBadge tone={RISK_LABELS[p.risk]?.tone ?? "muted"}>{RISK_LABELS[p.risk]?.text ?? p.risk}</ToneBadge> : null}
              {p.on_target ? null : <span className="text-[11px] text-muted-foreground">utilise la cible</span>}
              <Where file={p.file} line={p.line} />
            </li>
          ))}
        </ul>
      </section>
    ) : null}

    {r.triggers.length ? (
      <section className="space-y-1" data-testid="impact-triggers">
        <h5 className="font-semibold">Déclencheurs ({listedOf(r.triggers.length, total("triggers"))})</h5>
        <ul className="space-y-0.5">
          {r.triggers.map((t) => (
            <li key={`${t.table}:${t.name}:${t.file ?? ""}`} className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-[11px]">
                {t.name} sur {t.table}
                {t.function ? ` → ${t.function}` : ""}
              </span>
              {t.on_target ? null : <span className="text-[11px] text-muted-foreground">utilise la cible</span>}
              <Where file={t.file} line={t.line} />
            </li>
          ))}
        </ul>
      </section>
    ) : null}

    {r.referencing_tables.length ? (
      <section className="space-y-1" data-testid="impact-fk">
        <h5 className="font-semibold">Tables qui la référencent (clés étrangères) ({listedOf(r.referencing_tables.length, total("referencing_tables"))})</h5>
        <ul className="space-y-0.5 font-mono text-[11px]">
          {r.referencing_tables.map((t) => (
            <li key={`${t.source}:${t.name}:${t.via ?? ""}`}>
              {t.name} <span className="text-muted-foreground">({t.source})</span>
            </li>
          ))}
        </ul>
      </section>
    ) : null}

    <ItemList title="Tables qui l'appellent (défaut, contrainte, colonne générée)" items={r.tables_using ?? []} total={total("tables_using")} testId="impact-tables-using" />

    <ItemList title="Tests concernés" items={r.tests} total={total("tests")} testId="impact-tests" />

    <p className="text-[11px] text-muted-foreground" data-testid="impact-stats">
      {num(r.stats.visited)} élément(s) parcouru(s), profondeur {r.stats.max_depth}
      {r.stats.by_name_links ? `, ${num(r.stats.by_name_links)} lien(s) par nom` : ""}
      {r.indexes ? ` · ${num(r.indexes)} index` : ""}
      {r.history ? ` · ${num(r.history)} ancienne(s) définition(s) SQL (redéfinies ou supprimées, non suivies)` : ""}
      {r.migrations ? ` · ${num(r.migrations)} instruction(s) de migration` : ""}
      {r.stats.truncated ? " · parcours borné (résultat partiel)" : ""} · {num(r.stats.ms)} ms
    </p>
  </div>
  );
};

/** Libellé d'un candidat pour les lecteurs d'écran : nom, emplacement et base (deux homonymes restent distincts). */
const candidateLabel = (c: ImpactCandidate) => `Analyser ${c.label}${c.file ? ` (${c.file}${c.line ? `:${c.line}` : ""})` : ""}${c.source ? ` — base ${c.source}` : ""}`;

const Impact = ({ slug, tick, onSessionLost }: { slug: string; tick: number; onSessionLost: () => void }) => {
  const [kind, setKind] = useState<ImpactKind>("function");
  const [name, setName] = useState("");
  const [source, setSource] = useState("");
  const [file, setFile] = useState("");
  const [line, setLine] = useState("");
  const [asked, setAsked] = useState<Asked | null>(null);
  const [result, setResult] = useState<{ asked: Asked; data: ImpactResponse } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const lost = useRef(onSessionLost);
  lost.current = onSessionLost;
  const seenTick = useRef(tick);

  // « Actualiser » : la dernière question est reposée ; sa réponse reste affichée (grisée) pendant ce temps.
  useEffect(() => {
    if (tick === seenTick.current) return;
    seenTick.current = tick;
    setAsked((a) => (a ? { ...a } : a));
  }, [tick]);

  useEffect(() => {
    if (!asked) {
      setRunning(false);
      return;
    }
    const controller = new AbortController();
    setRunning(true);
    setError(null);
    fetchImpact(asked.slug, asked.q, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setResult({ asked, data });
        setRunning(false);
      })
      .catch((err) => {
        if (controller.signal.aborted || isAbortError(err)) return;
        setRunning(false);
        if (isAdminSessionRequired(err)) lost.current();
        else {
          setResult(null);
          setError(adminErrorMessage(err));
        }
      });
    return () => controller.abort();
  }, [asked]);

  // Fichier et ligne ne valent que pour une fonction : cachés (table), ils ne bloquent pas l'analyse.
  const isFn = kind === "function";
  const problems = { name: name.trim() ? textProblem(name) : null, source: textProblem(source, true), file: isFn ? textProblem(file, true) : null, line: isFn ? lineProblem(line) : null };
  const errId = (k: keyof typeof problems) => (problems[k] ? `graph-impact-${k}-error` : undefined);
  const invalid = !name.trim() || Object.values(problems).some(Boolean);
  const shown = result && result.asked.slug === slug ? result : null;
  const stale = !!shown && (running || shown.asked !== asked);
  const data = shown?.data;
  const announce = running ? "Analyse en cours…" : data && !stale ? (data.found ? impactSummary(data) : data.candidates.length ? `${data.candidates.length} cible(s) possible(s) : choisissez` : "Cible introuvable") : "";
  const ask = (q: ImpactQuery) => setAsked({ slug, q });
  /** Candidat choisi : par son symbole ; sinon (table, surcharges d'une fonction SQL) par son nom exact et sa base. */
  const pick = (c: ImpactCandidate) => (c.symbol ? ask({ ...shown!.asked.q, symbol: c.symbol }) : ask({ kind: c.kind === "table" ? "table" : "function", name: c.name, source: c.source ?? undefined }));

  return (
    <section className="space-y-3" aria-labelledby="graph-impact-title">
      <h3 id="graph-impact-title" className="text-sm font-semibold">
        Si je change X, qu'est-ce qui casse ?
      </h3>
      <form
        className="space-y-2"
        role="search"
        aria-label="Analyse d'impact"
        onSubmit={(e) => {
          e.preventDefault();
          if (invalid) return;
          ask({ kind, name: name.trim(), source: source.trim() || undefined, file: isFn ? file.trim() || undefined : undefined, line: isFn && line.trim() ? Number(line) : undefined });
        }}
      >
        <fieldset className="flex flex-wrap gap-3 text-xs">
          <legend className="sr-only">Sorte de cible</legend>
          {(["function", "table"] as const).map((k) => (
            <label key={k} className="flex items-center gap-1">
              <input type="radio" name="graph-impact-kind" value={k} checked={kind === k} onChange={() => setKind(k)} />
              {k === "function" ? "Fonction (code ou SQL)" : "Table ou vue"}
            </label>
          ))}
        </fieldset>
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-[14rem] flex-1 space-y-1">
            <Label htmlFor="graph-impact-name" className="text-xs">
              Nom {kind === "function" ? "(fonction, Classe.méthode, fonction SQL)" : "(table ou vue, schéma facultatif)"}
            </Label>
            <Input id="graph-impact-name" value={name} maxLength={200} placeholder={kind === "function" ? "item_visible" : "posts"} className="font-mono" aria-invalid={!!problems.name} aria-describedby={errId("name")} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="w-40 space-y-1">
            <Label htmlFor="graph-impact-source" className="text-xs">
              Base (facultatif)
            </Label>
            <Input id="graph-impact-source" value={source} maxLength={200} placeholder="base1" className="font-mono" aria-invalid={!!problems.source} aria-describedby={errId("source")} onChange={(e) => setSource(e.target.value)} />
          </div>
          {kind === "function" ? (
            <>
              <div className="min-w-[12rem] flex-1 space-y-1">
                <Label htmlFor="graph-impact-file" className="text-xs">
                  Fichier (facultatif)
                </Label>
                <Input id="graph-impact-file" value={file} maxLength={200} placeholder="backend1/src/…/routes.ts" className="font-mono" aria-invalid={!!problems.file} aria-describedby={errId("file")} onChange={(e) => setFile(e.target.value)} />
              </div>
              <div className="w-24 space-y-1">
                <Label htmlFor="graph-impact-line" className="text-xs">
                  Ligne
                </Label>
                <Input id="graph-impact-line" value={line} inputMode="numeric" maxLength={7} className="font-mono" aria-invalid={!!problems.line} aria-describedby={errId("line")} onChange={(e) => setLine(e.target.value)} />
              </div>
            </>
          ) : null}
          <Button type="submit" size="sm" className="gap-1" disabled={invalid || running}>
            <Search className="h-3.5 w-3.5" aria-hidden="true" /> {running ? "Analyse…" : "Analyser l'impact"}
          </Button>
        </div>
        {Object.entries(problems)
          .filter(([, p]) => p)
          .map(([k, p]) => (
            <p key={k} id={`graph-impact-${k}-error`} className="text-[11px] text-destructive">
              {k === "name" ? "Nom" : k === "source" ? "Base" : k === "file" ? "Fichier" : "Ligne"} : {p}
            </p>
          ))}
      </form>
      <p className="text-[11px] text-muted-foreground">
        Liens certains d'abord (import suivi, fonction SQL de la bonne base) ; puis, depuis la cible seulement, les appels par nom quand ce nom ne désigne qu'une implémentation — toujours marqués « à
        vérifier ». Les anciennes définitions SQL et les migrations ne sont jamais suivies.
      </p>
      <p className="sr-only" role="status" data-testid="impact-status">
        {announce}
      </p>
      {error ? <ErrorState compact message="Analyse impossible" detail={error} onRetry={() => asked && setAsked({ ...asked })} /> : null}
      {data && !data.found ? (
        <div className={`space-y-1 text-xs ${stale ? "opacity-60" : ""}`} data-testid="impact-candidates">
          {data.candidates.length ? (
            <>
              {data.note === "other_source" ? (
                <p data-testid="impact-other-source">
                  Aucune {shown!.asked.q.kind === "table" ? "table" : "fonction"} « <span className="font-mono">{shown!.asked.q.name}</span> » dans la base « {shown!.asked.q.source} » ; présente ailleurs :
                  choisissez (jamais au hasard).
                </p>
              ) : (
                <p>
                  « <span className="font-mono">{shown!.asked.q.name}</span> » désigne plusieurs cibles : choisissez (jamais au hasard).
                </p>
              )}
              <ul className="space-y-1">
                {data.candidates.map((c, i) => (
                  <li key={`${c.symbol ?? c.label}:${i}`} className="flex flex-wrap items-center gap-2">
                    <ToneBadge tone="primary">{TARGET_KIND_LABELS[c.kind] ?? c.kind}</ToneBadge>
                    <span className="font-mono text-[11px] font-semibold">{c.label}</span>
                    <Where file={c.file} line={c.line} />
                    {c.source ? <span className="text-[11px] text-muted-foreground">{c.source}</span> : null}
                    <Button type="button" size="sm" variant="outline" className="h-6 px-2 text-[11px]" aria-label={candidateLabel(c)} disabled={running} onClick={() => pick(c)}>
                      Analyser celle-ci
                    </Button>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p className="text-muted-foreground" data-testid="impact-not-found">
              « {shown!.asked.q.name} » : aucune {shown!.asked.q.kind === "table" ? "table" : "fonction"} de ce nom dans le graphe (projet indexé ? nom exact ?).
            </p>
          )}
        </div>
      ) : null}
      {data && data.found ? <ImpactResults r={data} stale={stale} /> : null}
    </section>
  );
};

const GraphPanel = ({ onSessionLost }: { onSessionLost: () => void }) => {
  const list = useAdminData(fetchProjects, onSessionLost);
  const [slug, setSlug] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const projects = list.data?.projects ?? [];
  const fallback = projects.find((p) => p.repositories.length)?.slug ?? projects[0]?.slug ?? null;
  useEffect(() => {
    if (slug === null && fallback) setSlug(fallback);
  }, [slug, fallback]);
  const current = slug ?? fallback;
  const overview = useLoad<GraphOverview>(current, (signal) => fetchGraphOverview(current!, signal), onSessionLost, tick);
  const shown = overview.data && overview.data.project.slug === current ? overview.data : null;

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <Network className="h-4 w-4 text-primary" aria-hidden="true" /> Graphe
        </CardTitle>
        <Button size="sm" variant="ghost" className="gap-1" onClick={() => setTick((t) => t + 1)} disabled={overview.loading} aria-label="Actualiser le graphe">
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
                  data-testid={`graph-project-${p.slug}`}
                  onClick={() => setSlug(p.slug)}
                  className={`rounded-md border px-3 py-2 text-left text-xs transition-colors ${p.slug === current ? "border-primary bg-primary/10" : "border-border hover:bg-secondary/50"}`}
                >
                  <span className="block text-sm font-medium">{p.name}</span>
                  <span className="text-muted-foreground">{p.repositories.length} dépôt(s)</span>
                </button>
              ))}
            </div>
            <p className="text-[11px] text-muted-foreground">
              Lecture seule, hors ligne : le graphe est construit par l'indexation du code (onglet Code). Les migrations sont lues, jamais exécutées ; aucune connexion à une base du projet.
            </p>
            {overview.error ? <ErrorState compact message="Graphe illisible" detail={overview.error} onRetry={overview.reload} /> : null}
            {!current ? (
              <p className="text-xs text-muted-foreground">Aucun projet enregistré.</p>
            ) : (
              <div className="space-y-6">
                {shown ? (
                  <div className="space-y-6" data-testid="graph-overview" aria-busy={overview.loading}>
                    <Databases o={shown} />
                    <Services o={shown} />
                  </div>
                ) : overview.error ? null : (
                  <p className="text-xs text-muted-foreground">Chargement du graphe…</p>
                )}
                {/* Hors de la vue d'ensemble : « Actualiser » ou une vue d'ensemble illisible n'effacent ni l'analyse ni le filtre. */}
                <Impact key={`impact:${current}`} slug={current} tick={tick} onSessionLost={onSessionLost} />
                <Endpoints key={`endpoints:${current}`} slug={current} tick={tick} onSessionLost={onSessionLost} />
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
};

export default GraphPanel;
