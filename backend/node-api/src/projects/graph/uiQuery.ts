// CC LOT 5 — UI / User Flow Intelligence : consultation (lecture seule, base locale) des écrans relevés par
// l'indexation — vue d'ensemble, routes, détail d'un écran, et RECONSTITUTION d'un parcours (« canal », « live »).
//
// Parcours : les pages dont le chemin, le nom de l'écran ou le fichier contient un des mots demandés (pluriels et
// singuliers français et anglais compris : « canal » ↔ « canaux », « channel » ↔ « channels »), ordonnées par la
// navigation relevée entre elles (liens, « navigate ») ; pour chaque étape : l'écran et son fichier, ses contrôles
// d'accès, les endpoints qu'il appelle (preuve : appel et chaîne depuis l'écran), le gestionnaire de chacun, le code
// du backend traversé jusqu'à la base, les tables lues et écrites et les migrations qui les définissent. Les écrans
// liés au parcours sans en porter les mots sont listés à part (« autour »). Rien n'est deviné ni relu sur disque.
import { pool } from "../../db.js";
import { getProject, RegistryError } from "../registry.js";
import { backendFiles, loadGraph } from "./graph.js";

const MAX_ROUTES_LISTED = 500;
const MAX_STEPS = 60;
const MAX_AROUND = 40;
const MAX_FILES_PER_GROUP = 300;
const MAX_UNMATCHED_LISTED = 50;
const MAX_TERMS = 6;
/** Routes chargées par projet, endpoints par étape, tables et fonctions SQL par endpoint (réponses bornées). */
const MAX_ROUTES_LOADED = 10_000;
const MAX_ENDPOINTS_PER_SCREEN = 200;
const MAX_DEPS_PER_ENDPOINT = 100;
/** Longueur lue d'un nom pour en tirer les mots (un nom démesuré du code analysé ne coûte rien de plus). */
const MAX_WORDS_INPUT = 200;
/** Mots trop génériques pour désigner un parcours (jamais comptés comme correspondance). */
const GENERIC_WORDS = new Set(["src", "page", "pages", "screen", "screens", "component", "components", "features", "feature", "index", "tsx", "jsx", "ts", "js", "web", "admin", "frontend", "app", "lib", "view", "views"]);

const SURFACE_VISIBLE = `(s.repository_id IS NULL OR EXISTS (SELECT 1 FROM soulbah.project_repositories vr WHERE vr.id = s.repository_id AND vr.authorized))`;
/** Fichier d'un dépôt autorisé (sinon la jointure ne donne rien : chemin masqué). */
const fileVisible = (a: string) => `EXISTS (SELECT 1 FROM soulbah.project_repositories fr WHERE fr.id = ${a}.repository_id AND fr.authorized)`;
const SOURCE_VISIBLE = `(so.repository_id IS NULL OR EXISTS (SELECT 1 FROM soulbah.project_repositories vr WHERE vr.id = so.repository_id AND vr.authorized))`;
const ENDPOINT_VISIBLE = `EXISTS (SELECT 1 FROM soulbah.code_symbols vs JOIN soulbah.code_files vf ON vf.id = vs.file_id
  JOIN soulbah.project_repositories vr ON vr.id = vf.repository_id AND vr.authorized WHERE vs.id = e.handler_symbol_id)`;

interface RouteRow {
  id: string;
  surface_id: string;
  surface: string;
  surface_kind: string;
  path: string;
  role: string;
  screen: string | null;
  auth_required: boolean | null;
  permissions: string[];
  guards: { name: string; kind: string; source: string; values: string[]; auth: string }[];
  layouts: string[];
  lazy: boolean;
  redirect_to: string | null;
  screen_file: string | null;
  screen_line: number | null;
  decl_file: string | null;
  declared_line: number | null;
}

async function projectOf(slug: string) {
  const p = await getProject(slug);
  if (!p) throw new RegistryError(404, "projet inconnu");
  return p;
}

