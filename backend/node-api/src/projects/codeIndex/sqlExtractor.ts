// CC LOT 3 — extraction SQL (migrations et autres fichiers .sql) : lecteur lexical (commentaires, chaînes,
// identifiants entre guillemets, corps $tag$…$tag$), découpage en instructions, puis reconnaissance des
// définitions par expressions BORNÉES sur le début de chaque instruction (jamais sur le fichier entier).
//
// Symboles : tables, vues, fonctions et procédures, types et domaines, déclencheurs, politiques RLS, index,
// séquences, schémas. Références : déclencheur → table et fonction, politique / index → table, ALTER / DROP /
// INSERT / UPDATE / DELETE → table (écriture), appels de fonctions dans les instructions et les corps (retenus
// seulement si la fonction est définie dans le projet). Les chaînes ne sont jamais conservées.
//
// CC LOT 4 : tables LUES et ÉCRITES par les corps de fonctions, les vues, les politiques et les instructions
// (FROM / JOIN / INSERT INTO / UPDATE / DELETE FROM… : retenues seulement si la table est définie dans le
// projet), et, pour un fichier de migration, ses instructions de définition (DDL) rejouées par graph/dbModel.ts.
import path from "node:path";
import { isMigrationFile } from "../baseline.js";
import { parseDdlStatement, type DdlStatement } from "../graph/ddl.js";
import { IDENT, lastPart, normIdent, normQName, QNAME, scanSqlCode, splitSql, SQL_KEYWORDS, type SqlStatement } from "./sqlLex.js";
import {
  cleanName,
  cleanText,
  cleanTokens,
  MAX_REFS_PER_FILE,
  MAX_SIGNATURE,
  MAX_SYMBOLS_PER_FILE,
  MAX_TOKENS_PER_MODULE,
  MAX_TOKENS_PER_SYMBOL,
  MODULE_LOCAL,
  type ExtractedRef,
  type ExtractedSymbol,
  type FileExtraction,
  type RefKind,
  type SymbolKind,
} from "./types.js";

export { normQName, splitSql, type SqlStatement } from "./sqlLex.js";

const HEAD = 2_000;
/** Instructions DDL gardées par fichier de migration (au-delà : comptées « non modélisées »). */
const MAX_DDL_PER_FILE = 5_000;

const re = (s: string) => new RegExp(s, "i");

const DEFS: { re: RegExp; kind: SymbolKind; sqlKind: string; nameGroup: number; tableGroup?: number; fnGroup?: number }[] = [
  { re: re(String.raw`^CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL)\s+)?(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(${QNAME})`), kind: "sql_table", sqlKind: "table", nameGroup: 1 },
  { re: re(String.raw`^CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:TEMP|TEMPORARY)\s+)?(?:RECURSIVE\s+)?(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?(${QNAME})`), kind: "sql_table", sqlKind: "view", nameGroup: 1 },
  { re: re(String.raw`^CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\s+(${QNAME})\s{0,5}\(`), kind: "sql_function", sqlKind: "function", nameGroup: 1 },
  { re: re(String.raw`^CREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\s+(${IDENT})[\s\S]{0,600}?\sON\s+(${QNAME})[\s\S]{0,600}?\sEXECUTE\s+(?:FUNCTION|PROCEDURE)\s+(${QNAME})`), kind: "other", sqlKind: "trigger", nameGroup: 1, tableGroup: 2, fnGroup: 3 },
  { re: re(String.raw`^CREATE\s+POLICY\s+(${IDENT})\s+ON\s+(${QNAME})`), kind: "other", sqlKind: "policy", nameGroup: 1, tableGroup: 2 },
  { re: re(String.raw`^CREATE\s+TYPE\s+(${QNAME})\s+AS\s+ENUM`), kind: "enum", sqlKind: "enum", nameGroup: 1 },
  { re: re(String.raw`^CREATE\s+(?:TYPE|DOMAIN)\s+(${QNAME})`), kind: "type", sqlKind: "type", nameGroup: 1 },
  { re: re(String.raw`^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(${IDENT})\s+ON\s+(?:ONLY\s+)?(${QNAME})`), kind: "other", sqlKind: "index", nameGroup: 1, tableGroup: 2 },
  { re: re(String.raw`^CREATE\s+SEQUENCE\s+(?:IF\s+NOT\s+EXISTS\s+)?(${QNAME})`), kind: "other", sqlKind: "sequence", nameGroup: 1 },
  { re: re(String.raw`^CREATE\s+SCHEMA\s+(?:IF\s+NOT\s+EXISTS\s+)?(${IDENT})`), kind: "other", sqlKind: "schema", nameGroup: 1 },
];
const WRITES = re(String.raw`^(?:ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?|DROP\s+(?:TABLE|VIEW|MATERIALIZED\s+VIEW|FUNCTION|PROCEDURE|TYPE|TRIGGER\s+(?:IF\s+EXISTS\s+)?${IDENT}\s+ON|POLICY\s+(?:IF\s+EXISTS\s+)?${IDENT}\s+ON)\s+(?:IF\s+EXISTS\s+)?|INSERT\s+INTO\s+|UPDATE\s+(?:ONLY\s+)?|DELETE\s+FROM\s+(?:ONLY\s+)?|TRUNCATE\s+(?:TABLE\s+)?|COMMENT\s+ON\s+(?:TABLE|COLUMN|FUNCTION|VIEW)\s+)(${QNAME})`);
/** Clé étrangère : « REFERENCES autre_table » (création ou ALTER TABLE … ADD CONSTRAINT). */
const REFERENCES = new RegExp(String.raw`\bREFERENCES\s+(${QNAME})`, "gi");
const WORD = /"(?:[^"]|""){1,63}"|[A-Za-z_][A-Za-z0-9_$]{0,62}/g;

