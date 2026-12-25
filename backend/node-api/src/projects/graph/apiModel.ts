// CC LOT 4 — API Intelligence : endpoints d'un projet (méthode + chemin COMPLET), calculés depuis l'index du code.
//
// Chemin complet = préfixes des montages qui mènent au plugin propriétaire de la route (« app.register(async (v1) =>
// { v1.register(postsRoutes) }, { prefix: '/v1' }) », « app.include_router(router) ») + préfixe du routeur
// (FastAPI « APIRouter(prefix='/internal/rank') ») + préfixe lexical (receveur d'un plugin écrit sur place) + chemin
// de la route. Un plugin monté à plusieurs endroits donne plusieurs endpoints ; un plugin jamais monté est une
// racine (chemin tel qu'écrit). Les cibles des montages sont résolues comme les appels (imports, ré-exports).
//
// Authentification : déclarée par les options de la route (TypeScript : « g.auth », « preHandler: [authenticate] »)
// ou par les dépendances FastAPI (route et routeur : « Depends(require_internal_key) ») ; null si rien n'est reconnu.
import { joinRoutePath } from "../codeIndex/tsExtractor.js";
import { MODULE_LOCAL, type RouteMount } from "../codeIndex/types.js";
import type { IndexedFile, SymbolResolver } from "../codeIndex/resolve.js";

export type ApiMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS" | "HEAD" | "ANY" | "SUBSCRIBE";
const METHODS: Record<string, ApiMethod> = { GET: "GET", POST: "POST", PUT: "PUT", PATCH: "PATCH", DELETE: "DELETE", OPTIONS: "OPTIONS", HEAD: "HEAD", ALL: "ANY", ANY: "ANY", WS: "SUBSCRIBE" };
/** Dépendance FastAPI qui exige une identité (clé interne, jeton, utilisateur courant…). */
const PY_AUTH_DEP = /(auth|current_user|require|verify|token|api_?key|internal_key|login|admin|permission)/i;
/** Dépendance d'accès aux données (session de base, connexion) : n'exige AUCUNE identité. */
const PY_DATA_DEP = /^(get_)?(async_)?(db|session|db_session|database|conn|connection|pool|engine|repo|repository)$/i;
const MAX_PREFIXES = 10;
const MAX_MOUNT_DEPTH = 8;
/** Travail total du calcul des préfixes (préfixes combinés), tous symboles confondus. */
const MAX_PREFIX_WORK = 200_000;

export interface ComponentRef {
  id: string;
  name: string;
  repositoryId: string | null;
  path: string | null;
}

export interface EndpointModel {
  service: string;
  componentId: string | null;
  method: ApiMethod;
  path: string;
  handlerId: string;
  auth: boolean | null;
  rateLimited: boolean | null;
  repositoryId: string;
  file: string;
  line: number;
}

export interface ApiModel {
  services: { name: string; componentId: string | null }[];
  endpoints: EndpointModel[];
  stats: { routes: number; endpoints: number; mounts: number; mounts_resolved: number; duplicates: number; unmounted_roots: number };
}

interface RouteMeta {
  method?: unknown;
  path?: unknown;
  prefix?: unknown;
  receiver?: unknown;
  auth?: unknown;
  rate_limited?: unknown;
  deps?: unknown;
}

const strOr = (v: unknown, d = "") => (typeof v === "string" ? v : d);

/** Composant (le plus précis) qui contient un fichier ; sinon le dépôt. */
function serviceOf(file: IndexedFile, components: ComponentRef[]): { name: string; componentId: string | null } {
  let best: ComponentRef | null = null;
  for (const c of components) {
    if (c.repositoryId !== file.repositoryId) continue;
    const p = (c.path ?? "").replace(/^\.?\/?/, "").replace(/\/+$/, "");
    if (p && !file.path.startsWith(`${p}/`)) continue;
    if (!best || (p.length > (best.path ?? "").length)) best = c;
  }
  return best ? { name: best.name.slice(0, 200), componentId: best.id } : { name: file.repositoryName.slice(0, 200), componentId: null };
}

