// Control Center (CC LOT 4) — Code Knowledge Graph : types et appels de /api/admin/projects/:slug/graph.
// Bases relevées en REJOUANT les migrations (jamais exécutées, aucune connexion), endpoints à chemin complet,
// analyse d'impact « si je change X, qu'est-ce qui casse ? ». Le graphe est construit par l'indexation du code
// (onglet Code) ; ces appels ne font que le consulter, hors ligne. Aucune réponse ne contient de contenu de fichier.
import { adminFetch } from "@/lib/controlCenter";
import type { Tone } from "@/lib/approvals";
import { num } from "@/lib/code";
export { num };

export interface GraphDatabase {
  id: string;
  name: string;
  kind: string;
  migrations_path: string | null;
  repository: string | null;
  last_snapshot_at: string | null;
  counts: { migrations?: number; statements?: number; tables?: number; views?: number; functions?: number; exposed_functions?: number; policies?: number; triggers?: number; indexes?: number; unmodelled?: Record<string, number> } | null;
  risky_functions: number;
  review_functions: number;
  risky_policies: number;
  review_policies: number;
  tables_without_rls: number;
}

export interface GraphService {
  name: string;
  endpoints: number;
  auth_required: number;
  open: number;
  auth_unknown: number;
  rate_limited: number;
}

export interface GraphOverview {
  project: { slug: string; name: string };
  databases: GraphDatabase[];
  services: GraphService[];
  table_usages: { kind: string; n: number }[];
  /** Fonctions « à risque » puis « à revoir » (au plus `listed_max`) ; les nombres par base sont complets. */
  risky_functions: { source: string; schema: string; name: string; args: string; risk: string; exposed_via_api: boolean | null }[];
  policies_to_review: { source: string; table: string; name: string; command: string; roles: string[] | null; risk: string }[];
  listed_max: number;
}

export interface GraphEndpoint {
  service: string;
  method: string;
  path: string;
  auth_required: boolean | null;
  rate_limited: boolean | null;
  handler: string | null;
  file: string | null;
  line: number | null;
  tables: number;
  db_functions: number;
}

export interface EndpointsResponse {
  project: string;
  endpoints: GraphEndpoint[];
  limited: boolean;
}

export type ImpactKind = "function" | "table";

export interface ImpactQuery {
  kind: ImpactKind;
  name: string;
  source?: string;
  file?: string;
  line?: number;
  symbol?: string;
}

export interface ImpactCandidate {
  kind: "code" | "sql_function" | "table";
  label: string;
  /** Nom à reposer tel quel (candidat sans symbole : table, surcharges d'une fonction SQL). */
  name: string;
  symbol: string | null;
  file: string | null;
  line: number | null;
  source: string | null;
}

export interface ImpactItem {
  id: string;
  label: string;
  kind: string;
  file: string;
  line: number;
  depth: number;
  certain: boolean;
  via: string[];
}

export interface ImpactEndpoint {
  method: string;
  path: string;
  service: string;
  auth: boolean | null;
  certain: boolean;
  depth: number;
  handler: string;
  file: string;
  via: string[];
}

export interface ImpactFound {
  found: true;
  target: { kind: "code" | "sql_function" | "table"; label: string; qualified: string | null; source: string | null; file: string | null; line: number | null; definitions: number };
  endpoints: ImpactEndpoint[];
  direct: ImpactItem[];
  code: ImpactItem[];
  sql_functions: ImpactItem[];
  views: ImpactItem[];
  policies: { name: string; table: string; command: string | null; risk: string | null; file: string | null; line: number | null; certain: boolean; on_target: boolean }[];
  triggers: { name: string; table: string; function: string | null; file: string | null; line: number | null; certain: boolean; on_target: boolean }[];
  referencing_tables: { name: string; source: string; via: string | null }[];
  /** Tables dont une valeur par défaut, une contrainte ou une colonne générée appelle la cible. */
  tables_using: ImpactItem[];
  indexes: number;
  tests: ImpactItem[];
  /** Nombres complets par catégorie (les listes sont coupées). */
  totals: Record<TotalKey, number>;
  history: number;
  migrations: number;
  stats: { visited: number; max_depth: number; truncated: boolean; by_name_links: number; ms: number; graph_ms: number };
}

export type TotalKey = "endpoints" | "direct" | "code" | "sql_functions" | "views" | "policies" | "triggers" | "referencing_tables" | "tables_using" | "tests";

/** Cible introuvable : candidats ; « other_source » : rien dans la base demandée, candidats pris dans les autres. */
export type ImpactResponse = ImpactFound | { found: false; candidates: ImpactCandidate[]; note?: "other_source" | null };

