// CC LOT 4 — écriture du graphe Database / API Intelligence dans soulbah.db_* et soulbah.api_*, DANS la transaction
// de l'indexation (même verrou, même STOP relu avant le COMMIT).
//
// Écriture par ÉCARTS : chaque ligne a une clé naturelle (celle de la contrainte d'unicité de sa table) ; une ligne
// identique n'est pas réécrite, une ligne disparue est supprimée, une nouvelle est insérée. Une réindexation sans
// changement n'écrit donc RIEN (mesuré par la preuve). Les dates « vues pour la dernière fois » ne sont posées qu'à
// l'insertion ou au changement d'une ligne, jamais seules (sinon chaque réindexation réécrirait tout).
//
// Les bases relevées ici viennent des MIGRATIONS lues (aucune connexion) : db_sources.authorized = false,
// connection_ref = NULL, environnement LOCAL, dépôt et dossier des migrations renseignés (migration cc04).
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { cleanText } from "../codeIndex/types.js";
import type { ApiModel } from "./apiModel.js";
import { exposedViaApi, functionRisk, policyRisk, tableKey, type DefRef, type SourceModel } from "./dbModel.js";

export type Q = Pick<PoolClient, "query">;
export type Row = Record<string, unknown>;

/** Schémas gérés par la plateforme Supabase (jamais par l'application). */
const SUPABASE_SCHEMAS = new Set(["auth", "storage", "realtime", "graphql", "graphql_public", "supabase_functions", "supabase_migrations", "vault", "pgsodium", "net", "cron", "extensions"]);
const MAX_DEPS_PER_ENDPOINT = 200;

export interface TableWrites {
  inserted: number;
  updated: number;
  deleted: number;
}
export type IntelligenceWrites = Record<string, TableWrites>;

export interface Spec {
  table: string;
  /** Colonnes écrites (hors id), avec leur type pour jsonb_to_recordset. */
  cols: [string, string][];
  /** Clé naturelle (sous-ensemble de cols). */
  key: string[];
  /** Colonnes écrites mais jamais comparées (dates de passage). */
  volatile?: string[];
}

/** Valeur comparable (jsonb relu → objet ; bigint relu → texte ; tableaux gardés dans l'ordre ; clés triées). */
export function canon(v: unknown): string {
  if (v === undefined || v === null) return "null";
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (typeof v === "bigint") return v.toString();
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (typeof v === "object") return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Row)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

export const keyOf = (spec: Spec, r: Row) => spec.key.map((k) => canon(r[k])).join("\u0000");

/**
 * Synchronise une table : `existing` (lignes de la portée, avec id) → `desired` (sans id). Rend les identifiants
 * par clé (anciens gardés, nouveaux tirés au hasard) et les comptes d'écriture.
 */
export async function sync(q: Q, spec: Spec, existing: Row[], desired: Row[], writes: IntelligenceWrites): Promise<Map<string, string>> {
  const w = (writes[spec.table.replace(/^soulbah\./, "")] ??= { inserted: 0, updated: 0, deleted: 0 });
  const old = new Map(existing.map((r) => [keyOf(spec, r), r]));
  const ids = new Map<string, string>();
  const inserts: Row[] = [];
  const updates: Row[] = [];
  const volatile = new Set(spec.volatile ?? []);
  for (const d of desired) {
    const k = keyOf(spec, d);
    if (ids.has(k)) continue; // doublon de clé : la première ligne gagne
    const o = old.get(k);
    if (o) {
      ids.set(k, o.id as string);
      const changed = spec.cols.some(([c]) => !volatile.has(c) && canon(o[c]) !== canon(d[c]));
      if (changed) updates.push({ ...d, id: o.id });
    } else {
      const id = randomUUID();
      ids.set(k, id);
      inserts.push({ ...d, id });
    }
  }
  const gone = existing.filter((r) => !ids.has(keyOf(spec, r))).map((r) => r.id as string);
  const recordset = `jsonb_to_recordset($1::jsonb) AS x(id uuid, ${spec.cols.map(([c, t]) => `${c} ${t}`).join(", ")})`;
  const jsonOf = (rows: Row[]) => JSON.stringify(rows.map((r) => Object.fromEntries([["id", r.id], ...spec.cols.map(([c]) => [c, r[c] ?? null])])));
  if (gone.length) {
    await q.query(`DELETE FROM ${spec.table} WHERE id = ANY($1::uuid[])`, [gone]);
    w.deleted += gone.length;
  }
  for (let i = 0; i < updates.length; i += 2_000) {
    const chunk = updates.slice(i, i + 2_000);
    await q.query(`UPDATE ${spec.table} t SET ${spec.cols.map(([c]) => `${c} = x.${c}`).join(", ")} FROM ${recordset} WHERE t.id = x.id`, [jsonOf(chunk)]);
    w.updated += chunk.length;
  }
  for (let i = 0; i < inserts.length; i += 2_000) {
    const chunk = inserts.slice(i, i + 2_000);
    await q.query(`INSERT INTO ${spec.table} (id, ${spec.cols.map(([c]) => c).join(", ")}) SELECT id, ${spec.cols.map(([c]) => c).join(", ")} FROM ${recordset}`, [jsonOf(chunk)]);
    w.inserted += chunk.length;
  }
  return ids;
}

