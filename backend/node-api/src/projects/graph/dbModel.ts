// CC LOT 4 — Database Intelligence : schéma ACTUEL des bases d'un projet, obtenu en REJOUANT ses migrations SQL
// (ordre des noms de fichiers, comme la CLI Supabase) à partir des instructions DDL relevées par l'extracteur SQL.
//
// Soulbah ne se connecte JAMAIS à la base d'un projet et n'exécute jamais ses migrations (une migration peut lancer
// du code : blocs DO, COPY … PROGRAM, extensions) : tout vient de la lecture des fichiers par ProjectReader.
// Une base = un dossier de migrations (« backend1/database/base1-coeur/supabase/migrations » → « base1-coeur »).
//
// Ce que le rejeu sait suivre : tables et vues (création, renommage, suppression), colonnes, clés primaires et
// étrangères, RLS, fonctions (CREATE OR REPLACE garde les droits, DROP, ALTER : SECURITY DEFINER, search_path,
// renommage), droits d'exécution (GRANT / REVOKE, ALTER DEFAULT PRIVILEGES), politiques, déclencheurs, index.
// Ce qu'il ne sait pas suivre (blocs DO, SQL dynamique) est COMPTÉ, jamais deviné.
import { createHash } from "node:crypto";
import path from "node:path";
import { isMigrationFile } from "../baseline.js";
import { sqlDefinitionOrder, type SqlCanon, type SqlCanonDef } from "../codeIndex/resolve.js";
import type { ColumnDef, DdlStatement, ForeignKey, TableKind } from "./ddl.js";

/** Instruction de migration qui définit un objet : dépôt, chemin, symbole de l'index (nom local), ligne. */
export interface DefRef {
  repositoryId: string;
  path: string;
  local: string | null;
  line: number;
}

export interface ColumnModel extends ColumnDef {
  position: number;
}
export interface TableModel {
  schema: string;
  name: string;
  kind: TableKind;
  rls: boolean;
  forceRls: boolean;
  columns: ColumnModel[];
  pk: string[];
  fks: ForeignKey[];
  def: DefRef;
}
export interface FunctionModel {
  schema: string;
  name: string;
  args: string;
  argsDisplay: string;
  returns: string | null;
  language: string | null;
  securityDefiner: boolean;
  searchPathSet: boolean;
  procedure: boolean;
  /** Rôles qui peuvent l'exécuter (« public » = tout le monde). */
  grants: Set<string>;
  def: DefRef;
}
export interface PolicyModel {
  name: string;
  table: string;
  command: string;
  roles: string[];
  permissive: boolean;
  using: string | null;
  check: string | null;
  def: DefRef;
}
export interface TriggerModel {
  name: string;
  table: string;
  timing: string;
  events: string[];
  fn: string;
  enabled: boolean;
  def: DefRef;
}
export interface IndexModel {
  name: string;
  schema: string;
  table: string;
  unique: boolean;
  columns: string[];
  method: string | null;
}

export type Risk = "unknown" | "ok" | "review" | "risky";

export interface SourceModel {
  repositoryId: string;
  repositoryName: string;
  /** Dossier des migrations, relatif au dépôt. */
  dir: string;
  name: string;
  kind: "supabase" | "postgres";
  migrations: { path: string; sha256: string | null }[];
  /** Empreinte des migrations (chemins + empreintes) : un nouvel instantané seulement si elle change. */
  hash: string;
  schemas: Set<string>;
  tables: Map<string, TableModel>;
  functions: Map<string, FunctionModel>;
  policies: Map<string, PolicyModel>;
  triggers: Map<string, TriggerModel>;
  indexes: Map<string, IndexModel>;
  stats: { migrations: number; statements: number; unmodelled: Record<string, number>; /** Instructions sans effet (objet absent : DROP … IF EXISTS, table d'un autre schéma…), par type. */ skipped: Record<string, number>; /** GRANT / REVOKE dont la fonction (nom + types) n'a pas été retrouvée : exposition incertaine. */ unmatched_grants: string[] };
}

export interface MigrationInput {
  repositoryId: string;
  repositoryName: string;
  path: string;
  sha256: string | null;
  ddl: DdlStatement[];
}

