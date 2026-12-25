// Control Center (CC LOT 5) — écrans et parcours : types et appels de /api/admin/projects/:slug/ui.
// Routes des frontends (chemin complet, écran, fichier), contrôles d'accès relevés, appels d'API reliés aux endpoints
// du graphe, navigation, et reconstitution d'un parcours (« paiement », « canal ») avec tous ses fichiers. Tout est
// relevé par l'indexation du code (onglet Code) ; ces appels ne font que le consulter, hors ligne.
import { adminFetch } from "@/lib/controlCenter";
import type { Tone } from "@/lib/approvals";
import { num } from "@/lib/code";
export { num };

export interface UiSurface {
  id: string;
  name: string;
  kind: string;
  pages: number;
  redirects: number;
  unresolved: number;
  auth_required: number;
  anonymous_only: number;
  with_permission: number;
  api_calls: number;
  api_unmatched: number;
  navigation_calls: number;
  links: number;
  navigations: number;
}

export interface UiUnmatchedCall {
  method: string | null;
  path: string;
  callee: string;
  file: string;
  line: number;
  surface: string | null;
}

export interface UiOverview {
  project: { slug: string; name: string };
  surfaces: UiSurface[];
  endpoints: { total: number; called_from_ui: number; not_called_from_ui: number };
  /** Appels d'API dont aucun endpoint relevé ne correspond (au plus `listed_max`). */
  unmatched_calls: UiUnmatchedCall[];
  listed_max: number;
}

export interface UiGuard {
  name: string;
  kind: "component" | "function" | "condition" | string;
  source: "route" | "parent" | string;
  values: string[];
  auth: "required" | "anonymous_only" | string;
}

export interface UiRoute {
  id: string;
  surface: string;
  surface_kind: string;
  path: string;
  role: "page" | "redirect" | string;
  screen: string | null;
  screen_file: string | null;
  screen_line: number | null;
  declared_in: { file: string; line: number | null } | null;
  /** true : connexion exigée ; false : réservé aux visiteurs non connectés ; null : aucun contrôle relevé. */
  auth_required: boolean | null;
  permissions: string[];
  guards: UiGuard[];
  layouts: string[];
  lazy: boolean;
  redirect_to: string | null;
}

export interface UiRouteListed extends UiRoute {
  endpoints: number;
  navigations: number;
}

export interface UiRoutesResponse {
  project: { slug: string };
  total: number;
  listed_max: number;
  routes: UiRouteListed[];
}

export interface UiEndpoint {
  method: string;
  path: string;
  service: string;
  auth_required: boolean | null;
  handler: { file: string; line: number } | null;
  call: { file: string; line: number } | null;
  /** Chaîne depuis l'écran jusqu'à l'appel (composants, crochets, fonctions). */
  via: { name: string; file: string | null }[];
  match: string[];
  tables: { name: string; usage: string; source: string; defined_in: { file: string; line: number } | null }[];
  sql_functions: { name: string; source: string; defined_in: { file: string; line: number } | null }[];
  backend_files: string[];
}

export interface UiRouteBrief {
  surface: string;
  path: string;
  screen: string | null;
}

export type UiScreenResponse =
  | { found: true; route: UiRoute; endpoints: UiEndpoint[]; navigates_to: UiRouteBrief[]; reached_from: UiRouteBrief[] }
  | { found: false; candidates: UiRoute[] };

export interface UiFlowStep extends UiRoute {
  position: number;
  matched_on: { path: string[]; screen: string[]; file: string[] };
  entered_from: number[];
  leads_to: number[];
  endpoints: UiEndpoint[];
}

export interface UiFlowAround {
  surface: string;
  path: string;
  screen: string | null;
  screen_file: string | null;
  relation: "links_to" | "linked_from";
  step: number;
}

export type UiFlowFiles = Record<"screens" | "ui_code" | "api_handlers" | "backend" | "migrations", string[]>;

export interface UiFlowFound {
  found: true;
  project: { slug: string };
  query: { text: string; terms: string[]; forms: string[] };
  totals: { steps: number; matched: number; endpoints: number; tables: number; files: number };
  listed_max: { steps: number; files_per_group: number };
  steps: UiFlowStep[];
  around: UiFlowAround[];
  files: UiFlowFiles;
}

export type UiFlowResponse = UiFlowFound | { found: false; query: { text: string; terms: string[] }; steps: never[]; around: never[] };

const base = (slug: string) => `/api/admin/projects/${encodeURIComponent(slug)}/ui`;