const SPECS = {
  sources: { table: "soulbah.db_sources", cols: [["project_id", "uuid"], ["name", "text"], ["kind", "text"], ["environment_name", "text"], ["read_only", "boolean"], ["authorized", "boolean"], ["repository_id", "uuid"], ["migrations_path", "text"], ["connection_ref", "text"], ["host_label", "text"]], key: ["project_id", "name"] },
  schemas: { table: "soulbah.db_schemas", cols: [["source_id", "uuid"], ["name", "text"], ["managed_by", "text"]], key: ["source_id", "name"] },
  tables: { table: "soulbah.db_tables", cols: [["schema_id", "uuid"], ["name", "text"], ["kind", "text"], ["rls_enabled", "boolean"], ["definition_symbol_id", "uuid"]], key: ["schema_id", "name"] },
  columns: { table: "soulbah.db_columns", cols: [["table_id", "uuid"], ["name", "text"], ["position", "integer"], ["data_type", "text"], ["nullable", "boolean"], ["default_expr", "text"], ["is_pk", "boolean"]], key: ["table_id", "name"] },
  relations: { table: "soulbah.db_relations", cols: [["source_id", "uuid"], ["from_table_id", "uuid"], ["to_table_id", "uuid"], ["kind", "text"], ["name", "text"], ["columns", "jsonb"], ["ref_columns", "jsonb"], ["on_delete", "text"]], key: ["from_table_id", "to_table_id", "name", "kind"] },
  indexes: { table: "soulbah.db_indexes", cols: [["table_id", "uuid"], ["name", "text"], ["definition", "text"], ["is_unique", "boolean"], ["columns", "jsonb"]], key: ["table_id", "name"] },
  policies: { table: "soulbah.db_policies", cols: [["table_id", "uuid"], ["name", "text"], ["command", "text"], ["roles", "jsonb"], ["using_expr", "text"], ["check_expr", "text"], ["permissive", "boolean"], ["risk", "text"], ["definition_symbol_id", "uuid"]], key: ["table_id", "name"] },
  functions: { table: "soulbah.db_functions", cols: [["schema_id", "uuid"], ["name", "text"], ["args", "text"], ["returns", "text"], ["language", "text"], ["security_definer", "boolean"], ["search_path_set", "boolean"], ["exposed_via_api", "boolean"], ["risk", "text"], ["definition_symbol_id", "uuid"]], key: ["schema_id", "name", "args"] },
  triggers: { table: "soulbah.db_triggers", cols: [["table_id", "uuid"], ["name", "text"], ["definition", "text"], ["function_name", "text"], ["enabled", "boolean"], ["definition_symbol_id", "uuid"]], key: ["table_id", "name"] },
  usages: { table: "soulbah.db_table_usages", cols: [["table_id", "uuid"], ["file_id", "uuid"], ["symbol_id", "uuid"], ["kind", "text"], ["evidence", "text"]], key: ["table_id", "file_id", "symbol_id", "kind"] },
  services: { table: "soulbah.api_services", cols: [["project_id", "uuid"], ["component_id", "uuid"], ["name", "text"], ["kind", "text"]], key: ["project_id", "name"] },
  endpoints: { table: "soulbah.api_endpoints", cols: [["service_id", "uuid"], ["method", "text"], ["path", "text"], ["handler_symbol_id", "uuid"], ["auth_required", "boolean"], ["rate_limited", "boolean"], ["last_seen_at", "timestamptz"]], key: ["service_id", "method", "path"], volatile: ["last_seen_at"] },
  apiDeps: { table: "soulbah.api_dependencies", cols: [["endpoint_id", "uuid"], ["depends_on_kind", "text"], ["depends_on_id", "uuid"], ["depends_on_ref", "text"], ["usage", "text"]], key: ["endpoint_id", "depends_on_kind", "depends_on_id", "depends_on_ref", "usage"] },
} satisfies Record<string, Spec>;

