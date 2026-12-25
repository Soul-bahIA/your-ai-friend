// CC LOT 4 — Code Knowledge Graph : analyse d'IMPACT (« si je change cette fonction / cette table, qu'est-ce qui
// casse ? »), hors ligne, depuis la base locale seulement (index du code, graphe des bases et des API).
//
// Le graphe est chargé en mémoire (symboles, références résolues, endpoints, objets des bases) et gardé en cache
// tant que l'index ne change pas (date de la dernière indexation). L'impact est un parcours ARRIÈRE (qui dépend de
// la cible, puis qui dépend de ceux-là…), par catégories :
//   - endpoints : routes dont l'exécution atteint la cible (le parcours s'arrête à la route) ;
//   - code : fonctions et méthodes du code traversées ; fonctions SQL ; vues ;
//   - politiques RLS, déclencheurs, index (arrêts : décrits, pas traversés) ; tables liées par clé étrangère ;
//   - tests (arrêt, listés à part), définitions SQL anciennes ou hors migrations (comptées, jamais traversées).
// Un lien est « certain » (référence résolue par l'index) ou « par nom » (référence non résolue dont le nom est
// celui de la cible : appel d'une méthode sur un objet reçu, appel SQL ambigu entre deux bases) — toujours signalé.
// Rien n'est deviné : ce qui n'est pas dans l'index n'est pas dans l'impact, et les limites sont dites.
import { createHash } from "node:crypto";
import { pool } from "../../db.js";
import { getProject, RegistryError } from "../registry.js";
import { TEST_FILE } from "../codeIndex/types.js";

const MAX_VISITED = 100_000;
const MAX_DEPTH = 40;
const MAX_LISTED = 500;
const CACHE_SIZE = 3;
/** Fonctions et politiques détaillées dans la vue d'ensemble (par catégorie de risque cumulée). */
const OVERVIEW_LISTED = 100;

interface GNode {
  id: string;
  kind: string;
  name: string;
  qualified: string;
  line: number;
  lineEnd: number;
  file: number;
  sqlKind: string | null;
  sqlState: string | null;
  table: string | null;
}
interface GEdge {
  from: string;
  kind: string;
  line: number;
}
interface GFile {
  path: string;
  language: string | null;
  repository: string;
  test: boolean;
}
interface DbTable {
  id: string;
  name: string;
  schema: string;
  kind: string;
  source: string;
  def: string | null;
}
interface DbFunction {
  id: string;
  name: string;
  schema: string;
  args: string;
  source: string;
  def: string | null;
  risk: string;
  exposed: boolean | null;
  securityDefiner: boolean;
}
interface Endpoint {
  method: string;
  path: string;
  service: string;
  auth: boolean | null;
}

export interface ProjectGraph {
  projectId: string;
  version: string;
  loadedMs: number;
  nodes: Map<string, GNode>;
  files: GFile[];
  /** Références résolues, par symbole visé. */
  inEdges: Map<string, GEdge[]>;
  /** Références NON résolues, par dernier segment du nom écrit (minuscules) ; cible SQL dite (fonction, table) ou null. */
  byName: Map<string, (GEdge & { toName: string; targetKind: string | null })[]>;
  endpoints: Map<string, Endpoint[]>;
  tables: DbTable[];
  functions: DbFunction[];
  policies: { tableId: string; name: string; command: string; risk: string; def: string | null }[];
  triggers: { tableId: string; name: string; fn: string | null; enabled: boolean; def: string | null }[];
  relations: { from: string; to: string; name: string | null }[];
  /** Symboles du code (hors SQL, modules et tests) par nom simple (minuscules). */
  codeNames: Map<string, string[]>;
  /** Classe → classes qu'elle étend ou implémente (références résolues « extend » / « implement »). */
  bases: Map<string, string[]>;
  /**
   * Méthodes qui DÉCLARENT une opération sans l'implémenter : méthodes d'un protocole Python (« class X(Protocol) »,
   * typage structurel : l'implémentation n'en hérite pas) et méthodes abstraites (« @abstractmethod »).
   */
  declarations: Set<string>;
  /** Classe d'un fichier par nom qualifié (« fichier\0Classe ») : classOf sans parcourir les homonymes. */
  classes: Map<string, string>;
  /** CC LOT 5 — références résolues, par symbole appelant (parcours avant : gestionnaire d'endpoint → tables). */
  outEdges: Map<string, { to: string; kind: string; line: number }[]>;
}

const cache = new Map<string, ProjectGraph>();

/**
 * Base visible : déclarée à la main (sans dépôt) ou relevée dans un dépôt TOUJOURS autorisé (un dépôt archivé ou
 * retiré n'est plus consulté, ses bases non plus). Alias attendu : « so ».
 */
const SOURCE_VISIBLE = `(so.repository_id IS NULL OR EXISTS (SELECT 1 FROM soulbah.project_repositories vr WHERE vr.id = so.repository_id AND vr.authorized))`;
/** Endpoint visible : son gestionnaire est un symbole d'un fichier d'un dépôt autorisé. Alias attendu : « e ». */
const ENDPOINT_VISIBLE = `EXISTS (SELECT 1 FROM soulbah.code_symbols vs JOIN soulbah.code_files vf ON vf.id = vs.file_id
  JOIN soulbah.project_repositories vr ON vr.id = vf.repository_id AND vr.authorized WHERE vs.id = e.handler_symbol_id)`;

/** Version du graphe : dernière indexation ET ensemble des dépôts autorisés (un dépôt retiré n'est plus servi). */
async function indexVersion(projectId: string): Promise<string> {
  const r = await pool.query(
    `SELECT coalesce(max(s.last_full_index_at)::text, '') AS v, count(s.*)::int AS n,
            (SELECT coalesce(string_agg(r2.id::text, ',' ORDER BY r2.id), '') FROM soulbah.project_repositories r2 WHERE r2.project_id = $1 AND r2.authorized) AS repos
     FROM soulbah.code_index_state s JOIN soulbah.project_repositories r ON r.id = s.repository_id AND r.authorized WHERE r.project_id = $1`,
    [projectId],
  );
  return `${r.rows[0].v}|${r.rows[0].n}|${createHash("sha256").update(String(r.rows[0].repos)).digest("hex").slice(0, 16)}`;
}