async function visibleRoutes(projectId: string): Promise<RouteRow[]> {
  return (
    await pool.query(
      `SELECT r.id, s.id AS surface_id, s.name AS surface, s.kind AS surface_kind, r.path, r.role, r.name AS screen, r.auth_required,
              r.roles_required AS permissions, r.guards, r.layouts, r.lazy, r.redirect_to, sf.path AS screen_file,
              CASE WHEN sf.id IS NOT NULL THEN cs.line_start END AS screen_line,
              df.path AS decl_file, r.declared_line
       FROM soulbah.ui_routes r JOIN soulbah.ui_surfaces s ON s.id = r.surface_id
       LEFT JOIN soulbah.ui_components c ON c.id = r.screen_component_id
       LEFT JOIN soulbah.code_symbols cs ON cs.id = c.symbol_id
       LEFT JOIN soulbah.code_files sf ON sf.id = r.file_id AND ${fileVisible("sf")}
       LEFT JOIN soulbah.code_files df ON df.id = r.declared_file_id AND ${fileVisible("df")}
       WHERE s.project_id = $1 AND ${SURFACE_VISIBLE}
       ORDER BY s.name, r.path LIMIT ${MAX_ROUTES_LOADED}`,
      [projectId],
    )
  ).rows as RouteRow[];
}

const routeOut = (r: RouteRow) => ({
  id: r.id,
  surface: r.surface,
  surface_kind: r.surface_kind,
  path: r.path,
  role: r.role,
  screen: r.screen,
  screen_file: r.screen_file,
  screen_line: r.screen_line,
  declared_in: r.decl_file ? { file: r.decl_file, line: r.declared_line } : null,
  auth_required: r.auth_required,
  permissions: r.permissions,
  guards: r.guards,
  layouts: r.layouts,
  lazy: r.lazy,
  redirect_to: r.redirect_to,
});

// --- vue d'ensemble ---------------------------------------------------------------------------------------------

