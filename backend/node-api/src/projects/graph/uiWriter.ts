// CC LOT 5 — écriture du modèle des interfaces (graph/uiModel.ts) dans soulbah.ui_*, DANS la transaction de
// l'indexation (même verrou, même STOP relu avant le COMMIT), APRÈS le graphe des API (les liens visent ses endpoints).
//
// Écriture par ÉCARTS (writer.ts) : une réindexation sans changement n'écrit rien. Portée : interfaces relevées dans
// les dépôts indexés (ui_surfaces.repository_id) ; celles d'un dépôt qui n'est plus autorisé sont retirées (données
// dérivées périmées). Ordre : interfaces → composants d'écran → routes → appels → liens écran → endpoint →
// navigations ; chaque portée est relue juste avant d'être synchronisée (une route retirée emporte, par CASCADE, ses
// appels et navigations avant qu'on les compare).
import { cleanText, EMAIL_LIKE, tokenLooksSecret, wellFormedText } from "../codeIndex/types.js";
import type { EndpointModel } from "./apiModel.js";
import type { UiModel } from "./uiModel.js";
import { routeKey } from "./uiModel.js";
import { endpointKey, keyOf, load, sync, type IntelligenceWrites, type Q, type Row, type Spec } from "./writer.js";

const SPECS = {
  surfaces: { table: "soulbah.ui_surfaces", cols: [["project_id", "uuid"], ["component_id", "uuid"], ["repository_id", "uuid"], ["name", "text"], ["kind", "text"], ["base_path", "text"]], key: ["project_id", "name"] },
  components: { table: "soulbah.ui_components", cols: [["surface_id", "uuid"], ["name", "text"], ["kind", "text"], ["file_id", "uuid"], ["symbol_id", "uuid"]], key: ["surface_id", "name", "file_id"] },
  routes: { table: "soulbah.ui_routes", cols: [["surface_id", "uuid"], ["path", "text"], ["name", "text"], ["file_id", "uuid"], ["auth_required", "boolean"], ["roles_required", "jsonb"], ["screen_component_id", "uuid"], ["declared_file_id", "uuid"], ["declared_line", "integer"], ["role", "text"], ["redirect_to", "text"], ["guards", "jsonb"], ["layouts", "jsonb"], ["lazy", "boolean"]], key: ["surface_id", "path"] },
  calls: { table: "soulbah.ui_api_calls", cols: [["project_id", "uuid"], ["surface_id", "uuid"], ["symbol_id", "uuid"], ["file_id", "uuid"], ["line", "integer"], ["kind", "text"], ["callee", "text"], ["method", "text"], ["path_pattern", "text"], ["endpoint_id", "uuid"], ["target_route_id", "uuid"], ["match", "jsonb"]], key: ["symbol_id", "line", "kind", "method", "path_pattern", "endpoint_id", "target_route_id"] },
  links: { table: "soulbah.ui_api_links", cols: [["endpoint_id", "uuid"], ["action_id", "uuid"], ["component_id", "uuid"], ["route_id", "uuid"], ["evidence", "text"], ["call_symbol_id", "uuid"], ["line", "integer"], ["method", "text"], ["match", "jsonb"], ["via", "jsonb"]], key: ["endpoint_id", "action_id", "component_id", "route_id"] },
  navigations: { table: "soulbah.ui_actions", cols: [["route_id", "uuid"], ["component_id", "uuid"], ["name", "text"], ["kind", "text"], ["label", "text"], ["permission", "text"], ["target_route_id", "uuid"], ["symbol_id", "uuid"], ["line", "integer"], ["via", "jsonb"]], key: ["route_id", "target_route_id"] },
} satisfies Record<string, Spec>;

