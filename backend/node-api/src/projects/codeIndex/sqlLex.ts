// CC LOT 3 / LOT 4 — lecture lexicale du SQL, partagée par l'extracteur SQL (migrations), le modèle des bases
// (graph/ddl.ts) et les extracteurs TypeScript et Python (SQL écrit dans une chaîne : « db.fetch("SELECT … FROM t") »).
//
// Lecteur LINÉAIRE (aucune expression régulière sur un fichier entier) : commentaires `--` et `/* */` imbriqués,
// chaînes '' et E'' VIDÉES (une valeur n'est jamais conservée), identifiants entre guillemets, corps $tag$…$tag$
// mis de côté. Les expressions de repérage (tables lues et écrites, fonctions appelées) sont BORNÉES et ne voient
// que le code d'une instruction, déjà débarrassé de ses chaînes et commentaires.

/** Mots du langage : ni identifiants de l'index lexical, ni appels de fonctions, ni tables. */
export const SQL_KEYWORDS = new Set(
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

export const IDENT = String.raw`(?:"(?:[^"]|""){1,63}"|[A-Za-z_][A-Za-z0-9_$]{0,62})`;
export const QNAME = String.raw`${IDENT}(?:\s{0,5}\.\s{0,5}${IDENT}){0,2}`;

/** Identifiant SQL normalisé : sans guillemets (casse gardée) ou en minuscules (non cité). */
export function normIdent(s: string): string {
  return s.startsWith('"') ? s.slice(1, -1).replace(/""/g, '"') : s.toLowerCase();
}
const IDENT_G = new RegExp(IDENT, "g");
export function normQName(q: string): string {
  // Cas courant (identifiant simple non cité) sans expression régulière.
  if (/^[A-Za-z_][A-Za-z0-9_$]{0,62}$/.test(q)) return q.toLowerCase();
  const parts: string[] = [];
  IDENT_G.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IDENT_G.exec(q)) && parts.length < 3) parts.push(normIdent(m[0]));
  return parts.join(".");
}
export const lastPart = (q: string) => q.split(".").pop() ?? q;

const MAX_STATEMENT_CODE = 100_000;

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

// --- CC LOT 4 : tables lues et écrites, fonctions appelées, dans le code d'une instruction ---------------------

export type SqlTableUse = "read" | "write" | "reference";

export interface SqlScan {
  /** Tables (ou vues) visées, nom normalisé (« schéma.table » si qualifié) ; première ligne par (nom, usage). */
  tables: { name: string; kind: SqlTableUse; line: number }[];
  /** Fonctions appelées (« nom( » hors mots du langage) : à confirmer contre les fonctions du projet. */
  calls: { name: string; line: number }[];
}

const TABLE_WRITE = new RegExp(
  String.raw`\b(?:INSERT\s+INTO|DELETE\s+FROM(?:\s+ONLY)?|MERGE\s+INTO|TRUNCATE(?:\s+TABLE)?(?:\s+ONLY)?)\s+(${QNAME})|\bUPDATE\s+(?:ONLY\s+)?(${QNAME})(?:\s+(?:AS\s+)?${IDENT})?\s+SET\b`,
  "gi",
);
// FROM / JOIN / USING suivis d'un nom qui n'est pas un appel (« FROM f( ») ; « DELETE FROM » (écriture) et
// « IS DISTINCT FROM x » (comparaison) sont écartés après coup (voir PRECEDED_BY_DELETE).
const TABLE_READ = new RegExp(String.raw`\b(FROM|JOIN|USING)\s+(?:ONLY\s+)?(${QNAME})(?!\s*[(.])`, "gi");
const PRECEDED_BY_DELETE = /\b(?:DELETE|DISTINCT)\s+$/i;
const ROWTYPE = new RegExp(String.raw`(${QNAME})\s*%\s*ROWTYPE\b`, "gi");
const SETOF = new RegExp(String.raw`\bRETURNS\s+SETOF\s+(${QNAME})`, "gi");
const CTE = new RegExp(String.raw`(?:\bWITH\s+(?:RECURSIVE\s+)?|,\s*)(${IDENT})\s*(?:\([^()]{0,400}\)\s*)?AS\s*(?:NOT\s+)?(?:MATERIALIZED\s+)?\(`, "gi");
const CALL = new RegExp(String.raw`(?<![\w$."])(${QNAME})\s{0,5}\(`, "g");
/** Suite d'une liste « FROM a x, b y » : élément suivant après une virgule. */
const FROM_LIST_NEXT = new RegExp(String.raw`^\s*(?:AS\s+)?(?:${IDENT})?\s*,\s*(?:ONLY\s+)?(${QNAME})(?!\s*[(.])`, "i");
/** « EXTRACT(EPOCH FROM x) », « SUBSTRING(s FROM 2) », « TRIM(BOTH FROM s) » : FROM n'y désigne pas une table. */
const NON_TABLE_FROM = new Set(["extract", "substring", "substr", "trim", "overlay", "position"]);
const MAX_SCAN_MATCHES = 4_000;