export async function uiOverview(slug: string) {
  const project = await projectOf(slug);
  const surfaces = (
    await pool.query(
      `SELECT s.id, s.name, s.kind,
              (SELECT count(*)::int FROM soulbah.ui_routes r WHERE r.surface_id = s.id AND r.role = 'page') AS pages,
              (SELECT count(*)::int FROM soulbah.ui_routes r WHERE r.surface_id = s.id AND r.role = 'redirect') AS redirects,
              (SELECT count(*)::int FROM soulbah.ui_routes r WHERE r.surface_id = s.id AND r.role = 'page' AND r.screen_component_id IS NULL) AS unresolved,
              (SELECT count(*)::int FROM soulbah.ui_routes r WHERE r.surface_id = s.id AND r.role = 'page' AND r.auth_required) AS auth_required,
              (SELECT count(*)::int FROM soulbah.ui_routes r WHERE r.surface_id = s.id AND r.role = 'page' AND r.auth_required = false) AS anonymous_only,
              (SELECT count(*)::int FROM soulbah.ui_routes r WHERE r.surface_id = s.id AND r.role = 'page' AND jsonb_array_length(r.roles_required) > 0) AS with_permission,
              (SELECT count(*)::int FROM soulbah.ui_api_calls c WHERE c.surface_id = s.id AND c.kind = 'api') AS api_calls,
              (SELECT count(*)::int FROM soulbah.ui_api_calls c WHERE c.surface_id = s.id AND c.kind = 'api' AND c.endpoint_id IS NULL) AS api_unmatched,
              (SELECT count(*)::int FROM soulbah.ui_api_calls c WHERE c.surface_id = s.id AND c.kind = 'navigation') AS navigation_calls,
              (SELECT count(*)::int FROM soulbah.ui_api_links l JOIN soulbah.ui_routes r ON r.id = l.route_id JOIN soulbah.api_endpoints e ON e.id = l.endpoint_id WHERE r.surface_id = s.id AND ${ENDPOINT_VISIBLE}) AS links,
              (SELECT count(*)::int FROM soulbah.ui_actions a JOIN soulbah.ui_routes r ON r.id = a.route_id WHERE r.surface_id = s.id AND a.target_route_id IS NOT NULL) AS navigations
       FROM soulbah.ui_surfaces s WHERE s.project_id = $1 AND ${SURFACE_VISIBLE} ORDER BY s.name`,
      [project.id],
    )
  ).rows as Record<string, unknown>[];
  const unmatched = (
    await pool.query(
      `SELECT c.method, c.path_pattern AS path, c.callee, f.path AS file, c.line, s.name AS surface
       FROM soulbah.ui_api_calls c JOIN soulbah.code_files f ON f.id = c.file_id
       JOIN soulbah.project_repositories vr ON vr.id = f.repository_id AND vr.authorized
       LEFT JOIN soulbah.ui_surfaces s ON s.id = c.surface_id
       WHERE c.project_id = $1 AND c.kind = 'api' AND c.endpoint_id IS NULL ORDER BY c.path_pattern, f.path, c.line, c.callee, c.method NULLS FIRST LIMIT $2`,
      [project.id, MAX_UNMATCHED_LISTED],
    )
  ).rows;
  const endpoints = (
    await pool.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM soulbah.ui_api_calls c JOIN soulbah.code_files cf ON cf.id = c.file_id WHERE c.endpoint_id = e.id AND ${fileVisible("cf")}))::int AS called
       FROM soulbah.api_endpoints e JOIN soulbah.api_services sv ON sv.id = e.service_id WHERE sv.project_id = $1 AND ${ENDPOINT_VISIBLE}`,
      [project.id],
    )
  ).rows[0] as { total: number; called: number };
  return {
    project: { slug: project.slug, name: project.name },
    surfaces,
    endpoints: { total: endpoints.total, called_from_ui: endpoints.called, not_called_from_ui: endpoints.total - endpoints.called },
    unmatched_calls: unmatched,
    listed_max: MAX_UNMATCHED_LISTED,
  };
}

// --- routes -----------------------------------------------------------------------------------------------------

export async function listUiRoutes(slug: string, filter: { q: string | null; surface: string | null }) {
  const project = await projectOf(slug);
  const all = await visibleRoutes(project.id);
  const q = filter.q?.toLowerCase() ?? null;
  const rows = all.filter((r) => (!filter.surface || r.surface === filter.surface) && (!q || r.path.toLowerCase().includes(q) || (r.screen ?? "").toLowerCase().includes(q) || (r.screen_file ?? "").toLowerCase().includes(q)));
  const shown = rows.slice(0, MAX_ROUTES_LISTED);
  const ids = shown.map((r) => r.id);
  const counts = ids.length
    ? ((await pool.query(
        `SELECT r.id, (SELECT count(*)::int FROM soulbah.ui_api_links l JOIN soulbah.api_endpoints e ON e.id = l.endpoint_id JOIN soulbah.api_services sv ON sv.id = e.service_id
                 WHERE l.route_id = r.id AND sv.project_id = $2 AND ${ENDPOINT_VISIBLE}) AS endpoints,
                (SELECT count(*)::int FROM soulbah.ui_actions a WHERE a.route_id = r.id AND a.target_route_id IS NOT NULL) AS navigations
         FROM soulbah.ui_routes r WHERE r.id = ANY($1::uuid[])`,
        [ids, project.id],
      )).rows as { id: string; endpoints: number; navigations: number }[])
    : [];
  const byId = new Map(counts.map((c) => [c.id, c]));
  return {
    project: { slug: project.slug },
    total: rows.length,
    listed_max: MAX_ROUTES_LISTED,
    routes: shown.map((r) => ({ ...routeOut(r), endpoints: byId.get(r.id)?.endpoints ?? 0, navigations: byId.get(r.id)?.navigations ?? 0 })),
  };
}

// --- détail d'écrans (partagé par l'écran et le parcours) --------------------------------------------------------

interface EndpointOut {
  method: string;
  path: string;
  service: string;
  auth_required: boolean | null;
  handler: { file: string; line: number } | null;
  call: { file: string; line: number } | null;
  via: { name: string; file: string | null }[];
  match: string[];
  tables: { name: string; usage: string; source: string; defined_in: { file: string; line: number } | null }[];
  sql_functions: { name: string; source: string; defined_in: { file: string; line: number } | null }[];
  backend_files: string[];
}

async function screenDetails(projectId: string, routeIds: string[]) {
  const links = routeIds.length
    ? ((await pool.query(
        `SELECT l.route_id, e.id AS endpoint_id, e.method, e.path, sv.name AS service, e.auth_required, e.handler_symbol_id AS handler_id,
                hf.path AS handler_file, hs.line_start AS handler_line, cf.path AS call_file, l.line AS call_line, l.match, l.via
         FROM soulbah.ui_api_links l JOIN soulbah.api_endpoints e ON e.id = l.endpoint_id JOIN soulbah.api_services sv ON sv.id = e.service_id
         LEFT JOIN soulbah.code_symbols hs ON hs.id = e.handler_symbol_id LEFT JOIN soulbah.code_files hf ON hf.id = hs.file_id
         LEFT JOIN soulbah.code_symbols ks ON ks.id = l.call_symbol_id LEFT JOIN soulbah.code_files cf ON cf.id = ks.file_id AND ${fileVisible("cf")}
         WHERE l.route_id = ANY($1::uuid[]) AND sv.project_id = $2 AND ${ENDPOINT_VISIBLE}
         ORDER BY e.path, e.method, sv.name, e.id`,
        [routeIds, projectId],
      )).rows as { route_id: string; endpoint_id: string; method: string; path: string; service: string; auth_required: boolean | null; handler_id: string | null; handler_file: string | null; handler_line: number | null; call_file: string | null; call_line: number | null; match: string[]; via: string[] }[])
    : [];
  const endpointIds = [...new Set(links.map((l) => l.endpoint_id))];
  const deps = endpointIds.length
    ? ((await pool.query(
        `SELECT d.endpoint_id, d.depends_on_kind AS kind, d.usage, sc.name AS schema, coalesce(t.name, fn.name) AS name, so.name AS source,
                mf.path AS def_file, ms.line_start AS def_line
         FROM soulbah.api_dependencies d
         LEFT JOIN soulbah.db_tables t ON d.depends_on_kind = 'table' AND t.id = d.depends_on_id
         LEFT JOIN soulbah.db_functions fn ON d.depends_on_kind = 'db_function' AND fn.id = d.depends_on_id
         JOIN soulbah.db_schemas sc ON sc.id = coalesce(t.schema_id, fn.schema_id) JOIN soulbah.db_sources so ON so.id = sc.source_id
         LEFT JOIN soulbah.code_symbols ms ON ms.id = coalesce(t.definition_symbol_id, fn.definition_symbol_id) LEFT JOIN soulbah.code_files mf ON mf.id = ms.file_id AND ${fileVisible("mf")}
         WHERE d.endpoint_id = ANY($1::uuid[]) AND d.depends_on_kind IN ('table', 'db_function') AND ${SOURCE_VISIBLE}
         ORDER BY sc.name, 5`,
        [endpointIds],
      )).rows as { endpoint_id: string; kind: string; usage: string; schema: string; name: string; source: string; def_file: string | null; def_line: number | null }[])
    : [];
  const viaIds = [...new Set(links.flatMap((l) => (Array.isArray(l.via) ? l.via : [])))];
  const viaNames = viaIds.length
    ? new Map(((await pool.query(`SELECT s.id, s.name, f.path FROM soulbah.code_symbols s JOIN soulbah.code_files f ON f.id = s.file_id WHERE s.id = ANY($1::uuid[]) AND ${fileVisible("f")}`, [viaIds])).rows as { id: string; name: string; path: string }[]).map((r) => [r.id, r]))
    : new Map<string, { id: string; name: string; path: string }>();
  // Code du backend traversé (graphe du LOT 4, en mémoire) : gestionnaire → services → accès aux tables.
  const graph = links.some((l) => l.handler_id) ? await loadGraph(projectId) : null;
  const backendMemo = new Map<string, string[]>();
  const backendOf = (handler: string | null) => {
    if (!handler || !graph) return [];
    if (!backendMemo.has(handler)) backendMemo.set(handler, backendFiles(graph, handler).files.map((f) => f.path));
    return backendMemo.get(handler)!;
  };
  const depsOf = new Map<string, typeof deps>();
  for (const d of deps) {
    const list = depsOf.get(d.endpoint_id) ?? [];
    if (list.length < MAX_DEPS_PER_ENDPOINT) list.push(d);
    depsOf.set(d.endpoint_id, list);
  }
  const byRoute = new Map<string, EndpointOut[]>();
  for (const l of links) {
    if ((byRoute.get(l.route_id)?.length ?? 0) >= MAX_ENDPOINTS_PER_SCREEN) continue;
    const ds = depsOf.get(l.endpoint_id) ?? [];
    const out: EndpointOut = {
      method: l.method,
      path: l.path,
      service: l.service,
      auth_required: l.auth_required,
      handler: l.handler_file ? { file: l.handler_file, line: l.handler_line ?? 1 } : null,
      call: l.call_file ? { file: l.call_file, line: l.call_line ?? 1 } : null,
      via: (Array.isArray(l.via) ? l.via : []).map((id) => ({ name: viaNames.get(id)?.name ?? "?", file: viaNames.get(id)?.path ?? null })),
      match: Array.isArray(l.match) ? l.match : [],
      tables: ds.filter((d) => d.kind === "table").map((d) => ({ name: `${d.schema}.${d.name}`, usage: d.usage, source: d.source, defined_in: d.def_file ? { file: d.def_file, line: d.def_line ?? 1 } : null })),
      sql_functions: ds.filter((d) => d.kind === "db_function").map((d) => ({ name: `${d.schema}.${d.name}`, source: d.source, defined_in: d.def_file ? { file: d.def_file, line: d.def_line ?? 1 } : null })),
      backend_files: backendOf(l.handler_id),
    };
    const list = byRoute.get(l.route_id) ?? [];
    list.push(out);
    byRoute.set(l.route_id, list);
  }
  return byRoute;
}

async function navigationEdges(routeIds: string[]) {
  return routeIds.length
    ? ((await pool.query("SELECT route_id AS from, target_route_id AS to FROM soulbah.ui_actions WHERE target_route_id IS NOT NULL AND route_id = ANY($1::uuid[])", [routeIds])).rows as { from: string; to: string }[])
    : [];
}

// --- un écran ---------------------------------------------------------------------------------------------------

export async function uiScreen(slug: string, q: { surface: string | null; path: string }) {
  const project = await projectOf(slug);
  const all = await visibleRoutes(project.id);
  const matches = all.filter((r) => r.path === q.path && (!q.surface || r.surface === q.surface));
  if (matches.length !== 1) {
    const needle = q.path.toLowerCase();
    const candidates = (matches.length > 1 ? matches : all.filter((r) => r.path.toLowerCase().includes(needle) || needle.includes(r.path.toLowerCase()))).slice(0, 20).map(routeOut);
    return { found: false as const, candidates };
  }
  const r = matches[0];
  const details = await screenDetails(project.id, [r.id]);
  const edges = await navigationEdges(all.map((x) => x.id));
  const byId = new Map(all.map((x) => [x.id, x]));
  const brief = (id: string) => {
    const x = byId.get(id);
    return x ? { surface: x.surface, path: x.path, screen: x.screen } : null;
  };
  return {
    found: true as const,
    route: routeOut(r),
    endpoints: details.get(r.id) ?? [],
    navigates_to: edges.filter((e) => e.from === r.id).map((e) => brief(e.to)).filter((x) => x !== null),
    reached_from: edges.filter((e) => e.to === r.id).map((e) => brief(e.from)).filter((x) => x !== null),
  };
}

// --- parcours ---------------------------------------------------------------------------------------------------

const fold = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/** Mots demandés et leurs formes (pluriel / singulier, français et anglais). */
export function termVariants(query: string): { terms: string[]; variants: Map<string, string> } {
  const terms = [...new Set(fold(query).split(/[\s,;|/]+/).map((t) => t.replace(/[^a-z0-9_-]/g, "")).filter((t) => t.length >= 2 && t.length <= 40))].slice(0, MAX_TERMS);
  const variants = new Map<string, string>();
  for (const t of terms) {
    const forms = new Set([t]);
    if (t.endsWith("aux")) forms.add(`${t.slice(0, -3)}al`);
    if (t.endsWith("al")) forms.add(`${t.slice(0, -2)}aux`);
    if (t.endsWith("ies")) forms.add(`${t.slice(0, -3)}y`);
    if (t.endsWith("y")) forms.add(`${t.slice(0, -1)}ies`);
    if (t.endsWith("s") || t.endsWith("x")) forms.add(t.slice(0, -1));
    else forms.add(`${t}s`);
    for (const f of forms) if (!variants.has(f)) variants.set(f, t);
  }
  return { terms, variants };
}

/** Mots d'un nom écrit en camelCase / PascalCase / kebab / snake (« NotesArchivePage » → notes, archive, page). */
export function wordsOf(s: string): string[] {
  // Coupes linéaires (« aB » → « a B », « ABc » → « A Bc ») sur un nom borné : aucun retour arrière coûteux.
  return fold(
    s
      .slice(0, MAX_WORDS_INPUT)
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2"),
  )
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2);
}

function matchRoute(r: RouteRow, variants: Map<string, string>) {
  const hits = { path: [] as string[], screen: [] as string[], file: [] as string[] };
  const check = (words: string[], into: string[]) => {
    for (const w of words) {
      if (GENERIC_WORDS.has(w)) continue;
      const t = variants.get(w);
      if (t && !into.includes(t)) into.push(t);
    }
  };
  check(r.path.split("/").filter((s) => s && !s.startsWith(":") && s !== "*").flatMap(wordsOf), hits.path);
  if (r.screen) check(wordsOf(r.screen), hits.screen);
  if (r.screen_file) {
    const parts = r.screen_file.split("/");
    check(parts.slice(-3).flatMap((p) => wordsOf(p.replace(/\.[a-z]+$/i, ""))), hits.file);
  }
  return hits;
}

export async function uiFlow(slug: string, query: string) {
  const project = await projectOf(slug);
  const { terms, variants } = termVariants(query);
  if (!terms.length) return { found: false as const, query: { text: query, terms }, steps: [], around: [] };
  const all = (await visibleRoutes(project.id)).filter((r) => r.role === "page");
  const matched = all.map((r) => ({ r, hits: matchRoute(r, variants) })).filter((m) => m.hits.path.length + m.hits.screen.length + m.hits.file.length > 0);
  if (!matched.length) return { found: false as const, query: { text: query, terms }, steps: [], around: [] };
  const edges = await navigationEdges(all.map((r) => r.id));
  const inSet = new Set(matched.map((m) => m.r.id));
  const outOf = new Map<string, string[]>();
  const inOf = new Map<string, string[]>();
  for (const e of edges) {
    outOf.set(e.from, [...(outOf.get(e.from) ?? []), e.to]);
    inOf.set(e.to, [...(inOf.get(e.to) ?? []), e.from]);
  }
  // Ordre : interface qui porte le plus de pages du parcours d'abord ; dans chacune, la page la moins profonde
  // (« /notes » avant « /notes/:ref ») ouvre un parcours en largeur le long des navigations internes au parcours ;
  // les pages non atteintes ouvrent le suivant.
  const depth = (p: string) => p.split("/").filter(Boolean).length;
  const perSurface = new Map<string, number>();
  for (const m of matched) perSurface.set(m.r.surface, (perSurface.get(m.r.surface) ?? 0) + 1);
  const sortKey = (a: RouteRow, b: RouteRow) => (perSurface.get(b.surface) ?? 0) - (perSurface.get(a.surface) ?? 0) || a.surface.localeCompare(b.surface) || depth(a.path) - depth(b.path) || a.path.localeCompare(b.path);
  const byId = new Map(all.map((r) => [r.id, r]));
  const entries = matched.map((m) => m.r).sort(sortKey);
  const order: string[] = [];
  const seen = new Set<string>();
  const visit = (start: string) => {
    const queue = [start];
    seen.add(start);
    for (let i = 0; i < queue.length; i++) {
      order.push(queue[i]);
      const next = (outOf.get(queue[i]) ?? []).filter((t) => inSet.has(t) && !seen.has(t)).map((t) => byId.get(t)!).sort(sortKey);
      for (const n of next) {
        seen.add(n.id);
        queue.push(n.id);
      }
    }
  };
  for (const e of entries) if (!seen.has(e.id)) visit(e.id);
  const stepIds = order.slice(0, MAX_STEPS);
  const position = new Map(stepIds.map((id, i) => [id, i + 1]));
  const details = await screenDetails(project.id, stepIds);
  const hitsOf = new Map(matched.map((m) => [m.r.id, m.hits]));
  const steps = stepIds.map((id) => {
    const r = byId.get(id)!;
    return {
      position: position.get(id)!,
      ...routeOut(r),
      matched_on: hitsOf.get(id)!,
      entered_from: (inOf.get(id) ?? []).map((f) => position.get(f)).filter((x): x is number => x !== undefined && x !== position.get(id)),
      leads_to: (outOf.get(id) ?? []).map((t) => position.get(t)).filter((x): x is number => x !== undefined && x !== position.get(id)),
      endpoints: details.get(id) ?? [],
    };
  });
  // Autour du parcours : pages liées (dans un sens ou l'autre) qui n'en portent pas les mots.
  const around = new Map<string, { surface: string; path: string; screen: string | null; screen_file: string | null; relation: "links_to" | "linked_from"; step: number }>();
  for (const id of stepIds) {
    for (const t of outOf.get(id) ?? []) if (!inSet.has(t) && byId.has(t) && !around.has(t)) around.set(t, { surface: byId.get(t)!.surface, path: byId.get(t)!.path, screen: byId.get(t)!.screen, screen_file: byId.get(t)!.screen_file, relation: "links_to", step: position.get(id)! });
    for (const f of inOf.get(id) ?? []) if (!inSet.has(f) && byId.has(f) && !around.has(f)) around.set(f, { surface: byId.get(f)!.surface, path: byId.get(f)!.path, screen: byId.get(f)!.screen, screen_file: byId.get(f)!.screen_file, relation: "linked_from", step: position.get(id)! });
  }
  // Fichiers du parcours, par couche.
  const group = () => new Set<string>();
  const files = { screens: group(), ui_code: group(), api_handlers: group(), backend: group(), migrations: group() };
  const tables = new Set<string>();
  const endpoints = new Set<string>();
  for (const s of steps) {
    if (s.screen_file) files.screens.add(s.screen_file);
    for (const e of s.endpoints) {
      endpoints.add(`${e.method} ${e.path} ${e.service}`);
      for (const v of e.via) if (v.file && v.file !== s.screen_file) files.ui_code.add(v.file);
      if (e.call && e.call.file !== s.screen_file) files.ui_code.add(e.call.file);
      if (e.handler) files.api_handlers.add(e.handler.file);
      for (const b of e.backend_files) if (!e.handler || b !== e.handler.file) files.backend.add(b);
      for (const t of e.tables) {
        tables.add(`${t.source}:${t.name}`);
        if (t.defined_in) files.migrations.add(t.defined_in.file);
      }
      for (const f of e.sql_functions) if (f.defined_in) files.migrations.add(f.defined_in.file);
    }
  }
  for (const f of files.api_handlers) files.backend.delete(f);
  const list = (s: Set<string>) => [...s].sort().slice(0, MAX_FILES_PER_GROUP);
  return {
    found: true as const,
    project: { slug: project.slug },
    query: { text: query, terms, forms: [...variants.keys()] },
    totals: { steps: steps.length, matched: order.length, endpoints: endpoints.size, tables: tables.size, files: Object.values(files).reduce((n, s) => n + s.size, 0) },
    listed_max: { steps: MAX_STEPS, files_per_group: MAX_FILES_PER_GROUP },
    steps,
    around: [...around.values()].slice(0, MAX_AROUND),
    files: { screens: list(files.screens), ui_code: list(files.ui_code), api_handlers: list(files.api_handlers), backend: list(files.backend), migrations: list(files.migrations) },
  };
}