/** Chemin tiré du code : sans requête ni fragment, segments qui ressemblent à un jeton ou à une adresse masqués, borné. */
export function safePath(p: string, max = 500): string {
  const masked = wellFormedText(p)
    .replace(/[?#].*$/, "")
    .split("/")
    .map((s) => (tokenLooksSecret(s) || EMAIL_LIKE.test(s) ? "[masqué]" : s))
    .join("/");
  return (cleanText(masked, max) ?? "/").replace(/\s+/g, "");
}

const name200 = (s: string | null | undefined) => (s ? (cleanText(s, 200) ?? null) : null);

export interface UiWriteInput {
  projectId: string;
  repositoryIds: string[];
  model: UiModel;
  endpoints: EndpointModel[];
  /** Identifiants écrits des endpoints (writeGraph). */
  endpointIds: Map<string, string>;
  /** Noms des symboles (preuve lisible d'une chaîne d'appels). */
  symbolName: (id: string) => string | null;
}

export interface UiWriteReport {
  writes: IntelligenceWrites;
  surfaces: number;
  routes: number;
  components: number;
  calls: number;
  links: number;
  navigations: number;
}

export async function writeUi(q: Q, input: UiWriteInput): Promise<UiWriteReport> {
  const writes: IntelligenceWrites = {};
  const { projectId, model } = input;
  const report: UiWriteReport = { writes, surfaces: 0, routes: 0, components: 0, calls: 0, links: 0, navigations: 0 };

  // 1. Interfaces. Celles d'un dépôt qui n'est plus autorisé (archivé, retiré) : retirées.
  const stale = await q.query(
    `DELETE FROM soulbah.ui_surfaces s WHERE s.project_id = $1 AND s.repository_id IS NOT NULL AND NOT (s.repository_id = ANY($2::uuid[]))
       AND NOT EXISTS (SELECT 1 FROM soulbah.project_repositories r WHERE r.id = s.repository_id AND r.authorized)`,
    [projectId, input.repositoryIds],
  );
  if (stale.rowCount) (writes.ui_surfaces_retired ??= { inserted: 0, updated: 0, deleted: 0 }).deleted += stale.rowCount;
  // Nom déjà pris par une interface déclarée à la main (ou d'un autre dépôt) : suffixe stable.
  const taken = new Set(((await q.query("SELECT name FROM soulbah.ui_surfaces WHERE project_id = $1 AND (repository_id IS NULL OR NOT (repository_id = ANY($2::uuid[])))", [projectId, input.repositoryIds])).rows as { name: string }[]).map((r) => r.name));
  const surfaceName = new Map<string, string>();
  for (const s of model.surfaces) {
    let name = s.name;
    for (let i = 1; taken.has(name) && i < 100; i++) name = `${s.name.slice(0, 180)} (relevée${i > 1 ? ` ${i}` : ""})`;
    taken.add(name);
    surfaceName.set(s.key, name);
  }
  const surfaceIds = await sync(
    q,
    SPECS.surfaces,
    await load(q, SPECS.surfaces, "project_id = $1 AND repository_id = ANY($2::uuid[])", [projectId, input.repositoryIds]),
    model.surfaces.map((s) => ({ project_id: projectId, component_id: s.componentId, repository_id: s.repositoryId, name: surfaceName.get(s.key)!, kind: s.kind, base_path: null })),
    writes,
  );
  const sid = (key: string) => surfaceIds.get(keyOf(SPECS.surfaces, { project_id: projectId, name: surfaceName.get(key) }));
  const allSurfaces = [...surfaceIds.values()];
  report.surfaces = allSurfaces.length;

  // 2. Composants d'écran (pages) et mises en page résolus.
  const components: Row[] = [];
  const componentKey = (surface: string, name: string, fileId: string | null) => keyOf(SPECS.components, { surface_id: sid(surface), name, file_id: fileId });
  for (const r of model.routes) {
    if (r.role !== "page" || !r.screenId || !r.screenFileId) continue;
    const surface = sid(r.surface);
    const name = name200(input.symbolName(r.screenId) ?? r.screenName);
    if (surface && name) components.push({ surface_id: surface, name, kind: "page", file_id: r.screenFileId, symbol_id: r.screenId });
  }
  for (const l of model.layouts) {
    const surface = sid(l.surface);
    const name = name200(l.symbolId ? input.symbolName(l.symbolId) ?? l.name : l.name);
    if (surface && name && l.symbolId && l.fileId) components.push({ surface_id: surface, name, kind: "layout", file_id: l.fileId, symbol_id: l.symbolId });
  }
  const componentIds = await sync(q, SPECS.components, allSurfaces.length ? await load(q, SPECS.components, "surface_id = ANY($1::uuid[])", [allSurfaces]) : [], components, writes);
  report.components = componentIds.size;

  // 3. Routes (pages et redirections).
  const routeRows: Row[] = [];
  for (const r of model.routes) {
    const surface = sid(r.surface);
    if (!surface) continue;
    const screenName = r.screenId ? name200(input.symbolName(r.screenId) ?? r.screenName) : name200(r.screenName);
    const screenComponent = r.role === "page" && r.screenId && r.screenFileId && screenName ? componentIds.get(componentKey(r.surface, screenName, r.screenFileId)) ?? null : null;
    routeRows.push({
      surface_id: surface,
      path: safePath(r.path),
      name: screenName,
      file_id: r.screenFileId,
      auth_required: r.authRequired,
      roles_required: r.permissions,
      screen_component_id: screenComponent,
      declared_file_id: r.declFileId,
      declared_line: Math.max(1, r.declLine),
      role: r.role,
      redirect_to: r.redirect ? safePath(r.redirect) : null,
      guards: r.guards.map((g) => ({ name: name200(g.name) ?? "?", kind: g.kind, source: g.source, values: g.values, auth: g.auth })),
      layouts: r.layouts.map((l) => name200(l) ?? "?"),
      lazy: r.lazy,
    });
  }
  const routeIds = await sync(q, SPECS.routes, allSurfaces.length ? await load(q, SPECS.routes, "surface_id = ANY($1::uuid[])", [allSurfaces]) : [], routeRows, writes);
  const routeId = (key: string) => {
    const [surface, path] = key.split("\u0000");
    return routeIds.get(keyOf(SPECS.routes, { surface_id: sid(surface), path: safePath(path) })) ?? null;
  };
  report.routes = routeIds.size;
  const endpointId = (i: number) => {
    const e = input.endpoints[i];
    return e ? input.endpointIds.get(endpointKey(e)) ?? null : null;
  };

  // 4. Appels des frontends (API ou navigation) ; un appel d'API sans endpoint reste (zone inconnue).
  const calls: Row[] = [];
  for (const c of model.calls) {
    const base = { project_id: projectId, surface_id: c.surface ? sid(c.surface) ?? null : null, symbol_id: c.symbolId, file_id: c.fileId, line: Math.max(1, c.line), kind: c.kind, callee: name200(c.callee) ?? "?", method: c.method && /^[A-Z]{3,7}$/.test(c.method) ? c.method : null, path_pattern: safePath(c.pattern, 300), match: c.match };
    if (c.kind === "api") {
      const ids = c.endpoints.map(endpointId).filter((x): x is string => !!x);
      if (!ids.length) calls.push({ ...base, endpoint_id: null, target_route_id: null, match: ["unmatched"] });
      for (const id of ids) calls.push({ ...base, endpoint_id: id, target_route_id: null });
    } else {
      const ids = c.routes.map(routeId).filter((x): x is string => !!x);
      if (!ids.length) calls.push({ ...base, endpoint_id: null, target_route_id: null, match: ["unmatched"] });
      for (const id of ids) calls.push({ ...base, endpoint_id: null, target_route_id: id });
    }
  }
  const callIds = await sync(
    q,
    SPECS.calls,
    await load(q, SPECS.calls, "project_id = $1 AND EXISTS (SELECT 1 FROM soulbah.code_files f WHERE f.id = file_id AND f.repository_id = ANY($2::uuid[]))", [projectId, input.repositoryIds]),
    calls,
    writes,
  );
  report.calls = callIds.size;

  // 5. Liens écran → endpoint (preuve : appel, chaîne depuis l'écran) et navigations écran → route.
  const allRoutes = [...routeIds.values()];
  const evidence = (via: string[], path: string, line: number) => {
    const names = via.map((id) => input.symbolName(id) ?? "?");
    return (cleanText(`${names.join(" → ")} (${path}:${line})`, 2000) ?? `${path}:${line}`).slice(0, 2000);
  };
  const links: Row[] = [];
  for (const l of model.links) {
    const route = routeId(l.route);
    const endpoint = endpointId(l.endpoint);
    const call = model.calls[l.call];
    if (!route || !endpoint || !call) continue;
    links.push({ endpoint_id: endpoint, action_id: null, component_id: null, route_id: route, evidence: evidence(l.via, call.path, call.line), call_symbol_id: call.symbolId, line: Math.max(1, call.line), method: input.endpoints[l.endpoint]?.method && /^[A-Z]{3,7}$/.test(input.endpoints[l.endpoint].method) ? input.endpoints[l.endpoint].method : null, match: call.match, via: l.via });
  }
  const linkIds = await sync(q, SPECS.links, allRoutes.length ? await load(q, SPECS.links, "route_id = ANY($1::uuid[]) AND action_id IS NULL AND component_id IS NULL", [allRoutes]) : [], links, writes);
  report.links = linkIds.size;
  const navs: Row[] = [];
  for (const n of model.navigations) {
    const route = routeId(n.route);
    const target = routeId(n.target);
    const call = model.calls[n.call];
    if (!route || !target || !call) continue;
    navs.push({ route_id: route, component_id: null, name: safePath(n.target.split("\u0000")[1] ?? "/", 200), kind: "link", label: null, permission: null, target_route_id: target, symbol_id: call.symbolId, line: Math.max(1, call.line), via: n.via });
  }
  const navIds = await sync(q, SPECS.navigations, allRoutes.length ? await load(q, SPECS.navigations, "route_id = ANY($1::uuid[]) AND target_route_id IS NOT NULL", [allRoutes]) : [], navs, writes);
  report.navigations = navIds.size;
  return report;
}

export { routeKey };