/** Le FROM en `at` est-il l'argument d'une fonction comme EXTRACT ou SUBSTRING ? (remontée bornée) */
function insideNonTableCall(code: string, at: number): boolean {
  let depth = 0;
  for (let k = at - 1; k >= 0 && k >= at - 600; k--) {
    const c = code.charCodeAt(k);
    if (c === 41) depth += 1; // )
    else if (c === 40) {
      // (
      if (depth === 0) {
        const m = /([A-Za-z_][\w$]*)\s*$/.exec(code.slice(Math.max(0, k - 40), k));
        return !!m && NON_TABLE_FROM.has(m[1].toLowerCase());
      }
      depth -= 1;
    }
  }
  return false;
}

/**
 * Tables lues (FROM, JOIN, USING), écrites (INSERT INTO, UPDATE … SET, DELETE FROM, MERGE INTO, TRUNCATE) ou
 * référencées (`t%ROWTYPE`, `RETURNS SETOF t`), et fonctions appelées, dans le code d'UNE instruction (chaînes et
 * commentaires déjà retirés par `splitSql`). Les noms d'expressions de table communes (WITH x AS (…)) sont
 * écartés. Les lignes partent de `codeLine` (fins de ligne conservées dans `code`).
 */
export function scanSqlCode(code: string, codeLine: number, self?: string): SqlScan {
  const hits: { at: number; name: string; kind: SqlTableUse | "call" }[] = [];
  const ctes = new Set<string>();
  let m: RegExpExecArray | null;
  let guard = 0;
  // Chaque expression ne tourne que si son mot-clé apparaît (la plupart des instructions d'un corps n'en ont aucun).
  const lc = code.toLowerCase();
  const has = (w: string) => lc.includes(w);
  if (has("with") && has("as")) {
    CTE.lastIndex = 0;
    while ((m = CTE.exec(code)) && guard++ < MAX_SCAN_MATCHES) ctes.add(normIdent(m[1]));
  }
  if (has("into") || has("update") || has("delete") || has("truncate")) {
    TABLE_WRITE.lastIndex = 0;
    while ((m = TABLE_WRITE.exec(code)) && guard++ < MAX_SCAN_MATCHES) hits.push({ at: m.index, name: normQName(m[1] ?? m[2]), kind: "write" });
  }
  TABLE_READ.lastIndex = 0;
  while ((has("from") || has("join") || has("using")) && (m = TABLE_READ.exec(code)) && guard++ < MAX_SCAN_MATCHES) {
    if (m[1].toUpperCase() === "FROM" && (PRECEDED_BY_DELETE.test(code.slice(Math.max(0, m.index - 30), m.index)) || insideNonTableCall(code, m.index))) continue;
    hits.push({ at: m.index, name: normQName(m[2]), kind: "read" });
    if (m[1].toUpperCase() !== "FROM") continue;
    // « FROM a x, b y, c » : les éléments suivants de la liste.
    let pos = m.index + m[0].length;
    for (let k = 0; k < 10; k++) {
      const next = FROM_LIST_NEXT.exec(code.slice(pos, pos + 400));
      if (!next) break;
      hits.push({ at: pos, name: normQName(next[1]), kind: "read" });
      pos += next[0].length;
    }
  }
  for (const r of [has("rowtype") ? ROWTYPE : null, has("setof") ? SETOF : null]) {
    if (!r) continue;
    r.lastIndex = 0;
    while ((m = r.exec(code)) && guard++ < MAX_SCAN_MATCHES) hits.push({ at: m.index, name: normQName(m[1]), kind: "reference" });
  }
  CALL.lastIndex = 0;
  while (has("(") && (m = CALL.exec(code)) && guard++ < MAX_SCAN_MATCHES) {
    const q = normQName(m[1]);
    if (!q || SQL_KEYWORDS.has(lastPart(q)) || q === self) continue;
    hits.push({ at: m.index, name: q, kind: "call" });
  }
  hits.sort((a, b) => a.at - b.at);
  const tables = new Map<string, { name: string; kind: SqlTableUse; line: number }>();
  const calls = new Map<string, { name: string; line: number }>();
  let at = 0;
  let line = codeLine;
  for (const h of hits) {
    for (; at < h.at; at++) if (code.charCodeAt(at) === 10) line += 1;
    if (!h.name) continue;
    if (h.kind === "call") {
      if (!calls.has(h.name)) calls.set(h.name, { name: h.name, line });
      continue;
    }
    const last = lastPart(h.name);
    if (SQL_KEYWORDS.has(last) || (!h.name.includes(".") && ctes.has(h.name))) continue;
    const key = `${h.name}\u0000${h.kind}`;
    if (!tables.has(key)) tables.set(key, { name: h.name, kind: h.kind, line });
  }
  // Une table écrite par « DELETE FROM t » / « INSERT INTO t … SELECT … FROM t » n'est pas comptée deux fois
  // comme « référencée » : seules les lectures et écritures distinctes restent.
  return { tables: [...tables.values()], calls: [...calls.values()] };
}