/** Schémas exposés par l'API d'un projet Supabase (PostgREST) : ses fonctions exécutables y sont appelables. */
export const EXPOSED_SCHEMAS = new Set(["public"]);
const CLIENT_ROLES = new Set(["public", "anon", "authenticated"]);
const GENERIC_DIRS = new Set(["migrations", "migration", "supabase", "db", "database", "databases", "sql", "schema", "schemas", "prisma", "src", "versions", "alembic", "data"]);

export const tableKey = (schema: string, name: string) => `${schema}.${name}`;
export const functionKey = (fn: string, args: string) => `${fn}(${args})`;
const onTable = (table: string, name: string) => `${table}|${name}`;
/** Travail maximal d'un rejeu (objets parcourus par les renommages, suppressions et droits par schéma). */
const REPLAY_WORK_BUDGET = 20_000_000;
class ReplayBudgetExceeded extends Error {}
/** Nom d'objet utilisable : 1 à 200 caractères (contraintes des tables soulbah.db_*). */
const validName = (s: string | null | undefined) => typeof s === "string" && s.length >= 1 && s.length <= 200;
/** Nom qualifié « schéma.objet » dont une partie est vide ou trop longue. */
const badQName = (q: string | null | undefined) => typeof q !== "string" || !q || q.split(".").some((p) => !validName(p));

/** Instruction de création ou de renommage dont un nom est inutilisable (vide : « create table "." »). */
function invalidNames(d: DdlStatement): boolean {
  switch (d.op) {
    case "create_schema":
      return !validName(d.name);
    case "create_table":
      return badQName(d.table);
    case "create_function":
      return badQName(d.fn);
    case "create_policy":
    case "create_trigger":
    case "create_index":
      return badQName(d.table) || !validName(d.name);
    default:
      return false;
  }
}

const split = (q: string) => {
  const i = q.indexOf(".");
  return i < 0 ? { schema: "public", name: q } : { schema: q.slice(0, i), name: q.slice(i + 1) };
};

/** Nom lisible d'une base : premier dossier parent qui n'est pas générique (« base1-coeur »), sinon le dépôt. */
export function sourceNameOf(dir: string, repositoryName: string): string {
  const parts = dir.split("/").filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i--) if (!GENERIC_DIRS.has(parts[i].toLowerCase())) return parts[i].slice(0, 200);
  return repositoryName.slice(0, 200);
}

