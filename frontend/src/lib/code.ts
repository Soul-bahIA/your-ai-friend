// Control Center (CC LOT 3) — index du code : types et appels de /api/admin/projects/:slug/code.
// Le serveur ne renvoie jamais de contenu de fichier : chemins, positions, noms, signatures (sans valeurs par
// défaut) et première ligne de documentation, masqués. La consultation est hors ligne (base locale).
import { adminFetch } from "@/lib/controlCenter";

export interface LanguageCounts {
  indexed: number;
  failed: number;
  excluded: number;
}

export interface CodeRepositoryOverview {
  id: string;
  name: string;
  access: string;
  state: { status: string; last_full_index_at: string | null; files_total: number; files_indexed: number; symbols_total: number; error: string | null } | null;
  by_language: Record<string, LanguageCounts>;
  symbols_by_kind: Record<string, number>;
  references: { total: number; resolved: number };
  dependencies: { internal: number; external: number };
  not_indexed: { path: string; state: string; reason: string | null }[];
}

export interface CodeOverview {
  project: { slug: string; name: string };
  running: boolean;
  python: "available" | "absent";
  repositories: CodeRepositoryOverview[];
}

export interface WriteCounts {
  inserted: number;
  updated: number;
  deleted: number;
  unchanged: number;
}

export interface IndexResponse {
  project: string;
  python: "available" | "absent" | "unused";
  duration_ms: number;
  timings: { read_extract_ms: number; resolve_ms: number; write_ms: number };
  writes: { files: WriteCounts; symbols: WriteCounts; references: WriteCounts; dependencies: WriteCounts };
  repositories: {
    repository: string;
    files: { candidates: number; indexed: number; failed: number; excluded: number };
    symbols: number;
    references: { total: number; resolved: number };
    changes: { created: number; modified: number; deleted: number; unchanged: number } | null;
    files_opened: number;
  }[];
  /** CC LOT 4 — graphe construit dans la même indexation (bases, endpoints). */
  /** `skipped` : graphe NON réécrit (listage incomplet, migration illisible) — l'ancien reste servi. */
  intelligence?: { databases: { name: string }[]; endpoints: number; table_usages: number; api_dependencies: number; skipped?: "incomplete_listing" | "migration_unreadable" | null };
}

export interface CodeSymbol {
  id: string;
  kind: string;
  name: string;
  qualified_name: string;
  signature: string | null;
  repository: string;
  path: string;
  language: string | null;
  line_start: number;
  line_end: number | null;
  exported: boolean;
  docstring: string | null;
  is_test: boolean;
  meta?: Record<string, unknown>;
  /** Fonction ou table SQL : dernière définition (ordre des migrations). */
  latest?: boolean;
}

export interface CodeCaller {
  kind: string;
  called_as: string;
  line: number;
  repository: string;
  path: string;
  language: string | null;
  is_test: boolean;
  caller: { id: string; kind: string; name: string; qualified_name: string };
  definition_id?: string;
}

export interface LookupResponse {
  project: string;
  name: string;
  indexed_files: number;
  definitions: CodeSymbol[];
  definitions_truncated: boolean;
  callers: { resolved: CodeCaller[]; by_name: CodeCaller[]; total_resolved: number; total_by_name: number; truncated: boolean };
  occurrences: { items: CodeSymbol[]; total: number };
  suggestions: string[];
}

const base = (slug: string) => `/api/admin/projects/${encodeURIComponent(slug)}/code`;

export const fetchCodeOverview = (slug: string, signal?: AbortSignal) => adminFetch<CodeOverview>(base(slug), { signal });

export const indexCode = (slug: string) => adminFetch<IndexResponse>(`${base(slug)}/index`, { method: "POST", json: {} });

export const lookupCode = (slug: string, name: string, definition?: string | null, signal?: AbortSignal) => {
  const q = new URLSearchParams({ name: name.trim() });
  if (definition) q.set("definition", definition);
  return adminFetch<LookupResponse>(`${base(slug)}/lookup?${q.toString()}`, { signal });
};

/** Nom recherché : 1 à 200 caractères imprimables (même règle que le serveur). */
export function lookupNameProblem(name: string): string | null {
  const t = name.trim();
  if (!t) return "Saisissez un nom";
  if (t.length > 200) return "200 caractères au plus";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(t)) return "Caractères de contrôle interdits";
  return null;
}

