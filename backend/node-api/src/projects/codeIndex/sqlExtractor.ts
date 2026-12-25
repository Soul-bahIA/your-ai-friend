// CC LOT 3 — extraction SQL (migrations et autres fichiers .sql) : lecteur lexical (commentaires, chaînes,
// identifiants entre guillemets, corps $tag$…$tag$), découpage en instructions, puis reconnaissance des
// définitions par expressions BORNÉES sur le début de chaque instruction (jamais sur le fichier entier).
//
// Symboles : tables, vues, fonctions et procédures, types et domaines, déclencheurs, politiques RLS, index,
// séquences, schémas. Références : déclencheur → table et fonction, politique / index → table, ALTER / DROP /
// INSERT / UPDATE / DELETE → table (écriture), appels de fonctions dans les instructions et les corps (retenus
// seulement si la fonction est définie dans le projet). Les chaînes ne sont jamais conservées.
import path from "node:path";
import { isMigrationFile } from "../baseline.js";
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

const MAX_STATEMENT_CODE = 100_000;
const HEAD = 2_000;

/** Mots du langage : ni identifiants de l'index lexical, ni appels de fonctions. */
const SQL_KEYWORDS = new Set(
  (
    "select insert update delete from where and or not null true false is in exists any all some as on using with " +
    "join left right inner outer full cross natural union except intersect group order by having limit offset " +
    "distinct values set into returning create alter drop table view function procedure trigger policy index " +
    "sequence schema type domain extension grant revoke to for each row statement execute begin end declare if " +
    "then else elsif case when loop while return returns language plpgsql sql security definer invoker stable " +
    "immutable volatile strict replace or_replace temp temporary unlogged materialized recursive cascade restrict " +
    "constraint primary key references foreign unique check default collate do nothing conflict raise notice " +
    "exception perform found new old coalesce nullif greatest least cast array row rows over partition filter " +
    "within lateral only like ilike similar between asc desc nulls first last enable disable level comment " +
    "owner add column rename only if_exists exists_ varchar char character varying numeric decimal integer int " +
    "int4 int8 bigint smallint text boolean bool timestamptz timestamp date time interval uuid jsonb json bytea " +
    "real double precision serial bigserial generated always identity stored zone at local current_date " +
    "current_timestamp current_user session_user now count sum avg min max extract format concat length lower " +
    "upper trim substring position split_part regexp_replace jsonb_build_object json_build_object jsonb_agg " +
    "json_agg array_agg string_agg row_number rank dense_rank lag lead to_char to_timestamp to_jsonb to_json " +
    "jsonb_array_length jsonb_typeof jsonb_set jsonb_object_keys gen_random_uuid nextval currval setval " +
    "hashtext md5 encode decode digest current_setting set_config pg_advisory_xact_lock date_trunc age abs " +
    "round floor ceil mod power sqrt random array_length unnest generate_series string_to_array array_to_string " +
    "jsonb_each jsonb_array_elements jsonb_array_elements_text quote_ident quote_literal quote_nullable " +
    "pg_catalog information_schema public auth storage commit rollback savepoint transaction analyze vacuum " +
    "authenticated anon service_role postgres usage select_ all_ tables functions sequences privileges schemas " +
    "search_path void setof record trigger_ event_trigger internal oid regclass regproc name"
  ).split(/\s+/),
);

const IDENT = String.raw`(?:"(?:[^"]|""){1,63}"|[A-Za-z_][A-Za-z0-9_$]{0,62})`;
const QNAME = String.raw`${IDENT}(?:\s{0,5}\.\s{0,5}${IDENT}){0,2}`;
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
const CALL = new RegExp(String.raw`(?<![\w$."])(${QNAME})\s{0,5}\(`, "g");
const WORD = /"(?:[^"]|""){1,63}"|[A-Za-z_][A-Za-z0-9_$]{0,62}/g;

/** Identifiant SQL normalisé : sans guillemets (casse gardée) ou en minuscules (non cité). */
function normIdent(s: string): string {
  return s.startsWith('"') ? s.slice(1, -1).replace(/""/g, '"') : s.toLowerCase();
}
export function normQName(q: string): string {
  const parts: string[] = [];
  const r = new RegExp(IDENT, "g");
  let m: RegExpExecArray | null;
  while ((m = r.exec(q)) && parts.length < 3) parts.push(normIdent(m[0]));
  return parts.join(".");
}
const lastPart = (q: string) => q.split(".").pop() ?? q;

export interface SqlStatement {
  /**
   * Code de l'instruction : commentaires retirés, chaînes vidées (''), corps $…$ remplacés par « $$ ». Chaque fin
   * de ligne du texte d'origine y est conservée : la ligne d'une position du code se calcule depuis `codeLine`.
   */
  code: string;
  /** Ligne du premier caractère de `code` (juste après le « ; » précédent). */
  codeLine: number;
  startLine: number;
  endLine: number;
  bodies: { text: string; line: number }[];
}