/** Fichiers de migration SQL regroupés par dossier (une base par dossier), dans l'ordre d'application. */
export function groupMigrations(files: MigrationInput[]): { repositoryId: string; repositoryName: string; dir: string; files: MigrationInput[] }[] {
  const groups = new Map<string, { repositoryId: string; repositoryName: string; dir: string; files: MigrationInput[] }>();
  for (const f of files) {
    if (!isMigrationFile(f.path) || !f.path.toLowerCase().endsWith(".sql")) continue;
    const dir = path.posix.dirname(f.path);
    const key = `${f.repositoryId}\u0000${dir}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { repositoryId: f.repositoryId, repositoryName: f.repositoryName, dir, files: [] }));
    g.files.push(f);
  }
  const out = [...groups.values()];
  for (const g of out) g.files.sort((a, b) => sqlDefinitionOrder({ path: a.path, repository: a.repositoryName, line: 0 }, { path: b.path, repository: b.repositoryName, line: 0 }));
  return out.sort((a, b) => (a.repositoryName + a.dir).localeCompare(b.repositoryName + b.dir));
}

/** Rejoue les migrations d'une base et rend son schéma actuel. */
export function replay(group: { repositoryId: string; repositoryName: string; dir: string; files: MigrationInput[] }): Omit<SourceModel, "name"> {
  const supabase = group.dir.split("/").some((p) => p.toLowerCase() === "supabase");
  const m: Omit<SourceModel, "name"> = {
    repositoryId: group.repositoryId,
    repositoryName: group.repositoryName,
    dir: group.dir,
    kind: supabase ? "supabase" : "postgres",
    migrations: group.files.map((f) => ({ path: f.path, sha256: f.sha256 })),
    hash: createHash("sha256")
      .update(group.files.map((f) => `${f.path}\u0000${f.sha256 ?? ""}`).join("\n"))
      .digest("hex"),
    schemas: new Set(["public"]),
    tables: new Map(),
    functions: new Map(),
    policies: new Map(),
    triggers: new Map(),
    indexes: new Map(),
    stats: { migrations: group.files.length, statements: 0, unmodelled: {}, skipped: {}, unmatched_grants: [] },
  };
  // Droits d'exécution donnés aux fonctions nouvelles : PostgreSQL les donne à PUBLIC ; Supabase ajoute, dans
  // « public », anon, authenticated et service_role (privilèges par défaut de la plateforme).
  let globalDefaults = new Set(["public"]);
  const schemaDefaults = new Map<string, Set<string>>(supabase ? [["public", new Set(["anon", "authenticated", "service_role"])]] : []);
  let op = "";
  const skip = () => {
    m.stats.skipped[op] = (m.stats.skipped[op] ?? 0) + 1;
  };
  // Budget de travail du rejeu (renommages, suppressions, droits par schéma parcourent des objets) : des migrations
  // hostiles ne peuvent pas rendre le rejeu quadratique sans fin. Au-delà, le reste est COMPTÉ « non modélisé ».
  let work = 0;
  const spend = (n: number) => {
    work += n;
    if (work > REPLAY_WORK_BUDGET) throw new ReplayBudgetExceeded();
  };
  // Index par nom simple (DROP INDEX sans schéma) : sans parcourir tous les index.
  const indexKeys = new Map<string, Set<string>>();
  const setIndex = (key: string, ix: IndexModel) => {
    m.indexes.set(key, ix);
    let s = indexKeys.get(ix.name);
    if (!s) indexKeys.set(ix.name, (s = new Set()));
    s.add(key);
  };
  const deleteIndex = (key: string) => {
    const ix = m.indexes.get(key);
    if (!ix) return false;
    m.indexes.delete(key);
    indexKeys.get(ix.name)?.delete(key);
    return true;
  };
  /** Nom de contrainte par défaut de PostgreSQL (« posts_author_id_fkey ») : deux clés sans nom ne se confondent pas. */
  const named = (table: string, fk: ForeignKey): ForeignKey => (fk.name ? fk : { ...fk, name: `${table}_${fk.columns.join("_")}_fkey`.slice(0, 63) });
  // Index des fonctions par nom qualifié (surcharges) : GRANT, DROP et ALTER sans parcourir toutes les fonctions.
  const byName = new Map<string, Set<string>>();
  const setFn = (key: string, f: FunctionModel) => {
    m.functions.set(key, f);
    const n = `${f.schema}.${f.name}`;
    let s = byName.get(n);
    if (!s) byName.set(n, (s = new Set()));
    s.add(key);
  };
  const deleteFn = (key: string) => {
    const f = m.functions.get(key);
    if (!f) return;
    m.functions.delete(key);
    byName.get(`${f.schema}.${f.name}`)?.delete(key);
  };
  const fnsNamed = (name: string, args: string | null) =>
    [...(byName.get(name) ?? [])].map((k) => m.functions.get(k)!).filter((f) => f && (args === null || f.args === args));
  const renameTable = (oldKey: string, schema: string, name: string) => {
    const t = m.tables.get(oldKey);
    if (!t) return skip();
    if (!validName(schema) || !validName(name)) return skip();
    spend(m.policies.size + m.triggers.size + m.indexes.size + m.tables.size);
    const newKey = tableKey(schema, name);
    m.tables.delete(oldKey);
    t.schema = schema;
    t.name = name;
    m.tables.set(newKey, t);
    for (const [k, p] of [...m.policies]) if (p.table === oldKey) {
      m.policies.delete(k);
      p.table = newKey;
      m.policies.set(onTable(newKey, p.name), p);
    }
    for (const [k, tr] of [...m.triggers]) if (tr.table === oldKey) {
      m.triggers.delete(k);
      tr.table = newKey;
      m.triggers.set(onTable(newKey, tr.name), tr);
    }
    // Un index suit sa table (ALTER TABLE … SET SCHEMA déplace aussi ses index).
    for (const [k, ix] of [...m.indexes]) if (`${ix.schema}.${ix.table}` === oldKey) {
      deleteIndex(k);
      ix.table = name;
      ix.schema = schema;
      setIndex(`${schema}.${ix.name}`, ix);
    }
    for (const other of m.tables.values()) for (const fk of other.fks) if (fk.table === oldKey) fk.table = newKey;
  };

  const total = group.files.reduce((n, f) => n + f.ddl.length, 0);
  try {
  for (const f of group.files) {
    for (const d of f.ddl) {
      m.stats.statements += 1;
      op = d.op;
      const def: DefRef = { repositoryId: f.repositoryId, path: f.path, local: d.local, line: d.line };
      if (invalidNames(d)) {
        // Nom vide ou trop long (« create table "." ») : jamais écrit (contraintes des tables du graphe), compté.
        m.stats.unmodelled.invalid_name = (m.stats.unmodelled.invalid_name ?? 0) + 1;
        continue;
      }
      switch (d.op) {
        case "unmodelled":
          m.stats.unmodelled[d.reason] = (m.stats.unmodelled[d.reason] ?? 0) + 1;
          break;
        case "create_schema":
          m.schemas.add(d.name);
          break;
        case "create_table": {
          const { schema, name } = split(d.table);
          const key = tableKey(schema, name);
          const existing = m.tables.get(key);
          if (existing && d.ifNotExists) break; // « IF NOT EXISTS » sur une table existante : rien ne change
          m.schemas.add(schema);
          const columns = d.columns.map((c, i) => ({ ...c, position: i + 1 }));
          if (existing && (d.kind === "view" || d.kind === "matview")) {
            // CREATE OR REPLACE VIEW : la définition change, la RLS et les dépendants restent.
            existing.kind = d.kind;
            existing.def = def;
            break;
          }
          m.tables.set(key, { schema, name, kind: d.kind, rls: existing?.rls ?? false, forceRls: existing?.forceRls ?? false, columns, pk: d.pk, fks: d.fks.map((fk) => named(name, fk)), def });
          break;
        }
        case "alter_table": {
          const t = m.tables.get(d.table);
          if (!t) {
            skip(); // table d'un schéma géré ailleurs (auth.users…) ou créée par du SQL dynamique
            break;
          }
          for (const a of d.actions) {
            switch (a.a) {
              case "add_column":
                if (!t.columns.some((c) => c.name === a.column.name)) {
                  t.columns.push({ ...a.column, position: t.columns.reduce((n, c) => Math.max(n, c.position), 0) + 1 });
                  if (a.column.pk) t.pk = [a.column.name];
                  if (a.column.references) t.fks.push(named(t.name, { name: null, columns: [a.column.name], table: a.column.references.table, refColumns: a.column.references.columns, onDelete: a.column.references.onDelete }));
                }
                break;
              case "drop_column":
                t.columns = t.columns.filter((c) => c.name !== a.name);
                t.fks = t.fks.filter((fk) => !fk.columns.includes(a.name));
                t.pk = t.pk.filter((c) => c !== a.name);
                break;
              case "rename_column": {
                const c = t.columns.find((x) => x.name === a.from);
                if (c) c.name = a.to;
                t.pk = t.pk.map((x) => (x === a.from ? a.to : x));
                for (const fk of t.fks) fk.columns = fk.columns.map((x) => (x === a.from ? a.to : x));
                const key = tableKey(t.schema, t.name);
                spend(m.tables.size);
                for (const other of m.tables.values()) for (const fk of other.fks) if (fk.table === key) fk.refColumns = fk.refColumns.map((x) => (x === a.from ? a.to : x));
                break;
              }
              case "alter_column": {
                const c = t.columns.find((x) => x.name === a.name);
                if (!c) break;
                if (a.type !== undefined) c.type = a.type;
                if (a.notNull !== undefined) c.notNull = a.notNull;
                if (a.default !== undefined) c.default = a.default;
                break;
              }
              case "add_fk":
                t.fks.push(named(t.name, a.fk));
                break;
              case "add_pk":
                t.pk = a.columns;
                break;
              case "drop_constraint":
                t.fks = t.fks.filter((fk) => fk.name !== a.name);
                if (a.name === `${t.name}_pkey`) t.pk = [];
                break;
              case "rls":
                t.rls = a.enabled;
                break;
              case "force_rls":
                t.forceRls = a.enabled;
                break;
              case "trigger_state":
                spend(m.triggers.size);
                for (const tr of m.triggers.values()) if (tr.table === tableKey(t.schema, t.name) && (a.name === null || tr.name === a.name)) tr.enabled = a.enabled;
                break;
              case "rename":
                renameTable(tableKey(t.schema, t.name), t.schema, a.to);
                break;
              case "set_schema":
                renameTable(tableKey(t.schema, t.name), a.schema, t.name);
                break;
            }
          }
          break;
        }
        case "drop_table":
          for (const key of d.tables) {
            if (!m.tables.delete(key)) {
              skip();
              continue;
            }
            spend(m.policies.size + m.triggers.size + m.indexes.size + m.tables.size);
            for (const [k, p] of [...m.policies]) if (p.table === key) m.policies.delete(k);
            for (const [k, tr] of [...m.triggers]) if (tr.table === key) m.triggers.delete(k);
            for (const [k, ix] of [...m.indexes]) if (`${ix.schema}.${ix.table}` === key) deleteIndex(k);
            for (const other of m.tables.values()) other.fks = other.fks.filter((fk) => fk.table !== key);
          }
          break;
        case "create_function": {
          const { schema, name } = split(d.fn);
          const key = functionKey(d.fn, d.args);
          const existing = m.functions.get(key);
          const grants = existing ? existing.grants : new Set([...globalDefaults, ...(schemaDefaults.get(schema) ?? [])]);
          setFn(key, { schema, name, args: d.args, argsDisplay: d.argsDisplay, returns: d.returns, language: d.language, securityDefiner: d.securityDefiner, searchPathSet: d.searchPathSet, procedure: d.procedure, grants, def });
          break;
        }
        case "drop_function":
          for (const r of d.fns) {
            const found = fnsNamed(r.name, r.args);
            if (!found.length) skip();
            for (const f2 of found) deleteFn(functionKey(`${f2.schema}.${f2.name}`, f2.args));
          }
          break;
        case "alter_function": {
          const found = fnsNamed(d.target.name, d.target.args);
          if (!found.length) {
            skip();
            break;
          }
          for (const f2 of found) {
            if (d.securityDefiner !== undefined) f2.securityDefiner = d.securityDefiner;
            if (d.searchPathSet !== undefined) f2.searchPathSet = d.searchPathSet;
            if (d.renameTo || d.schema) {
              deleteFn(functionKey(`${f2.schema}.${f2.name}`, f2.args));
              if (d.renameTo) f2.name = d.renameTo;
              if (d.schema) f2.schema = d.schema;
              setFn(functionKey(`${f2.schema}.${f2.name}`, f2.args), f2);
            }
          }
          break;
        }
        case "create_policy":
          m.policies.set(onTable(d.table, d.name), { name: d.name, table: d.table, command: d.command, roles: d.roles, permissive: d.permissive, using: d.using, check: d.check, def });
          break;
        case "drop_policy":
          if (!m.policies.delete(onTable(d.table, d.name))) skip();
          break;
        case "alter_policy": {
          const p = m.policies.get(onTable(d.table, d.name));
          if (!p) {
            skip();
            break;
          }
          if (d.renameTo) {
            m.policies.delete(onTable(d.table, d.name));
            p.name = d.renameTo;
            m.policies.set(onTable(d.table, p.name), p);
          }
          if (d.roles) p.roles = d.roles;
          if (d.using !== undefined) p.using = d.using;
          if (d.check !== undefined) p.check = d.check;
          break;
        }
        case "create_trigger":
          m.triggers.set(onTable(d.table, d.name), { name: d.name, table: d.table, timing: d.timing, events: d.events, fn: d.fn, enabled: true, def });
          break;
        case "drop_trigger":
          if (!m.triggers.delete(onTable(d.table, d.name))) skip();
          break;
        case "create_index": {
          const { schema, name } = split(d.table);
          const key = `${schema}.${d.name}`;
          if (!m.indexes.has(key)) setIndex(key, { name: d.name, schema, table: name, unique: d.unique, columns: d.columns, method: d.method });
          break;
        }
        case "drop_index":
          for (const n of d.names) {
            // Sans schéma : l'index de ce nom (search_path : « public » d'abord, sinon le seul qui porte ce nom).
            const keys = [...(indexKeys.get(n) ?? [])];
            const key = n.includes(".") ? n : keys.includes(`public.${n}`) ? `public.${n}` : keys.length === 1 ? keys[0] : undefined;
            if (!key || !deleteIndex(key)) skip();
          }
          break;
        case "grant_function": {
          if (d.schemas.length) spend(m.functions.size);
          const targets = d.schemas.length ? [...m.functions.values()].filter((f2) => d.schemas.includes(f2.schema)) : d.targets.flatMap((t) => fnsNamed(t.name, t.args));
          if (!d.schemas.length) for (const t of d.targets) if (!fnsNamed(t.name, t.args).length) m.stats.unmatched_grants.push(`${t.name}(${t.args ?? "…"})`);
          if (!targets.length) skip();
          for (const f2 of targets) for (const r of d.roles) d.revoke ? f2.grants.delete(r) : f2.grants.add(r);
          break;
        }
        case "default_function_privileges":
          if (!d.schemas.length) {
            const next = new Set(globalDefaults);
            for (const r of d.roles) d.revoke ? next.delete(r) : next.add(r);
            globalDefaults = next;
          } else {
            for (const s of d.schemas) {
              const next = new Set(schemaDefaults.get(s) ?? []);
              for (const r of d.roles) d.revoke ? next.delete(r) : next.add(r);
              schemaDefaults.set(s, next);
            }
          }
          break;
      }
    }
  }
  } catch (e) {
    if (!(e instanceof ReplayBudgetExceeded)) throw e;
    m.stats.unmodelled.budget = Math.max(1, total - m.stats.statements + 1);
  }
  return m;
}

/** Bases d'un projet : une par dossier de migrations, noms rendus uniques. */
export function buildSourceModels(files: MigrationInput[]): SourceModel[] {
  const used = new Map<string, number>();
  return groupMigrations(files).map((g) => {
    const base = sourceNameOf(g.dir, g.repositoryName);
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    return { ...replay(g), name: n === 1 ? base : `${base} (${n})`.slice(0, 200) };
  });
}

/** Mots d'un dossier de migrations qui désignent la base (« backend1/database/base1-coeur/… » → backend1, base1, coeur). */
export function sourceTokens(dir: string): string[] {
  const out = new Set<string>();
  for (const seg of dir.toLowerCase().split("/")) {
    if (!seg || GENERIC_DIRS.has(seg)) continue;
    for (const t of seg.split(/[-_. ]+/)) if (t.length >= 3 && !GENERIC_DIRS.has(t)) out.add(t);
  }
  return [...out];
}

/**
 * Définitions ACTUELLES (tables, vues, fonctions) de chaque base, par nom simple : ce que visent les appels du code
 * et des corps SQL (codeIndex/resolve.ts, pickSqlDefinition). `idOf` : symbole de l'index de l'instruction qui
 * définit l'objet aujourd'hui (null si l'instruction n'a pas donné de symbole : l'objet n'est alors pas visé).
 */
export function buildSqlCanon(models: SourceModel[], idOf: (d: DefRef) => string | null): SqlCanon {
  const canon: SqlCanon = { sources: models.map((m) => ({ repositoryId: m.repositoryId, dir: m.dir, tokens: sourceTokens(m.dir) })), functions: new Map(), tables: new Map() };
  const add = (map: Map<string, SqlCanonDef[]>, name: string, d: SqlCanonDef) => {
    const k = name.toLowerCase();
    const l = map.get(k) ?? [];
    l.push(d);
    map.set(k, l);
  };
  models.forEach((m, source) => {
    for (const t of m.tables.values()) {
      const id = idOf(t.def);
      if (id) add(canon.tables, t.name, { source, schema: t.schema, id, path: t.def.path, line: t.def.line });
    }
    for (const f of m.functions.values()) {
      const id = idOf(f.def);
      if (id) add(canon.functions, f.name, { source, schema: f.schema, id, path: f.def.path, line: f.def.line });
    }
  });
  return canon;
}

// --- exposition et risques (règles explicites, jamais un score inventé) -----------------------------------------

/** Fonction appelable par l'API Supabase (schéma exposé, exécutable par un rôle client) ; null hors Supabase. */
export function exposedViaApi(src: Pick<SourceModel, "kind">, f: FunctionModel): boolean | null {
  if (src.kind !== "supabase") return null;
  return EXPOSED_SCHEMAS.has(f.schema) && [...f.grants].some((r) => CLIENT_ROLES.has(r));
}

/**
 * Risque d'une fonction : « risky » = SECURITY DEFINER sans search_path fixé (détournable par un objet homonyme) ;
 * « review » = SECURITY DEFINER appelable par un visiteur anonyme (le corps doit contrôler l'accès lui-même) ;
 * sinon « unknown » (rien n'est déclaré sûr par défaut).
 */
export function functionRisk(src: Pick<SourceModel, "kind">, f: FunctionModel): Risk {
  if (!f.securityDefiner) return "unknown";
  if (!f.searchPathSet) return "risky";
  if (exposedViaApi(src, f) && (f.grants.has("anon") || f.grants.has("public"))) return "review";
  return "unknown";
}

/**
 * Risque d'une politique : « risky » = politique permissive qui laisse ÉCRIRE tout le monde (USING / WITH CHECK
 * réduits à « true » pour public ou anon) ; « review » = lecture ouverte à tous (« true » en SELECT pour public
 * ou anon : peut être voulu) ; sinon « unknown ».
 */
export function policyRisk(p: PolicyModel): Risk {
  const open = p.roles.some((r) => r === "public" || r === "anon");
  if (!p.permissive || !open) return "unknown";
  const isTrue = (e: string | null) => !!e && /^\(*\s*true\s*\)*$/i.test(e);
  if (p.command !== "SELECT" && (isTrue(p.using) || isTrue(p.check))) return "risky";
  if (p.command === "SELECT" && isTrue(p.using)) return "review";
  return "unknown";
}

// --- état des définitions SQL de l'index (« current » / « superseded » / « dropped ») ------------------------

export type SqlState = "current" | "superseded" | "dropped";

/**
 * État de chaque symbole SQL défini dans un fichier de migration d'une base : « current » si c'est l'instruction
 * qui définit l'objet aujourd'hui, « superseded » si l'objet a été redéfini ensuite, « dropped » s'il n'existe plus.
 * Clé : dépôt + chemin + nom local.
 */
export function sqlStates(models: SourceModel[], symbols: { repositoryId: string; path: string; local: string; kind: string; sqlKind: string | null; qname: string; table: string | null }[]): Map<string, SqlState> {
  const out = new Map<string, SqlState>();
  const key = (repositoryId: string, p: string, local: string) => `${repositoryId}\u0000${p}\u0000${local}`;
  for (const m of models) {
    const current = new Set<string>();
    const tableNames = new Set<string>();
    const fnNames = new Set<string>();
    const onTables = new Set<string>();
    for (const t of m.tables.values()) {
      if (t.def.local) current.add(key(t.def.repositoryId, t.def.path, t.def.local));
      tableNames.add(tableKey(t.schema, t.name));
    }
    for (const f of m.functions.values()) {
      if (f.def.local) current.add(key(f.def.repositoryId, f.def.path, f.def.local));
      fnNames.add(`${f.schema}.${f.name}`);
    }
    for (const p of m.policies.values()) {
      if (p.def.local) current.add(key(p.def.repositoryId, p.def.path, p.def.local));
      onTables.add(`policy|${p.table}|${p.name}`);
    }
    for (const tr of m.triggers.values()) {
      if (tr.def.local) current.add(key(tr.def.repositoryId, tr.def.path, tr.def.local));
      onTables.add(`trigger|${tr.table}|${tr.name}`);
    }
    const inSource = new Set(m.migrations.map((x) => x.path));
    for (const s of symbols) {
      if (s.repositoryId !== m.repositoryId || !inSource.has(s.path)) continue;
      const k = key(s.repositoryId, s.path, s.local);
      if (current.has(k)) {
        out.set(k, "current");
        continue;
      }
      let alive = false;
      if (s.kind === "sql_table") alive = tableNames.has(qualifyName(s.qname));
      else if (s.kind === "sql_function") alive = fnNames.has(qualifyName(s.qname));
      else if ((s.sqlKind === "policy" || s.sqlKind === "trigger") && s.table) {
        // Nom local « table:nom » (le nom peut lui-même contenir « : » ou « . ») ; suffixe « (2) » des doublons retiré.
        const own = (s.qname.startsWith(`${s.table}:`) ? s.qname.slice(s.table.length + 1) : s.qname).replace(/ \(\d+\)$/, "");
        alive = onTables.has(`${s.sqlKind}|${qualifyName(s.table)}|${own}`);
      } else continue;
      out.set(k, alive ? "superseded" : "dropped");
    }
  }
  return out;
}

const qualifyName = (q: string) => {
  const clean = q.replace(/ \(\d+\)$/, "");
  const parts = clean.split(".");
  return parts.length >= 2 ? `${parts[parts.length - 2]}.${parts[parts.length - 1]}` : `public.${clean}`;
};
