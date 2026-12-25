// Control Center (CC LOT 3) — index du code d'un projet : état par dépôt (fichiers par langage, symboles,
// références résolues, dépendances, fichiers non indexés et pourquoi), indexation en lecture seule, et la question
// « où est défini X, qui l'appelle » (définitions, appelants résolus, appelants par nom à vérifier, apparitions).
//  - Admin et plus. Aucune réponse ne contient de contenu de fichier ; la consultation est hors ligne.
//  - Les résultats affichés portent la question qui les a produits : jamais de résultats d'une autre recherche
//    sous un titre qui ne leur correspond pas.
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { Code2, Lock, Play, RefreshCw, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import ErrorState from "@/components/ErrorState";
import { isAbortError } from "@/lib/api";
import { adminErrorMessage, fmtDate, isAdminSessionRequired } from "@/lib/controlCenter";
import { fetchProjects } from "@/lib/projects";
import {
  LANGUAGE_LABELS,
  REASON_LABELS,
  REF_KIND_LABELS,
  STATE_LABELS,
  SYMBOL_KIND_LABELS,
  fetchCodeOverview,
  indexCode,
  indexSummary,
  lookupCode,
  lookupNameProblem,
  num,
  pct,
  type CodeCaller,
  type CodeOverview,
  type CodeSymbol,
  type LookupResponse,
} from "@/lib/code";
import { ToneBadge } from "./shared";
import { useAdminAction, useAdminData } from "./useAdmin";

const CALLERS_SHOWN = 100;
const OCCURRENCES_SHOWN = 50;
/** Indexation lancée ailleurs (autre onglet, autre administrateur) : état relu à cet intervalle. */
const RUNNING_POLL_MS = 4000;

interface Query {
  slug: string;
  name: string;
  definition: string | null;
}

/** Plusieurs dépôts : le dépôt est affiché devant chaque chemin. */
const MultiRepo = createContext(false);

const Where = ({ path, line, repository }: { path: string; line: number; repository: string }) => {
  const multi = useContext(MultiRepo);
  return (
    <span className="break-all font-mono text-[11px] text-muted-foreground">
      {multi ? <span className="text-foreground/70">{repository} › </span> : <span className="sr-only">dépôt {repository} : </span>}
      {path}:{line}
    </span>
  );
};

const TestBadge = ({ on }: { on: boolean }) => (on ? <ToneBadge tone="muted">test</ToneBadge> : null);

const More = ({ total, shown, testId }: { total: number; shown: number; testId?: string }) =>
  total > shown ? (
    <p className="text-muted-foreground" data-testid={testId}>
      … {num(total - shown)} autre(s) non affiché(s)
    </p>
  ) : null;

const SymbolLine = ({ s, onCallers, selected, showLatest }: { s: CodeSymbol; onCallers?: (id: string) => void; selected?: boolean; showLatest: boolean }) => (
  <li className={`space-y-0.5 rounded-md border p-2 ${selected ? "border-primary bg-primary/5" : "border-border"}`} data-testid={`definition-${s.id}`}>
    <div className="flex flex-wrap items-center gap-2">
      <ToneBadge tone="primary">{SYMBOL_KIND_LABELS[s.kind] ?? s.kind}</ToneBadge>
      <span className="font-mono text-xs font-semibold">{s.qualified_name}</span>
      {showLatest && s.latest ? <ToneBadge tone="success">dernière définition</ToneBadge> : null}
      {s.exported ? <ToneBadge tone="muted">exporté</ToneBadge> : null}
      <TestBadge on={s.is_test} />
      <Where path={s.path} line={s.line_start} repository={s.repository} />
      {onCallers ? (
        <Button
          type="button"
          size="sm"
          variant={selected ? "secondary" : "ghost"}
          className="h-6 px-2 text-[11px]"
          aria-pressed={!!selected}
          aria-label={`Appelants de cette définition : ${s.qualified_name}, ${s.path}:${s.line_start}`}
          onClick={() => onCallers(s.id)}
        >
          Appelants de cette définition
        </Button>
      ) : null}
    </div>
    {s.signature ? <p className="break-all font-mono text-[11px]">{s.signature}</p> : null}
    {s.docstring ? <p className="text-[11px] text-muted-foreground">{s.docstring}</p> : null}
  </li>
);

const CallerLine = ({ c }: { c: CodeCaller }) => (
  <li className="flex flex-wrap items-center gap-2 py-0.5">
    <span className="font-mono text-[11px] font-semibold">{c.caller.qualified_name === "<module>" ? `${c.caller.name} (niveau fichier)` : c.caller.qualified_name}</span>
    <span className="text-[11px] text-muted-foreground">
      {REF_KIND_LABELS[c.kind] ?? c.kind} « {c.called_as} »
    </span>
    <TestBadge on={c.is_test} />
    <Where path={c.path} line={c.line} repository={c.repository} />
  </li>
);

const RepositoryState = ({ r }: { r: CodeOverview["repositories"][number] }) => {
  const st = r.state;
  const langs = Object.entries(r.by_language).sort((a, b) => b[1].indexed - a[1].indexed);
  const kinds = Object.entries(r.symbols_by_kind).sort((a, b) => b[1] - a[1]);
  const notIndexedTotal = langs.reduce((n, [, c]) => n + c.failed + c.excluded, 0);
  const failedTotal = langs.reduce((n, [, c]) => n + c.failed, 0);
  return (
    <div className="space-y-2 rounded-md border border-border p-3 text-xs" data-testid={`code-repository-${r.name}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">{r.name}</span>
        <ToneBadge tone="primary">
          <Lock className="mr-1 h-3 w-3" aria-hidden="true" /> {r.access === "read_only" ? "lecture seule" : r.access}
        </ToneBadge>
        {st ? (
          <ToneBadge tone={st.status === "failed" ? "destructive" : st.status === "idle" ? "success" : "warning"} testId="code-state">
            {STATE_LABELS[st.status] ?? st.status}
          </ToneBadge>
        ) : (
          <ToneBadge tone="muted" testId="code-state">jamais indexé</ToneBadge>
        )}
        {st?.last_full_index_at ? <span className="text-muted-foreground">indexé le {fmtDate(st.last_full_index_at)}</span> : null}
      </div>
      {st?.error ? <p className="text-destructive">{st.error}</p> : null}
      {st ? (
        <>
          <p data-testid="code-totals">
            <strong>{num(st.files_indexed)}</strong> fichier(s) indexé(s) sur {num(st.files_total)} · <strong>{num(st.symbols_total)}</strong> symbole(s) · {num(r.references.total)} référence(s), dont{" "}
            {num(r.references.resolved)} résolue(s) ({pct(r.references.resolved, r.references.total)}) · {num(r.dependencies.internal)} dépendance(s) entre fichiers, {num(r.dependencies.external)} externe(s)
          </p>
          <table className="text-[11px]" data-testid="code-languages">
            <caption className="sr-only">Fichiers par langage</caption>
            <thead>
              <tr className="text-left text-muted-foreground">
                <th className="pr-4 font-normal">Langage</th>
                <th className="pr-4 font-normal">Indexés</th>
                <th className="pr-4 font-normal">En échec</th>
                <th className="font-normal">Écartés</th>
              </tr>
            </thead>
            <tbody>
              {langs.map(([lang, c]) => (
                <tr key={lang}>
                  <td className="pr-4">{LANGUAGE_LABELS[lang] ?? lang}</td>
                  <td className="pr-4">{num(c.indexed)}</td>
                  <td className="pr-4">{num(c.failed)}</td>
                  <td>{num(c.excluded)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {kinds.length ? (
            <p className="text-muted-foreground">
              Symboles : {kinds.map(([k, n]) => `${num(n)} ${SYMBOL_KIND_LABELS[k] ?? k}`).join(" · ")}
            </p>
          ) : null}
          {r.not_indexed.length ? (
            <details>
              <summary className="cursor-pointer text-muted-foreground" data-testid="code-not-indexed-summary">
                Fichiers non indexés : {num(notIndexedTotal)}
                {failedTotal ? `, dont ${num(failedTotal)} en échec` : ""}
                {notIndexedTotal > r.not_indexed.length ? ` (${num(r.not_indexed.length)} affichés, échecs d'abord)` : ""} — et pourquoi
              </summary>
              <ul className="mt-1 max-h-48 space-y-0.5 overflow-y-auto font-mono text-[10px]" data-testid="code-not-indexed">
                {r.not_indexed.map((f) => (
                  <li key={f.path}>
                    {f.path} <span className={f.state === "failed" ? "text-destructive" : "text-muted-foreground"}>— {REASON_LABELS[f.reason ?? ""] ?? f.reason ?? f.state}</span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </>
      ) : (
        <p className="text-muted-foreground">Pas encore indexé : lancez l'indexation pour répondre à « où est défini X, qui l'appelle ».</p>
      )}
    </div>
  );
};

const Results = ({ res, asked, stale, onDefinition, onSuggestion }: {
  res: LookupResponse;
  asked: Query;
  stale: boolean;
  onDefinition: (id: string | null) => void;
  onSuggestion: (name: string) => void;
}) => {
  if (!res.indexed_files) {
    return <p className="text-xs text-muted-foreground" data-testid="lookup-empty-index">Index vide : lancez d'abord l'indexation du code.</p>;
  }
  const { callers } = res;
  const definition = asked.definition;
  const several = res.definitions.length > 1;
  const resolvedShown = Math.min(callers.resolved.length, CALLERS_SHOWN);
  const byNameShown = Math.min(callers.by_name.length, CALLERS_SHOWN);
  const occShown = Math.min(res.occurrences.items.length, OCCURRENCES_SHOWN);
  return (
    <div className={`space-y-4 text-xs ${stale ? "opacity-60" : ""}`} data-testid="lookup-results" aria-busy={stale}>
      <h4 className="text-sm font-semibold" data-testid="lookup-heading">
        Résultats pour « <span className="font-mono">{asked.name}</span> »{stale ? " (nouvelle recherche en cours…)" : ""}
      </h4>
      <section className="space-y-1" data-testid="lookup-definitions">
        <h5 className="font-semibold">
          Défini dans {res.definitions.length}
          {res.definitions_truncated ? "+" : ""} endroit(s)
        </h5>
        {res.definitions.length ? (
          <ul className="space-y-1">
            {res.definitions.map((d) => (
              <SymbolLine key={d.id} s={d} showLatest={several} selected={definition === d.id} onCallers={several ? (id) => onDefinition(definition === id ? null : id) : undefined} />
            ))}
          </ul>
        ) : (
          <div className="space-y-1">
            <p className="text-muted-foreground">« {res.name} » n'est défini nulle part dans le code indexé (bibliothèque externe, global, ou nom mal orthographié).</p>
            {res.suggestions.length ? (
              <p className="flex flex-wrap items-center gap-1" data-testid="lookup-suggestions">
                Vouliez-vous dire :
                {res.suggestions.map((s) => (
                  <Button key={s} type="button" size="sm" variant="outline" className="h-6 px-2 font-mono text-[11px]" onClick={() => onSuggestion(s)}>
                    {s}
                  </Button>
                ))}
              </p>
            ) : null}
          </div>
        )}
      </section>

      <section className="space-y-1" data-testid="lookup-callers">
        <h5 className="font-semibold">
          {num(callers.total_resolved)} appel(s) résolu(s){definition ? " vers la définition choisie" : ""}
        </h5>
        <p className="text-[11px] text-muted-foreground">Résolu : l'import a été suivi jusqu'à la définition.</p>
        {callers.resolved.length ? (
          <ul>
            {callers.resolved.slice(0, CALLERS_SHOWN).map((c, i) => (
              <CallerLine key={`${c.path}:${c.line}:${c.caller.id}:${i}`} c={c} />
            ))}
          </ul>
        ) : (
          <p className="text-muted-foreground">Aucun appelant résolu.</p>
        )}
        <More total={callers.total_resolved} shown={resolvedShown} testId="lookup-callers-more" />
      </section>

      {callers.total_by_name ? (
        <section className="space-y-1" data-testid="lookup-by-name">
          <h5 className="font-semibold">{num(callers.total_by_name)} appel(s) par nom, à vérifier</h5>
          <p className="text-[11px] text-muted-foreground">Même nom, cible non résolue (méthode d'un objet de type inconnu, import dynamique, homonyme…).</p>
          {callers.by_name.length ? (
            <ul>
              {callers.by_name.slice(0, CALLERS_SHOWN).map((c, i) => (
                <CallerLine key={`${c.path}:${c.line}:${c.caller.id}:${i}`} c={c} />
              ))}
            </ul>
          ) : null}
          <More total={callers.total_by_name} shown={byNameShown} testId="lookup-by-name-more" />
        </section>
      ) : null}

      {res.occurrences.total ? (
        <details data-testid="lookup-occurrences">
          <summary className="cursor-pointer">Apparaît dans {num(res.occurrences.total)} symbole(s) (index lexical)</summary>
          <ul className="mt-1 max-h-64 space-y-0.5 overflow-y-auto">
            {res.occurrences.items.slice(0, OCCURRENCES_SHOWN).map((s) => (
              <li key={s.id} className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-[11px]">{s.qualified_name === "<module>" ? s.name : s.qualified_name}</span>
                <span className="text-[10px] text-muted-foreground">{SYMBOL_KIND_LABELS[s.kind] ?? s.kind}</span>
                <Where path={s.path} line={s.line_start} repository={s.repository} />
              </li>
            ))}
          </ul>
          <More total={res.occurrences.total} shown={occShown} testId="lookup-occurrences-more" />
        </details>
      ) : null}
    </div>
  );
};

const CodePanel = ({ onSessionLost }: { onSessionLost: () => void }) => {
  const list = useAdminData(fetchProjects, onSessionLost);
  const { run, busy } = useAdminAction(onSessionLost);
  const [slug, setSlug] = useState<string | null>(null);
  const [overview, setOverview] = useState<CodeOverview | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const [name, setName] = useState("");
  const [query, setQuery] = useState<Query | null>(null);
  const [result, setResult] = useState<{ asked: Query; data: LookupResponse } | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [indexing, setIndexing] = useState(false);
  const sessionLost = useRef(onSessionLost);
  sessionLost.current = onSessionLost;
  const nameInput = useRef<HTMLInputElement>(null);

  const projects = list.data?.projects ?? [];
  const fallback = projects.find((p) => p.repositories.length)?.slug ?? projects[0]?.slug ?? null;
  useEffect(() => {
    if (slug === null && fallback) setSlug(fallback);
  }, [slug, fallback]);
  const current = slug ?? fallback;

  useEffect(() => {
    if (!current) return;
    const controller = new AbortController();
    setOverviewLoading(true);
    fetchCodeOverview(current, controller.signal)
      .then((o) => {
        setOverview(o);
        setOverviewError(null);
      })
      .catch((err) => {
        if (isAbortError(err)) return;
        if (isAdminSessionRequired(err)) sessionLost.current();
        else setOverviewError(adminErrorMessage(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setOverviewLoading(false);
      });
    return () => controller.abort();
  }, [current, tick]);

  useEffect(() => {
    // Plus de question (changement de projet) : aucune recherche en cours, le bouton redevient utilisable.
    if (!query) {
      setSearching(false);
      return;
    }
    const controller = new AbortController();
    setSearching(true);
    setLookupError(null);
    lookupCode(query.slug, query.name, query.definition, controller.signal)
      .then((data) => setResult({ asked: query, data }))
      .catch((err) => {
        if (isAbortError(err)) return;
        if (isAdminSessionRequired(err)) sessionLost.current();
        else {
          setResult(null);
          setLookupError(adminErrorMessage(err));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setSearching(false);
      });
    return () => controller.abort();
  }, [query]);

  const shown = overview && overview.project.slug === current ? overview : null;
  // Indexation lancée ailleurs : l'état est relu jusqu'à sa fin (sinon le bouton resterait « en cours »).
  const runningElsewhere = !!shown?.running && !indexing;
  useEffect(() => {
    if (!runningElsewhere) return;
    const timer = setInterval(() => setTick((t) => t + 1), RUNNING_POLL_MS);
    return () => clearInterval(timer);
  }, [runningElsewhere]);

  const select = (s: string) => {
    if (s === current) return;
    setSlug(s);
    setOverview(null);
    setOverviewError(null);
    setResult(null);
    setQuery(null);
    setLookupError(null);
  };

  const problem = name.trim() ? lookupNameProblem(name) : null;
  const search = (n: string) => {
    if (!current || lookupNameProblem(n)) return;
    setName(n);
    setQuery({ slug: current, name: n.trim(), definition: null });
  };

  const startIndex = async () => {
    if (!current) return;
    const target = current;
    const projectName = projects.find((p) => p.slug === target)?.name ?? target;
    setIndexing(true);
    try {
      const out = await run(() => indexCode(target), (o) => indexSummary(o, projectName));
      // Question posée AU MOMENT où l'index se termine (pas celle du clic) : rejouée sur l'index neuf.
      if (out) setQuery((q) => (q && q.slug === target ? { ...q } : q));
    } finally {
      setIndexing(false);
      // Succès comme échec (« échec », « déjà en cours ») : l'état affiché est celui du serveur.
      setTick((t) => t + 1);
    }
  };

  const running = indexing || !!shown?.running;
  const repos = shown?.repositories ?? [];
  const shownResult = result && result.asked.slug === current ? result : null;
  const stale = !!shownResult && (searching || shownResult.asked !== query);
  const announce = searching && query
    ? `Recherche de « ${query.name} »…`
    : shownResult && !stale
      ? shownResult.data.indexed_files
        ? `« ${shownResult.asked.name} » : ${shownResult.data.definitions.length} définition(s), ${shownResult.data.callers.total_resolved} appel(s) résolu(s), ${shownResult.data.callers.total_by_name} par nom`
        : "Index vide"
      : "";

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <Code2 className="h-4 w-4 text-primary" aria-hidden="true" /> Code
        </CardTitle>
        <Button size="sm" variant="ghost" className="gap-1" onClick={() => setTick((t) => t + 1)} disabled={overviewLoading} aria-label="Actualiser l'état de l'index">
          <RefreshCw className={`h-3.5 w-3.5 ${overviewLoading ? "animate-spin" : ""}`} aria-hidden="true" /> Actualiser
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
                  data-testid={`code-project-${p.slug}`}
                  disabled={running && p.slug !== current}
                  onClick={() => select(p.slug)}
                  className={`rounded-md border px-3 py-2 text-left text-xs transition-colors ${p.slug === current ? "border-primary bg-primary/10" : "border-border hover:bg-secondary/50"}`}
                >
                  <span className="block text-sm font-medium">{p.name}</span>
                  <span className="text-muted-foreground">{p.repositories.length} dépôt(s)</span>
                </button>
              ))}
            </div>

            {overviewError ? (
              <ErrorState compact message="État de l'index illisible" detail={overviewError} onRetry={() => setTick((t) => t + 1)} />
            ) : null}
            {!shown ? (
              overviewError ? null : current ? <p className="text-xs text-muted-foreground">Chargement de l'état de l'index…</p> : <p className="text-xs text-muted-foreground">Aucun projet enregistré.</p>
            ) : (
              <MultiRepo.Provider value={repos.length > 1}>
                <div className="space-y-5" data-testid="code-overview">
                  <section className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Button size="sm" className="gap-1" onClick={() => void startIndex()} disabled={running || busy || !repos.length} data-testid="code-index">
                        <Play className="h-3.5 w-3.5" aria-hidden="true" /> {running ? "Indexation en cours…" : "Indexer le code (lecture seule)"}
                      </Button>
                      {shown.python === "absent" ? <ToneBadge tone="warning">Python absent : fichiers .py non analysés</ToneBadge> : null}
                    </div>
                    <p className="flex items-center gap-1 text-[11px] text-muted-foreground">
                      <Lock className="h-3 w-3" aria-hidden="true" /> Lecture seule ; les fichiers exclus (secrets, outils) ne sont jamais ouverts. Seul ce qui a changé est réécrit. L'indexation est refusée
                      pendant un STOP.
                    </p>
                    <p className="text-[11px] text-muted-foreground" role="status" data-testid="code-index-status">
                      {running ? "Lecture et analyse de tous les fichiers de code : comptez de quelques secondes à une minute selon la taille du projet." : ""}
                    </p>
                    {!repos.length ? <p className="text-xs text-muted-foreground">Aucun dépôt enregistré pour ce projet (onglet Projets).</p> : null}
                    {repos.map((r) => (
                      <RepositoryState key={r.id} r={r} />
                    ))}
                  </section>

                  <section className="space-y-3" aria-labelledby="code-lookup-title">
                    <h3 id="code-lookup-title" className="text-sm font-semibold">
                      Où est défini X, qui l'appelle
                    </h3>
                    <form
                      className="flex flex-wrap items-end gap-2"
                      role="search"
                      onSubmit={(e) => {
                        e.preventDefault();
                        search(name);
                      }}
                    >
                      <div className="min-w-[16rem] flex-1 space-y-1">
                        <Label htmlFor="code-lookup-name" className="text-xs">
                          Nom : fonction, classe, Classe.méthode, fonction ou table SQL, route (« GET /api/x »)
                        </Label>
                        <Input
                          id="code-lookup-name"
                          ref={nameInput}
                          value={name}
                          maxLength={200}
                          placeholder="createChannel"
                          className="font-mono"
                          aria-invalid={!!problem}
                          aria-describedby={problem ? "code-lookup-problem" : undefined}
                          onChange={(e) => setName(e.target.value)}
                        />
                      </div>
                      <Button type="submit" size="sm" className="gap-1" disabled={!name.trim() || !!problem || searching}>
                        <Search className="h-3.5 w-3.5" aria-hidden="true" /> {searching ? "Recherche…" : "Chercher"}
                      </Button>
                    </form>
                    {problem ? (
                      <p id="code-lookup-problem" className="text-[11px] text-destructive">
                        {problem}
                      </p>
                    ) : null}
                    <p className="sr-only" role="status" data-testid="lookup-status">
                      {announce}
                    </p>
                    {lookupError ? <ErrorState compact message="Recherche impossible" detail={lookupError} onRetry={() => query && setQuery({ ...query })} /> : null}
                    {shownResult ? (
                      <Results
                        res={shownResult.data}
                        asked={shownResult.asked}
                        stale={stale}
                        onDefinition={(id) => setQuery({ ...shownResult.asked, definition: id })}
                        onSuggestion={(s) => {
                          search(s);
                          nameInput.current?.focus();
                        }}
                      />
                    ) : null}
                  </section>
                </div>
              </MultiRepo.Provider>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
};

export default CodePanel;