export const fetchUiOverview = (slug: string, signal?: AbortSignal) => adminFetch<UiOverview>(base(slug), { signal });

export function routesParams(q: string | null, surface: string | null): string {
  const p = new URLSearchParams();
  if (q) p.set("q", q);
  if (surface) p.set("surface", surface);
  const s = p.toString();
  return s ? `?${s}` : "";
}

export const fetchUiRoutes = (slug: string, q: string | null, surface: string | null, signal?: AbortSignal) => adminFetch<UiRoutesResponse>(`${base(slug)}/routes${routesParams(q, surface)}`, { signal });

export const fetchUiScreen = (slug: string, surface: string, path: string, signal?: AbortSignal) =>
  adminFetch<UiScreenResponse>(`${base(slug)}/screen?${new URLSearchParams({ surface, path }).toString()}`, { signal });

export const fetchUiFlow = (slug: string, q: string, signal?: AbortSignal) => adminFetch<UiFlowResponse>(`${base(slug)}/flow?${new URLSearchParams({ q: q.trim() }).toString()}`, { signal });

/** Mots d'un parcours : 1 à 120 caractères imprimables (même règle que le serveur). */
export function flowProblem(v: string): string | null {
  const t = v.trim();
  if (!t) return "Saisissez un ou plusieurs mots (ex. « paiement »)";
  if (t.length > 120) return "120 caractères au plus";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(t)) return "Caractères de contrôle interdits";
  return null;
}

/** Contrôle d'accès relevé sur une route (jamais deviné : « aucun contrôle relevé » si rien n'est écrit). */
export function accessLabel(r: Pick<UiRoute, "auth_required">): { text: string; tone: Tone } {
  if (r.auth_required === true) return { text: "connexion exigée", tone: "success" };
  if (r.auth_required === false) return { text: "visiteurs non connectés", tone: "primary" };
  return { text: "aucun contrôle relevé", tone: "muted" };
}

/** Authentification déclarée par l'endpoint (côté serveur). */
export function endpointAuthLabel(auth: boolean | null): { text: string; tone: Tone } {
  if (auth === true) return { text: "authentifié", tone: "success" };
  if (auth === false) return { text: "ouvert", tone: "warning" };
  return { text: "auth. non reconnue", tone: "muted" };
}

/** Correspondance appel → endpoint : exacte, ou par une règle à signaler (jamais devinée en silence). */
export const MATCH_LABELS: Record<string, { text: string; tone: Tone }> = {
  exact: { text: "chemin exact", tone: "success" },
  param: { text: "chemin à paramètre", tone: "success" },
  prefixed: { text: "préfixe de l'utilitaire", tone: "primary" },
  proxy: { text: "via mandataire (/api)", tone: "warning" },
  suffix: { text: "fin du chemin", tone: "warning" },
  method_assumed: { text: "méthode supposée", tone: "warning" },
  ambiguous: { text: "ambigu", tone: "warning" },
  unmatched: { text: "aucun endpoint", tone: "destructive" },
};

/** Règles de correspondance à vérifier (tout sauf exact / paramètre / préfixe). */
export const uncertainMatch = (match: string[]) => match.some((m) => !["exact", "param", "prefixed"].includes(m));

export const USAGE_LABELS: Record<string, string> = { reads: "lecture", writes: "écriture", calls: "appel", publishes: "publication", consumes: "consommation" };

export const FILE_GROUPS: { key: keyof UiFlowFiles; label: string }[] = [
  { key: "screens", label: "Écrans" },
  { key: "ui_code", label: "Code de l'interface (composants, crochets, appels)" },
  { key: "api_handlers", label: "Gestionnaires d'API" },
  { key: "backend", label: "Code du backend traversé" },
  { key: "migrations", label: "Migrations des tables et fonctions SQL" },
];

/** Résumé d'un parcours (annoncé aux lecteurs d'écran, repris en tête). */
export function flowSummary(f: UiFlowFound): string {
  const t = f.totals;
  const cut = t.matched > t.steps ? ` (${num(t.steps)} affichées sur ${num(t.matched)})` : "";
  return `${num(t.matched)} étape(s)${cut}, ${num(t.endpoints)} endpoint(s), ${num(t.tables)} table(s), ${num(t.files)} fichier(s)`;
}

/** « web › /notes/:ref » : le nom court d'une interface (dernier segment d'un nom de paquet). */
export const surfaceShort = (name: string) => name.split("/").pop() ?? name;