const base = (slug: string) => `/api/admin/projects/${encodeURIComponent(slug)}/graph`;

export const fetchGraphOverview = (slug: string, signal?: AbortSignal) => adminFetch<GraphOverview>(base(slug), { signal });

export const fetchEndpoints = (slug: string, q: string | null, signal?: AbortSignal) => adminFetch<EndpointsResponse>(`${base(slug)}/endpoints${q ? `?${new URLSearchParams({ q }).toString()}` : ""}`, { signal });

/** Paramètres de l'analyse : vides omis, identifiant de symbole (candidat choisi) prioritaire. */
export function impactParams(q: ImpactQuery): URLSearchParams {
  const p = new URLSearchParams();
  if (q.symbol) {
    p.set("symbol", q.symbol);
    return p;
  }
  p.set("kind", q.kind);
  p.set("name", q.name.trim());
  if (q.source?.trim()) p.set("source", q.source.trim());
  if (q.file?.trim()) p.set("file", q.file.trim());
  if (q.line) p.set("line", String(q.line));
  return p;
}

export const fetchImpact = (slug: string, q: ImpactQuery, signal?: AbortSignal) => adminFetch<ImpactResponse>(`${base(slug)}/impact?${impactParams(q).toString()}`, { signal });

/** Champ texte : 1 à 200 caractères imprimables (même règle que le serveur) ; facultatif si `optional`. */
export function textProblem(v: string, optional = false): string | null {
  const t = v.trim();
  if (!t) return optional ? null : "Saisissez un nom";
  if (t.length > 200) return "200 caractères au plus";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(t)) return "Caractères de contrôle interdits";
  return null;
}

/** Ligne : vide, ou entier positif (au plus 7 chiffres). */
export function lineProblem(v: string): string | null {
  const t = v.trim();
  if (!t) return null;
  return /^\d{1,7}$/.test(t) && Number(t) >= 1 ? null : "Entier positif attendu";
}

/** Authentification déclarée : exigée, ouverte, ou non reconnue (jamais devinée). */
export function authLabel(auth: boolean | null): { text: string; tone: Tone } {
  if (auth === true) return { text: "authentifié", tone: "success" };
  if (auth === false) return { text: "ouvert", tone: "warning" };
  return { text: "auth. non reconnue", tone: "muted" };
}

export const RISK_LABELS: Record<string, { text: string; tone: Tone }> = {
  risky: { text: "à risque", tone: "destructive" },
  review: { text: "à revoir", tone: "warning" },
  ok: { text: "sans risque déclaré", tone: "success" },
  unknown: { text: "non évalué", tone: "muted" },
};

export const USAGE_LABELS: Record<string, string> = { read: "lecture", write: "écriture", unknown: "référence" };

export const TARGET_KIND_LABELS: Record<string, string> = { code: "code", sql_function: "fonction SQL", table: "table" };

/** Nombre complet d'une catégorie (la liste reçue peut être coupée). */
export function totalOf(r: ImpactFound, k: TotalKey): number {
  return Math.max(r.totals?.[k] ?? 0, (r[k] as unknown[] | undefined)?.length ?? 0);
}

/** « 12 », ou « 500 sur 812 » quand la liste reçue est coupée. */
export function listedOf(listed: number, total: number): string {
  return listed < total ? `${num(listed)} sur ${num(total)}` : num(total);
}

/** Résumé d'une analyse (annoncé aux lecteurs d'écran, repris en tête des résultats). */
export function impactSummary(r: ImpactFound): string {
  const t = (k: TotalKey) => totalOf(r, k);
  const endpoints = t("endpoints");
  const byName = r.endpoints.filter((e) => !e.certain).length;
  const split = byName ? (r.endpoints.length < endpoints ? ` (dont au moins ${num(byName)} par nom, à vérifier)` : ` (${num(endpoints - byName)} certain(s), ${num(byName)} par nom, à vérifier)`) : "";
  const parts = [`${num(endpoints)} endpoint(s) touché(s)${split}`, `${num(t("direct"))} dépendant(s) direct(s)`];
  const more: [TotalKey, string][] = [
    ["code", "élément(s) de code"],
    ["sql_functions", "fonction(s) SQL"],
    ["views", "vue(s)"],
    ["policies", "politique(s)"],
    ["triggers", "déclencheur(s)"],
    ["referencing_tables", "table(s) liée(s) par clé étrangère"],
    ["tables_using", "table(s) qui l'appellent (défaut, contrainte)"],
    ["tests", "test(s)"],
  ];
  for (const [k, label] of more) if (t(k)) parts.push(`${num(t(k))} ${label}`);
  return parts.join(", ");
}