/** Graphe du projet (chargé depuis la base locale, gardé tant que l'index n'a pas changé). */
export async function loadGraph(projectId: string): Promise<ProjectGraph> {
  const version = await indexVersion(projectId);
  const hit = cache.get(projectId);
  if (hit && hit.version === version) return hit;
  const t0 = Date.now();
  const files = (
    await pool.query(
      `SELECT f.id, f.path, f.language, rp.name AS repository FROM soulbah.code_files f
       JOIN soulbah.project_repositories rp ON rp.id = f.repository_id AND rp.authorized WHERE f.project_id = $1`,
      [projectId],
    )
  ).rows as { id: string; path: string; language: string | null; repository: string }[];
  const fileIdx = new Map<string, number>();
  const gfiles: GFile[] = files.map((f, i) => {
    fileIdx.set(f.id, i);
    return { path: f.path, language: f.language, repository: f.repository, test: TEST_FILE.test(f.path) };
  });
  const symbols = (
    await pool.query(
      `SELECT id, file_id, kind, name, qualified_name, line_start, line_end, metadata->>'sql_kind' AS sql_kind,
              metadata->>'sql_state' AS sql_state, metadata->>'table' AS sql_table
       FROM soulbah.code_symbols WHERE project_id = $1`,
      [projectId],
    )
  ).rows as { id: string; file_id: string; kind: string; name: string; qualified_name: string; line_start: number; line_end: number | null; sql_kind: string | null; sql_state: string | null; sql_table: string | null }[];
  const nodes = new Map<string, GNode>();
  const codeNames = new Map<string, string[]>();
  const classes = new Map<string, string>();
  for (const s of symbols) {
    const file = fileIdx.get(s.file_id);
    if (file === undefined) continue; // dépôt non autorisé
    nodes.set(s.id, { id: s.id, kind: s.kind, name: s.name, qualified: s.qualified_name, line: s.line_start, lineEnd: s.line_end ?? s.line_start, file, sqlKind: s.sql_kind, sqlState: s.sql_state, table: s.sql_table });
    if (s.kind === "class" && !classes.has(`${file}\u0000${s.qualified_name}`)) classes.set(`${file}\u0000${s.qualified_name}`, s.id);
    if (gfiles[file].language !== "sql" && s.kind !== "module" && !gfiles[file].test) {
      const l = codeNames.get(s.name.toLowerCase()) ?? [];
      l.push(s.id);
      codeNames.set(s.name.toLowerCase(), l);
    }
  }
  const refs = (await pool.query("SELECT from_symbol_id, to_symbol_id, to_name, kind, line, target_kind FROM soulbah.code_references WHERE project_id = $1", [projectId])).rows as { from_symbol_id: string; to_symbol_id: string | null; to_name: string; kind: string; line: number; target_kind: string | null }[];
  const inEdges = new Map<string, GEdge[]>();
  const outEdges = new Map<string, { to: string; kind: string; line: number }[]>();
  const byName = new Map<string, (GEdge & { toName: string; targetKind: string | null })[]>();
  const bases = new Map<string, string[]>();
  const protocols = new Set<string>();
  const abstract = new Set<string>();
  for (const r of refs) {
    if (!nodes.has(r.from_symbol_id)) continue;
    if (r.to_symbol_id) {
      if (!nodes.has(r.to_symbol_id)) continue;
      if (r.kind === "extend" || r.kind === "implement") bases.set(r.from_symbol_id, [...(bases.get(r.from_symbol_id) ?? []), r.to_symbol_id]);
      const l = inEdges.get(r.to_symbol_id) ?? [];
      l.push({ from: r.from_symbol_id, kind: r.kind, line: r.line });
      inEdges.set(r.to_symbol_id, l);
      const o = outEdges.get(r.from_symbol_id) ?? [];
      o.push({ to: r.to_symbol_id, kind: r.kind, line: r.line });
      outEdges.set(r.from_symbol_id, o);
    } else {
      const last = (r.to_name.split(".").pop() ?? r.to_name).toLowerCase();
      // Bibliothèque standard, jamais résolue : « typing.Protocol » et « abc.abstractmethod ».
      if (r.kind === "extend" && last === "protocol") protocols.add(r.from_symbol_id);
      if (r.kind === "decorate" && last === "abstractmethod") abstract.add(r.from_symbol_id);
      const l = byName.get(last) ?? [];
      l.push({ from: r.from_symbol_id, kind: r.kind, line: r.line, toName: r.to_name, targetKind: r.target_kind });
      byName.set(last, l);
    }
  }
  const endpoints = new Map<string, Endpoint[]>();
  for (const e of (
    await pool.query(
      `SELECT e.method, e.path, e.handler_symbol_id, e.auth_required, sv.name AS service FROM soulbah.api_endpoints e
       JOIN soulbah.api_services sv ON sv.id = e.service_id WHERE sv.project_id = $1 AND e.handler_symbol_id IS NOT NULL ORDER BY e.path, e.method`,
      [projectId],
    )
  ).rows as { method: string; path: string; handler_symbol_id: string; auth_required: boolean | null; service: string }[]) {
    const l = endpoints.get(e.handler_symbol_id) ?? [];
    l.push({ method: e.method, path: e.path, service: e.service, auth: e.auth_required });
    endpoints.set(e.handler_symbol_id, l);
  }
  const SRC = `JOIN soulbah.db_schemas sc ON sc.id = x.schema_id JOIN soulbah.db_sources so ON so.id = sc.source_id AND so.project_id = $1 AND ${SOURCE_VISIBLE}`;
  const tables = ((await pool.query(`SELECT x.id, x.name, sc.name AS schema, x.kind, so.name AS source, x.definition_symbol_id AS def FROM soulbah.db_tables x ${SRC}`, [projectId])).rows as DbTable[]);
  const functions = (
    (await pool.query(`SELECT x.id, x.name, sc.name AS schema, x.args, so.name AS source, x.definition_symbol_id AS def, x.risk, x.exposed_via_api AS exposed, x.security_definer AS "securityDefiner" FROM soulbah.db_functions x ${SRC}`, [projectId])).rows as DbFunction[]
  );
  const tableIds = tables.map((t) => t.id);
  const policies = tableIds.length ? ((await pool.query(`SELECT table_id AS "tableId", name, command, risk, definition_symbol_id AS def FROM soulbah.db_policies WHERE table_id = ANY($1::uuid[])`, [tableIds])).rows as ProjectGraph["policies"]) : [];
  const triggers = tableIds.length ? ((await pool.query(`SELECT table_id AS "tableId", name, function_name AS fn, enabled, definition_symbol_id AS def FROM soulbah.db_triggers WHERE table_id = ANY($1::uuid[])`, [tableIds])).rows as ProjectGraph["triggers"]) : [];
  const relations = tableIds.length ? ((await pool.query(`SELECT from_table_id AS "from", to_table_id AS "to", name FROM soulbah.db_relations WHERE to_table_id = ANY($1::uuid[])`, [tableIds])).rows as ProjectGraph["relations"]) : [];
  const g: ProjectGraph = { projectId, version, loadedMs: Date.now() - t0, nodes, files: gfiles, inEdges, byName, endpoints, tables, functions, policies, triggers, relations, codeNames, bases, declarations: abstract, classes, outEdges };
  if (protocols.size) for (const n of nodes.values()) if (n.kind === "method" && !abstract.has(n.id)) {
    const c = classOf(g, n);
    if (c && protocols.has(c.id)) abstract.add(n.id);
  }
  cache.delete(projectId);
  cache.set(projectId, g);
  while (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
  return g;
}

// --- cible ----------------------------------------------------------------------------------------------------

export interface ImpactQuery {
  /** « function » (fonction ou méthode du code, ou fonction SQL), « table » (table ou vue), « symbol » (identifiant). */
  kind?: "function" | "table" | "symbol";
  name?: string;
  /** Base (nom ou mot de son nom : « base1 ») pour une table ou une fonction SQL. */
  source?: string;
  /** Fichier (chemin ou fin de chemin) pour une fonction du code. */
  file?: string;
  line?: number;
  symbol?: string;
}

export interface Candidate {
  kind: "code" | "sql_function" | "table";
  label: string;
  /** Nom à reposer tel quel (« schéma.nom » d'une table ou d'une fonction SQL, nom qualifié du code). */
  name: string;
  symbol: string | null;
  file: string | null;
  line: number | null;
  source: string | null;
}

interface Target {
  kind: "code" | "sql_function" | "table";
  label: string;
  /** Symboles visés (une fonction SQL surchargée : toutes ses définitions actuelles dans la base). */
  ids: string[];
  /** Nom simple (minuscules) pour les liens « par nom ». */
  name: string;
  qualified: string | null;
  source: string | null;
  tableIds: string[];
  file: string | null;
  line: number | null;
}

const sourceMatches = (source: string, wanted: string) => {
  const s = source.toLowerCase();
  const w = wanted.toLowerCase();
  return s === w || s.split(/[^a-z0-9]+/).includes(w) || s.startsWith(w);
};

function codeLabel(g: ProjectGraph, n: GNode): string {
  if (n.sqlKind) return `${n.sqlKind} ${n.qualified}`;
  return n.qualified === "<module>" ? g.files[n.file].path : n.qualified;
}

/** Pourquoi une cible n'est pas rendue : nom absent, ou présent seulement HORS de la base demandée. */
export type TargetNote = "other_source" | null;

const codeTarget = (g: ProjectGraph, n: GNode): Target => ({ kind: "code", label: codeLabel(g, n), ids: [n.id], name: n.name.toLowerCase(), qualified: n.qualified, source: null, tableIds: [], file: g.files[n.file].path, line: n.line });
const codeCandidate = (g: ProjectGraph, n: GNode): Candidate => ({ kind: "code", label: codeLabel(g, n), name: n.qualified, symbol: n.id, file: g.files[n.file].path, line: n.line, source: null });

/** Cible d'une analyse ; plusieurs possibles : la liste est rendue (jamais de choix au hasard). */
export function resolveTarget(g: ProjectGraph, q: ImpactQuery): { target: Target | null; candidates: Candidate[]; note?: TargetNote } {
  if (q.symbol) {
    const n = g.nodes.get(q.symbol);
    if (!n) return { target: null, candidates: [] };
    const table = g.tables.find((t) => t.def === n.id);
    if (table) return targetOfTables(g, [table]);
    const fns = g.functions.filter((f) => f.def === n.id);
    // Fonction SQL choisie parmi les candidats : TOUTES ses surcharges de la même base (comme une question par nom).
    if (fns.length) return targetOfFunctions(g, g.functions.filter((f) => fns.some((x) => x.source === f.source && x.schema === f.schema && x.name === f.name)));
    return { target: codeTarget(g, n), candidates: [] };
  }
  const name = (q.name ?? "").trim();
  if (!name) return { target: null, candidates: [] };
  const lower = name.toLowerCase();
  const parts = lower.split(".");
  const simple = parts[parts.length - 1];
  const schema = parts.length >= 2 ? parts[parts.length - 2] : null;
  // Base demandée : nom exact d'abord ; sinon un mot du nom (« base1 » pour « base1-coeur »).
  const inSource = <T extends { source: string }>(list: T[]) => {
    if (!q.source) return list;
    const exact = list.filter((x) => x.source.toLowerCase() === q.source!.toLowerCase());
    return exact.length ? exact : list.filter((x) => sourceMatches(x.source, q.source!));
  };
  // Présent ailleurs que dans la base demandée : les définitions des autres bases sont proposées, et c'est dit.
  const elsewhere = <T,>(all: T[], toCandidates: (l: T[]) => Candidate[]) => (q.source && all.length ? { target: null, candidates: toCandidates(all), note: "other_source" as const } : null);
  if (q.kind === "table" || (!q.kind && !q.file)) {
    const all = g.tables.filter((t) => t.name.toLowerCase() === simple && (!schema || t.schema.toLowerCase() === schema));
    const tables = inSource(all);
    if (tables.length) return targetOfTables(g, tables);
    if (q.kind === "table") return elsewhere(all, (l) => tableCandidates(g, l)) ?? { target: null, candidates: [] };
  }
  // Fonction ou méthode du code : nom simple ou qualifié (« Classe.methode »), fichier et ligne pour départager.
  let found = [...g.nodes.values()].filter((n) => (n.name.toLowerCase() === lower || n.qualified.toLowerCase() === lower || n.qualified.toLowerCase().endsWith(`.${lower}`)) && !n.sqlKind && n.kind !== "module");
  if (q.file) {
    const f = q.file.replace(/\\/g, "/").toLowerCase();
    found = found.filter((n) => {
      const p = g.files[n.file].path.toLowerCase();
      return p === f || p.endsWith(`/${f}`);
    });
  }
  if (q.line && found.length > 1) {
    const within = found.filter((n) => n.line <= q.line! && q.line! <= n.lineEnd);
    if (within.length) found = [within.sort((a, b) => a.lineEnd - a.line - (b.lineEnd - b.line))[0]];
  }
  if (!q.file) {
    const allFns = g.functions.filter((f) => f.name.toLowerCase() === simple && (!schema || f.schema.toLowerCase() === schema));
    const fns = inSource(allFns);
    // Une base demandée vise le SQL ; sans base, une fonction SQL et une fonction du code de même nom sont proposées
    // ensemble (aucune n'en masque une autre).
    if (fns.length && (q.source || !found.length)) return targetOfFunctions(g, fns);
    if (fns.length) return { target: null, candidates: [...functionCandidates(g, fns), ...found.slice(0, 50).map((n) => codeCandidate(g, n))] };
    if (q.source) return elsewhere(allFns, (l) => functionCandidates(g, l)) ?? { target: null, candidates: [] };
  }
  if (found.length === 1) return { target: codeTarget(g, found[0]), candidates: [] };
  return { target: null, candidates: found.slice(0, 50).map((n) => codeCandidate(g, n)) };
}

const defWhere = (g: ProjectGraph, def: string | null) => {
  const n = def ? g.nodes.get(def) : undefined;
  return { file: n ? g.files[n.file].path : null, line: n?.line ?? null };
};

function tableCandidates(g: ProjectGraph, tables: DbTable[]): Candidate[] {
  return tables.slice(0, 50).map((t) => ({ kind: "table", label: `${t.schema}.${t.name} (${t.source})`, name: `${t.schema}.${t.name}`, symbol: t.def, ...defWhere(g, t.def), source: t.source }));
}

function functionGroups(fns: DbFunction[]): DbFunction[][] {
  const groups = new Map<string, DbFunction[]>();
  for (const f of fns) {
    const k = `${f.source}\u0000${f.schema}.${f.name}`;
    groups.set(k, [...(groups.get(k) ?? []), f]);
  }
  return [...groups.values()];
}

function functionCandidates(g: ProjectGraph, fns: DbFunction[]): Candidate[] {
  return functionGroups(fns)
    .slice(0, 50)
    .map((l) => {
      const withDef = l.find((f) => f.def) ?? l[0];
      return { kind: "sql_function", label: `${l[0].schema}.${l[0].name}${l.length > 1 ? ` (${l.length} surcharges)` : ""} (${l[0].source})`, name: `${l[0].schema}.${l[0].name}`, symbol: withDef.def, ...defWhere(g, withDef.def), source: l[0].source };
    });
}

function targetOfTables(g: ProjectGraph, tables: DbTable[]): { target: Target | null; candidates: Candidate[] } {
  const groups = new Map(tables.map((t) => [`${t.source}\u0000${t.schema}.${t.name}`, t]));
  if (groups.size > 1) return { target: null, candidates: tableCandidates(g, tables) };
  const t = tables[0];
  const w = defWhere(g, t.def);
  return { target: { kind: "table", label: `${t.kind === "table" ? "table" : t.kind} ${t.schema}.${t.name} (${t.source})`, ids: t.def ? [t.def] : [], name: t.name.toLowerCase(), qualified: `${t.schema}.${t.name}`.toLowerCase(), source: t.source, tableIds: [t.id], file: w.file, line: w.line }, candidates: [] };
}

function targetOfFunctions(g: ProjectGraph, fns: DbFunction[]): { target: Target | null; candidates: Candidate[] } {
  // Surcharges d'une même fonction dans une même base : une seule cible.
  const groups = functionGroups(fns);
  if (groups.length > 1) return { target: null, candidates: functionCandidates(g, fns) };
  const l = groups[0];
  const w = defWhere(g, (l.find((f) => f.def) ?? l[0]).def);
  return {
    target: { kind: "sql_function", label: `fonction ${l[0].schema}.${l[0].name}${l.length > 1 ? ` (${l.length} surcharges)` : ""} (${l[0].source})`, ids: l.map((f) => f.def).filter((x): x is string => !!x), name: l[0].name.toLowerCase(), qualified: `${l[0].schema}.${l[0].name}`.toLowerCase(), source: l[0].source, tableIds: [], file: w.file, line: w.line },
    candidates: [],
  };
}

// --- impact ---------------------------------------------------------------------------------------------------

export interface ImpactItem {
  id: string;
  label: string;
  kind: string;
  file: string;
  line: number;
  depth: number;
  certain: boolean;
  /** Chemin de dépendance, de cet élément vers la cible (exclue). */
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
export interface ImpactResult {
  target: Omit<Target, "ids" | "tableIds" | "name"> & { definitions: number };
  endpoints: ImpactEndpoint[];
  /** Dépendants directs (un pas), toutes catégories. */
  direct: ImpactItem[];
  code: ImpactItem[];
  sql_functions: ImpactItem[];
  views: ImpactItem[];
  policies: { name: string; table: string; command: string | null; risk: string | null; file: string | null; line: number | null; certain: boolean; on_target: boolean }[];
  triggers: { name: string; table: string; function: string | null; file: string | null; line: number | null; certain: boolean; on_target: boolean }[];
  referencing_tables: { name: string; source: string; via: string | null }[];
  /** Tables dont une valeur par défaut, une contrainte ou une colonne générée appelle la cible (fonction). */
  tables_using: ImpactItem[];
  indexes: number;
  tests: ImpactItem[];
  /** Nombres COMPLETS par catégorie (les listes sont coupées à MAX_LISTED éléments). */
  totals: Record<"endpoints" | "direct" | "code" | "sql_functions" | "views" | "policies" | "triggers" | "referencing_tables" | "tables_using" | "tests", number>;
  /** Définitions SQL anciennes (redéfinies, supprimées) ou hors migrations qui visaient la cible : jamais traversées. */
  history: number;
  /** Instructions de migration (DDL) qui visent la cible : historique, pas un dépendant. */
  migrations: number;
  stats: { visited: number; max_depth: number; truncated: boolean; by_name_links: number; ms: number; graph_ms: number };
}

const STOP_SQL_KINDS = new Set(["policy", "trigger", "index"]);

type Category = "endpoint" | "code" | "sql_function" | "view" | "policy" | "trigger" | "index" | "fk_table" | "test" | "history" | "migration";

function categoryOf(g: ProjectGraph, n: GNode): Category {
  const f = g.files[n.file];
  if (f.test) return "test";
  if (n.kind === "migration") return "migration";
  if (n.sqlState === "superseded" || n.sqlState === "dropped" || n.sqlState === "outside") return "history";
  if (n.kind === "route_handler") return "endpoint";
  if (n.sqlKind && STOP_SQL_KINDS.has(n.sqlKind)) return n.sqlKind as Category;
  if (n.kind === "sql_table") return n.sqlKind === "view" ? "view" : "fk_table";
  if (n.kind === "sql_function") return "sql_function";
  return "code";
}

/** Catégories traversées (leurs dépendants sont eux aussi touchés) ; les autres sont des arrêts. */
const TRAVERSED = new Set<Category>(["code", "sql_function", "view"]);

/** Classe d'une méthode (« Classe.m » → symbole « Classe » du même fichier). */
function classOf(g: ProjectGraph, n: GNode): GNode | null {
  if (n.kind !== "method") return null;
  const owner = n.qualified.slice(0, n.qualified.lastIndexOf("."));
  if (!owner) return null;
  const id = g.classes.get(`${n.file}\u0000${owner}`);
  return id ? (g.nodes.get(id) ?? null) : null;
}

/** Ancêtres d'une classe (étend / implémente), transitivement, bornés. */
function ancestors(g: ProjectGraph, id: string): Set<string> {
  const out = new Set<string>();
  const queue = [id];
  for (let i = 0; i < queue.length && i < 50; i++) for (const b of g.bases.get(queue[i]) ?? []) if (!out.has(b)) (out.add(b), queue.push(b));
  return out;
}

/**
 * Le nom de la cible désigne-t-il SANS AMBIGUÏTÉ une même opération ? Oui s'il n'a qu'une implémentation dans le code
 * (hors tests ; une déclaration de protocole ou abstraite n'en est pas une), ou si toutes ses implémentations sont des
 * méthodes d'une même hiérarchie de classes que la cible (classe de base, implémentation, sous-classe : l'appel
 * « repo.m() » sur un objet reçu vise l'une d'elles).
 */
function distinctiveName(g: ProjectGraph, t: Target): boolean {
  const defs = (g.codeNames.get(t.name) ?? []).filter((id) => !g.declarations.has(id));
  // La seule implémentation doit être LA cible (une cible de test, ou une déclaration, ne capte pas les appels d'une
  // autre implémentation).
  if (defs.length <= 1) return defs.length === 0 ? false : defs[0] === t.ids[0];
  const target = g.nodes.get(t.ids[0]);
  const tc = target ? classOf(g, target) : null;
  if (!tc || !defs.includes(t.ids[0])) return false;
  const up = ancestors(g, tc.id);
  return defs.every((id) => {
    if (id === tc.id || t.ids.includes(id)) return true;
    const c = classOf(g, g.nodes.get(id)!);
    return !!c && (c.id === tc.id || up.has(c.id) || ancestors(g, c.id).has(tc.id));
  });
}

/** Liens « par nom » vers la cible : références non résolues dont le nom écrit est celui de la cible. */
function byNameEdges(g: ProjectGraph, t: Target): GEdge[] {
  const out: GEdge[] = [];
  if (t.kind === "code") {
    // Appel par nom seulement vers une MÉTHODE de classe au nom distinctif (« self.repo.m() » sur un objet reçu) : une
    // fonction libre se résout par son import, un appel non résolu de même nom vise autre chose.
    const target = g.nodes.get(t.ids[0]);
    if (!target || !classOf(g, target) || !distinctiveName(g, t)) return out;
  }
  if (t.kind === "code") {
    // Appels résolus vers la MÊME méthode d'une classe de base (interface, protocole) : ils peuvent viser la cible.
    const target = g.nodes.get(t.ids[0]);
    const tc = target ? classOf(g, target) : null;
    if (tc) {
      const up = ancestors(g, tc.id);
      for (const id of g.codeNames.get(t.name) ?? []) {
        const c = classOf(g, g.nodes.get(id)!);
        if (c && up.has(c.id)) out.push(...(g.inEdges.get(id) ?? []).filter((e) => e.kind === "call"));
      }
    }
  }
  for (const e of g.byName.get(t.name) ?? []) {
    const written = e.toName.toLowerCase();
    if (t.kind === "sql_function") {
      // Appel SQL seulement (RPC, SQL d'une chaîne, corps SQL) : un appel du code de même nom n'en est pas un.
      if (e.kind === "call" && e.targetKind === "sql_function" && (written === t.name || written === t.qualified)) out.push(e);
    } else if (t.kind === "table") {
      // Lecture ou écriture SQL de la table (pas une simple mention : « settings » d'un framework n'est pas la table).
      if ((e.kind === "read" || e.kind === "write") && e.targetKind === "sql_table" && (written === t.name || written === t.qualified)) out.push(e);
    } else {
      // Méthode du code : seulement si son nom est sans ambiguïté (voir distinctiveName).
      if (e.kind === "call" && e.targetKind === null && (written === t.name || written.endsWith(`.${t.name}`))) out.push(e);
    }
  }
  return out;
}

export function impactOf(g: ProjectGraph, t: Target): ImpactResult {
  const t0 = Date.now();
  const targetSet = new Set(t.ids);
  // parent : nœud → nœud plus proche de la cible (chemin d'explication) ; certain : atteint par des liens résolus.
  const parent = new Map<string, string | null>();
  const depth = new Map<string, number>();
  const certain = new Map<string, boolean>();
  let truncated = false;
  let byNameLinks = 0;
  const run = (withByName: boolean) => {
    const queue: string[] = [];
    for (const id of t.ids) {
      if (!depth.has(id)) {
        depth.set(id, 0);
        parent.set(id, null);
        certain.set(id, true);
      }
      queue.push(id);
    }
    const seen = new Set<string>(t.ids);
    const push = (from: string, via: string, isCertain: boolean) => {
      if (seen.has(from)) return;
      seen.add(from);
      if (!depth.has(from)) {
        if (depth.size >= MAX_VISITED) {
          truncated = true;
          return;
        }
        depth.set(from, (depth.get(via) ?? 0) + 1);
        parent.set(from, via);
        certain.set(from, isCertain);
      }
      const n = g.nodes.get(from)!;
      if (TRAVERSED.has(categoryOf(g, n)) && (depth.get(from) ?? 0) < MAX_DEPTH) queue.push(from);
      else if ((depth.get(from) ?? 0) >= MAX_DEPTH) truncated = true;
    };
    for (let i = 0; i < queue.length; i++) {
      const id = queue[i];
      const isCertain = certain.get(id) === true;
      for (const e of g.inEdges.get(id) ?? []) if (!targetSet.has(e.from)) push(e.from, id, isCertain);
      if (withByName && i === 0) {
        for (const e of byNameEdges(g, t)) {
          if (targetSet.has(e.from)) continue;
          byNameLinks += 1;
          push(e.from, id, false);
        }
      }
    }
  };
  run(false); // liens résolus seulement : ce qui est atteint ici est CERTAIN
  run(true); // puis les liens par nom : ce qui n'était pas atteint est « par nom »

  const via = (id: string): string[] => {
    const out: string[] = [];
    for (let p = parent.get(id) ?? null, k = 0; p && !targetSet.has(p) && k < MAX_DEPTH; p = parent.get(p) ?? null, k++) out.push(codeLabel(g, g.nodes.get(p)!));
    return out;
  };
  const item = (id: string): ImpactItem => {
    const n = g.nodes.get(id)!;
    return { id, label: codeLabel(g, n), kind: n.sqlKind ?? n.kind, file: g.files[n.file].path, line: n.line, depth: depth.get(id)!, certain: certain.get(id) === true, via: via(id) };
  };
  const result: ImpactResult = {
    target: { kind: t.kind, label: t.label, qualified: t.qualified, source: t.source, file: t.file, line: t.line, definitions: t.ids.length },
    endpoints: [],
    direct: [],
    code: [],
    sql_functions: [],
    views: [],
    policies: [],
    triggers: [],
    referencing_tables: [],
    tables_using: [],
    indexes: 0,
    tests: [],
    totals: { endpoints: 0, direct: 0, code: 0, sql_functions: 0, views: 0, policies: 0, triggers: 0, referencing_tables: 0, tables_using: 0, tests: 0 },
    history: 0,
    migrations: 0,
    stats: { visited: depth.size, max_depth: 0, truncated, by_name_links: byNameLinks, ms: 0, graph_ms: g.loadedMs },
  };
  const tableName = new Map(g.tables.map((x) => [x.id, `${x.schema}.${x.name}`]));
  const order = [...depth.keys()].filter((id) => !targetSet.has(id)).sort((a, b) => depth.get(a)! - depth.get(b)! || codeLabel(g, g.nodes.get(a)!).localeCompare(codeLabel(g, g.nodes.get(b)!)));
  for (const id of order) {
    const n = g.nodes.get(id)!;
    const d = depth.get(id)!;
    result.stats.max_depth = Math.max(result.stats.max_depth, d);
    const cat = categoryOf(g, n);
    const tot = result.totals;
    if (d === 1 && cat !== "migration" && cat !== "history" && cat !== "test" && tot.direct++ < MAX_LISTED) result.direct.push(item(id));
    switch (cat) {
      case "endpoint":
        for (const e of g.endpoints.get(id) ?? []) result.endpoints.push({ method: e.method, path: e.path, service: e.service, auth: e.auth, certain: certain.get(id) === true, depth: d, handler: n.qualified, file: g.files[n.file].path, via: via(id) });
        if (!g.endpoints.has(id) && tot.code++ < MAX_LISTED) result.code.push(item(id)); // route sans endpoint connu
        break;
      case "code":
        if (tot.code++ < MAX_LISTED) result.code.push(item(id));
        break;
      case "sql_function":
        if (tot.sql_functions++ < MAX_LISTED) result.sql_functions.push(item(id));
        break;
      case "view":
        if (tot.views++ < MAX_LISTED) result.views.push(item(id));
        break;
      case "policy":
        if (tot.policies++ < MAX_LISTED) result.policies.push({ name: n.name, table: n.table ?? "?", command: null, risk: null, file: g.files[n.file].path, line: n.line, certain: certain.get(id) === true, on_target: false });
        break;
      case "trigger":
        if (tot.triggers++ < MAX_LISTED) result.triggers.push({ name: n.name, table: n.table ?? "?", function: null, file: g.files[n.file].path, line: n.line, certain: certain.get(id) === true, on_target: false });
        break;
      case "index":
        result.indexes += 1;
        break;
      case "fk_table":
        // Table atteinte par le parcours : pour une FONCTION visée, c'est qu'une valeur par défaut, une contrainte ou
        // une colonne générée l'appelle (pas une clé étrangère) ; pour une table, les clés sont relues plus bas.
        if (t.kind !== "table" && tot.tables_using++ < MAX_LISTED) result.tables_using.push(item(id));
        break;
      case "test":
        if (tot.tests++ < MAX_LISTED) result.tests.push(item(id));
        break;
      case "history":
        result.history += 1;
        break;
      case "migration":
        result.migrations += 1;
        break;
    }
  }
  // Table : politiques, déclencheurs et tables liées DÉCLARÉS sur elle (graphe des bases, rejeu des migrations).
  if (t.kind === "table") {
    const tid = new Set(t.tableIds);
    const defFile = (def: string | null) => (def && g.nodes.has(def) ? { file: g.files[g.nodes.get(def)!.file].path, line: g.nodes.get(def)!.line } : { file: null, line: null });
    // Fusion avec ce que le parcours a vu (même nom, même fichier) : une table de correspondance, pas une recherche.
    const seenPolicies = new Map(result.policies.map((x) => [`${x.name}\u0000${x.file}`, x]));
    for (const p of g.policies.filter((x) => tid.has(x.tableId))) {
      const where = defFile(p.def);
      const existing = seenPolicies.get(`${p.name}\u0000${where.file}`);
      if (existing) Object.assign(existing, { command: p.command, risk: p.risk, on_target: true });
      else if (result.totals.policies++ < MAX_LISTED) result.policies.push({ name: p.name, table: tableName.get(p.tableId) ?? "?", command: p.command, risk: p.risk, ...where, certain: true, on_target: true });
    }
    const seenTriggers = new Map(result.triggers.map((x) => [`${x.name}\u0000${x.file}`, x]));
    for (const tr of g.triggers.filter((x) => tid.has(x.tableId))) {
      const where = defFile(tr.def);
      const existing = seenTriggers.get(`${tr.name}\u0000${where.file}`);
      if (existing) Object.assign(existing, { function: tr.fn, on_target: true });
      else if (result.totals.triggers++ < MAX_LISTED) result.triggers.push({ name: tr.name, table: tableName.get(tr.tableId) ?? "?", function: tr.fn, ...where, certain: true, on_target: true });
    }
    // Tables liées par clé étrangère : celles du graphe des bases (rejeu des migrations).
    const tablesById = new Map(g.tables.map((x) => [x.id, x]));
    const fromRel = g.relations.filter((r) => tid.has(r.to));
    result.totals.referencing_tables = fromRel.length;
    result.referencing_tables = fromRel.slice(0, MAX_LISTED).map((r) => {
      const ft = tablesById.get(r.from);
      return { name: ft ? `${ft.schema}.${ft.name}` : "?", source: ft?.source ?? "?", via: r.name };
    });
  }
  result.endpoints.sort((a, b) => Number(b.certain) - Number(a.certain) || a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  result.totals.endpoints = result.endpoints.length;
  if (result.endpoints.length > MAX_LISTED) result.endpoints.length = MAX_LISTED;
  result.stats.ms = Date.now() - t0;
  return result;
}

/** Analyse d'impact d'un projet : cible résolue (ou candidats à départager), puis parcours. */
export async function projectImpact(slug: string, q: ImpactQuery): Promise<{ result: ImpactResult | null; candidates: Candidate[]; note: TargetNote }> {
  const project = await getProject(slug);
  if (!project) throw new RegistryError(404, "Projet inconnu");
  const g = await loadGraph(project.id);
  const { target, candidates, note } = resolveTarget(g, q);
  if (!target) return { result: null, candidates, note: note ?? null };
  return { result: impactOf(g, target), candidates: [], note: null };
}

/** Vue d'ensemble : bases (dernier instantané, risques), services et endpoints (authentification déclarée). */
export async function graphOverview(slug: string) {
  const project = await getProject(slug);
  if (!project) throw new RegistryError(404, "Projet inconnu");
  const sources = (
    await pool.query(
      `SELECT so.id, so.name, so.kind, so.migrations_path, rp.name AS repository, so.last_snapshot_at,
              (SELECT object_counts FROM soulbah.db_snapshots sn WHERE sn.source_id = so.id ORDER BY taken_at DESC LIMIT 1) AS counts,
              (SELECT count(*)::int FROM soulbah.db_functions f JOIN soulbah.db_schemas sc ON sc.id = f.schema_id WHERE sc.source_id = so.id AND f.risk = 'risky') AS risky_functions,
              (SELECT count(*)::int FROM soulbah.db_functions f JOIN soulbah.db_schemas sc ON sc.id = f.schema_id WHERE sc.source_id = so.id AND f.risk = 'review') AS review_functions,
              (SELECT count(*)::int FROM soulbah.db_policies p JOIN soulbah.db_tables t ON t.id = p.table_id JOIN soulbah.db_schemas sc ON sc.id = t.schema_id WHERE sc.source_id = so.id AND p.risk = 'risky') AS risky_policies,
              (SELECT count(*)::int FROM soulbah.db_policies p JOIN soulbah.db_tables t ON t.id = p.table_id JOIN soulbah.db_schemas sc ON sc.id = t.schema_id WHERE sc.source_id = so.id AND p.risk = 'review') AS review_policies,
              (SELECT count(*)::int FROM soulbah.db_tables t JOIN soulbah.db_schemas sc ON sc.id = t.schema_id WHERE sc.source_id = so.id AND t.kind = 'table' AND t.rls_enabled IS FALSE) AS tables_without_rls
       FROM soulbah.db_sources so LEFT JOIN soulbah.project_repositories rp ON rp.id = so.repository_id
       WHERE so.project_id = $1 AND ${SOURCE_VISIBLE} ORDER BY so.name`,
      [project.id],
    )
  ).rows;
  const services = (
    await pool.query(
      `SELECT sv.name, count(e.*)::int AS endpoints, count(e.*) FILTER (WHERE e.auth_required)::int AS auth_required,
              count(e.*) FILTER (WHERE e.auth_required = false)::int AS open, count(e.*) FILTER (WHERE e.auth_required IS NULL)::int AS auth_unknown,
              count(e.*) FILTER (WHERE e.rate_limited)::int AS rate_limited
       FROM soulbah.api_services sv JOIN soulbah.api_endpoints e ON e.service_id = sv.id AND ${ENDPOINT_VISIBLE} WHERE sv.project_id = $1 GROUP BY sv.name ORDER BY sv.name`,
      [project.id],
    )
  ).rows;
  const usages = (await pool.query(`SELECT u.kind, count(*)::int AS n FROM soulbah.db_table_usages u JOIN soulbah.db_tables t ON t.id = u.table_id JOIN soulbah.db_schemas sc ON sc.id = t.schema_id JOIN soulbah.db_sources so ON so.id = sc.source_id WHERE so.project_id = $1 AND ${SOURCE_VISIBLE} GROUP BY u.kind`, [project.id])).rows;
  const risky = (
    await pool.query(
      `SELECT so.name AS source, sc.name AS schema, f.name, f.args, f.risk, f.exposed_via_api FROM soulbah.db_functions f
       JOIN soulbah.db_schemas sc ON sc.id = f.schema_id JOIN soulbah.db_sources so ON so.id = sc.source_id
       WHERE so.project_id = $1 AND ${SOURCE_VISIBLE} AND f.risk IN ('risky', 'review') ORDER BY (f.risk = 'risky') DESC, so.name, f.name, f.args LIMIT ${OVERVIEW_LISTED}`,
      [project.id],
    )
  ).rows;
  const riskyPolicies = (
    await pool.query(
      `SELECT so.name AS source, sc.name || '.' || t.name AS "table", p.name, p.command, p.roles, p.risk FROM soulbah.db_policies p
       JOIN soulbah.db_tables t ON t.id = p.table_id JOIN soulbah.db_schemas sc ON sc.id = t.schema_id JOIN soulbah.db_sources so ON so.id = sc.source_id
       WHERE so.project_id = $1 AND ${SOURCE_VISIBLE} AND p.risk IN ('risky', 'review') ORDER BY (p.risk = 'risky') DESC, so.name, t.name, p.name LIMIT ${OVERVIEW_LISTED}`,
      [project.id],
    )
  ).rows;
  // Fonctions et politiques « à risque » puis « à revoir », au plus OVERVIEW_LISTED de chaque (les compteurs par base
  // sont complets) ; `listed_max` dit la coupe.
  return { project: { slug: project.slug, name: project.name }, databases: sources, services, table_usages: usages, risky_functions: risky, policies_to_review: riskyPolicies, listed_max: OVERVIEW_LISTED };
}

/** Endpoints d'un projet (filtre facultatif sur le chemin), avec l'authentification déclarée. */
export async function listEndpoints(slug: string, filter: string | null) {
  const project = await getProject(slug);
  if (!project) throw new RegistryError(404, "Projet inconnu");
  const rows = (
    await pool.query(
      `SELECT sv.name AS service, e.method, e.path, e.auth_required, e.rate_limited, s.qualified_name AS handler, f.path AS file, s.line_start AS line,
              (SELECT count(DISTINCT d.depends_on_id)::int FROM soulbah.api_dependencies d WHERE d.endpoint_id = e.id AND d.depends_on_kind = 'table') AS tables,
              (SELECT count(DISTINCT d.depends_on_id)::int FROM soulbah.api_dependencies d WHERE d.endpoint_id = e.id AND d.depends_on_kind = 'db_function') AS db_functions
       FROM soulbah.api_endpoints e JOIN soulbah.api_services sv ON sv.id = e.service_id
       LEFT JOIN soulbah.code_symbols s ON s.id = e.handler_symbol_id LEFT JOIN soulbah.code_files f ON f.id = s.file_id
       WHERE sv.project_id = $1 AND ${ENDPOINT_VISIBLE} AND ($2::text IS NULL OR e.path ILIKE '%' || $2 || '%')
       ORDER BY sv.name, e.path, e.method LIMIT 1000`,
      [project.id, filter ? filter.replace(/[\\%_]/g, "\\$&") : null],
    )
  ).rows;
  return { project: project.slug, endpoints: rows, limited: rows.length === 1000 };
}

// --- CC LOT 5 : parcours avant (endpoint → tables) ------------------------------------------------------------

const MAX_FORWARD = 3_000;
const MAX_FORWARD_FILES = 30;

/**
 * Fichiers du code traversés depuis un gestionnaire d'endpoint jusqu'aux tables lues ou écrites et aux fonctions SQL
 * appelées (services, dépôts, requêtes) : seuls les symboles SUR un chemin qui atteint la base sont gardés. Les tests
 * ne sont pas traversés ; une fonction SQL ou une table est un arrêt (leurs migrations sont listées à part).
 */
export function backendFiles(g: ProjectGraph, handlerId: string): { files: { path: string; repository: string }[]; capped: boolean } {
  const start = g.nodes.get(handlerId);
  if (!start) return { files: [], capped: false };
  const prev = new Map<string, string | null>([[handlerId, null]]);
  const order: string[] = [handlerId];
  const onPath = new Set<string>();
  let capped = false;
  const isSql = (n: GNode) => n.kind === "sql_table" || n.kind === "sql_function" || g.files[n.file]?.language === "sql";
  for (let i = 0; i < order.length; i++) {
    const id = order[i];
    for (const e of g.outEdges.get(id) ?? []) {
      const t = g.nodes.get(e.to);
      if (!t || g.files[t.file]?.test) continue;
      if (isSql(t)) {
        if (e.kind === "read" || e.kind === "write" || e.kind === "call") for (let cur: string | null = id; cur && !onPath.has(cur); cur = prev.get(cur) ?? null) onPath.add(cur);
        continue;
      }
      if (prev.has(e.to) || t.kind === "module") continue;
      if (e.kind === "reference" && t.kind !== "constant") continue;
      if (prev.size >= MAX_FORWARD) {
        capped = true;
        break;
      }
      prev.set(e.to, id);
      order.push(e.to);
    }
  }
  const seen = new Set<number>();
  const files: { path: string; repository: string }[] = [];
  for (const id of order) {
    if (!onPath.has(id)) continue;
    const n = g.nodes.get(id)!;
    if (seen.has(n.file) || files.length >= MAX_FORWARD_FILES) continue;
    seen.add(n.file);
    files.push({ path: g.files[n.file].path, repository: g.files[n.file].repository });
  }
  return { files, capped };
}