function argsText(code: string, from: number): string {
  let depth = 0;
  const startAt = code.indexOf("(", from);
  if (startAt < 0) return "";
  for (let k = startAt; k < Math.min(code.length, startAt + 2_000); k++) {
    if (code[k] === "(") depth += 1;
    else if (code[k] === ")") {
      depth -= 1;
      if (depth === 0) return code.slice(startAt, k + 1);
    }
  }
  return `${code.slice(startAt, startAt + 200)}…)`;
}

/** Ligne d'une position du code d'une instruction (les fins de ligne d'origine y sont conservées). */
export function lineAt(st: SqlStatement, at: number): number {
  if (at < 0) return st.startLine;
  let line = st.codeLine;
  for (let k = 0; k < at && k < st.code.length; k++) if (st.code.charCodeAt(k) === 10) line += 1;
  return Math.max(line, st.startLine);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Ligne de la table visée (« ON [ONLY] [schéma.]table ») d'un déclencheur, d'une politique, d'un index. */
function tableLine(st: SqlStatement, table: string): number {
  const m = new RegExp(`\\bon\\s+(?:only\\s+)?(?:"?[\\w$]{1,63}"?\\s*\\.\\s*)?"?${escapeRe(lastPart(table))}"?(?![\\w$])`, "i").exec(st.code.slice(0, HEAD * 4));
  return lineAt(st, m ? m.index : -1);
}

/** Ligne de la fonction exécutée par un déclencheur (dernière apparition de son nom). */
function functionLine(st: SqlStatement, fn: string): number {
  return lineAt(st, st.code.toLowerCase().lastIndexOf(lastPart(fn).toLowerCase()));
}

export function extractSql(file: string, text: string): FileExtraction {
  const lineCount = text ? text.split("\n").length : 0;
  const symbols: ExtractedSymbol[] = [];
  const locals = new Set<string>();
  const tokens = new Map<string, Set<string>>();
  const refs = new Map<string, ExtractedRef>();
  const ddl: DdlStatement[] = [];
  let truncated = false;
  const migration = isMigrationFile(file);
  symbols.push({ local: MODULE_LOCAL, name: path.posix.basename(file), kind: migration ? "migration" : "module", lineStart: 1, lineEnd: Math.max(1, lineCount), signature: null, exported: false, docstring: null, parent: null, tokens: [] });
  locals.add(MODULE_LOCAL);
  const addRef = (from: string, toName: string, kind: RefKind, line: number, extra: Partial<ExtractedRef> = {}) => {
    if (!toName) return;
    const key = `${from}\u0000${toName}\u0000${kind}`;
    if (refs.has(key)) return;
    if (refs.size >= MAX_REFS_PER_FILE) {
      truncated = true;
      return;
    }
    refs.set(key, { from, toName, kind, line, ...extra });
  };
  const addTokens = (sym: string, code: string) => {
    let set = tokens.get(sym);
    if (!set) tokens.set(sym, (set = new Set()));
    WORD.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = WORD.exec(code)) && set.size < MAX_TOKENS_PER_MODULE * 2) {
      const t = normIdent(m[0]);
      if (!SQL_KEYWORDS.has(t)) set.add(t);
    }
  };
  /**
   * Tables lues / écrites / référencées et fonctions appelées dans `code` : CANDIDATES (retenues seulement si la
   * table ou la fonction est définie dans le projet ; sinon c'est une variable, une colonne ou une fonction du
   * moteur). Ligne de chaque usage = `codeLine` + fins de ligne qui le précèdent.
   */
  const scan = (sym: string, code: string, codeLine: number, self?: string) => {
    const s = scanSqlCode(code, codeLine, self);
    for (const t of s.tables) addRef(sym, t.name, t.kind, t.line, { table: true, tableCandidate: true });
    for (const c of s.calls) addRef(sym, c.name, "call", c.line, { sql: true, sqlCandidate: true });
  };

  let statements: SqlStatement[];
  try {
    statements = splitSql(text);
  } catch {
    return { language: "sql", lineCount, symbols: [], refs: [], imports: [], error: "analyse impossible" };
  }
  for (const st of statements) {
    const head = st.code.slice(0, HEAD).replace(/\s+/g, " ").trim();
    let sym = MODULE_LOCAL;
    let defined: ExtractedSymbol | null = null;
    for (const d of DEFS) {
      const m = d.re.exec(head);
      if (!m) continue;
      const q = d.sqlKind === "schema" ? normIdent(m[d.nameGroup]) : normQName(m[d.nameGroup]);
      if (!q) break;
      if (symbols.length >= MAX_SYMBOLS_PER_FILE) {
        truncated = true;
        break;
      }
      const table = d.tableGroup ? normQName(m[d.tableGroup]) : null;
      const isPolicyLike = d.sqlKind === "policy" || d.sqlKind === "trigger" || d.sqlKind === "index";
      let local = isPolicyLike && table ? `${table}:${q}` : q;
      if (locals.has(local)) {
        let k = 2;
        while (locals.has(`${local} (${k})`)) k += 1;
        local = `${local} (${k})`;
      }
      locals.add(local);
      let signature: string | null = `${d.sqlKind} ${q}`;
      if (d.kind === "sql_function") {
        const args = argsText(head, m.index + m[0].length - 1);
        const ret = /\bRETURNS\s+(SETOF\s+)?(TABLE\s*\([^)]{0,300}\)|[A-Za-z_][\w."]{0,80}(?:\s*\[\])?)/i.exec(head.slice(m.index + m[0].length - 1 + args.length));
        signature = `${q}${args}${ret ? ` returns ${ret[1] ?? ""}${ret[2]}` : ""}`;
      } else if (table) signature = `${d.sqlKind} ${q} on ${table}`;
      defined = {
        local: cleanName(local),
        name: cleanName(lastPart(q)) || q,
        kind: d.kind,
        lineStart: st.startLine,
        lineEnd: Math.max(st.startLine, st.endLine),
        signature: cleanText(signature, MAX_SIGNATURE),
        exported: true,
        docstring: null,
        parent: null,
        tokens: [],
        meta: { sql_kind: d.sqlKind, ...(table ? { table } : {}) },
      };
      symbols.push(defined);
      sym = defined.local;
      if (table) addRef(sym, table, "reference", tableLine(st, table));
      if (d.fnGroup) {
        const fn = normQName(m[d.fnGroup]);
        addRef(sym, fn, "call", functionLine(st, fn), { sql: true });
      }
      break;
    }
    const w = WRITES.exec(head);
    if (w) addRef(sym, normQName(w[1]), "write", st.startLine);
    // Clés étrangères : la table (ou l'instruction ALTER) dépend de la table visée.
    REFERENCES.lastIndex = 0;
    let fk: RegExpExecArray | null;
    let nfk = 0;
    while ((fk = REFERENCES.exec(st.code)) && nfk++ < 500) addRef(sym, normQName(fk[1]), "reference", lineAt(st, fk.index), { table: true, tableCandidate: true });
    addTokens(sym, st.code);
    const self = defined?.local;
    scan(sym, st.code, st.codeLine, self);
    // Corps de fonction (plpgsql/sql) : relu par le même lecteur (chaînes et commentaires retirés) ; ses lignes
    // partent de celle du « $tag$ » d'ouverture. Un bloc DO anonyme est rattaché à la migration (module).
    for (const b of st.bodies) {
      for (const sub of splitSql(b.text)) {
        addTokens(sym, sub.code);
        scan(sym, sub.code, b.line + sub.codeLine - 1, self);
      }
    }
    if (migration) {
      if (ddl.length < MAX_DDL_PER_FILE) {
        const d = parseDdlStatement(st, defined ? defined.local : null);
        if (d) ddl.push(d);
      } else truncated = true;
    }
  }
  for (const s of symbols) s.tokens = cleanTokens(tokens.get(s.local) ?? [], s.local === MODULE_LOCAL ? MAX_TOKENS_PER_MODULE : MAX_TOKENS_PER_SYMBOL);
  if (truncated) symbols[0].meta = { truncated: true };
  return { language: "sql", lineCount, symbols, refs: [...refs.values()], imports: [], ...(migration ? { ddl } : {}) };
}
