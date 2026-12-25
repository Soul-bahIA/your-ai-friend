// Control Center (CC LOT 2) — registre des projets : fiche projet (environnements LOCAL → PRODUCTION, dépôts en
// lecture seule, baseline : version, composants, dépendances, migrations, routes) et liste d'exclusion.
//  - Lecture et analyse : Admin et plus. Dépôt et environnement : PDG / Super Admin + raison + code TOTP.
//  - Les fichiers exclus (secrets) ne sont jamais ouverts : la fiche montre combien ont été écartés, et leurs
//    NOMS seulement (jamais de contenu).
import { useCallback, useEffect, useRef, useState } from "react";
import { FolderGit2, Lock, Play, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import ErrorState from "@/components/ErrorState";
import { isAbortError } from "@/lib/api";
import { adminErrorMessage, cleanReason, fmtDate, isAdminSessionRequired, permissionsFor } from "@/lib/controlCenter";
import {
  ENVIRONMENT_HELP,
  KIND_LABELS,
  STATUS_LABELS,
  addRepository,
  checkBaseUrl,
  fetchProjectSheet,
  fetchProjects,
  normalizeBaseline,
  parsePatterns,
  patternsProblem,
  scanProject,
  setEnvironment,
  type EnvironmentName,
  type ProjectSheet,
} from "@/lib/projects";
import { ReasonField, ToneBadge, TotpField } from "./shared";
import { useAdminAction, useAdminData } from "./useAdmin";

const ROUTES_SHOWN = 40;
const DEPENDENCIES_SHOWN = 500;

const Section = ({ title, children, testId }: { title: string; children: React.ReactNode; testId?: string }) => (
  <section className="space-y-2" data-testid={testId}>
    <h3 className="text-sm font-semibold">{title}</h3>
    {children}
  </section>
);

const EnvironmentForm = ({ slug, env, initial, busy, onSubmit, onCancel }: {
  slug: string;
  env: EnvironmentName;
  initial: { base_url: string | null; is_active: boolean };
  busy: boolean;
  onSubmit: (input: { base_url: string | null; is_active: boolean }, reason: string, totp: string) => Promise<void>;
  onCancel: () => void;
}) => {
  const [url, setUrl] = useState(initial.base_url ?? "");
  const [active, setActive] = useState(initial.is_active);
  const [reason, setReason] = useState("");
  const [totp, setTotp] = useState("");
  const checked = checkBaseUrl(url);
  const r = cleanReason(reason);
  const id = `env-${slug}-${env}`;
  return (
    <form
      className="mt-2 space-y-2 rounded-md border border-border bg-secondary/30 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        // Un code TOTP ne sert qu'une fois (anti-rejeu) : il est effacé après chaque envoi, accepté ou non.
        if (checked.ok && r) void onSubmit({ base_url: checked.value, is_active: active }, r, totp).finally(() => setTotp(""));
      }}
    >
      <div className="space-y-1">
        <Label htmlFor={`${id}-url`} className="text-xs">URL de base (vide = aucune)</Label>
        <Input id={`${id}-url`} value={url} placeholder="https://…" autoFocus onChange={(e) => setUrl(e.target.value)} />
        {!checked.ok ? <p className="text-[11px] text-destructive">{checked.error}</p> : null}
      </div>
      <label className="flex items-center gap-2 text-xs">
        <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> Environnement actif
      </label>
      <ReasonField id={`${id}-reason`} value={reason} onChange={setReason} />
      <TotpField id={`${id}-totp`} value={totp} onChange={setTotp} />
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={busy || !checked.ok || !r}>Enregistrer</Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>Annuler</Button>
      </div>
    </form>
  );
};

