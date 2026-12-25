// CC LOT 4 — instructions de définition (DDL) des migrations SQL d'un projet, reconnues instruction par instruction
// sur le code déjà débarrassé de ses commentaires et de ses chaînes par le lecteur lexical (codeIndex/sqlLex.ts) :
// aucune valeur littérale n'arrive ici (une chaîne est devenue ''). Expressions BORNÉES et ancrées au début de
// l'instruction ; ce qui n'est pas reconnu est rendu « non modélisé » (bloc DO, SQL dynamique…), jamais deviné.
//
// Forme rendue : rejouable migration après migration (dbModel.ts) pour obtenir le schéma ACTUEL d'une base —
// tables, vues, colonnes, clés étrangères, RLS, fonctions (SECURITY DEFINER, search_path, droits d'exécution),
// politiques, déclencheurs, index.
import { IDENT, normIdent, normQName, QNAME, type SqlStatement } from "../codeIndex/sqlLex.js";

export type TableKind = "table" | "view" | "matview" | "foreign" | "partition";

export interface ColumnDef {
  name: string;
  type: string;
  notNull: boolean;
  pk: boolean;
  default: string | null;
  references: { table: string; columns: string[]; onDelete: string | null } | null;
}

export interface ForeignKey {
  name: string | null;
  columns: string[];
  table: string;
  refColumns: string[];
  onDelete: string | null;
}

export type AlterAction =
  | { a: "add_column"; column: ColumnDef }
  | { a: "drop_column"; name: string }
  | { a: "rename_column"; from: string; to: string }
  | { a: "alter_column"; name: string; type?: string; notNull?: boolean; default?: string | null }
  | { a: "add_fk"; fk: ForeignKey }
  | { a: "add_pk"; columns: string[] }
  | { a: "drop_constraint"; name: string }
  | { a: "rls"; enabled: boolean }
  | { a: "force_rls"; enabled: boolean }
  | { a: "trigger_state"; name: string | null; enabled: boolean }
  | { a: "rename"; to: string }
  | { a: "set_schema"; schema: string };

export interface FunctionRef {
  name: string;
  /** Types des arguments d'ENTRÉE normalisés (« uuid,integer ») ; null : non précisé (DROP FUNCTION f). */
  args: string | null;
}

export type DdlStatement = { line: number; local: string | null } & (
  | { op: "create_schema"; name: string }
  | { op: "create_table"; table: string; kind: TableKind; columns: ColumnDef[]; fks: ForeignKey[]; pk: string[]; replace: boolean; ifNotExists: boolean }
  | { op: "alter_table"; table: string; actions: AlterAction[]; ifExists: boolean }
  | { op: "drop_table"; tables: string[]; view: boolean }
  | {
      op: "create_function";
      fn: string;
      args: string;
      argsDisplay: string;
      returns: string | null;
      language: string | null;
      securityDefiner: boolean;
      searchPathSet: boolean;
      procedure: boolean;
      replace: boolean;
    }
  | { op: "drop_function"; fns: FunctionRef[] }
  | { op: "alter_function"; target: FunctionRef; securityDefiner?: boolean; searchPathSet?: boolean; renameTo?: string; schema?: string }
  | { op: "create_policy"; name: string; table: string; command: string; roles: string[]; permissive: boolean; using: string | null; check: string | null }
  | { op: "drop_policy"; name: string; table: string }
  | { op: "alter_policy"; name: string; table: string; renameTo?: string; roles?: string[]; using?: string | null; check?: string | null }
  | { op: "create_trigger"; name: string; table: string; timing: string; events: string[]; fn: string; replace: boolean }
  | { op: "drop_trigger"; name: string; table: string }
  | { op: "create_index"; name: string; table: string; unique: boolean; columns: string[]; method: string | null }
  | { op: "drop_index"; names: string[] }
  | { op: "grant_function"; targets: FunctionRef[]; schemas: string[]; roles: string[]; revoke: boolean }
  | { op: "default_function_privileges"; schemas: string[]; roles: string[]; revoke: boolean }
  | { op: "unmodelled"; reason: "do_block" | "too_long" | "unrecognized_ddl" }
);

/** Schéma par défaut d'un nom non qualifié (search_path usuel). */
export const DEFAULT_SCHEMA = "public";
const MAX_EXPR = 1_000;
const MAX_FLAT = 100_000;