export async function load(q: Q, spec: Spec, where: string, params: unknown[]): Promise<Row[]> {
  return (await q.query(`SELECT id, ${spec.cols.map(([c]) => c).join(", ")} FROM ${spec.table} WHERE ${where}`, params)).rows as Row[];
}

/** Clé d'un endpoint du modèle (service, méthode, chemin complet). */
export const endpointKey = (e: { service: string; method: string; path: string }) => `${e.service}\u0000${e.method}\u0000${e.path}`;

const text = (s: string | null | undefined, max: number) => (s ? cleanText(s, max) : null);

export interface SymbolFacts {
  fileId: string;
  path: string;
  kind: string;
  /** Genre SQL du symbole (table, view, function, policy, trigger…), null hors SQL. */
  sqlKind: string | null;
  sqlState: string | null;
  test: boolean;
}

export interface GraphWriteInput {
  projectId: string;
  repositoryIds: string[];
  models: SourceModel[];
  api: ApiModel;
  /** Symbole de l'index qui définit un objet (null : l'instruction n'a pas donné de symbole). */
  idOf: (d: DefRef) => string | null;
  /** Références résolues écrites par l'indexation (du symbole appelant vers le symbole visé). */
  refs: { from_symbol_id: string; to_symbol_id: string | null; kind: string; line: number }[];
  symbols: Map<string, SymbolFacts>;
  now: Date;
}

export interface GraphWriteReport {
  writes: IntelligenceWrites;
  sources: { name: string; kind: string; migrations: number; statements: number; tables: number; views: number; functions: number; exposed: number; risky_functions: number; review_functions: number; policies: number; risky_policies: number; triggers: number; indexes: number; relations: number; unmodelled: Record<string, number>; snapshot: "new" | "unchanged" }[];
  usages: number;
  endpoints: number;
  api_dependencies: number;
  /** CC LOT 5 — identifiant écrit de chaque endpoint du modèle (« service\0méthode\0chemin ») ; jamais sérialisé. */
  endpointIds: Map<string, string>;
}

/**
 * Écrit (par écarts) le graphe des bases et des API du projet. Portée : bases relevées dans les dépôts indexés
 * (db_sources.repository_id : une base déclarée à la main n'est jamais touchée) ; services et endpoints du projet
 * (l'index du code en est la source : un service qui n'y est plus est retiré).
 */