const RepositoryForm = ({ slug, busy, onSubmit, onCancel }: {
  slug: string;
  busy: boolean;
  onSubmit: (input: { name: string; location: string; patterns: string[] }, reason: string, totp: string) => Promise<void>;
  onCancel: () => void;
}) => {
  const [name, setName] = useState("");
  const [location, setLocation] = useState("");
  const [patterns, setPatterns] = useState("");
  const [reason, setReason] = useState("");
  const [totp, setTotp] = useState("");
  const r = cleanReason(reason);
  const parsed = parsePatterns(patterns);
  const patternError = patternsProblem(parsed);
  const ok = name.trim().length > 0 && location.trim().length > 0 && !!r && !patternError;
  const id = `repo-${slug}`;
  return (
    <form
      className="space-y-2 rounded-md border border-border bg-secondary/30 p-3"
      data-testid="repository-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok && r) void onSubmit({ name, location, patterns: parsed }, r, totp).finally(() => setTotp(""));
      }}
    >
      <p className="flex items-center gap-1 text-[11px] text-muted-foreground">
        <Lock className="h-3 w-3" aria-hidden="true" /> Accès en lecture seule. Les fichiers de secrets (.env, clés, identifiants, dossiers d'outils) ne seront jamais ouverts.
      </p>
      <div className="space-y-1">
        <Label htmlFor={`${id}-name`} className="text-xs">Nom du dépôt</Label>
        <Input id={`${id}-name`} value={name} maxLength={200} placeholder="monorepo" autoFocus onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${id}-location`} className="text-xs">Dossier du projet (chemin absolu sur cette machine)</Label>
        <Input id={`${id}-location`} value={location} maxLength={1000} placeholder="C:\Users\…\Desktop\224" className="font-mono" onChange={(e) => setLocation(e.target.value)} />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${id}-patterns`} className="text-xs">Exclusions supplémentaires (une par ligne, facultatif)</Label>
        <Textarea id={`${id}-patterns`} value={patterns} rows={2} placeholder="docs/private/**" className="font-mono text-xs" onChange={(e) => setPatterns(e.target.value)} />
        {patternError ? <p className="text-[11px] text-destructive">{patternError}</p> : null}
      </div>
      <ReasonField id={`${id}-reason`} value={reason} onChange={setReason} />
      <TotpField id={`${id}-totp`} value={totp} onChange={setTotp} />
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={busy || !ok}>Enregistrer le dépôt</Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>Annuler</Button>
      </div>
    </form>
  );
};