/**
 * Saute les commentaires et blancs de tête d'une chaîne, en temps LINÉAIRE (une boucle, pas une expression : une
 * expression « (commentaire\s*)* » dont le corps peut contenir la fin d'un commentaire explose sur « /**​/… »).
 */
function skipLeadingComments(text: string): string {
  let i = 0;
  for (let k = 0; k < 50 && i < text.length; k++) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text.startsWith("--", i)) {
      const nl = text.indexOf("\n", i);
      if (nl < 0) return "";
      i = nl + 1;
    } else if (text.startsWith("/*", i)) {
      const close = text.indexOf("*/", i + 2);
      if (close < 0 || close - i > 400) return "";
      i = close + 2;
    } else break;
  }
  return text.slice(i);
}

const QN = String.raw`"?[A-Za-z_][\w$]*"?(?:\s*\.\s*"?[A-Za-z_][\w$]*"?)?`;
/**
 * Forme d'une VRAIE requête, par mot de tête (un texte d'interface « Delete from favorites », « Insert into playlist
 * failed », « With love from friends » n'en est pas une). Expressions ancrées, sans quantificateurs imbriqués.
 */
const QUERY_SHAPES: Record<string, RegExp> = {
  SELECT: /^SELECT\s+\S/i,
  WITH: new RegExp(String.raw`^WITH\s+(?:RECURSIVE\s+)?"?[A-Za-z_][\w$]*"?\s*(?:\([^()]{0,400}\)\s*)?AS\s+(?:NOT\s+)?(?:MATERIALIZED\s+)?\(`, "i"),
  INSERT: new RegExp(String.raw`^INSERT\s+INTO\s+${QN}\s*(?:AS\s+"?[A-Za-z_][\w$]*"?\s*)?(?:\(|VALUES\b|SELECT\b|DEFAULT\s+VALUES\b|OVERRIDING\b|WITH\b)`, "i"),
  UPDATE: new RegExp(String.raw`^UPDATE\s+(?:ONLY\s+)?${QN}\s+(?:(?:AS\s+)?"?[A-Za-z_][\w$]*"?\s+)?SET\b`, "i"),
  DELETE: new RegExp(String.raw`^DELETE\s+FROM\s+(?:ONLY\s+)?${QN}(?:\s+(?:AS\s+)?(?!WHERE\b|USING\b|RETURNING\b)"?[A-Za-z_][\w$]*"?)?\s*(?:WHERE\b|USING\b|RETURNING\b|;|$)`, "i"),
  MERGE: new RegExp(String.raw`^MERGE\s+INTO\s+${QN}`, "i"),
  TRUNCATE: new RegExp(String.raw`^TRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?${QN}\s*(?:,|;|$|RESTART\b|CONTINUE\b|CASCADE\b|RESTRICT\b)`, "i"),
  CALL: new RegExp(String.raw`^CALL\s+${QN}\s*\(`, "i"),
};
const SQL_SHAPE = /\b(FROM|INTO|SET|JOIN|VALUES|RETURNING|TABLE)\b/i;
/** CC LOT 4 — appel d'une fonction SQL sans FROM (« select public.suggest_items($1, $2) »). */
const SQL_CALL_SHAPE = new RegExp(String.raw`^SELECT\s+${QN}\s*\(`, "i");
/** Phrase d'interface : premier mot en casse de titre (« Delete », « Select »), une ligne, aucune ponctuation SQL. */
const PROSE = /^[A-Z][a-z]+\b[^*(),=;$?:@'"\n\[\]{}<>|%]*$/;
export const MAX_SQL_STRING = 50_000;

/** Une chaîne du code ressemble-t-elle à une requête SQL ? (mot de requête en tête, puis forme de requête) */
export function looksLikeSql(text: string): boolean {
  if (text.length < 12 || text.length > MAX_SQL_STRING) return false;
  const body = skipLeadingComments(text.slice(0, 2_000)).slice(0, 600);
  const word = /^[A-Za-z]+/.exec(body)?.[0].toUpperCase() ?? "";
  const shape = QUERY_SHAPES[word];
  if (!shape || !shape.test(body)) return false;
  if (PROSE.test(text.trim())) return false;
  if (word === "SELECT") return SQL_SHAPE.test(text.slice(0, 20_000)) || SQL_CALL_SHAPE.test(body);
  return true;
}

/**
 * Requête écrite dans une chaîne du code (TypeScript, Python) : tables visées et fonctions appelées, lignes
 * comptées depuis `startLine` (ligne de début de la chaîne). Le texte n'est jamais conservé.
 */
export function sqlStringRefs(text: string, startLine: number): SqlScan {
  const tables: SqlScan["tables"] = [];
  const calls: SqlScan["calls"] = [];
  for (const st of splitSql(text)) {
    const s = scanSqlCode(st.code, startLine + st.codeLine - 1);
    tables.push(...s.tables);
    calls.push(...s.calls);
    for (const b of st.bodies) {
      for (const sub of splitSql(b.text)) {
        const sb = scanSqlCode(sub.code, startLine + b.line - 1 + sub.codeLine - 1);
        tables.push(...sb.tables);
        calls.push(...sb.calls);
      }
    }
  }
  return { tables, calls };
}