export function buildApiModel(files: IndexedFile[], resolver: SymbolResolver, components: ComponentRef[]): ApiModel {
  const stats = { routes: 0, endpoints: 0, mounts: 0, mounts_resolved: 0, duplicates: 0, unmounted_roots: 0 };
  // 1. Montages résolus : symbole monté → (préfixe, symbole d'où il est monté). Parent de chaque symbole : un
  //    montage fait dans une fonction locale d'un plugin hérite des préfixes du plugin.
  const mountsByTarget = new Map<string, { prefix: string; fromId: string }[]>();
  const parentOf = new Map<string, string>();
  for (const f of files) {
    for (const s of f.extraction?.symbols ?? []) {
      const id = f.symbolIds.get(s.local);
      const parent = s.parent ? f.symbolIds.get(s.parent) : undefined;
      if (id && parent && parent !== id) parentOf.set(id, parent);
    }
    const module = f.extraction?.symbols.find((s) => s.local === MODULE_LOCAL);
    const mounts = (module?.meta?.mounts as RouteMount[] | undefined) ?? [];
    for (const m of mounts) {
      stats.mounts += 1;
      const target = resolver.resolve(f, { from: m.from, toName: m.target, kind: "reference", line: m.line });
      // Routeur imbriqué : montage fait sur une variable du module (receveur), sinon depuis le symbole qui l'écrit.
      const fromId = (m.receiver ? f.symbolIds.get(m.receiver) : undefined) ?? f.symbolIds.get(m.from) ?? f.symbolIds.get(MODULE_LOCAL);
      if (!target || !fromId) continue;
      stats.mounts_resolved += 1;
      const list = mountsByTarget.get(target) ?? [];
      if (!list.some((x) => x.prefix === m.prefix && x.fromId === fromId)) list.push({ prefix: m.prefix, fromId });
      mountsByTarget.set(target, list);
    }
  }
  // 2. Préfixes complets d'un symbole (lui-même ou son plus proche parent monté). Mémoïsés à TOUTE profondeur, au
  //    plus MAX_PREFIXES par symbole, cycles coupés, budget global : un dépôt hostile (chaîne de plugins montés
  //    chacun k fois) ne peut pas rendre le calcul exponentiel.
  const memo = new Map<string, string[]>();
  let budget = MAX_PREFIX_WORK;
  const mountedOwner = (id0: string): string | null => {
    for (let p: string | undefined = id0, i = 0; p && i <= MAX_MOUNT_DEPTH; p = parentOf.get(p), i++) if (mountsByTarget.has(p)) return p;
    return null;
  };
  const prefixesOf = (id0: string, stack: Set<string>): string[] => {
    const id = mountedOwner(id0);
    if (!id) return [""];
    const cached = memo.get(id);
    if (cached) return cached;
    if (stack.has(id) || stack.size >= MAX_MOUNT_DEPTH || budget <= 0) return [""];
    stack.add(id);
    const out = new Set<string>();
    for (const m of mountsByTarget.get(id)!) {
      if (out.size >= MAX_PREFIXES) break;
      for (const p of prefixesOf(m.fromId, stack)) {
        budget -= 1;
        if (out.size >= MAX_PREFIXES) break;
        out.add(joinRoutePath(p, m.prefix).replace(/^\/$/, ""));
      }
    }
    stack.delete(id);
    const list = [...out];
    memo.set(id, list);
    return list;
  };
  // 3. Routes → endpoints.
  const services = new Map<string, { name: string; componentId: string | null }>();
  const endpoints: EndpointModel[] = [];
  const seen = new Set<string>();
  const sorted = [...files].sort((a, b) => a.repositoryName.localeCompare(b.repositoryName) || a.path.localeCompare(b.path));
  for (const f of sorted) {
    const ex = f.extraction;
    if (!ex) continue;
    const byLocal = new Map(ex.symbols.map((s) => [s.local, s]));
    for (const s of ex.symbols) {
      const route = (s.kind === "route_handler" ? (s.meta?.route as RouteMeta | undefined) : undefined) ?? null;
      const handlerId = f.symbolIds.get(s.local);
      if (!route || !handlerId) continue;
      const method = METHODS[strOr(route.method).toUpperCase()];
      if (!method) continue;
      stats.routes += 1;
      // Propriétaire monté : conteneurs (plugin), variable du routeur (Express, FastAPI), module (export par défaut).
      const owners: string[] = [];
      for (let p = s.parent, i = 0; p && i < 6; p = byLocal.get(p)?.parent ?? null, i++) owners.push(p);
      const receiver = strOr(route.receiver);
      if (receiver && byLocal.has(receiver)) owners.push(receiver);
      owners.push(MODULE_LOCAL);
      let bases = [""];
      let mounted = false;
      for (const o of owners) {
        const id = f.symbolIds.get(o);
        if (id && mountsByTarget.has(id)) {
          bases = prefixesOf(id, new Set());
          mounted = true;
          break;
        }
      }
      if (!mounted) stats.unmounted_roots += 1;
      const router = receiver ? (byLocal.get(receiver)?.meta?.router as { prefix?: unknown; deps?: unknown } | undefined) : undefined;
      const routerPrefix = strOr(router?.prefix);
      const lexical = strOr(route.prefix);
      let auth: boolean | null = typeof route.auth === "boolean" ? route.auth : null;
      if (f.language === "python") {
        const deps = [...(Array.isArray(route.deps) ? route.deps : []), ...(Array.isArray(router?.deps) ? router!.deps : [])].filter((d): d is string => typeof d === "string");
        auth = deps.some((d) => {
          const last = d.split(".").pop() ?? d;
          return !PY_DATA_DEP.test(last) && PY_AUTH_DEP.test(last);
        })
          ? true
          : null;
      }
      const rateLimited = typeof route.rate_limited === "boolean" ? route.rate_limited : null;
      const service = serviceOf(f, components);
      for (const base of bases) {
        const full = joinRoutePath(joinRoutePath(joinRoutePath(base, routerPrefix), lexical), strOr(route.path, "/")).slice(0, 500);
        const key = `${service.name}\u0000${method}\u0000${full}`;
        if (seen.has(key)) {
          stats.duplicates += 1;
          continue;
        }
        seen.add(key);
        services.set(service.name, service);
        endpoints.push({ service: service.name, componentId: service.componentId, method, path: full, handlerId, auth, rateLimited, repositoryId: f.repositoryId, file: f.path, line: s.lineStart });
      }
    }
  }
  stats.endpoints = endpoints.length;
  return { services: [...services.values()], endpoints, stats };
}
