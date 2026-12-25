// CC LOT 5 — UI / User Flow Intelligence : modèle des interfaces d'un projet, calculé à l'indexation depuis l'index
// du code (aucune exécution du frontend, aucun navigateur).
//
//  1. Surfaces : composants « frontend » du registre (LOT 2) — ou dépôt — qui déclarent des routes.
//  2. Routes : arbres React Router relevés par l'extraction (uiExtract.ts), chemins COMPLETS (préfixes des routes
//     parentes ; « <Routes> » d'un écran monté sous « x/* » : préfixe de cet écran). Page = route index ou à chemin
//     avec un écran ; mise en page = route sans chemin ; redirection = « <Navigate> » seul.
//  3. Écran : composant résolu comme un appel (imports, ré-exports, chargement à la demande « lazy »).
//  4. Contrôles d'accès : enveloppes de la route et des routes parentes (composant au nom de garde — « RequireLogin »,
//     « Permit », « ProtectedRoute » —, composant ou fonction qui reçoit une permission littérale, fonction enveloppe
//     qui rend une garde : « member('gate', <Page/>) »), conditions de l'élément (« hasPermission(me, 'x') »).
//  5. Appels : chaque chemin appelé depuis une surface est classé API (endpoint connu du LOT 4, méthode comprise) ou
//     navigation (route connue de la même surface) ; un appel « d'API » sans endpoint est une zone inconnue.
//  6. Écran → endpoints : parcours AVANT depuis le composant de l'écran (rendus JSX, appels, hooks, valeurs passées),
//     arrêté aux écrans des autres routes ; même chose pour les liens vers d'autres écrans (parcours).
// Rien n'est deviné : ce qui n'est pas résolu reste « inconnu », et chaque lien garde sa preuve (fichier, ligne,
// chaîne d'appels).
import type { IndexedFile, SymbolResolver } from "../codeIndex/resolve.js";
import { MODULE_LOCAL, TEST_FILE, type ExtractedSymbol } from "../codeIndex/types.js";
import type { UiRouteDecl, UiWrapper } from "../codeIndex/uiExtract.js";
import type { EndpointModel } from "./apiModel.js";

export interface UiComponentRef {
  id: string;
  name: string;
  kind: string;
  repositoryId: string | null;
  path: string | null;
}

export type SurfaceKind = "web" | "admin" | "mobile";

export interface UiSurfaceModel {
  key: string;
  name: string;
  kind: SurfaceKind;
  componentId: string | null;
  repositoryId: string;
  /** Dossier de la surface dans le dépôt ("" : tout le dépôt). */
  root: string;
}

export type AuthState = "required" | "anonymous_only";

export interface GuardModel {
  /** Nom tel qu'écrit (« Permit », « member → RequireMember », « hasPermission »). */
  name: string;
  kind: "component" | "function" | "condition";
  /** Où la garde est posée : sur la route elle-même ou sur une route parente (mise en page). */
  source: "route" | "parent";
  values: string[];
  auth: AuthState;
}

export interface UiRouteModel {
  surface: string;
  /** Chemin complet (« /notes/:ref »). */
  path: string;
  role: "page" | "redirect";
  /** Composant de l'écran tel qu'écrit, et résolu. */
  screenName: string | null;
  screenId: string | null;
  screenFileId: string | null;
  screenPath: string | null;
  screenLine: number | null;
  /** Fichier et ligne où la route est déclarée. */
  declFileId: string;
  declPath: string;
  declLine: number;
  index: boolean;
  lazy: boolean;
  redirect: string | null;
  layouts: string[];
  guards: GuardModel[];
  authRequired: boolean | null;
  permissions: string[];
}

export interface UiLayoutModel {
  surface: string;
  name: string;
  symbolId: string | null;
  fileId: string | null;
}

export type CallMatch = "exact" | "param" | "suffix" | "proxy" | "prefixed" | "ambiguous" | "method_assumed" | "unmatched";

export interface UiCallModel {
  surface: string;
  kind: "api" | "navigation";
  symbolId: string;
  fileId: string;
  path: string;
  line: number;
  callee: string;
  method: string | null;
  pattern: string;
  /** Endpoints visés (API ; plusieurs si ambigu) — indices dans `endpoints`. */
  endpoints: number[];
  /** Routes visées (navigation) — clés « surface\0chemin ». */
  routes: string[];
  match: CallMatch[];
  /** Fonction maison qui fait la requête (préfixe, méthode) : ajoutée au bout de la chaîne d'un lien. */
  helper: string | null;
}

export interface UiLinkModel {
  route: string;
  endpoint: number;
  call: number;
  /** Chaîne de symboles de l'écran à l'appel (écran compris, appel compris), bornée. */
  via: string[];
}

export interface UiNavModel {
  route: string;
  target: string;
  call: number;
  via: string[];
}

export interface UiModel {
  surfaces: UiSurfaceModel[];
  routes: UiRouteModel[];
  layouts: UiLayoutModel[];
  calls: UiCallModel[];
  links: UiLinkModel[];
  navigations: UiNavModel[];
  stats: {
    surfaces: number;
    trees: number;
    route_declarations: number;
    pages: number;
    redirects: number;
    layouts: number;
    dynamic_paths: number;
    duplicates: number;
    screens_resolved: number;
    screens_unresolved: number;
    guarded: number;
    api_calls: number;
    api_calls_matched: number;
    api_calls_ambiguous: number;
    api_calls_unmatched: number;
    navigation_calls: number;
    navigation_matched: number;
    links: number;
    navigations: number;
    truncated_files: number;
    closure_capped: number;
  };
}