export async function writeGraph(q: Q, input: GraphWriteInput): Promise<GraphWriteReport> {
  const writes: IntelligenceWrites = {};
  const { projectId, models, now } = input;
  const report: GraphWriteReport = { writes, sources: [], usages: 0, endpoints: 0, api_dependencies: 0, endpointIds: new Map() };

  // 1. Bases (une par dossier de migrations). Celles d'un dépôt qui n'est plus autorisé (archivé, retiré : son index
  //    est supprimé, il n'est plus consulté) sont des données dérivées périmées : retirées (instantanés compris).
  const stale = await q.query(
    `DELETE FROM soulbah.db_sources so WHERE so.project_id = $1 AND so.repository_id IS NOT NULL AND NOT (so.repository_id = ANY($2::uuid[]))
       AND NOT EXISTS (SELECT 1 FROM soulbah.project_repositories r WHERE r.id = so.repository_id AND r.authorized)`,
    [projectId, input.repositoryIds],
  );
  if (stale.rowCount) (writes.db_sources_retired ??= { inserted: 0, updated: 0, deleted: 0 }).deleted += stale.rowCount;
  // Nom déjà pris par une base déclarée à la main (ou d'un autre dépôt) : suffixe stable « (migrations) », « (migrations 2) »…
  const taken = new Set(((await q.query("SELECT name FROM soulbah.db_sources WHERE project_id = $1 AND (repository_id IS NULL OR NOT (repository_id = ANY($2::uuid[])))", [projectId, input.repositoryIds])).rows as { name: string }[]).map((r) => r.name));
  const names = new Map<SourceModel, string>();
  for (const m of models) {
    let name = m.name;
    for (let i = 1; taken.has(name) && i < 100; i++) name = `${m.name.slice(0, 180)} (migrations${i > 1 ? ` ${i}` : ""})`;
    taken.add(name);
    names.set(m, name);
  }
  const nameOf = (m: SourceModel) => names.get(m)!;
  const sourceIds = await sync(
    q,
    SPECS.sources,
    await load(q, SPECS.sources, "project_id = $1 AND repository_id = ANY($2::uuid[])", [projectId, input.repositoryIds]),
    models.map((m) => ({ project_id: projectId, name: nameOf(m), kind: m.kind, environment_name: "LOCAL", read_only: true, authorized: false, repository_id: m.repositoryId, migrations_path: m.dir.slice(0, 1000) || ".", connection_ref: null, host_label: null })),
    writes,
  );
  const sid = (m: SourceModel) => sourceIds.get(keyOf(SPECS.sources, { project_id: projectId, name: nameOf(m) }))!;
  const allSources = [...sourceIds.values()];

  // 2. Instantané : seulement si l'empreinte des migrations a changé.
  for (const m of models) {
    const id = sid(m);
    const last = (await q.query("SELECT schema_hash FROM soulbah.db_snapshots WHERE source_id = $1 ORDER BY taken_at DESC LIMIT 1", [id])).rows[0] as { schema_hash: string | null } | undefined;
    const fns = [...m.functions.values()];
    const tables = [...m.tables.values()];
    const counts = {
      migrations: m.stats.migrations,
      statements: m.stats.statements,
      tables: tables.filter((t) => t.kind === "table" || t.kind === "partition" || t.kind === "foreign").length,
      views: tables.filter((t) => t.kind === "view" || t.kind === "matview").length,
      functions: fns.length,
      exposed_functions: fns.filter((f) => exposedViaApi(m, f)).length,
      policies: m.policies.size,
      triggers: m.triggers.size,
      indexes: m.indexes.size,
      unmodelled: m.stats.unmodelled,
      skipped: m.stats.skipped,
      unmatched_grants: m.stats.unmatched_grants.length,
    };
    const fresh = last?.schema_hash !== m.hash;
    if (fresh) {
      await q.query("INSERT INTO soulbah.db_snapshots (source_id, schema_hash, object_counts, taken_at) VALUES ($1, $2, $3::jsonb, $4)", [id, m.hash, JSON.stringify(counts), now]);
      await q.query("UPDATE soulbah.db_sources SET last_snapshot_at = $2 WHERE id = $1", [id, now]);
      (writes.db_snapshots ??= { inserted: 0, updated: 0, deleted: 0 }).inserted += 1;
    }
    report.sources.push({
      name: nameOf(m),
      kind: m.kind,
      migrations: m.stats.migrations,
      statements: m.stats.statements,
      tables: counts.tables,
      views: counts.views,
      functions: fns.length,
      exposed: counts.exposed_functions,
      risky_functions: fns.filter((f) => functionRisk(m, f) === "risky").length,
      review_functions: fns.filter((f) => functionRisk(m, f) === "review").length,
      policies: m.policies.size,
      risky_policies: [...m.policies.values()].filter((p) => policyRisk(p) === "risky").length,
      triggers: m.triggers.size,
      indexes: m.indexes.size,
      relations: tables.reduce((n, t) => n + t.fks.length, 0),
      unmodelled: m.stats.unmodelled,
      snapshot: fresh ? "new" : "unchanged",
    });
  }

  // 3. Schémas.
  const schemaIds = await sync(
    q,
    SPECS.schemas,
    allSources.length ? await load(q, SPECS.schemas, "source_id = ANY($1::uuid[])", [allSources]) : [],
    models.flatMap((m) => {
      const names = new Set([...m.schemas, ...[...m.tables.values()].map((t) => t.schema), ...[...m.functions.values()].map((f) => f.schema)]);
      return [...names].map((name) => ({ source_id: sid(m), name: name.slice(0, 200), managed_by: SUPABASE_SCHEMAS.has(name) ? "supabase" : "app" }));
    }),
    writes,
  );
  const schemaId = (m: SourceModel, schema: string) => schemaIds.get(keyOf(SPECS.schemas, { source_id: sid(m), name: schema.slice(0, 200) }))!;
  const allSchemas = [...schemaIds.values()];

  // 4. Tables et vues.
  const tableIds = await sync(
    q,
    SPECS.tables,
    allSchemas.length ? await load(q, SPECS.tables, "schema_id = ANY($1::uuid[])", [allSchemas]) : [],
    models.flatMap((m) => [...m.tables.values()].map((t) => ({ schema_id: schemaId(m, t.schema), name: t.name.slice(0, 200), kind: t.kind, rls_enabled: t.kind === "table" || t.kind === "partition" ? t.rls : null, definition_symbol_id: input.idOf(t.def) }))),
    writes,
  );
  const tableId = (m: SourceModel, key: string) => {
    const t = m.tables.get(key);
    return t ? tableIds.get(keyOf(SPECS.tables, { schema_id: schemaId(m, t.schema), name: t.name.slice(0, 200) })) ?? null : null;
  };
  const allTables = [...tableIds.values()];
  // Toujours paramétré (« = ANY('{}') » est faux) : des migrations sans aucune table (fonctions seules) sont valides.
  const inTables = "table_id = ANY($1::uuid[])";

  // 5. Colonnes, relations, index, politiques, déclencheurs (rattachés à une table du modèle).
  const columns: Row[] = [];
  const relations: Row[] = [];
  const indexes: Row[] = [];
  const policies: Row[] = [];
  const triggers: Row[] = [];
  for (const m of models) {
    for (const [key, t] of m.tables) {
      const id = tableId(m, key);
      if (!id) continue;
      for (const c of t.columns) columns.push({ table_id: id, name: c.name.slice(0, 200), position: c.position, data_type: (c.type || "?").slice(0, 200), nullable: !c.notNull && !t.pk.includes(c.name), default_expr: text(c.default, 500), is_pk: t.pk.includes(c.name) });
      for (const fk of t.fks) {
        const to = tableId(m, fk.table);
        if (to) relations.push({ source_id: sid(m), from_table_id: id, to_table_id: to, kind: "foreign_key", name: fk.name ? fk.name.slice(0, 200) : null, columns: fk.columns, ref_columns: fk.refColumns, on_delete: fk.onDelete });
      }
    }
    for (const ix of m.indexes.values()) {
      const id = tableId(m, tableKey(ix.schema, ix.table));
      if (!id) continue;
      // Colonnes d'index : des expressions peuvent y figurer (« lower(email) », « (data->>'k') ») : littéraux masqués.
      const cols = ix.columns.slice(0, 64).map((c) => cleanText(c, 200) ?? "?");
      indexes.push({ table_id: id, name: ix.name.slice(0, 200), definition: text(`${ix.unique ? "UNIQUE " : ""}INDEX ${ix.name} ON ${ix.schema}.${ix.table}${ix.method ? ` USING ${ix.method}` : ""} (${cols.join(", ")})`, 1000), is_unique: ix.unique, columns: cols });
    }
    for (const p of m.policies.values()) {
      const id = tableId(m, p.table);
      if (id) policies.push({ table_id: id, name: p.name.slice(0, 200), command: p.command, roles: p.roles, using_expr: text(p.using, 2000), check_expr: text(p.check, 2000), permissive: p.permissive, risk: policyRisk(p), definition_symbol_id: input.idOf(p.def) });
    }
    for (const tr of m.triggers.values()) {
      const id = tableId(m, tr.table);
      if (id) triggers.push({ table_id: id, name: tr.name.slice(0, 200), definition: `${tr.timing} ${tr.events.join(" OR ")} EXECUTE FUNCTION ${tr.fn}`.slice(0, 1000), function_name: tr.fn.slice(0, 200), enabled: tr.enabled, definition_symbol_id: input.idOf(tr.def) });
    }
  }
  await sync(q, SPECS.columns, await load(q, SPECS.columns, inTables, [allTables]), columns, writes);
  await sync(q, SPECS.relations, allSources.length ? await load(q, SPECS.relations, "source_id = ANY($1::uuid[])", [allSources]) : [], relations, writes);
  await sync(q, SPECS.indexes, await load(q, SPECS.indexes, inTables, [allTables]), indexes, writes);
  await sync(q, SPECS.policies, await load(q, SPECS.policies, inTables, [allTables]), policies, writes);
  await sync(q, SPECS.triggers, await load(q, SPECS.triggers, inTables, [allTables]), triggers, writes);

  // 6. Fonctions.
  const functionIds = await sync(
    q,
    SPECS.functions,
    allSchemas.length ? await load(q, SPECS.functions, "schema_id = ANY($1::uuid[])", [allSchemas]) : [],
    models.flatMap((m) =>
      [...m.functions.values()].map((f) => ({ schema_id: schemaId(m, f.schema), name: f.name.slice(0, 200), args: f.args.slice(0, 2000), returns: f.returns ? f.returns.slice(0, 300) : null, language: f.language, security_definer: f.securityDefiner, search_path_set: f.searchPathSet, exposed_via_api: exposedViaApi(m, f), risk: functionRisk(m, f), definition_symbol_id: input.idOf(f.def) })),
    ),
    writes,
  );

  // 7. Code ↔ tables : symboles (hors migrations, définitions anciennes et tests) qui lisent ou écrivent une table.
  const tableByDef = new Map<string, string>();
  const functionByDef = new Map<string, string>();
  for (const m of models) {
    for (const [key, t] of m.tables) {
      const def = input.idOf(t.def);
      const id = tableId(m, key);
      if (def && id) tableByDef.set(def, id);
    }
    for (const f of m.functions.values()) {
      const def = input.idOf(f.def);
      const id = functionIds.get(keyOf(SPECS.functions, { schema_id: schemaId(m, f.schema), name: f.name.slice(0, 200), args: f.args.slice(0, 2000) }));
      if (def && id) functionByDef.set(def, id);
    }
  }
  const live = (s: SymbolFacts | undefined) => !!s && !s.test && s.kind !== "migration" && (s.sqlState === null || s.sqlState === "current");
  const usages: Row[] = [];
  for (const r of input.refs) {
    const table = r.to_symbol_id ? tableByDef.get(r.to_symbol_id) : undefined;
    const from = input.symbols.get(r.from_symbol_id);
    if (!table || !live(from)) continue;
    const kind = r.kind === "read" || r.kind === "write" ? r.kind : from!.path.toLowerCase().endsWith(".sql") ? null : "unknown";
    if (!kind) continue; // politiques, déclencheurs, index, clés étrangères : décrits par leurs propres tables
    usages.push({ table_id: table, file_id: from!.fileId, symbol_id: r.from_symbol_id, kind, evidence: `${from!.path}:${r.line}`.slice(0, 2000) });
  }
  // Une seule preuve par (table, symbole, usage) : la première ligne dans l'ordre des références.
  await sync(q, SPECS.usages, await load(q, SPECS.usages, inTables, [allTables]), usages, writes);
  report.usages = new Set(usages.map((u) => keyOf(SPECS.usages, u))).size;

  // 8. Services et endpoints.
  const serviceIds = await sync(
    q,
    SPECS.services,
    await load(q, SPECS.services, "project_id = $1", [projectId]),
    input.api.services.map((s) => ({ project_id: projectId, component_id: s.componentId, name: s.name, kind: "rest" })),
    writes,
  );
  const serviceId = (name: string) => serviceIds.get(keyOf(SPECS.services, { project_id: projectId, name }))!;
  const allServices = [...serviceIds.values()];
  const endpointIds = await sync(
    q,
    SPECS.endpoints,
    allServices.length ? await load(q, SPECS.endpoints, "service_id = ANY($1::uuid[])", [allServices]) : [],
    input.api.endpoints.map((e) => ({ service_id: serviceId(e.service), method: e.method, path: e.path, handler_symbol_id: e.handlerId, auth_required: e.auth, rate_limited: e.rateLimited, last_seen_at: now.toISOString() })),
    writes,
  );
  report.endpoints = endpointIds.size;
  for (const e of input.api.endpoints) {
    const id = endpointIds.get(keyOf(SPECS.endpoints, { service_id: serviceId(e.service), method: e.method, path: e.path }));
    if (id) report.endpointIds.set(endpointKey(e), id);
  }

  // 9. Dépendances des endpoints : tables lues / écrites et fonctions SQL appelées, atteintes depuis le
  // gestionnaire par les appels du code, les appels SQL et les corps des fonctions (parcours borné).
  const out = new Map<string, { to: string; kind: string }[]>();
  for (const r of input.refs) {
    if (!r.to_symbol_id) continue;
    const l = out.get(r.from_symbol_id) ?? [];
    l.push({ to: r.to_symbol_id, kind: r.kind });
    out.set(r.from_symbol_id, l);
  }
  const deps: Row[] = [];
  for (const e of input.api.endpoints) {
    const endpoint = endpointIds.get(keyOf(SPECS.endpoints, { service_id: serviceId(e.service), method: e.method, path: e.path }));
    if (!endpoint) continue;
    const seen = new Set<string>([e.handlerId]);
    const queue = [e.handlerId];
    let n = 0;
    for (let i = 0; i < queue.length && i < 3_000 && n < MAX_DEPS_PER_ENDPOINT; i++) {
      for (const edge of out.get(queue[i]) ?? []) {
        const facts = input.symbols.get(edge.to);
        const table = tableByDef.get(edge.to);
        if (table && (edge.kind === "read" || edge.kind === "write")) {
          deps.push({ endpoint_id: endpoint, depends_on_kind: "table", depends_on_id: table, depends_on_ref: null, usage: edge.kind === "read" ? "reads" : "writes" });
          n += 1;
        }
        const fn = functionByDef.get(edge.to);
        if (fn && edge.kind === "call") {
          deps.push({ endpoint_id: endpoint, depends_on_kind: "db_function", depends_on_id: fn, depends_on_ref: null, usage: "calls" });
          n += 1;
        }
        if (seen.has(edge.to) || !live(facts)) continue;
        // Suivi : appels, lectures / écritures, instanciations ; une « référence » seulement vers une constante
        // (requête SQL en constante) — jamais vers un objet qui rassemble tout (« core »).
        if (edge.kind === "reference" && facts!.kind !== "constant") continue;
        if (facts!.kind === "sql_table" && facts!.sqlKind !== "view") continue; // une table n'appelle rien ; une vue lit
        seen.add(edge.to);
        queue.push(edge.to);
      }
    }
  }
  await sync(q, SPECS.apiDeps, endpointIds.size ? await load(q, SPECS.apiDeps, "endpoint_id = ANY($1::uuid[])", [[...endpointIds.values()]]) : [], deps, writes);
  report.api_dependencies = new Set(deps.map((d) => keyOf(SPECS.apiDeps, d))).size;
  return report;
}