const ProjectsPanel = ({ topRole, onSessionLost }: { topRole: string | null; onSessionLost: () => void }) => {
  const perms = permissionsFor(topRole);
  const list = useAdminData(fetchProjects, onSessionLost);
  const { run, busy } = useAdminAction(onSessionLost);
  const [slug, setSlug] = useState<string | null>(null);
  const [sheet, setSheet] = useState<ProjectSheet | null>(null);
  const [sheetError, setSheetError] = useState<string | null>(null);
  const [sheetTick, setSheetTick] = useState(0);
  const [editingEnv, setEditingEnv] = useState<EnvironmentName | null>(null);
  const [addingRepo, setAddingRepo] = useState(false);
  const [lastScan, setLastScan] = useState<{ slug: string; at: string } | null>(null);
  // Après fermeture d'un formulaire, le focus revient au bouton qui l'avait ouvert (clavier, lecteur d'écran).
  const [returnFocus, setReturnFocus] = useState<string | null>(null);

  // Le parent recrée onSessionLost à chaque rendu : une référence évite de relire la fiche à chaque fois.
  const sessionLost = useRef(onSessionLost);
  sessionLost.current = onSessionLost;

  const projects = list.data?.projects ?? [];
  const fallback = projects.find((p) => p.repositories.length)?.slug ?? projects[0]?.slug ?? null;
  // Le projet affiché est fixé dès la première lecture de la liste : une actualisation ne le change jamais en
  // silence (les formulaires ouverts resteraient sinon sur un autre projet).
  useEffect(() => {
    if (slug === null && fallback) setSlug(fallback);
  }, [slug, fallback]);
  const current = slug ?? fallback;

  useEffect(() => {
    if (!current) return;
    const controller = new AbortController();
    setSheetError(null);
    fetchProjectSheet(current, controller.signal)
      .then((s) => {
        setSheet(s);
        setSheetError(null);
      })
      .catch((err) => {
        if (isAbortError(err)) return;
        if (isAdminSessionRequired(err)) sessionLost.current();
        else setSheetError(adminErrorMessage(err));
      });
    return () => controller.abort();
  }, [current, sheetTick]);

  const reloadList = list.reload;
  const reloadAll = useCallback(() => {
    reloadList();
    setSheetTick((t) => t + 1);
  }, [reloadList]);

  const select = (s: string) => {
    if (s === current) return;
    setSlug(s);
    setSheetError(null);
    setEditingEnv(null);
    setAddingRepo(false);
    setReturnFocus(null);
  };

  const scan = async () => {
    if (!current) return;
    const target = current;
    const label = projects.find((p) => p.slug === target)?.name ?? target;
    const out = await run(
      () => scanProject(target),
      (o) => {
        const opened = o.repositories.reduce((n, r) => n + r.files_opened, 0);
        const secrets = o.repositories.reduce((n, r) => n + (r.baseline?.reader?.excluded?.secret ?? 0), 0);
        return `Analyse de ${label} terminée : ${opened} fichier(s) lu(s), ${secrets} élément(s) de secrets écarté(s) sans ouverture`;
      },
    );
    if (out) {
      setLastScan({ slug: target, at: new Date().toISOString() });
      reloadAll();
    }
  };

  const shown = sheet && sheet.project.slug === current ? sheet : null;

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <FolderGit2 className="h-4 w-4 text-primary" aria-hidden="true" /> Projets
        </CardTitle>
        <Button size="sm" variant="ghost" className="gap-1" onClick={reloadAll} disabled={list.loading} aria-label="Actualiser les projets">
          <RefreshCw className={`h-3.5 w-3.5 ${list.loading ? "animate-spin" : ""}`} aria-hidden="true" /> Actualiser
        </Button>
      </CardHeader>
      <CardContent className="space-y-5">
        {list.error ? (
          <ErrorState compact message="Registre des projets illisible" detail={list.error} onRetry={list.reload} />
        ) : !list.data ? (
          <p className="text-xs text-muted-foreground">Chargement…</p>
        ) : (
          <>
            <div className="flex flex-wrap gap-2" role="group" aria-label="Projets enregistrés">
              {projects.map((p) => (
                <button
                  key={p.slug}
                  type="button"
                  aria-pressed={p.slug === current}
                  data-testid={`project-${p.slug}`}
                  disabled={busy && p.slug !== current}
                  onClick={() => select(p.slug)}
                  className={`rounded-md border px-3 py-2 text-left text-xs transition-colors ${p.slug === current ? "border-primary bg-primary/10" : "border-border hover:bg-secondary/50"}`}
                >
                  <span className="block text-sm font-medium">{p.name}</span>
                  <span className="text-muted-foreground">
                    {p.repositories.length} dépôt(s) · {p.last_scan ? `analysé le ${fmtDate(p.last_scan.scanned_at)}` : "jamais analysé"}
                  </span>
                </button>
              ))}
            </div>

            {sheetError ? (
              <ErrorState compact message="Fiche projet illisible" detail={sheetError} onRetry={() => setSheetTick((t) => t + 1)} />
            ) : !shown ? (
              current ? <p className="text-xs text-muted-foreground">Chargement de la fiche…</p> : <p className="text-xs text-muted-foreground">Aucun projet enregistré.</p>
            ) : (
              <div className="space-y-5" data-testid="project-sheet">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-semibold">{shown.project.name}</h2>
                  <span className="font-mono text-[11px] text-muted-foreground">{shown.project.slug}</span>
                  <ToneBadge tone={shown.project.status === "active" ? "success" : "muted"}>{STATUS_LABELS[shown.project.status] ?? shown.project.status}</ToneBadge>
                  {shown.repositories.length ? (
                    <Button size="sm" className="ml-auto gap-1" onClick={() => void scan()} disabled={busy} data-testid="project-scan">
                      <Play className="h-3.5 w-3.5" aria-hidden="true" /> Analyser (lecture seule)
                    </Button>
                  ) : null}
                </div>
                {shown.project.description ? <p className="text-xs text-muted-foreground">{shown.project.description}</p> : null}
                {lastScan?.slug === shown.project.slug ? <p className="text-[11px] text-muted-foreground">Dernière analyse lancée d'ici : {fmtDate(lastScan.at)}</p> : null}

                <Section title="Environnements" testId="project-environments">
                  <ul className="divide-y divide-border rounded-md border border-border">
                    {shown.environments.map((e) => (
                      <li key={e.environment_name} className="p-2" data-testid={`env-${e.environment_name}`}>
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className="w-24 font-mono font-semibold">{e.environment_name}</span>
                          {e.configured ? (
                            <>
                              <span className="break-all font-mono">{e.base_url ?? "(sans URL)"}</span>
                              <ToneBadge tone={e.is_active ? "success" : "muted"}>{e.is_active ? "actif" : "inactif"}</ToneBadge>
                            </>
                          ) : (
                            <span className="text-muted-foreground">non configuré</span>
                          )}
                          <span className="text-[10px] text-muted-foreground">{ENVIRONMENT_HELP[e.environment_name]}</span>
                          {perms.guardrails && editingEnv !== e.environment_name ? (
                            <Button
                              size="sm"
                              variant="outline"
                              className="ml-auto h-7"
                              autoFocus={returnFocus === `env-${e.environment_name}`}
                              aria-label={`Modifier l'environnement ${e.environment_name}`}
                              onClick={() => setEditingEnv(e.environment_name)}
                              disabled={busy}
                            >
                              Modifier
                            </Button>
                          ) : null}
                        </div>
                        {editingEnv === e.environment_name ? (
                          <EnvironmentForm
                            slug={shown.project.slug}
                            env={e.environment_name}
                            initial={{ base_url: e.base_url, is_active: e.is_active }}
                            busy={busy}
                            onCancel={() => {
                              setEditingEnv(null);
                              setReturnFocus(`env-${e.environment_name}`);
                            }}
                            onSubmit={async (input, reason, totp) => {
                              const out = await run(() => setEnvironment(shown.project.slug, e.environment_name, input, reason, totp), () => `Environnement ${e.environment_name} enregistré`);
                              if (out) {
                                setEditingEnv(null);
                                setReturnFocus(`env-${e.environment_name}`);
                                reloadAll();
                              }
                            }}
                          />
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </Section>

                <Section title="Dépôts" testId="project-repositories">
                  {shown.repositories.length === 0 ? <p className="text-xs text-muted-foreground">Aucun dépôt enregistré : Soulbah ne lit rien de ce projet.</p> : null}
                  {shown.repositories.map((r) => {
                    const b = normalizeBaseline(r.baseline);
                    return (
                      <div key={r.id} className="space-y-2 rounded-md border border-border p-3 text-xs" data-testid={`repository-${r.name}`}>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium">{r.name}</span>
                          <ToneBadge tone="primary">
                            <Lock className="mr-1 h-3 w-3" aria-hidden="true" /> {r.access === "read_only" ? "lecture seule" : r.access}
                          </ToneBadge>
                          <ToneBadge tone="muted">{r.vcs === "git" ? "git" : "sans git"}</ToneBadge>
                          <span className="text-muted-foreground">analysé : {fmtDate(r.last_indexed_at)}</span>
                        </div>
                        <p className="break-all font-mono text-[11px] text-muted-foreground">{r.location}</p>
                        {b ? (
                          <div className="space-y-2" data-testid="repository-baseline">
                            <p>
                              Version <strong>{b.version ?? "—"}</strong>
                              {b.git.present ? ` · branche ${b.git.branch ?? "?"} · commit ${b.git.commit?.slice(0, 10) ?? "?"} · ${b.git.dirty_files ?? "?"} fichier(s) modifié(s)` : " · pas d'historique git"}
                              {` · ${b.files.total} fichier(s) dans le périmètre · ${b.reader.opened} lu(s)`}
                            </p>
                            <p data-testid="repository-excluded">
                              Écartés sans ouverture : <strong>{b.reader.excluded.secret}</strong> secret(s), {b.reader.excluded.noise} dossier(s)/fichier(s) sans intérêt,{" "}
                              {b.reader.excluded.repository} par les motifs du dépôt
                              {b.reader.skipped.symlinks ? ` · ${b.reader.skipped.symlinks} lien(s) non suivi(s)` : ""}
                              {b.reader.truncated ? " · parcours tronqué (budget atteint)" : ""}
                            </p>
                            {b.reader.skipped.hardlinks || b.reader.skipped.tooLarge || b.reader.skipped.binary || b.reader.skipped.unreadable ? (
                              <p data-testid="repository-skipped">
                                Non lus par prudence :{" "}
                                {[
                                  b.reader.skipped.hardlinks ? `${b.reader.skipped.hardlinks} fichier(s) à liens physiques multiples` : "",
                                  b.reader.skipped.tooLarge ? `${b.reader.skipped.tooLarge} trop volumineux` : "",
                                  b.reader.skipped.binary ? `${b.reader.skipped.binary} binaire(s)` : "",
                                  b.reader.skipped.unreadable ? `${b.reader.skipped.unreadable} illisible(s) (verrouillé ou accès refusé)` : "",
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </p>
                            ) : null}
                            {b.reader.hardlink_samples.length ? (
                              <details>
                                <summary className="cursor-pointer text-muted-foreground">
                                  Fichiers à liens physiques multiples (non lus : un autre nom du même fichier, hors du projet ou exclu, pourrait être un secret)
                                </summary>
                                <ul className="mt-1 flex flex-wrap gap-1 font-mono text-[10px]">
                                  {b.reader.hardlink_samples.map((s) => (
                                    <li key={s} className="rounded border border-border px-1">{s}</li>
                                  ))}
                                </ul>
                              </details>
                            ) : null}
                            {b.reader.secret_samples.length ? (
                              <details>
                                <summary className="cursor-pointer text-muted-foreground">Noms des éléments de secrets écartés (jamais ouverts)</summary>
                                <ul className="mt-1 flex flex-wrap gap-1 font-mono text-[10px]">
                                  {b.reader.secret_samples.map((s) => (
                                    <li key={s} className="rounded border border-border px-1">{s}</li>
                                  ))}
                                </ul>
                              </details>
                            ) : null}
                            {b.migrations.length ? (
                              <p>
                                Migrations :{" "}
                                {b.migrations.map((m) => `${m.dir} (${m.count}, dernière ${m.last ?? "—"})`).join(" · ")}
                              </p>
                            ) : (
                              <p className="text-muted-foreground">Aucun dossier de migrations repéré.</p>
                            )}
                            <details>
                              <summary className="cursor-pointer">
                                {b.routes.length} route(s) déclarée(s){b.routes_truncated ? " (liste tronquée)" : ""}
                              </summary>
                              <ul className="mt-1 max-h-64 space-y-0.5 overflow-y-auto font-mono text-[10px]">
                                {b.routes.slice(0, ROUTES_SHOWN).map((rt, i) => (
                                  <li key={`${i}:${rt.file}:${rt.line}:${rt.method}:${rt.path}`}>
                                    <span className="font-semibold">{rt.method}</span> {rt.path} <span className="text-muted-foreground">— {rt.file}:{rt.line}</span>
                                  </li>
                                ))}
                                {b.routes.length > ROUTES_SHOWN ? <li className="text-muted-foreground">… et {b.routes.length - ROUTES_SHOWN} autre(s)</li> : null}
                              </ul>
                            </details>
                          </div>
                        ) : (
                          <p className="text-muted-foreground">Pas encore analysé.</p>
                        )}
                        {r.excluded_patterns.length ? (
                          <p className="text-[10px] text-muted-foreground">
                            Motifs du dépôt : <span className="font-mono">{r.excluded_patterns.join(" · ")}</span>
                          </p>
                        ) : null}
                      </div>
                    );
                  })}
                  {perms.guardrails ? (
                    addingRepo ? (
                      <RepositoryForm
                        slug={shown.project.slug}
                        busy={busy}
                        onCancel={() => {
                          setAddingRepo(false);
                          setReturnFocus("repository-add");
                        }}
                        onSubmit={async (input, reason, totp) => {
                          const out = await run(() => addRepository(shown.project.slug, input, reason, totp), (o) => `Dépôt « ${o.repository.name} » enregistré en lecture seule`);
                          if (out) {
                            setAddingRepo(false);
                            setReturnFocus("repository-add");
                            reloadAll();
                          }
                        }}
                      />
                    ) : (
                      <Button size="sm" variant="outline" autoFocus={returnFocus === "repository-add"} onClick={() => setAddingRepo(true)} disabled={busy} data-testid="repository-add">
                        Enregistrer un dépôt
                      </Button>
                    )
                  ) : null}
                </Section>

                {shown.components.length ? (
                  <Section title={`Composants (${shown.components.length})`} testId="project-components">
                    <ul className="grid gap-2 sm:grid-cols-2">
                      {shown.components.map((c) => (
                        <li key={c.key} className="rounded-md border border-border p-2 text-xs">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium">{c.name}</span>
                            <ToneBadge tone="muted">{KIND_LABELS[c.kind] ?? c.kind}</ToneBadge>
                            {c.metadata?.version ? <span className="font-mono text-[10px]">v{c.metadata.version}</span> : null}
                          </div>
                          <p className="font-mono text-[10px] text-muted-foreground">{c.path}</p>
                          {c.metadata?.frameworks?.length ? <p className="text-[10px] text-muted-foreground">{c.metadata.frameworks.join(", ")}</p> : null}
                        </li>
                      ))}
                    </ul>
                  </Section>
                ) : null}

                {shown.dependencies.length ? (
                  <Section title={`Dépendances (${shown.dependencies_total ?? shown.dependencies.length})`} testId="project-dependencies">
                    <details>
                      <summary className="cursor-pointer text-xs">
                        {shown.dependencies.filter((d) => !d.is_dev).length} d'exécution, {shown.dependencies.filter((d) => d.is_dev).length} de développement — afficher
                      </summary>
                      <table className="mt-2 w-full text-left text-[11px]">
                        <thead className="text-muted-foreground">
                          <tr>
                            <th className="font-normal">Composant</th>
                            <th className="font-normal">Paquet</th>
                            <th className="font-normal">Version</th>
                          </tr>
                        </thead>
                        <tbody className="font-mono">
                          {shown.dependencies.slice(0, DEPENDENCIES_SHOWN).map((d) => (
                            <tr key={`${d.component_key}:${d.ecosystem}:${d.name}:${d.version}`}>
                              <td>{d.component_key ?? "—"}</td>
                              <td>
                                {d.name}
                                {d.is_dev ? <span className="text-muted-foreground"> (dev)</span> : null}
                              </td>
                              <td>{d.version}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      {(shown.dependencies_total ?? shown.dependencies.length) > Math.min(shown.dependencies.length, DEPENDENCIES_SHOWN) ? (
                        <p className="mt-1 text-[11px] text-muted-foreground" data-testid="dependencies-truncated">
                          … et {(shown.dependencies_total ?? shown.dependencies.length) - Math.min(shown.dependencies.length, DEPENDENCIES_SHOWN)} autre(s) non affichée(s)
                        </p>
                      ) : null}
                    </details>
                  </Section>
                ) : null}

                {shown.versions.length ? (
                  <Section title="Versions relevées" testId="project-versions">
                    <ul className="space-y-0.5 text-xs">
                      {shown.versions.map((v) => (
                        <li key={`${v.version}:${v.environment_name ?? ""}`}>
                          <span className="font-mono">{v.version}</span> · {v.environment_name ?? "—"}
                          {v.app_commit ? ` · ${v.app_commit.slice(0, 10)}` : ""} · {fmtDate(v.created_at)}
                        </li>
                      ))}
                    </ul>
                  </Section>
                ) : null}

                <Section title="Jamais lu par Soulbah" testId="project-exclusions">
                  <p className="text-[11px] text-muted-foreground">{shown.exclusions.note}</p>
                  <ul className="flex flex-wrap gap-1 font-mono text-[10px]">
                    {[...shown.exclusions.mandatory, ...shown.exclusions.name_hints].map((p) => (
                      <li key={p} className="rounded border border-border px-1">{p}</li>
                    ))}
                  </ul>
                </Section>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
};

export default ProjectsPanel;