export const routeKey = (surface: string, path: string) => `${surface}\u0000${path}`;

const MAX_CLOSURE = 5_000;
const MAX_CLOSURE_DEPTH = 30;
const MAX_VIA = 10;
const MAX_TREE_ROUNDS = 5;
const MAX_TREE_PREFIXES = 5;
const MAX_GUARDS = 10;
const MAX_PERMISSIONS = 10;
const MAX_ENDPOINTS_PER_CALL = 3;
const MAX_TARGETS_PER_NAV = 3;
const MAX_PREFIXES_PER_HELPER = 3;
/** Arêtes suivies depuis un écran : rendus JSX, appels, hooks, valeurs passées (callbacks, queryFn). */
const FORWARD = new Set(["call", "instantiate", "reference"]);

/** Mots d'une garde d'accès (identité, rôle, permission, visiteur). */
const GUARD_SEMANTIC = /(auth|account|login|logged|session|signed|user|admin|staff|role|permission|allowed|allow|access|private|protected|owner|member|anonymous|guest|public|mfa|verified|subscri|premium)/i;
/** Forme d'une garde : « Require… », « Protected… », « Allow… », « …Guard », « …Route », « …Only »… */
const GUARD_SHAPE = /^(Require|Requires|Protected|Private|Allowed|Allow|Can|Has|Only|With|If|Ensure|Must|Auth|Authorized|Authenticated|Restricted|Guard|Gate|Logged|Signed)|(Guard|Gate|Route|Only|Required|Protected|Allowed|Restricted|Access)$/;
const ANONYMOUS_GUARD = /(anonymous|logged ?out|guest|public|no-?auth|unauth|signed ?out)/i;
/** Mise en page, fournisseur, rappel, page, contexte : jamais une garde, même au nom évocateur (« AuthLayout »). */
const NOT_GUARD = /(Layout|Provider|Callback|Page|Context)$/;
/** Appel de navigation (« navigate('/x') », « router.push('/x') »). */
const NAV_CALLEE = /^(navigate|nav|go|goTo|goto|push|replace|redirect|navigateTo|navigateBack|open|openScreen|openPage|assign|useNavigate)$/i;
const NAV_ROOT = /^(router|history|navigation|navigator|location|window)$/i;
/** Appel d'un client HTTP (« call », « fetch », « api.post », « request »…). */
const API_CALLEE = /^(call|callNow|callApi|request|requestJson|fetch|fetcher|fetchJson|apiFetch|apiRequest|api|http|axios|get|post|put|patch|delete|del|getJson|postJson|putJson|patchJson|send|ky|ofetch|\$fetch|useFetch|useSWR|query|mutate|client)$/i;
const PROXY_PREFIXES = new Set(["api", "rest", "backend", "server"]);

export function isGuardName(name: string): boolean {
  const last = name.split(".").pop() ?? name;
  return GUARD_SHAPE.test(last) && GUARD_SEMANTIC.test(last) && !NOT_GUARD.test(last);
}

function surfaceKind(name: string, root: string): SurfaceKind {
  const t = `${name} ${root}`;
  if (/(admin|console|back-?office|staff)/i.test(t)) return "admin";
  if (/(mobile|android|ios|expo|react-native)/i.test(t)) return "mobile";
  return "web";
}

/** Chemin de route joint au parent : « /a » + « b » → « /a/b » ; absolu laissé ; « // » et « / » final retirés. */
export function joinUiPath(parent: string, p: string | null): string {
  // Parent « /a/* » (arbre descendant imbriqué dans son élément) : l'enfant « x » est « /a/x », l'index est « /a ».
  const base = parent.replace(/\/\*$/, "") || "/";
  const raw = p === null ? base : p.startsWith("/") ? p : `${base.replace(/\/+$/, "")}/${p}`;
  const clean = `/${raw.split("/").filter((s) => s !== "").join("/")}`;
  return clean.slice(0, 500);
}

type Seg = { lit: string } | { param: true } | { splat: true };

function routeSegs(path: string): Seg[] {
  return path
    .split("/")
    .filter((s) => s !== "")
    .map((s): Seg => (s === "*" ? { splat: true } : s.startsWith(":") || /^\{.+\}$/.test(s) ? { param: true } : { lit: s }));
}

/** Segments d'un motif d'appel : « :* » = dynamique (null). */
function callSegs(pattern: string): (string | null)[] {
  return pattern
    .split("/")
    .filter((s) => s !== "")
    .map((s) => (s === ":*" ? null : s));
}

/**
 * Score d'un chemin déclaré (route, endpoint) face à un appel : -1 si incompatible. Littéral = littéral : 2 ; paramètre
 * déclaré face à n'importe quoi : 1 ; littéral déclaré face à un segment dynamique : 0 (possible, moins sûr).
 */
export function matchScore(decl: Seg[], call: (string | null)[]): number {
  let score = 0;
  for (let i = 0; i < decl.length; i++) {
    const d = decl[i];
    // « * » : tout le reste ; moins fort qu'une route exacte (« / » l'emporte sur « /* » pour l'accueil).
    if ("splat" in d) return i <= call.length ? score - 0.5 : -1;
    if (i >= call.length) return -1;
    const c = call[i];
    if ("param" in d) score += 1;
    else if (c === null) score += 0;
    else if (c === d.lit) score += 2;
    else if (c.toLowerCase() === d.lit.toLowerCase()) score += 1;
    else return -1;
  }
  return decl.length === call.length ? score : -1;
}