/** Découpe un texte SQL en instructions (lecteur lexical linéaire, sans expression régulière sur le fichier). */
export function splitSql(text: string): SqlStatement[] {
  const out: SqlStatement[] = [];
  const n = text.length;
  let i = 0;
  let line = 1;
  let code = "";
  let codeLine = 1;
  let start = -1;
  let bodies: { text: string; line: number }[] = [];
  const newlines = (from: number, to: number) => {
    let k = 0;
    for (let p = from; p < to; p++) if (text.charCodeAt(p) === 10) k += 1;
    return k;
  };
  const push = (s: string) => {
    if (code.length < MAX_STATEMENT_CODE) code += s;
  };
  const begin = () => {
    if (start < 0) start = line;
  };
  const flush = () => {
    if (code.trim()) out.push({ code, codeLine, startLine: start < 0 ? line : start, endLine: line, bodies });
    code = "";
    codeLine = line;
    start = -1;
    bodies = [];
  };
  while (i < n) {
    const c = text[i];
    const next = text[i + 1];
    if (c === "\n") {
      line += 1;
      push("\n");
      i += 1;
      continue;
    }
    if (c === "-" && next === "-") {
      const end = text.indexOf("\n", i);
      i = end < 0 ? n : end;
      continue;
    }
    if (c === "/" && next === "*") {
      let depth = 1;
      const from = i;
      i += 2;
      while (i < n && depth > 0) {
        if (text[i] === "\n") line += 1;
        if (text[i] === "/" && text[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (text[i] === "*" && text[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else i += 1;
      }
      push(" " + "\n".repeat(newlines(from, i)));
      continue;
    }
    if (c === "'") {
      begin();
      const from = i;
      const escaped = i > 0 && /[eE]/.test(text[i - 1]) && (i < 2 || !/[\w$]/.test(text[i - 2]));
      i += 1;
      while (i < n) {
        const ch = text[i];
        if (ch === "\n") line += 1;
        if (escaped && ch === "\\") {
          if (text[i + 1] === "\n") line += 1; // « E'…\<saut de ligne>…' » : la ligne compte quand même
          i += 2;
          continue;
        }
        if (ch === "'") {
          if (text[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      push("''" + "\n".repeat(newlines(from, i)));
      continue;
    }
    if (c === '"') {
      begin();
      let j = i + 1;
      while (j < n) {
        if (text[j] === '"') {
          if (text[j + 1] === '"') {
            j += 2;
            continue;
          }
          break;
        }
        if (text[j] === "\n") line += 1;
        j += 1;
      }
      const keep = Math.min(j + 1, i + 200);
      push(text.slice(i, keep) + "\n".repeat(newlines(keep, Math.min(j + 1, n))));
      i = j + 1;
      continue;
    }
    if (c === "$" && (i === 0 || !/[\w$]/.test(text[i - 1]))) {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]{0,62})?\$/.exec(text.slice(i, i + 66));
      if (m) {
        begin();
        const tag = m[0];
        const close = text.indexOf(tag, i + tag.length);
        const bodyStart = i + tag.length;
        const bodyEnd = close < 0 ? n : close;
        const body = text.slice(bodyStart, bodyEnd);
        bodies.push({ text: body.length > MAX_STATEMENT_CODE ? body.slice(0, MAX_STATEMENT_CODE) : body, line });
        const inBody = newlines(bodyStart, bodyEnd);
        line += inBody;
        push(" $$ " + "\n".repeat(inBody));
        i = close < 0 ? n : close + tag.length;
        continue;
      }
    }
    if (c === ";") {
      flush();
      i += 1;
      continue;
    }
    // Suite de caractères ordinaires : copiée d'un bloc jusqu'au prochain caractère significatif.
    let j = i + 1;
    while (j < n && !SPECIAL[text.charCodeAt(j)]) j += 1;
    const run = text.slice(i, j);
    if (start < 0 && /\S/.test(run)) begin();
    push(run);
    i = j;
  }
  flush();
  return out;
}

/** Caractères qui interrompent une suite ordinaire : \n - / ' " $ ; */
const SPECIAL = (() => {
  const t = new Uint8Array(128);
  for (const ch of "\n-/'\"$;") t[ch.charCodeAt(0)] = 1;
  return t;
})();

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
function lineAt(st: SqlStatement, at: number): number {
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
  /** Appels de fonctions dans `code` ; ligne de chaque appel = `codeLine` + fins de ligne qui le précèdent. */
  const calls = (sym: string, code: string, codeLine: number, self?: string) => {
    CALL.lastIndex = 0;
    let m: RegExpExecArray | null;
    let count = 0;
    let at = 0;
    let line = codeLine;
    while ((m = CALL.exec(code)) && count < 2_000) {
      count += 1;
      for (; at < m.index; at++) if (code.charCodeAt(at) === 10) line += 1;
      const q = normQName(m[1]);
      const last = lastPart(q);
      if (!q || SQL_KEYWORDS.has(last) || q === self) continue;
      addRef(sym, q, "call", line, { sql: true, sqlCandidate: true });
    }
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
      symbols.push({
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
      });
      sym = cleanName(local);
      if (table) addRef(sym, table, "reference", tableLine(st, table));
      if (d.fnGroup) {
        const fn = normQName(m[d.fnGroup]);
        addRef(sym, fn, "call", functionLine(st, fn), { sql: true });
      }
      break;
    }
    const w = WRITES.exec(head);
    if (w) addRef(sym, normQName(w[1]), "write", st.startLine);
    addTokens(sym, st.code);
    calls(sym, st.code, st.codeLine, sym === MODULE_LOCAL ? undefined : symbols[symbols.length - 1]?.local);
    // Corps de fonction (plpgsql/sql) : relu par le même lecteur (chaînes et commentaires retirés) ; ses lignes
    // partent de celle du « $tag$ » d'ouverture.
    for (const b of st.bodies) {
      for (const sub of splitSql(b.text)) {
        addTokens(sym, sub.code);
        calls(sym, sub.code, b.line + sub.codeLine - 1, symbols[symbols.length - 1]?.local);
      }
    }
  }
  for (const s of symbols) s.tokens = cleanTokens(tokens.get(s.local) ?? [], s.local === MODULE_LOCAL ? MAX_TOKENS_PER_MODULE : MAX_TOKENS_PER_SYMBOL);
  if (truncated) symbols[0].meta = { truncated: true };
  return { language: "sql", lineCount, symbols, refs: [...refs.values()], imports: [] };
}