export const SYMBOL_KIND_LABELS: Record<string, string> = {
  module: "module",
  class: "classe",
  function: "fonction",
  method: "méthode",
  interface: "interface",
  type: "type",
  enum: "énumération",
  variable: "variable",
  constant: "constante",
  component: "composant",
  route_handler: "route",
  migration: "migration",
  sql_function: "fonction SQL",
  sql_table: "table SQL",
  test: "test",
  other: "autre (SQL)",
};

export const REF_KIND_LABELS: Record<string, string> = {
  call: "appel",
  instantiate: "instanciation",
  extend: "héritage",
  implement: "implémentation",
  decorate: "décorateur",
  reference: "référence",
  read: "lecture",
  write: "écriture",
};

export const LANGUAGE_LABELS: Record<string, string> = { typescript: "TypeScript", tsx: "TSX", javascript: "JavaScript", python: "Python", sql: "SQL" };

export const STATE_LABELS: Record<string, string> = { idle: "à jour", indexing: "en cours", incremental: "incrémental", failed: "échec" };

/** Raisons de non-indexation (lecteur ou extracteur) en clair. */
export const REASON_LABELS: Record<string, string> = {
  hardlink: "liens physiques multiples (non lu)",
  too_large: "trop volumineux",
  binary: "binaire",
  unreadable: "illisible",
  symlink: "lien symbolique",
  minified: "minifié / empaqueté",
  excluded: "règle d'exclusion",
  budget: "budget de lecture atteint",
  missing: "disparu pendant la lecture",
  outside: "hors du dépôt",
  "python absent": "Python absent",
  "erreur de syntaxe": "erreur de syntaxe",
  "imbrication excessive": "imbrication excessive",
  "analyse impossible": "analyse impossible",
  "délai dépassé": "délai dépassé",
};

/** Nombre au format français (« 113 493 »). */
export const num = (n: number) => n.toLocaleString("fr-FR");

/** Part en pourcentage, sans jamais afficher 100 % ni 0 % pour une part qui ne l'est pas. */
export function pct(n: number, total: number): string {
  if (!total) return "—";
  const v = (n / total) * 100;
  const shown = n === total ? "100" : n === 0 ? "0" : v >= 99.5 ? `${Math.min(99.9, Math.floor(v * 10) / 10).toLocaleString("fr-FR")}` : v < 1 ? "< 1" : `${Math.round(v)}`;
  return `${shown}\u00a0%`;
}

/** Durée en secondes au format français (« 15,4 s »). */
export const seconds = (ms: number) => `${(ms / 1000).toLocaleString("fr-FR", { minimumFractionDigits: 1, maximumFractionDigits: 1 })}\u00a0s`;

/** Résumé d'une indexation : volumes, échecs, ce qui a été réellement réécrit (fichiers, symboles, liens). */
export function indexSummary(o: IndexResponse, projectName: string): string {
  const files = o.repositories.reduce((n, r) => n + r.files.indexed, 0);
  const failed = o.repositories.reduce((n, r) => n + r.files.failed, 0);
  const symbols = o.repositories.reduce((n, r) => n + r.symbols, 0);
  const changed = (w: WriteCounts) => w.inserted + w.updated + w.deleted;
  const rewritten = [
    [changed(o.writes.files), "fichier(s)"],
    [changed(o.writes.symbols), "symbole(s)"],
    [changed(o.writes.references), "référence(s)"],
    [changed(o.writes.dependencies), "dépendance(s)"],
  ].filter(([n]) => n) as [number, string][];
  const parts = [
    `${projectName} : code indexé en ${seconds(o.duration_ms)}`,
    `${num(files)} fichier(s), ${num(symbols)} symbole(s)${failed ? `, ${num(failed)} fichier(s) en échec` : ""}`,
    rewritten.length ? `réécrit : ${rewritten.map(([n, l]) => `${num(n)} ${l}`).join(", ")}` : "aucun changement depuis le dernier index",
  ];
  if (o.intelligence?.skipped) parts.push(`graphe non réécrit (${o.intelligence.skipped === "incomplete_listing" ? "listage d'un dépôt incomplet" : "migration SQL illisible"}) : l'ancien reste servi`);
  else if (o.intelligence) parts.push(`graphe : ${num(o.intelligence.databases.length)} base(s), ${num(o.intelligence.endpoints)} endpoint(s)`);
  if (o.python === "absent") parts.push("Python absent : fichiers .py non analysés");
  return parts.join(" — ");
}