/**
 * Segments littéraux identiques (casse ignorée) entre une déclaration et un appel, aux mêmes positions. Un appel n'est
 * relié qu'avec au moins un : « /membre/ajout » ne vise pas « /:kind/:id », « / » ne vise aucun endpoint.
 */
export function literalHits(decl: Seg[], call: (string | null)[], offset = 0): number {
  let n = 0;
  for (let i = 0; i < call.length; i++) {
    const d = decl[i + offset];
    if (!d || "splat" in d) break;
    const c = call[i];
    if ("lit" in d && c !== null && c.toLowerCase() === d.lit.toLowerCase()) n += 1;
  }
  return n;
}

interface SymInfo {
  file: IndexedFile;
  sym: ExtractedSymbol;
}

export interface UiModelInput {
  files: IndexedFile[];
  resolver: SymbolResolver;
  components: UiComponentRef[];
  endpoints: EndpointModel[];
  /** Références résolues (symbole appelant → symbole visé). */
  refs: { from_symbol_id: string; to_symbol_id: string | null; kind: string; line: number }[];
  /** Symboles réellement écrits (les autres sont ignorés). */
  written: Set<string>;
}

export function buildUiModel(input: UiModelInput): UiModel {
  const { files, resolver, components, endpoints } = input;
  const stats: UiModel["stats"] = { surfaces: 0, trees: 0, route_declarations: 0, pages: 0, redirects: 0, layouts: 0, dynamic_paths: 0, duplicates: 0, screens_resolved: 0, screens_unresolved: 0, guarded: 0, api_calls: 0, api_calls_matched: 0, api_calls_ambiguous: 0, api_calls_unmatched: 0, navigation_calls: 0, navigation_matched: 0, links: 0, navigations: 0, truncated_files: 0, closure_capped: 0 };
  const symInfo = new Map<string, SymInfo>();
  for (const f of files) {
    for (const s of f.extraction?.symbols ?? []) {
      const id = f.symbolIds.get(s.local);
      if (id && input.written.has(id)) symInfo.set(id, { file: f, sym: s });
    }
  }
  const out = new Map<string, { to: string; kind: string; line: number }[]>();
  /** Symbole → symboles qui le citent (arbre de routes tenu par une constante : qui le rend ?). */
  const referrers = new Map<string, string[]>();
  for (const r of input.refs) {
    if (!r.to_symbol_id || !FORWARD.has(r.kind)) continue;
    const l = out.get(r.from_symbol_id) ?? [];
    l.push({ to: r.to_symbol_id, kind: r.kind, line: r.line });
    out.set(r.from_symbol_id, l);
    const back = referrers.get(r.to_symbol_id) ?? [];
    if (back.length < MAX_TREE_PREFIXES * 4 && !back.includes(r.from_symbol_id)) back.push(r.from_symbol_id);
    referrers.set(r.to_symbol_id, back);
  }
  // Composant chargé à la demande : constante → composant exporté par le module importé.
  const lazyTarget = new Map<string, string>();
  for (const f of files) {
    for (const r of f.extraction?.refs ?? []) {
      if (r.module === undefined) continue;
      const from = f.symbolIds.get(r.from);
      const to = resolver.resolve(f, r);
      if (from && to && input.written.has(to)) lazyTarget.set(from, to);
    }
  }

  const lazyTargets = new Set(lazyTarget.values());

  // 1. Surfaces : composant le plus précis qui contient un fichier à routes ; composants « frontend » d'office.
  const surfaces = new Map<string, UiSurfaceModel>();
  const compRoot = (c: UiComponentRef) => (c.path ?? "").replace(/^\.?\/?/, "").replace(/\/+$/, "");
  const componentOf = (f: IndexedFile): UiComponentRef | null => {
    let best: UiComponentRef | null = null;
    for (const c of components) {
      if (c.repositoryId !== f.repositoryId) continue;
      const p = compRoot(c);
      if (p && !f.path.startsWith(`${p}/`)) continue;
      if (c.kind === "backend" || c.kind === "library") continue;
      if (!best || p.length > compRoot(best).length) best = c;
    }
    return best;
  };
  const surfaceFor = (f: IndexedFile, create: boolean): UiSurfaceModel | null => {
    const c = componentOf(f);
    const key = c ? `c:${c.id}` : `r:${f.repositoryId}`;
    const hit = surfaces.get(key);
    if (hit || !create) return hit ?? null;
    const name = (c ? c.name : f.repositoryName).slice(0, 200);
    const root = c ? compRoot(c) : "";
    const s: UiSurfaceModel = { key, name, kind: surfaceKind(name, root), componentId: c?.id ?? null, repositoryId: f.repositoryId, root };
    surfaces.set(key, s);
    return s;
  };
  // Un arbre sans route (« <Switch> » d'une bibliothèque de composants) ne fait pas une surface.
  for (const f of files) {
    if (f.extraction?.ui?.routes.length && !TEST_FILE.test(f.path)) surfaceFor(f, true);
  }
  // Une surface par nom (deux composants homonymes : le second prend un suffixe stable).
  const byName = new Set<string>();
  // Ordre stable d'une indexation à l'autre (nom, puis dossier du composant) : le premier garde le nom nu.
  for (const s of [...surfaces.values()].sort((a, b) => a.name.localeCompare(b.name) || a.root.localeCompare(b.root) || a.key.localeCompare(b.key))) {
    let name = s.name;
    for (let i = 2; byName.has(name) && i < 100; i++) name = `${s.name.slice(0, 190)} (${i})`;
    byName.add(name);
    s.name = name;
  }
  // Fichier → surface (les fichiers hors surface — bibliothèques partagées — sont traversés, jamais rattachés).
  const fileSurface = new Map<string, UiSurfaceModel | null>();
  const surfaceOfFile = (f: IndexedFile) => {
    if (!fileSurface.has(f.id)) fileSurface.set(f.id, surfaceFor(f, false));
    return fileSurface.get(f.id)!;
  };

  // 2. Routes : arbres, préfixes des arbres montés sous un écran (« x/* »), chemins complets.
  interface Decl {
    file: IndexedFile;
    surface: UiSurfaceModel;
    route: UiRouteDecl;
    i: number;
    treeFrom: string | null;
    screenId: string | null;
    children: number;
  }
  const decls: Decl[] = [];
  const treeStarts = new Map<string, number>();
  for (const f of files) {
    const ui = f.extraction?.ui;
    if (!ui?.routes.length || TEST_FILE.test(f.path)) continue;
    if (ui.truncated) stats.truncated_files += 1;
    const surface = surfaceOfFile(f);
    if (!surface) continue;
    stats.trees += new Set(ui.routes.map((r) => r.tree)).size;
    treeStarts.set(f.id, decls.length);
    ui.routes.forEach((route, i) => {
      const tree = ui.trees[route.tree];
      const treeFrom = tree ? f.symbolIds.get(tree.from) ?? null : null;
      decls.push({ file: f, surface, route, i, treeFrom, screenId: null, children: 0 });
    });
  }
  stats.route_declarations = decls.length;
  const declAt = (f: IndexedFile, i: number | null) => (i === null ? null : decls[(treeStarts.get(f.id) ?? 0) + i] ?? null);
  for (const d of decls) {
    const p = declAt(d.file, d.route.parent);
    if (p) p.children += 1;
  }
  // Écran résolu de chaque déclaration.
  const resolveScreen = (d: Decl): string | null => {
    const r = d.route;
    let id: string | null = null;
    const from = d.file.extraction!.ui!.trees[r.tree]?.from ?? MODULE_LOCAL;
    if (r.lazySpec) {
      id = resolver.resolve(d.file, { from, toName: "Component", kind: "reference", line: r.line, module: r.lazySpec, imported: "Component" }) ?? resolver.resolve(d.file, { from, toName: "default", kind: "reference", line: r.line, module: r.lazySpec, imported: "default" });
    } else if (r.screen) {
      id = resolver.resolve(d.file, { from, toName: r.screen, kind: "instantiate", line: r.line });
    }
    if (id && lazyTarget.has(id)) id = lazyTarget.get(id)!;
    return id && input.written.has(id) ? id : null;
  };
  for (const d of decls) d.screenId = resolveScreen(d);

  // Préfixe de chaque arbre : "" (racine), ou chemins des routes dont l'écran rend cet arbre (routes descendantes).
  const prefixes = new Map<string, string[]>(); // clé : fichier\0arbre
  const fullPaths = new Map<Decl, string[]>();
  const treeKey = (d: Decl) => `${d.file.id}\u0000${d.route.tree}`;
  const compute = () => {
    fullPaths.clear();
    for (const d of decls) {
      const parent = declAt(d.file, d.route.parent);
      const bases = parent ? fullPaths.get(parent) ?? [] : prefixes.get(treeKey(d)) ?? ["/"];
      const paths = d.route.pathDynamic ? [] : bases.map((b) => joinUiPath(b, d.route.index ? null : d.route.path));
      fullPaths.set(d, [...new Set(paths)].slice(0, MAX_TREE_PREFIXES));
    }
  };
  compute();
  for (let round = 0; round < MAX_TREE_ROUNDS; round++) {
    let changed = false;
    const screenPaths = new Map<string, string[]>();
    for (const d of decls) {
      if (!d.screenId) continue;
      const l = screenPaths.get(d.screenId) ?? [];
      for (const p of fullPaths.get(d) ?? []) if (!l.includes(p) && l.length < MAX_TREE_PREFIXES) l.push(p.replace(/\/\*$/, "") || "/");
      screenPaths.set(d.screenId, l);
    }
    for (const d of decls) {
      if (d.route.parent !== null || !d.treeFrom) continue;
      const k = treeKey(d);
      let wanted = screenPaths.get(d.treeFrom);
      const holder = symInfo.get(d.treeFrom)?.sym.kind;
      if (!wanted?.length && (holder === "constant" || holder === "variable")) {
        // Arbre tenu par une constante (« const routes: RouteObject[] ») : préfixes des écrans qui la rendent
        // (« useRoutes(routes) » dans un composant monté sous « /x/* »).
        const via: string[] = [];
        for (const r of referrers.get(d.treeFrom) ?? []) for (const p of screenPaths.get(r) ?? []) if (!via.includes(p) && via.length < MAX_TREE_PREFIXES) via.push(p);
        wanted = via;
      }
      if (!wanted?.length) continue;
      const cur = prefixes.get(k);
      if (cur && cur.join("\u0000") === wanted.join("\u0000")) continue;
      prefixes.set(k, wanted);
      changed = true;
    }
    if (!changed) break;
    compute();
  }

  // 3. Gardes : enveloppes (composants, fonctions) de la route et de ses parents, conditions.
  const guardOfFunction = new Map<string, string | null>();
  const fnGuard = (d: Decl, w: UiWrapper): string | null => {
    const from = d.file.extraction!.ui!.trees[d.route.tree]?.from ?? MODULE_LOCAL;
    const id = resolver.resolve(d.file, { from, toName: w.name, kind: "call", line: d.route.line });
    if (!id) return null;
    if (guardOfFunction.has(id)) return guardOfFunction.get(id)!;
    let found: string | null = null;
    // La fonction enveloppe rend-elle une garde (« <RequireMember tier={tier}>{page}</RequireMember> ») ?
    for (const e of out.get(id) ?? []) {
      if (e.kind !== "instantiate" && e.kind !== "call") continue;
      const t = symInfo.get(e.to);
      if (t && isGuardName(t.sym.name)) {
        found = t.sym.name;
        break;
      }
    }
    guardOfFunction.set(id, found);
    return found;
  };
  const guardsOf = (d: Decl, source: GuardModel["source"], includeScreen: boolean): GuardModel[] => {
    const g: GuardModel[] = [];
    for (const w of d.route.wrappers) {
      // « role » n'est une permission que sur une garde (« <RequireRole role="admin"> ») ; ailleurs c'est l'ARIA
      // (« <Box role="main"> »).
      const guardish = isGuardName(w.name);
      const values = [...new Set(Object.entries(w.props).flatMap(([k, v]) => (k.toLowerCase() === "role" && !guardish ? [] : v)))].slice(0, MAX_PERMISSIONS);
      if (w.call) {
        const inner = isGuardName(w.name) ? w.name : fnGuard(d, w);
        if (!inner) continue;
        const auth: AuthState = ANONYMOUS_GUARD.test(inner) ? "anonymous_only" : "required";
        g.push({ name: inner === w.name ? w.name : `${w.name} → ${inner}`, kind: "function", source, values, auth });
      } else if (isGuardName(w.name) || values.length) {
        g.push({ name: w.name, kind: "component", source, values, auth: ANONYMOUS_GUARD.test(w.name) ? "anonymous_only" : "required" });
      }
    }
    // Route parente dont l'élément EST une garde (« <Route element={<RequireAuth />}> » + Outlet).
    if (includeScreen && d.route.screen && isGuardName(d.route.screen)) g.push({ name: d.route.screen, kind: "component", source, values: [], auth: ANONYMOUS_GUARD.test(d.route.screen) ? "anonymous_only" : "required" });
    if (d.route.conditions.length) g.push({ name: "condition", kind: "condition", source, values: d.route.conditions.slice(0, MAX_PERMISSIONS), auth: "required" });
    return g;
  };

  // 4. Pages, redirections, mises en page.
  const routes: UiRouteModel[] = [];
  const routeByKey = new Map<string, number>();
  const layouts = new Map<string, UiLayoutModel>();
  const indexParents = new Set<Decl>();
  for (const x of decls) {
    if (!x.route.index) continue;
    const p = declAt(x.file, x.route.parent);
    if (p) indexParents.add(p);
  }
  for (const d of decls) {
    if (d.route.pathDynamic) {
      stats.dynamic_paths += 1;
      continue;
    }
    const r = d.route;
    const hasIndexChild = indexParents.has(d);
    // Garde qui enveloppe des routes enfants (« <Route path="/app" element={<RequireLogin/>}> » + Outlet) : une mise
    // en page, jamais une page.
    const isLayout = (r.path === null && !r.index) || (d.children > 0 && !!r.screen && isGuardName(r.screen));
    const isPage = !isLayout && (r.screen !== null || r.lazySpec !== undefined) && !(d.children > 0 && hasIndexChild);
    const isRedirect = !isLayout && !r.screen && !r.lazySpec && r.redirect !== null;
    if (d.children > 0 && (r.screen || r.lazySpec)) {
      // Écran qui contient des routes enfants : aussi une mise en page (Outlet).
      const name = r.screen ?? "lazy";
      const lk = `${d.surface.key}\u0000${name}\u0000${d.screenId ?? ""}`;
      if (!layouts.has(lk)) layouts.set(lk, { surface: d.surface.key, name, symbolId: d.screenId, fileId: d.screenId ? symInfo.get(d.screenId)?.file.id ?? null : null });
    }
    if (!isPage && !isRedirect) continue;
    // Gardes : celles de la route, puis celles des routes parentes (et leurs éléments de garde).
    const guards: GuardModel[] = guardsOf(d, "route", false);
    const layoutNames: string[] = [];
    for (let p = declAt(d.file, r.parent), n = 0; p && n < MAX_CLOSURE_DEPTH; p = declAt(p.file, p.route.parent), n++) {
      guards.push(...guardsOf(p, "parent", true));
      if (p.route.screen && layoutNames.length < 5) layoutNames.unshift(p.route.screen);
    }
    const uniq = new Map<string, GuardModel>();
    for (const g of guards) {
      const k = `${g.name}\u0000${g.values.join(",")}\u0000${g.auth}`;
      if (!uniq.has(k)) uniq.set(k, g);
    }
    const gl = [...uniq.values()].slice(0, MAX_GUARDS);
    const permissions = [...new Set(gl.flatMap((g) => g.values))].slice(0, MAX_PERMISSIONS);
    const authRequired = gl.some((g) => g.auth === "required") ? true : gl.some((g) => g.auth === "anonymous_only") ? false : null;
    const si = d.screenId ? symInfo.get(d.screenId) : undefined;
    for (const full of fullPaths.get(d) ?? []) {
      const key = routeKey(d.surface.key, full);
      if (routeByKey.has(key)) {
        stats.duplicates += 1;
        continue;
      }
      routeByKey.set(key, routes.length);
      routes.push({
        surface: d.surface.key,
        path: full,
        role: isPage ? "page" : "redirect",
        screenName: r.screen ?? (r.lazySpec ? si?.sym.name ?? null : null),
        screenId: d.screenId,
        screenFileId: si?.file.id ?? null,
        screenPath: si?.file.path ?? null,
        screenLine: si?.sym.lineStart ?? null,
        declFileId: d.file.id,
        declPath: d.file.path,
        declLine: r.line,
        index: r.index,
        lazy: r.lazySpec !== undefined || (!!d.screenId && lazyTargets.has(d.screenId)),
        redirect: r.redirect,
        layouts: layoutNames,
        guards: gl,
        authRequired,
        permissions,
      });
      if (isPage) {
        stats.pages += 1;
        if (d.screenId) stats.screens_resolved += 1;
        else stats.screens_unresolved += 1;
        if (authRequired !== null) stats.guarded += 1;
      } else stats.redirects += 1;
    }
  }
  stats.layouts = layouts.size;

  // 5. Appels d'un chemin depuis une surface : API (endpoint du LOT 4) ou navigation (route de la surface).
  const epIndex = endpoints.map((e) => ({ segs: routeSegs(e.path), e }));
  const surfaceRoutes = new Map<string, { segs: Seg[]; key: string }[]>();
  for (const r of routes) {
    const l = surfaceRoutes.get(r.surface) ?? [];
    l.push({ segs: routeSegs(r.path), key: routeKey(r.surface, r.path) });
    surfaceRoutes.set(r.surface, l);
  }
  /**
   * `loose` : appel d'une fonction de requête — replis permis (préfixe de mandataire, fin du chemin d'un endpoint).
   * `exclude` : endpoint que l'appel déclare lui-même (jamais visé).
   */
  const matchEndpoints = (pattern: string, method: string | null, loose = true, exclude?: number): { idx: number[]; match: CallMatch[] } => {
    const tryMatch = (segs: (string | null)[], suffix: boolean) => {
      let best = -1;
      let found: number[] = [];
      epIndex.forEach(({ segs: es, e }, i) => {
        if (i === exclude) return;
        if (method && e.method !== method && e.method !== "ANY") return;
        let score: number;
        if (!suffix) {
          score = matchScore(es, segs);
          if (score >= 0 && !literalHits(es, segs)) return;
        } else {
          // L'appel vise la FIN du chemin de l'endpoint (base d'URL qui porte un préfixe) : segments de tête littéraux.
          const extra = es.length - segs.length;
          if (extra <= 0 || segs.length < 2 || es.slice(0, extra).some((s) => !("lit" in s))) return;
          score = matchScore(es.slice(extra), segs);
          if (score >= 0 && !literalHits(es, segs, extra)) return;
        }
        if (score < 0) return;
        if (score > best) {
          best = score;
          found = [i];
        } else if (score === best) found.push(i);
      });
      return found;
    };
    const segs = callSegs(pattern);
    const flags: CallMatch[] = [];
    let found = tryMatch(segs, false);
    if (!found.length && loose && segs.length > 1 && segs[0] && PROXY_PREFIXES.has(segs[0])) {
      found = tryMatch(segs.slice(1), false);
      if (found.length) flags.push("proxy");
    }
    if (!found.length && loose) {
      found = tryMatch(segs, true);
      if (found.length) flags.push("suffix");
    }
    if (!found.length) return { idx: [], match: ["unmatched"] };
    if (!method) {
      // Méthode inconnue : GET d'abord (« fetch » par défaut), sinon une seule méthode possible.
      const gets = found.filter((i) => endpoints[i].method === "GET" || endpoints[i].method === "ANY");
      if (gets.length) found = gets;
      else if (new Set(found.map((i) => endpoints[i].method)).size === 1) flags.push("method_assumed");
      else return { idx: [], match: ["unmatched"] };
    }
    if (found.length > 1) flags.push("ambiguous");
    else if (!flags.length) flags.push(segs.some((s) => s === null) ? "param" : "exact");
    return { idx: found.slice(0, MAX_ENDPOINTS_PER_CALL), match: flags };
  };
  const matchRoutes = (surface: string, pattern: string): string[] => {
    const segs = callSegs(pattern);
    let best = -1;
    let found: string[] = [];
    for (const r of surfaceRoutes.get(surface) ?? []) {
      const s = matchScore(r.segs, segs);
      // Accueil (« / » vers « / ») accepté ; sinon au moins un segment littéral commun.
      if (s < 0 || (segs.length > 0 && !literalHits(r.segs, segs))) continue;
      if (s > best) {
        best = s;
        found = [r.key];
      } else if (s === best) found.push(r.key);
    }
    return found.slice(0, MAX_TARGETS_PER_NAV);
  };
  // Fonctions qui préfixent le chemin reçu (« `${base}/console/v1${path}` »), et celles qui leur transmettent le leur :
  // préfixes, méthode HTTP de l'appel qui en est fait, navigation (« (p) => navigate(`/app${p}`) ») ou API.
  interface HelperInfo {
    prefixes: Set<string>;
    method: string | null;
    nav: boolean;
  }
  const isNavCallee = (callee: string) => {
    const last = callee.split(".").pop() ?? callee;
    const root = callee.split(".")[0];
    return NAV_CALLEE.test(last) || (callee.includes(".") && NAV_ROOT.test(root) && /^(push|replace|assign|navigate|go)$/i.test(last));
  };
  const helpers = new Map<string, HelperInfo>();
  const helper = (id: string) => {
    let h = helpers.get(id);
    if (!h) helpers.set(id, (h = { prefixes: new Set<string>(), method: null, nav: false }));
    return h;
  };
  const forwards: [string, string, string | null, boolean][] = [];
  for (const f of files) {
    const ui = f.extraction?.ui;
    if (!ui || TEST_FILE.test(f.path)) continue;
    for (const p of ui.prefixers ?? []) {
      const id = f.symbolIds.get(p.from);
      if (!id) continue;
      const h = helper(id);
      if (h.prefixes.size < MAX_PREFIXES_PER_HELPER) h.prefixes.add(p.prefix);
      h.method ??= p.method ?? null;
      if (p.callee && isNavCallee(p.callee)) h.nav = true;
    }
    for (const w of ui.forwarders ?? []) {
      const from = f.symbolIds.get(w.from);
      const to = resolver.resolve(f, { from: w.from, toName: w.callee, kind: "call", line: w.line });
      if (!from || from === to) continue;
      // Transmis à une fonction connue (héritée) ou à un client / une navigation (« (p) => api.delete(p) »).
      if (to) forwards.push([from, to, w.method ?? null, isNavCallee(w.callee)]);
      if (w.method || isNavCallee(w.callee)) {
        const h = helper(from);
        h.method ??= w.method ?? null;
        if (isNavCallee(w.callee)) h.nav = true;
      }
    }
  }
  for (let round = 0; round < MAX_TREE_ROUNDS + 1 && forwards.length; round++) {
    let changed = false;
    for (const [a, b] of forwards) {
      const hb = helpers.get(b);
      if (!hb) continue;
      const ha = helper(a);
      for (const x of hb.prefixes) if (!ha.prefixes.has(x) && ha.prefixes.size < MAX_PREFIXES_PER_HELPER) {
        ha.prefixes.add(x);
        changed = true;
      }
      if (ha.method === null && hb.method !== null) {
        ha.method = hb.method;
        changed = true;
      }
      if (!ha.nav && hb.nav) {
        ha.nav = true;
        changed = true;
      }
    }
    if (!changed) break;
  }
  // Déclarations de route (LOT 4) : un appel écrit à la même ligne du même fichier EST la déclaration (« api.get('/x') »
  // relevé des deux côtés) ; il ne vise jamais l'endpoint qu'il déclare.
  const declAtLine = new Map<string, number>();
  endpoints.forEach((e, i) => declAtLine.set(`${e.repositoryId}\u0000${e.file}\u0000${e.line}`, i));
  const calls: UiCallModel[] = [];
  const callsBySymbol = new Map<string, number[]>();
  for (const f of files) {
    const ui = f.extraction?.ui;
    if (!ui?.calls.length || TEST_FILE.test(f.path)) continue;
    const surface = surfaceOfFile(f);
    // Fichier hors surface (bibliothèque partagée) : ses appels comptent pour les écrans qui l'utilisent, rattachés
    // à la première surface du dépôt qui l'atteint — ici, à aucune ; le lien écran → endpoint, lui, est fait.
    for (const c of ui.calls) {
      const symbolId = f.symbolIds.get(c.from) ?? f.symbolIds.get(MODULE_LOCAL);
      if (!symbolId || !input.written.has(symbolId)) continue;
      const self = declAtLine.get(`${f.repositoryId}\u0000${f.path}\u0000${c.line}`);
      // Hors surface (serveur), un appel qui est une déclaration de route n'est qu'une déclaration.
      if (self !== undefined && !surface) continue;
      const last = c.callee.split(".").pop() ?? c.callee;
      const root = c.callee.split(".")[0];
      // Appel d'une fonction maison qui préfixe ou transmet le chemin : c'est son appel à elle qui compte.
      const calleeId = c.kind === "call" ? resolver.resolve(f, { from: c.from, toName: c.callee, kind: "call", line: c.line }) : null;
      const h = calleeId ? helpers.get(calleeId) : undefined;
      const method = c.method ?? h?.method ?? null;
      const navish = c.kind === "link" || isNavCallee(c.callee) || !!h?.nav;
      const apiish = !navish && (method !== null || API_CALLEE.test(last) || /(api|http|client|request|fetch)/i.test(root) || !!h?.prefixes.size);
      let kind: UiCallModel["kind"] | null = null;
      let eps: { idx: number[]; match: CallMatch[] } = { idx: [], match: ["unmatched"] };
      let pattern = c.path;
      let navTargets: string[] = [];
      if (navish) {
        kind = "navigation";
        // Aide de navigation qui préfixe (« (p) => navigate(`/app${p}`) ») : la route visée est le chemin préfixé.
        for (const pre of h?.prefixes ?? []) {
          const full = c.path === "/" ? pre : `${pre}${c.path}`;
          const t = surface ? matchRoutes(surface.key, full) : [];
          if (t.length || pattern === c.path) {
            pattern = full;
            navTargets = t;
          }
          if (t.length) break;
        }
        if (!h?.prefixes.size) navTargets = surface ? matchRoutes(surface.key, c.path) : [];
      } else if (h?.prefixes.size) {
        kind = "api";
        for (const pre of h.prefixes) {
          const full = c.path === "/" ? pre : `${pre}${c.path}`;
          const m = matchEndpoints(full, method, true, self);
          if (m.idx.length || pattern === c.path) {
            pattern = full;
            eps = m.idx.length ? { idx: m.idx, match: ["prefixed", ...m.match] } : m;
          }
          if (m.idx.length) break;
        }
      } else {
        navTargets = surface ? matchRoutes(surface.key, c.path) : [];
        if (!apiish && navTargets.length) {
          // Appelant inconnu (« return », objet « { path } », utilitaire) dont le chemin est une route de la surface.
          kind = "navigation";
        } else {
          // Appel d'un client (ou sans route connue) : un endpoint, jamais une route faute de mieux.
          eps = matchEndpoints(c.path, method, apiish, self);
          if (eps.idx.length || apiish) kind = "api";
        }
      }
      if (!kind) continue;
      if (!surface && kind === "navigation") continue;
      const idx = calls.length;
      calls.push({ surface: surface?.key ?? "", kind, symbolId, fileId: f.id, path: f.path, line: c.line, callee: c.callee, method, pattern, endpoints: kind === "api" ? eps.idx : [], routes: kind === "navigation" ? navTargets : [], match: kind === "api" ? eps.match : navTargets.length ? ["exact"] : ["unmatched"], helper: h && calleeId && calleeId !== symbolId && input.written.has(calleeId) ? calleeId : null });
      const l = callsBySymbol.get(symbolId) ?? [];
      l.push(idx);
      callsBySymbol.set(symbolId, l);
      if (kind === "api") {
        stats.api_calls += 1;
        if (!eps.idx.length) stats.api_calls_unmatched += 1;
        else if (eps.match.includes("ambiguous")) stats.api_calls_ambiguous += 1;
        else stats.api_calls_matched += 1;
      } else {
        stats.navigation_calls += 1;
        if (navTargets.length) stats.navigation_matched += 1;
      }
    }
  }

  // 6. Écran → endpoints et écrans liés : parcours avant depuis le composant de l'écran (plus court chemin d'abord),
  //    arrêté aux écrans des autres pages et aux modules.
  const pageScreens = new Set(routes.filter((r) => r.role === "page" && r.screenId).map((r) => r.screenId!));
  const links: UiLinkModel[] = [];
  const navigations: UiNavModel[] = [];
  const closureMemo = new Map<string, { capped: boolean; links: { endpoint: number; call: number; via: string[] }[]; navs: { target: string; call: number; via: string[] }[] }>();
  const closure = (screen: string) => {
    const hit = closureMemo.get(screen);
    if (hit) return hit;
    const prev = new Map<string, string | null>([[screen, null]]);
    const depth = new Map<string, number>([[screen, 0]]);
    const queue = [screen];
    let capped = false;
    const res = { capped: false, links: [] as { endpoint: number; call: number; via: string[] }[], navs: [] as { target: string; call: number; via: string[] }[] };
    const seenEp = new Set<number>();
    const seenNav = new Set<string>();
    const chain = (id: string, helper: string | null) => {
      const c: string[] = [];
      for (let cur: string | null = id; cur && c.length < 64; cur = prev.get(cur) ?? null) c.unshift(cur);
      const v = c.length > MAX_VIA ? [...c.slice(0, MAX_VIA - 1), c[c.length - 1]] : c;
      // La requête part de l'utilitaire appelé (« consoleRequest ») : son fichier fait partie du parcours.
      if (helper && !v.includes(helper) && v.length < MAX_VIA) v.push(helper);
      return v;
    };
    for (let i = 0; i < queue.length; i++) {
      const id = queue[i];
      for (const ci of callsBySymbol.get(id) ?? []) {
        const call = calls[ci];
        if (call.kind === "api") {
          for (const ep of call.endpoints) {
            if (seenEp.has(ep)) continue;
            seenEp.add(ep);
            res.links.push({ endpoint: ep, call: ci, via: chain(id, call.helper) });
          }
        } else {
          for (const t of call.routes) {
            if (seenNav.has(t)) continue;
            seenNav.add(t);
            res.navs.push({ target: t, call: ci, via: chain(id, call.helper) });
          }
        }
      }
      const dd = depth.get(id)!;
      if (dd >= MAX_CLOSURE_DEPTH) continue;
      for (const e of out.get(id) ?? []) {
        if (prev.has(e.to)) continue;
        if (pageScreens.has(e.to) && e.to !== screen) continue; // un autre écran : sa propre page
        const t = symInfo.get(e.to);
        if (!t || t.sym.kind === "module" || TEST_FILE.test(t.file.path)) continue;
        if (prev.size >= MAX_CLOSURE) {
          capped = true;
          break;
        }
        prev.set(e.to, id);
        depth.set(e.to, dd + 1);
        queue.push(e.to);
      }
    }
    res.capped = capped;
    closureMemo.set(screen, res);
    return res;
  };
  for (const r of routes) {
    if (r.role !== "page" || !r.screenId) continue;
    const c = closure(r.screenId);
    if (c.capped) stats.closure_capped += 1;
    const key = routeKey(r.surface, r.path);
    for (const l of c.links) links.push({ route: key, endpoint: l.endpoint, call: l.call, via: l.via });
    // Une page qui mène à une autre fiche de la même route (« /notes/:id » → autre note) : navigation gardée.
    for (const n of c.navs) navigations.push({ route: key, target: n.target, call: n.call, via: n.via });
  }
  stats.links = links.length;
  stats.navigations = navigations.length;
  stats.surfaces = surfaces.size;
  return { surfaces: [...surfaces.values()], routes, layouts: [...layouts.values()], calls, links, navigations, stats };
}