/** Nom qualifié complet : « schéma.objet » (schéma par défaut si absent ; base.schéma.objet → schéma.objet). */
export function qualify(q: string): string {
  const parts = normQName(q).split(".").filter(Boolean);
  if (parts.length >= 2) return `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  return parts.length ? `${DEFAULT_SCHEMA}.${parts[0]}` : "";
}

/** Découpe au premier niveau de parenthèses (virgules des listes de colonnes, d'arguments, d'actions). */
export function topLevelSplit(s: string, sep = ","): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "(" || c === "[") depth += 1;
    else if (c === ")" || c === "]") depth = Math.max(0, depth - 1);
    else if (c === sep && depth === 0) {
      out.push(s.slice(from, i));
      from = i + 1;
    }
  }
  out.push(s.slice(from));
  return out.map((x) => x.trim()).filter(Boolean);
}

/** Contenu des parenthèses équilibrées qui s'ouvrent à `open` (s[open] === "(") et indice de fermeture. */
export function balanced(s: string, open: number): { inner: string; end: number } | null {
  if (s[open] !== "(") return null;
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === "(") depth += 1;
    else if (s[i] === ")") {
      depth -= 1;
      if (depth === 0) return { inner: s.slice(open + 1, i), end: i };
    }
  }
  return null;
}

/** Première parenthèse ouvrante au premier niveau à partir de `from`. */
function parenFrom(s: string, from: number): { inner: string; end: number } | null {
  const k = s.indexOf("(", from);
  return k < 0 ? null : balanced(s, k);
}

const TYPE_ALIASES: Record<string, string> = {
  int: "integer",
  int4: "integer",
  integer: "integer",
  serial: "integer",
  serial4: "integer",
  int8: "bigint",
  bigserial: "bigint",
  serial8: "bigint",
  int2: "smallint",
  smallserial: "smallint",
  bool: "boolean",
  float8: "double precision",
  float: "double precision",
  float4: "real",
  varchar: "character varying",
  char: "character",
  decimal: "numeric",
  timestamptz: "timestamp with time zone",
  timestamp: "timestamp without time zone",
  "timestamp without time zone": "timestamp without time zone",
  timetz: "time with time zone",
  time: "time without time zone",
};

/** Type normalisé (identité d'une fonction) : minuscules, sans modificateur de taille, alias ramenés au nom canonique. */
export function normType(t: string): string {
  let s = t.trim().replace(/\s+/g, " ").toLowerCase().replace(/"/g, "");
  let arr = "";
  while (/\[\s*\d*\s*\]$/.test(s)) {
    s = s.replace(/\s*\[\s*\d*\s*\]$/, "");
    arr += "[]";
  }
  if (/^\w+(\s+\w+)*\s+array$/.test(s)) {
    s = s.replace(/\s+array$/, "");
    arr += "[]";
  }
  s = s.replace(/\s*\([^()]*\)/g, ""); // varchar(20), numeric(10,2) : la taille ne fait pas partie de l'identité
  s = s.replace(/^public\./, "").replace(/^pg_catalog\./, "");
  return `${TYPE_ALIASES[s] ?? s}${arr}`;
}

/** Mots qui commencent un type en plusieurs mots (un argument « double precision » n'a pas de nom). */
const MULTIWORD_TYPE_START = new Set(["double", "character", "char", "national", "timestamp", "time", "bit", "interval", "varying"]);

/** Arguments d'une fonction : identité (types d'entrée normalisés) et affichage (sans valeurs par défaut). */
export function parseArgs(inner: string): { identity: string; display: string } {
  const types: string[] = [];
  const shown: string[] = [];
  for (const raw of topLevelSplit(inner)) {
    // Valeur par défaut retirée (« DEFAULT x » ou « = x ») : jamais affichée ni comptée dans l'identité.
    const cut = /\s+DEFAULT\s|\s*=\s*/i.exec(raw);
    let item = (cut ? raw.slice(0, cut.index) : raw).trim();
    let mode = "IN";
    const mm = /^(IN|OUT|INOUT|VARIADIC)\s+/i.exec(item);
    if (mm) {
      mode = mm[1].toUpperCase();
      item = item.slice(mm[0].length).trim();
    }
    const words = item.split(/\s+/);
    let type = item;
    if (words.length >= 2 && !MULTIWORD_TYPE_START.has(words[0].toLowerCase().replace(/"/g, ""))) type = words.slice(1).join(" ");
    shown.push(item.length > 80 ? `${item.slice(0, 79)}…` : item);
    if (mode !== "OUT") types.push(normType(type));
  }
  const display = `(${shown.join(", ")})`;
  return { identity: types.join(","), display: display.length > 300 ? `${display.slice(0, 299)}…` : display };
}

/** Expression gardée (USING, WITH CHECK, DEFAULT) : une ligne, bornée — les chaînes y sont déjà vides. */
function expr(s: string | null | undefined): string | null {
  if (!s) return null;
  const one = s.replace(/\s+/g, " ").trim();
  if (!one) return null;
  return one.length > MAX_EXPR ? `${one.slice(0, MAX_EXPR - 1)}…` : one;
}

function idents(list: string): string[] {
  return topLevelSplit(list)
    .map((x) => {
      const m = new RegExp(`^${IDENT}`).exec(x.trim());
      return m ? normIdent(m[0]) : "";
    })
    .filter(Boolean);
}

const CONSTRAINT_KW = /\s(?:CONSTRAINT|NOT\s+NULL|NULL|DEFAULT|PRIMARY\s+KEY|REFERENCES|UNIQUE|CHECK|GENERATED|COLLATE)\b/i;

/** Clause « REFERENCES t [(cols)] [… ON DELETE action] ». */
function referencesOf(s: string): ColumnDef["references"] {
  const m = new RegExp(String.raw`\bREFERENCES\s+(${QNAME})\s*(\([^()]*\))?`, "i").exec(s);
  if (!m) return null;
  const del = /\bON\s+DELETE\s+(CASCADE|RESTRICT|SET\s+NULL|SET\s+DEFAULT|NO\s+ACTION)\b/i.exec(s.slice(m.index));
  return { table: qualify(m[1]), columns: m[2] ? idents(m[2].slice(1, -1)) : [], onDelete: del ? del[1].toUpperCase().replace(/\s+/g, " ") : null };
}

/** Définition d'une colonne (« nom type [contraintes] »). */
export function parseColumn(item: string): ColumnDef | null {
  const m = new RegExp(`^(${IDENT})\\s+([\\s\\S]+)$`).exec(item.trim());
  if (!m) return null;
  const rest = m[2];
  const kw = CONSTRAINT_KW.exec(` ${rest}`);
  const type = (kw ? ` ${rest}`.slice(0, kw.index) : rest).trim().replace(/\s+/g, " ");
  if (!type) return null;
  const pk = /\bPRIMARY\s+KEY\b/i.test(rest);
  const def = /\bDEFAULT\s+([\s\S]+?)(?=\s+(?:CONSTRAINT|NOT\s+NULL|NULL|PRIMARY\s+KEY|REFERENCES|UNIQUE|CHECK|GENERATED|COLLATE)\b|$)/i.exec(rest);
  return {
    name: normIdent(m[1]),
    type: type.length > 120 ? `${type.slice(0, 119)}…` : type,
    notNull: pk || /\bNOT\s+NULL\b/i.test(rest),
    pk,
    default: expr(def?.[1]),
    references: referencesOf(rest),
  };
}

const TABLE_CONSTRAINT_START = /^(?:CONSTRAINT\s+\S+\s+)?(PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|EXCLUDE)\b/i;

/** Contrainte de table : clé primaire ou clé étrangère (les autres ne changent pas le graphe). */
function parseTableConstraint(item: string): { pk?: string[]; fk?: ForeignKey } | null {
  const named = new RegExp(`^CONSTRAINT\\s+(${IDENT})\\s+`, "i").exec(item);
  const body = named ? item.slice(named[0].length) : item;
  const pk = /^PRIMARY\s+KEY\s*\(([^()]*)\)/i.exec(body);
  if (pk) return { pk: idents(pk[1]) };
  const fk = new RegExp(String.raw`^FOREIGN\s+KEY\s*\(([^()]*)\)\s*REFERENCES\s+(${QNAME})\s*(\([^()]*\))?`, "i").exec(body);
  if (fk) {
    const del = /\bON\s+DELETE\s+(CASCADE|RESTRICT|SET\s+NULL|SET\s+DEFAULT|NO\s+ACTION)\b/i.exec(body);
    return { fk: { name: named ? normIdent(named[1]) : null, columns: idents(fk[1]), table: qualify(fk[2]), refColumns: fk[3] ? idents(fk[3].slice(1, -1)) : [], onDelete: del ? del[1].toUpperCase().replace(/\s+/g, " ") : null } };
  }
  return {};
}

function parseCreateTable(table: string, after: string, ifNotExists: boolean, foreign: boolean): Omit<Extract<DdlStatement, { op: "create_table" }>, "line" | "local"> {
  const partition = /^\s*PARTITION\s+OF\s/i.test(after);
  const columns: ColumnDef[] = [];
  const fks: ForeignKey[] = [];
  let pk: string[] = [];
  const body = !partition && /^\s*\(/.test(after) ? parenFrom(after, 0) : null;
  if (body) {
    for (const item of topLevelSplit(body.inner)) {
      if (/^LIKE\s/i.test(item)) continue;
      if (TABLE_CONSTRAINT_START.test(item)) {
        const c = parseTableConstraint(item);
        if (c?.pk) pk = c.pk;
        if (c?.fk) fks.push(c.fk);
        continue;
      }
      const col = parseColumn(item);
      if (!col) continue;
      columns.push(col);
      if (col.pk) pk = [col.name];
      if (col.references) fks.push({ name: null, columns: [col.name], table: col.references.table, refColumns: col.references.columns, onDelete: col.references.onDelete });
    }
  }
  return { op: "create_table", table, kind: partition ? "partition" : foreign ? "foreign" : "table", columns, fks, pk, replace: false, ifNotExists };
}

function parseAlterAction(raw: string): AlterAction | null {
  const s = raw.trim();
  let m: RegExpExecArray | null;
  if ((m = /^(ENABLE|DISABLE)\s+ROW\s+LEVEL\s+SECURITY$/i.exec(s))) return { a: "rls", enabled: m[1].toUpperCase() === "ENABLE" };
  if ((m = /^(NO\s+)?FORCE\s+ROW\s+LEVEL\s+SECURITY$/i.exec(s))) return { a: "force_rls", enabled: !m[1] };
  if ((m = new RegExp(`^(ENABLE|DISABLE)\\s+(?:ALWAYS\\s+|REPLICA\\s+)?TRIGGER\\s+(${IDENT})`, "i").exec(s))) {
    const n = normIdent(m[2]);
    return { a: "trigger_state", name: n === "all" || n === "user" ? null : n, enabled: m[1].toUpperCase() === "ENABLE" };
  }
  if ((m = new RegExp(`^RENAME\\s+TO\\s+(${IDENT})`, "i").exec(s))) return { a: "rename", to: normIdent(m[1]) };
  if ((m = new RegExp(`^RENAME\\s+(?:COLUMN\\s+)?(${IDENT})\\s+TO\\s+(${IDENT})`, "i").exec(s)) && !/^RENAME\s+CONSTRAINT\s/i.test(s)) return { a: "rename_column", from: normIdent(m[1]), to: normIdent(m[2]) };
  if ((m = new RegExp(`^SET\\s+SCHEMA\\s+(${IDENT})`, "i").exec(s))) return { a: "set_schema", schema: normIdent(m[1]) };
  if ((m = /^ADD\s+(.*)$/is.exec(s))) {
    const rest = m[1].trim();
    if (TABLE_CONSTRAINT_START.test(rest)) {
      const c = parseTableConstraint(rest);
      if (c?.fk) return { a: "add_fk", fk: c.fk };
      if (c?.pk) return { a: "add_pk", columns: c.pk };
      return null;
    }
    const col = parseColumn(rest.replace(/^COLUMN\s+/i, "").replace(/^IF\s+NOT\s+EXISTS\s+/i, ""));
    return col ? { a: "add_column", column: col } : null;
  }
  if ((m = new RegExp(`^DROP\\s+CONSTRAINT\\s+(?:IF\\s+EXISTS\\s+)?(${IDENT})`, "i").exec(s))) return { a: "drop_constraint", name: normIdent(m[1]) };
  if ((m = new RegExp(`^DROP\\s+(?:COLUMN\\s+)?(?:IF\\s+EXISTS\\s+)?(${IDENT})`, "i").exec(s))) {
    const n = normIdent(m[1]);
    if (["constraint", "default", "not", "identity", "expression"].includes(n)) return null;
    return { a: "drop_column", name: n };
  }
  if ((m = new RegExp(`^ALTER\\s+(?:COLUMN\\s+)?(${IDENT})\\s+(.*)$`, "is").exec(s))) {
    const name = normIdent(m[1]);
    const rest = m[2].trim();
    let t: RegExpExecArray | null;
    if ((t = /^(?:SET\s+DATA\s+)?TYPE\s+(.+?)(?:\s+USING\s[\s\S]*|\s+COLLATE\s[\s\S]*)?$/i.exec(rest))) return { a: "alter_column", name, type: t[1].trim().replace(/\s+/g, " ").slice(0, 120) };
    if (/^SET\s+NOT\s+NULL$/i.test(rest)) return { a: "alter_column", name, notNull: true };
    if (/^DROP\s+NOT\s+NULL$/i.test(rest)) return { a: "alter_column", name, notNull: false };
    if ((t = /^SET\s+DEFAULT\s+([\s\S]+)$/i.exec(rest))) return { a: "alter_column", name, default: expr(t[1]) };
    if (/^DROP\s+DEFAULT$/i.test(rest)) return { a: "alter_column", name, default: null };
    return null;
  }
  return null;
}

/** Référence de fonction « nom[(args)] ». */
function functionRef(s: string): FunctionRef | null {
  const m = new RegExp(`^(${QNAME})\\s*`, "i").exec(s.trim());
  if (!m) return null;
  const rest = s.trim().slice(m[0].length);
  const p = rest.startsWith("(") ? balanced(rest, 0) : null;
  return { name: qualify(m[1]), args: p ? parseArgs(p.inner).identity : null };
}

function rolesOf(list: string): string[] {
  return topLevelSplit(list)
    .map((r) => r.trim().replace(/^GROUP\s+/i, ""))
    .map((r) => (/^"/.test(r) ? normIdent(r) : r.toLowerCase()))
    .filter((r) => /^[\w$"-]{1,63}$/.test(r));
}

const RE = {
  createSchema: new RegExp(`^CREATE\\s+SCHEMA\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENT})`, "i"),
  createTable: new RegExp(String.raw`^CREATE\s+(?:OR\s+REPLACE\s+)?((?:(?:GLOBAL|LOCAL)\s+)?(?:TEMP|TEMPORARY|UNLOGGED|FOREIGN)\s+)?TABLE\s+(?:(IF\s+NOT\s+EXISTS)\s+)?(${QNAME})`, "i"),
  createView: new RegExp(String.raw`^CREATE\s+(OR\s+REPLACE\s+)?(?:(?:TEMP|TEMPORARY)\s+)?(?:RECURSIVE\s+)?(MATERIALIZED\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?(${QNAME})`, "i"),
  alterTable: new RegExp(String.raw`^ALTER\s+(?:TABLE|VIEW|MATERIALIZED\s+VIEW|FOREIGN\s+TABLE)\s+(IF\s+EXISTS\s+)?(?:ONLY\s+)?(${QNAME})\s*\*?\s+([\s\S]+)$`, "i"),
  dropTable: /^DROP\s+(TABLE|VIEW|MATERIALIZED\s+VIEW|FOREIGN\s+TABLE)\s+(?:IF\s+EXISTS\s+)?([\s\S]+?)(?:\s+(?:CASCADE|RESTRICT))?$/i,
  createFunction: new RegExp(String.raw`^CREATE\s+(OR\s+REPLACE\s+)?(FUNCTION|PROCEDURE)\s+(${QNAME})\s*\(`, "i"),
  dropFunction: /^DROP\s+(?:FUNCTION|PROCEDURE|ROUTINE)\s+(?:IF\s+EXISTS\s+)?([\s\S]+?)(?:\s+(?:CASCADE|RESTRICT))?$/i,
  alterFunction: new RegExp(String.raw`^ALTER\s+(?:FUNCTION|PROCEDURE|ROUTINE)\s+(${QNAME})\s*`, "i"),
  createPolicy: new RegExp(String.raw`^CREATE\s+POLICY\s+(${IDENT})\s+ON\s+(${QNAME})([\s\S]*)$`, "i"),
  dropPolicy: new RegExp(String.raw`^DROP\s+POLICY\s+(?:IF\s+EXISTS\s+)?(${IDENT})\s+ON\s+(${QNAME})`, "i"),
  alterPolicy: new RegExp(String.raw`^ALTER\s+POLICY\s+(${IDENT})\s+ON\s+(${QNAME})([\s\S]*)$`, "i"),
  createTrigger: new RegExp(String.raw`^CREATE\s+(OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\s+(${IDENT})\s+(BEFORE|AFTER|INSTEAD\s+OF)\s+([\s\S]{1,400}?)\s+ON\s+(${QNAME})[\s\S]*?\bEXECUTE\s+(?:FUNCTION|PROCEDURE)\s+(${QNAME})\s*\(`, "i"),
  dropTrigger: new RegExp(String.raw`^DROP\s+TRIGGER\s+(?:IF\s+EXISTS\s+)?(${IDENT})\s+ON\s+(${QNAME})`, "i"),
  createIndex: new RegExp(String.raw`^CREATE\s+(UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:(${IDENT})\s+)?ON\s+(?:ONLY\s+)?(${QNAME})(?:\s+USING\s+(${IDENT}))?\s*\(`, "i"),
  dropIndex: /^DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?([\s\S]+?)(?:\s+(?:CASCADE|RESTRICT))?$/i,
  grant: /^(GRANT|REVOKE)\s+(?:GRANT\s+OPTION\s+FOR\s+)?([\s\S]+?)\s+ON\s+(FUNCTION|PROCEDURE|ROUTINE|ALL\s+(?:FUNCTIONS|PROCEDURES|ROUTINES)\s+IN\s+SCHEMA)\s+([\s\S]+?)\s+(TO|FROM)\s+([\s\S]+?)(?:\s+(?:CASCADE|RESTRICT|WITH\s+GRANT\s+OPTION|GRANTED\s+BY\s+\S+))?$/i,
  defaultPrivileges: /^ALTER\s+DEFAULT\s+PRIVILEGES\s+(?:FOR\s+(?:ROLE|USER)\s+[\s\S]+?\s+)?(?:IN\s+SCHEMA\s+([\s\S]+?)\s+)?(GRANT|REVOKE)\s+(?:GRANT\s+OPTION\s+FOR\s+)?([\s\S]+?)\s+ON\s+(FUNCTIONS|ROUTINES)\s+(TO|FROM)\s+([\s\S]+?)(?:\s+(?:CASCADE|RESTRICT|WITH\s+GRANT\s+OPTION))?$/i,
};

/**
 * Instruction DDL d'une migration, ou null si elle ne change rien de ce que le graphe modélise (CREATE TYPE,
 * COMMENT, GRANT sur une table, INSERT de données…). `local` : symbole de l'index défini par l'instruction.
 */
export function parseDdlStatement(st: SqlStatement, local: string | null): DdlStatement | null {
  const flat = st.code.replace(/\s+/g, " ").trim();
  const base = { line: st.startLine, local };
  if (!flat) return null;
  if (flat.length > MAX_FLAT) return /^(CREATE|ALTER|DROP)\s/i.test(flat) ? { ...base, op: "unmodelled", reason: "too_long" } : null;
  if (/^DO\s/i.test(flat) || flat === "DO") return { ...base, op: "unmodelled", reason: "do_block" };
  let m: RegExpExecArray | null;
  if ((m = RE.createSchema.exec(flat))) return { ...base, op: "create_schema", name: normIdent(m[1]) };
  if ((m = RE.createTable.exec(flat))) {
    // Groupes : 1 modificateurs (TEMP, UNLOGGED, FOREIGN), 2 IF NOT EXISTS, 3 nom.
    if (m[1] && /\b(TEMP|TEMPORARY)\b/i.test(m[1])) return null; // table temporaire : disparaît avec la session
    return { ...base, ...parseCreateTable(qualify(m[3]), flat.slice(m.index + m[0].length), !!m[2], !!m[1] && /\bFOREIGN\b/i.test(m[1])) };
  }
  if ((m = RE.createView.exec(flat))) return { ...base, op: "create_table", table: qualify(m[3]), kind: m[2] ? "matview" : "view", columns: [], fks: [], pk: [], replace: !!m[1], ifNotExists: false };
  if ((m = RE.alterTable.exec(flat))) {
    const actions = topLevelSplit(m[3])
      .map(parseAlterAction)
      .filter((a): a is AlterAction => a !== null);
    return actions.length ? { ...base, op: "alter_table", table: qualify(m[2]), actions, ifExists: !!m[1] } : null;
  }
  if ((m = RE.dropTable.exec(flat))) {
    const tables = topLevelSplit(m[2]).map((t) => qualify(t)).filter(Boolean);
    return tables.length ? { ...base, op: "drop_table", tables, view: /VIEW/i.test(m[1]) } : null;
  }
  if ((m = RE.createFunction.exec(flat))) {
    const open = m.index + m[0].length - 1;
    const args = balanced(flat, open);
    if (!args) return { ...base, op: "unmodelled", reason: "unrecognized_ddl" };
    const rest = flat.slice(args.end + 1);
    const { identity, display } = parseArgs(args.inner);
    const ret = /^\s*RETURNS\s+(SETOF\s+\S+|TABLE\s*\([^)]{0,300}\)?|[^\s]+(?:\s+(?:precision|varying|with(?:out)?\s+time\s+zone))?(?:\s*\[\])?)/i.exec(rest);
    const lang = /\bLANGUAGE\s+([A-Za-z_]\w*)/i.exec(rest);
    return {
      ...base,
      op: "create_function",
      fn: qualify(m[3]),
      args: identity,
      argsDisplay: display,
      returns: ret ? ret[1].replace(/\s+/g, " ").slice(0, 200) : null,
      language: lang ? lang[1].toLowerCase() : null,
      securityDefiner: /\bSECURITY\s+DEFINER\b/i.test(rest),
      searchPathSet: /\bSET\s+search_path\b/i.test(rest),
      procedure: m[2].toUpperCase() === "PROCEDURE",
      replace: !!m[1],
    };
  }
  if ((m = RE.dropFunction.exec(flat))) {
    const fns = topLevelSplit(m[1])
      .map(functionRef)
      .filter((f): f is FunctionRef => f !== null);
    return fns.length ? { ...base, op: "drop_function", fns } : null;
  }
  if ((m = RE.alterFunction.exec(flat))) {
    // Nom, puis arguments entre parenthèses ÉQUILIBRÉES (« f(numeric(10,2), int) »), puis l'action.
    const afterName = flat.slice(m.index + m[0].length);
    const args = afterName.startsWith("(") ? balanced(afterName, 0) : afterName.trimStart().startsWith("(") ? balanced(afterName.trimStart(), 0) : null;
    const target: FunctionRef = { name: qualify(m[1]), args: args ? parseArgs(args.inner).identity : null };
    const rest = (args ? (afterName.startsWith("(") ? afterName : afterName.trimStart()).slice(args.end + 1) : afterName).trim();
    if (!rest) return null;
    let r: RegExpExecArray | null;
    if ((r = new RegExp(`^RENAME\\s+TO\\s+(${IDENT})`, "i").exec(rest))) return { ...base, op: "alter_function", target, renameTo: normIdent(r[1]) };
    if ((r = new RegExp(`^SET\\s+SCHEMA\\s+(${IDENT})`, "i").exec(rest))) return { ...base, op: "alter_function", target, schema: normIdent(r[1]) };
    const out: Extract<DdlStatement, { op: "alter_function" }> = { ...base, op: "alter_function", target };
    if (/\bSECURITY\s+DEFINER\b/i.test(rest)) out.securityDefiner = true;
    if (/\bSECURITY\s+INVOKER\b/i.test(rest)) out.securityDefiner = false;
    if (/\bSET\s+search_path\b/i.test(rest)) out.searchPathSet = true;
    if (/\bRESET\s+(?:search_path|ALL)\b/i.test(rest)) out.searchPathSet = false;
    return out.securityDefiner === undefined && out.searchPathSet === undefined ? null : out;
  }
  if ((m = RE.createPolicy.exec(flat))) {
    const rest = m[3];
    const using = /\bUSING\s*\(/i.exec(rest);
    const check = /\bWITH\s+CHECK\s*\(/i.exec(rest);
    // AS / FOR / TO sont cherchés AVANT les expressions (un « to » dans une expression n'est pas une liste de rôles).
    const pre = rest.slice(0, Math.min(using?.index ?? rest.length, check?.index ?? rest.length));
    const perm = /\bAS\s+(PERMISSIVE|RESTRICTIVE)\b/i.exec(pre);
    const cmd = /\bFOR\s+(ALL|SELECT|INSERT|UPDATE|DELETE)\b/i.exec(pre);
    const to = /\bTO\s+([\s\S]+?)\s*$/i.exec(pre);
    return {
      ...base,
      op: "create_policy",
      name: normIdent(m[1]),
      table: qualify(m[2]),
      command: cmd ? cmd[1].toUpperCase() : "ALL",
      roles: to ? rolesOf(to[1]) : ["public"],
      permissive: !perm || perm[1].toUpperCase() === "PERMISSIVE",
      using: using ? expr(balanced(rest, using.index + using[0].length - 1)?.inner) : null,
      check: check ? expr(balanced(rest, check.index + check[0].length - 1)?.inner) : null,
    };
  }
  if ((m = RE.dropPolicy.exec(flat))) return { ...base, op: "drop_policy", name: normIdent(m[1]), table: qualify(m[2]) };
  if ((m = RE.alterPolicy.exec(flat))) {
    const rest = m[3];
    const out: Extract<DdlStatement, { op: "alter_policy" }> = { ...base, op: "alter_policy", name: normIdent(m[1]), table: qualify(m[2]) };
    const ren = new RegExp(`^\\s*RENAME\\s+TO\\s+(${IDENT})`, "i").exec(rest);
    if (ren) {
      out.renameTo = normIdent(ren[1]);
      return out;
    }
    const using = /\bUSING\s*\(/i.exec(rest);
    const check = /\bWITH\s+CHECK\s*\(/i.exec(rest);
    const pre = rest.slice(0, Math.min(using?.index ?? rest.length, check?.index ?? rest.length));
    const to = /\bTO\s+([\s\S]+?)\s*$/i.exec(pre);
    if (to) out.roles = rolesOf(to[1]);
    if (using) out.using = expr(balanced(rest, using.index + using[0].length - 1)?.inner);
    if (check) out.check = expr(balanced(rest, check.index + check[0].length - 1)?.inner);
    return out;
  }
  if ((m = RE.createTrigger.exec(flat))) {
    const events = m[4]
      .split(/\s+OR\s+/i)
      .map((e) => e.trim().split(/\s+/)[0].toUpperCase())
      .filter((e) => ["INSERT", "UPDATE", "DELETE", "TRUNCATE"].includes(e));
    return { ...base, op: "create_trigger", name: normIdent(m[2]), table: qualify(m[5]), timing: m[3].toUpperCase().replace(/\s+/g, " "), events, fn: qualify(m[6]), replace: !!m[1] };
  }
  if ((m = RE.dropTrigger.exec(flat))) return { ...base, op: "drop_trigger", name: normIdent(m[1]), table: qualify(m[2]) };
  if ((m = RE.createIndex.exec(flat))) {
    const open = m.index + m[0].length - 1;
    const cols = balanced(flat, open);
    const table = qualify(m[3]);
    return {
      ...base,
      op: "create_index",
      name: m[2] ? normIdent(m[2]) : `${table.split(".")[1]}_idx_l${st.startLine}`,
      table,
      unique: !!m[1],
      columns: cols ? topLevelSplit(cols.inner).map((c) => c.replace(/\s+/g, " ").slice(0, 120)).slice(0, 32) : [],
      method: m[4] ? normIdent(m[4]) : null,
    };
  }
  if ((m = RE.dropIndex.exec(flat))) {
    const names = topLevelSplit(m[1]).map((n) => normQName(n)).filter(Boolean);
    return names.length ? { ...base, op: "drop_index", names } : null;
  }
  if (flat.length < 5_000 && (m = RE.grant.exec(flat))) {
    const privs = m[2].toUpperCase();
    if (!/\b(EXECUTE|ALL)\b/.test(privs)) return null;
    const all = /^ALL\s/i.test(m[3]);
    const targets = all ? [] : topLevelSplit(m[4]).map(functionRef).filter((f): f is FunctionRef => f !== null);
    const schemas = all ? idents(m[4]) : [];
    return { ...base, op: "grant_function", targets, schemas, roles: rolesOf(m[6]), revoke: m[1].toUpperCase() === "REVOKE" };
  }
  // Expression à groupes paresseux imbriqués : bornée à une instruction courte (une vraie fait moins de 300
  // caractères ; au-delà, retour arrière coûteux sur une instruction fabriquée) — sinon comptée, non modélisée.
  if (/^ALTER\s+DEFAULT\s+PRIVILEGES\b/i.test(flat) && flat.length >= 600) return { ...base, op: "unmodelled", reason: "too_long" };
  if (flat.length < 600 && (m = RE.defaultPrivileges.exec(flat))) {
    if (!/\b(EXECUTE|ALL)\b/i.test(m[3])) return null;
    return { ...base, op: "default_function_privileges", schemas: m[1] ? idents(m[1]) : [], roles: rolesOf(m[6]), revoke: m[2].toUpperCase() === "REVOKE" };
  }
  if (/^(CREATE|ALTER|DROP)\s+(?:OR\s+REPLACE\s+)?(?:TABLE|VIEW|MATERIALIZED|FUNCTION|PROCEDURE|POLICY|TRIGGER|INDEX|FOREIGN)\b/i.test(flat)) {
    return { ...base, op: "unmodelled", reason: "unrecognized_ddl" };
  }
  return null;
}
