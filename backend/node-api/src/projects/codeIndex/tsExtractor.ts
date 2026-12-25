// CC LOT 3 — extraction TypeScript / JavaScript par AST (compilateur TypeScript, analyse syntaxique seule : aucun
// typage, aucune résolution de module par le compilateur, aucun accès disque ; le texte vient de ProjectReader).
//
// Symboles : fonctions, classes et méthodes, interfaces, types, énumérations, constantes et variables de premier
// niveau, méthodes d'objets de service (« export const svc = { create() {} } »), composants React (nom en
// majuscule dans un .tsx/.jsx), gestionnaires de routes (« app.get('/x', async () => …) », même dans un plugin).
// Références : appels, « new », éléments JSX, héritage, décorateurs, et usages d'une liaison de module (fonction
// importée passée en argument : « app.register(routesCanaux) »). Les appels très courants sur des valeurs locales
// (« tableau.map », « texte.trim ») et les globales du langage (console, JSON, Math…) ne sont pas retenus.
//
// CC LOT 4 : accès aux bases (fonctions SQL appelées par « rpc », tables lues / écrites par « .from('t') » ou par du
// SQL écrit dans une chaîne), préfixes et montages des routes (« register(plugin, { prefix }) », « use('/x', r) »),
// gardes déclarées par les options d'une route (authentification, limitation de débit). Rien n'est exécuté.
import ts from "typescript";
import path from "node:path";
import { scrubRoutePath } from "../baseline.js";
import { looksLikeSql, sqlStringRefs } from "./sqlLex.js";
import { lazyImportOf, UiCollector, type UiContext } from "./uiExtract.js";
import {
  cleanName,
  cleanDoc,
  cleanText,
  cleanTokens,
  maskLiterals,
  MAX_DOCSTRING,
  MAX_IMPORTS_PER_FILE,
  MAX_MOUNTS_PER_FILE,
  MAX_REFS_PER_FILE,
  MAX_SIGNATURE,
  MAX_SYMBOLS_PER_FILE,
  MAX_TOKENS_PER_MODULE,
  MAX_TOKENS_PER_SYMBOL,
  MODULE_LOCAL,
  type ExtractedImport,
  type ExtractedRef,
  type ExtractedSymbol,
  type FileExtraction,
  type Language,
  type RefKind,
  type RouteMount,
  tokenLooksSecret,
  type SymbolKind,
} from "./types.js";

export const TS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "options", "head", "all"]);
const ROUTE_RECEIVERS = new Set(["app", "router", "fastify", "server", "instance", "api", "routes", "r"]);

// CC LOT 4 — accès aux bases depuis le code.
/** Nom de fonction SQL appelable (« nom » ou « schéma.nom ») : jamais une URL, un chemin ou une phrase. */
const SQL_NAME = /^[A-Za-z_][\w$]{0,62}(?:\.[A-Za-z_][\w$]{0,62})?$/;
const TABLE_NAME = /^[A-Za-z_][\w$]{0,62}$/;
/** Méthode qui suit « .from('t') » (supabase-js, knex…) : lecture ou écriture de la table. */
const TABLE_METHODS: Record<string, RefKind> = { select: "read", insert: "write", update: "write", upsert: "write", delete: "write" };
/** Gardes de route : noms qui exigent une session (vrai) ou l'ouvrent aux visiteurs (faux). Jamais deviné au-delà. */
const AUTH_REQUIRED = /^(auth|authenticate|authenticated|requireAuth|requireUser|requireLogin|requireSession|ensureAuth|ensureAuthenticated|ensureLoggedIn|verifyJwt|verifyToken|jwtVerify|isAuthenticated|sensitive|requireAdmin|adminOnly|protect|protected|requireInternal|internalOnly)$/i;
const AUTH_OPTIONAL = /^(open|optional|optionalAuth|public|publicRoute|perVisitor|anonymous|noAuth|unauthenticated)$/i;
const RATE_LIMIT = /rate_?limit/i;
const MAX_GUARD_NAMES = 40;

/** Préfixe + chemin (« /v1 » + « /posts » → « /v1/posts ») ; jamais de « // ». */
export function joinRoutePath(prefix: string, p: string): string {
  const lead = (x: string) => (x && !x.startsWith("/") ? `/${x}` : x); // « prefix: 'v2' » vaut « /v2 »
  if (!prefix) return lead(p) || "/";
  const a = lead(prefix).replace(/\/+$/, "");
  if (!p || p === "/") return a || "/";
  return `${a}${p.startsWith("/") ? "" : "/"}${p}`;
}

/** Indice de base d'un appel (« core.base1.rpc » → « base1 », « clientFor(t).rpc » → « clientfor »). */
function receiverHint(e: ts.Expression): string | undefined {
  const r = unwrap(e);
  let name: string | null = null;
  if (ts.isIdentifier(r)) name = r.text;
  else if (ts.isPropertyAccessExpression(r)) name = r.name.text;
  else if (ts.isCallExpression(r)) {
    const c = calleeName(r.expression);
    name = c ? c.member ?? c.root : null;
  }
  return name && name.length <= 40 ? name.toLowerCase() : undefined;
}

/** Globales du langage et des tests : leurs appels ne sont pas des appels du projet (sauf si redéfinies). */
const BUILTIN_ROOTS = new Set([
  "console", "JSON", "Object", "Array", "Math", "Promise", "Number", "String", "Date", "Reflect", "Symbol", "Boolean",
  "BigInt", "Error", "TypeError", "RangeError", "SyntaxError", "Map", "Set", "WeakMap", "WeakSet", "RegExp", "Buffer",
  "process", "globalThis", "window", "document", "navigator", "localStorage", "sessionStorage", "Intl", "URL",
  "URLSearchParams", "structuredClone", "setTimeout", "setInterval", "clearTimeout", "clearInterval", "setImmediate",
  "queueMicrotask", "parseInt", "parseFloat", "isNaN", "isFinite", "encodeURIComponent", "decodeURIComponent",
  "encodeURI", "decodeURI", "fetch", "require", "describe", "it", "test", "expect", "beforeEach", "afterEach",
  "beforeAll", "afterAll", "vi", "jest", "Uint8Array", "ArrayBuffer", "TextEncoder", "TextDecoder", "AbortController",
  "Response", "Request", "Headers", "FormData", "Blob", "File", "crypto",
]);

/** Méthodes des types du langage : sur une valeur locale (paramètre, variable), « x.map() » n'est pas un appel du projet. */
const COMMON_METHODS = new Set([
  "map", "filter", "forEach", "reduce", "reduceRight", "push", "pop", "shift", "unshift", "slice", "splice", "join",
  "split", "trim", "trimStart", "trimEnd", "toLowerCase", "toUpperCase", "includes", "indexOf", "lastIndexOf", "find",
  "findIndex", "findLast", "findLastIndex", "some", "every", "keys", "values", "entries", "has", "add", "then", "catch",
  "finally", "replace", "replaceAll", "startsWith", "endsWith", "toString", "toFixed", "toISOString", "concat", "sort",
  "reverse", "flat", "flatMap", "fill", "test", "exec", "match", "matchAll", "padStart", "padEnd", "charAt",
  "charCodeAt", "codePointAt", "substring", "substr", "repeat", "at", "log", "error", "warn", "info", "debug", "trace",
  "assign", "freeze", "from", "of", "isArray", "parse", "stringify", "resolve", "reject", "all", "allSettled", "race",
  "any", "apply", "call", "bind", "getTime", "valueOf", "localeCompare", "normalize", "toLocaleString", "toJSON",
  "toLocaleDateString", "toLocaleTimeString", "getFullYear", "getMonth", "getDate", "getHours", "getMinutes",
  "preventDefault", "stopPropagation", "clear", "subarray", "readUInt32BE", "writeUInt32BE",
]);

function languageOf(file: string): Language {
  const ext = path.posix.extname(file).toLowerCase();
  if (ext === ".tsx") return "tsx";
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return "typescript";
  return "javascript";
}

function scriptKindOf(file: string): ts.ScriptKind {
  const ext = path.posix.extname(file).toLowerCase();
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".jsx") return ts.ScriptKind.JSX;
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

const MAX_DEPTH = 1_500;

interface Ctx {
  /** Symbole courant (attribution des appels et des identifiants). */
  sym: string;
  /** Classe englobante (résolution de « this.m() »). */
  cls: string | null;
  /** À l'intérieur d'un corps de fonction (les déclarations n'y deviennent plus des symboles). */
  inFunction: boolean;
  /** À l'intérieur d'un type (identifiants comptés, aucune référence). */
  inType: boolean;
  /** CC LOT 4 — portée lexicale courante (blocs, fonctions et leurs paramètres, boucles, « catch »). */
  scope: Scope | null;
}

/**
 * CC LOT 4 — une portée lexicale : noms déclarés dans un bloc (hissés : fonctions, classes, let/const/var, motifs de
 * déstructuration), une fonction (paramètres), une boucle (« for (const x of …) »), un « catch ». Chaque nom renvoie à
 * l'identifiant qui le déclare : un appel ou une valeur est relié à la déclaration la plus proche (masquage).
 * Limite : un « var » déclaré dans un bloc imbriqué est vu comme local à ce bloc (et non à toute la fonction).
 */
interface Scope {
  decls: Map<string, ts.Identifier>;
  parent: Scope | null;
  /** Portée du module : ses noms restent résolus comme avant (imports, symboles de premier niveau). */
  root: boolean;
}

/** Référence par nom nu vers une déclaration locale : reliée après le parcours (une fonction hissée peut suivre son usage). */
interface PendingName {
  from: string;
  name: string;
  kind: RefKind;
  line: number;
  decl: ts.Identifier;
  /** Usage en valeur (« preHandler: requireAuthor ») : rien n'est gardé si la déclaration n'est pas une fonction locale. */
  valueOnly: boolean;
}

const MAX_PENDING_NAMES = 20_000;
const MAX_SCOPE_WALK = 256;
const MAX_CONST_INITS = 20_000;

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return !!mods?.some((m) => m.kind === kind);
}

function unwrap(e: ts.Expression): ts.Expression {
  let cur = e;
  for (let i = 0; i < 20; i++) {
    if (ts.isParenthesizedExpression(cur) || ts.isNonNullExpression(cur) || ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isTypeAssertionExpression(cur)) cur = cur.expression;
    else break;
  }
  return cur;
}

function isFunctionLike(e: ts.Node | undefined): e is ts.ArrowFunction | ts.FunctionExpression {
  return !!e && (ts.isArrowFunction(e) || ts.isFunctionExpression(e));
}

/** Fonction enveloppée (« memo(() => …) », « forwardRef(function X() {…}) ») : la fonction elle-même. */
function functionInitializer(init: ts.Expression | undefined): ts.ArrowFunction | ts.FunctionExpression | null {
  if (!init) return null;
  const e = unwrap(init);
  if (isFunctionLike(e)) return e;
  if (ts.isCallExpression(e) && e.arguments.length && isFunctionLike(unwrap(e.arguments[0]))) return unwrap(e.arguments[0]) as ts.ArrowFunction | ts.FunctionExpression;
  return null;
}

function bindingNameText(name: ts.BindingName): string {
  if (ts.isIdentifier(name)) return name.text;
  if (ts.isObjectBindingPattern(name)) return `{${name.elements.map((el) => bindingNameText(el.name)).join(", ")}}`;
  return `[${name.elements.map((el) => (ts.isOmittedExpression(el) ? "" : bindingNameText(el.name))).join(", ")}]`;
}

/** Nom appelé tel qu'écrit : « f », « a.b.c », « this.m », « *.m » ; racine nommée (pour le filtrage et la résolution). */
export function calleeName(expr: ts.Expression): { text: string; root: string | null; member: string | null } | null {
  let e = unwrap(expr);
  if (ts.isIdentifier(e)) return { text: e.text, root: e.text, member: null };
  const parts: string[] = [];
  for (let i = 0; i < 30; i++) {
    if (ts.isPropertyAccessExpression(e)) {
      parts.unshift(e.name.text);
      e = unwrap(e.expression);
    } else if (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression)) {
      // cfg["clé"]() : la chaîne n'est gardée que si c'est un nom plausible — identifiant ou nom d'événement
      // (« media.review_required », « user:created ») — sans aucun mot ressemblant à un jeton (jamais une valeur).
      const key = e.argumentExpression.text;
      parts.unshift(/^[A-Za-z_$][\w$.:-]{0,63}$/.test(key) && !key.split(/[.:-]/).some(tokenLooksSecret) ? key : "…");
      e = unwrap(e.expression);
    } else break;
  }
  if (!parts.length) return null;
  const member = parts[parts.length - 1];
  let root: string | null = null;
  if (ts.isIdentifier(e)) root = e.text;
  else if (e.kind === ts.SyntaxKind.ThisKeyword) root = "this";
  else if (e.kind === ts.SyntaxKind.SuperKeyword) root = "super";
  const chain = root ? [root, ...parts] : ["*", member];
  const text = chain.length > 4 ? [chain[0], "…", ...chain.slice(-2)].join(".") : chain.join(".");
  return { text: text.slice(0, 200), root, member };
}

/** Extraction d'un fichier TypeScript / JavaScript. Ne lève jamais : un échec est rendu dans `error`. */
export function extractTypeScript(file: string, text: string): FileExtraction {
  const language = languageOf(file);
  const lineCount = text ? text.split("\n").length : 0;
  let sf: ts.SourceFile;
  try {
    sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, scriptKindOf(file));
  } catch (e) {
    return { language, lineCount, symbols: [], refs: [], imports: [], error: e instanceof RangeError ? "imbrication excessive" : "analyse impossible" };
  }
  try {
    return new TsWalker(file, sf, language, lineCount).run();
  } catch (e) {
    return { language, lineCount, symbols: [], refs: [], imports: [], error: e instanceof RangeError ? "imbrication excessive" : "analyse impossible" };
  }
}

class TsWalker {
  private readonly symbols: ExtractedSymbol[] = [];
  private readonly symbolByLocal = new Map<string, ExtractedSymbol>();
  private readonly tokens = new Map<string, Set<string>>();
  private readonly refs = new Map<string, ExtractedRef>();
  private readonly imports: ExtractedImport[] = [];
  // Sans prototype : « export { x as toString } » ou « __proto__ » ne rencontrent jamais Object.prototype.
  private readonly exportAliases: Record<string, string> = Object.create(null) as Record<string, string>;
  /** Positions des « \n » : numéros de ligne comptés comme un éditeur (U+2028, « \r » seul ne comptent pas). */
  private readonly newlines: number[] = [];
  /** Liaisons de module : imports et déclarations de premier niveau (fonctions, classes, objets de service). */
  private readonly moduleBindings = new Set<string>();
  private readonly importBindings = new Set<string>();
  private readonly consumed = new WeakSet<ts.Node>();
  private readonly isComponentFile: boolean;
  /** CC LOT 4 — receveurs de routes visibles ici (paramètre d'un plugin écrit sur place) → préfixe connu. */
  private readonly receiverPrefix = new Map<string, string>();
  /** Montages de plugins de routes (register / use) : chemins complets calculés par graph/apiModel.ts. */
  private readonly mounts: RouteMount[] = [];
  /** Noms lus dans l'initialisation d'une variable (« const guard = g.auth(RATE_LIMITS.x) ») : symbole + nom → noms. */
  private readonly localInits = new Map<string, string[]>();
  /** Appels « .from('t') » déjà rattachés à leur lecture / écriture (« .from('t').select() »). */
  private readonly tableCalls = new WeakSet<ts.Node>();
  /** CC LOT 4 — fonctions locales nommées (« const requireReadable = async () => … » dans un plugin) : identifiant déclarant → symbole créé. */
  private readonly localFnByDecl = new Map<ts.Identifier, string>();
  /** CC LOT 4 — constante initialisée par une fabrique ou une classe du module (« const svc = createX(core) ») : identifiant déclarant → nom appelé. */
  private readonly instanceByDecl = new Map<ts.Identifier, string>();
  /** CC LOT 4 — objets rendus par une fonction de premier niveau (« return { send() {…} } ») → symbole de la fabrique. */
  private readonly factoryObjects = new WeakMap<ts.Node, string>();
  /** CC LOT 4 — enveloppes d'un appel RPC (« const svc = (fn, a) => core.base1.rpcService(fn, a) ») : identifiant déclarant → base suggérée (« - » : aucune). */
  private readonly rpcWrapperByDecl = new Map<ts.Identifier, string>();
  /** CC LOT 4 — noms nus déclarés localement, reliés après le parcours (bindLocalCalls). */
  private readonly pendingNames: PendingName[] = [];
  /** CC LOT 5 — interface : arbres de routes, appels d'un chemin (API ou navigation), liens. */
  private readonly ui = new UiCollector();
  /** CC LOT 5 — constantes (identifiant déclarant → valeur) : « element={home} » d'une route. */
  private readonly constInitByDecl = new Map<ts.Identifier, ts.Expression>();
  /** CC LOT 5 — paramètres (identifiants déclarants) : un chemin préfixé devant un paramètre fait une fonction qui préfixe. */
  private readonly paramDecls = new WeakSet<ts.Identifier>();
  private truncated = false;
  private depth = 0;

  constructor(
    private readonly file: string,
    private readonly sf: ts.SourceFile,
    private readonly language: Language,
    private readonly lineCount: number,
  ) {
    this.isComponentFile = /\.(tsx|jsx)$/i.test(file);
    const text = sf.text;
    for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) this.newlines.push(i);
  }

  run(): FileExtraction {
    const moduleName = path.posix.basename(this.file);
    this.addSymbol({ local: MODULE_LOCAL, name: moduleName, kind: "module", lineStart: 1, lineEnd: Math.max(1, this.lineCount), signature: null, exported: false, docstring: null, parent: null, tokens: [] });
    this.collectModuleBindings();
    const root: Scope = { decls: new Map(), parent: null, root: true };
    this.declareStatements(root.decls, this.sf.statements);
    const ctx: Ctx = { sym: MODULE_LOCAL, cls: null, inFunction: false, inType: false, scope: root };
    for (const st of this.sf.statements) this.visit(st, ctx, this.sf);
    this.bindLocalCalls();
    for (const [exported, local] of Object.entries(this.exportAliases)) {
      const s = this.symbolByLocal.get(local);
      if (s) s.exported = true;
      if (exported === "default" && s) s.isDefault = true;
    }
    for (const s of this.symbols) s.tokens = cleanTokens(this.tokens.get(s.local) ?? [], s.local === MODULE_LOCAL ? MAX_TOKENS_PER_MODULE : MAX_TOKENS_PER_SYMBOL);
    const module = this.symbolByLocal.get(MODULE_LOCAL)!;
    if (this.imports.length > MAX_IMPORTS_PER_FILE) {
      this.imports.length = MAX_IMPORTS_PER_FILE;
      this.truncated = true;
    }
    if (this.truncated) module.meta = { ...(module.meta ?? {}), truncated: true };
    if (this.mounts.length) module.meta = { ...(module.meta ?? {}), mounts: this.mounts.slice(0, MAX_MOUNTS_PER_FILE) };
    const ui = this.ui.result();
    return { language: this.language, lineCount: this.lineCount, symbols: this.symbols, refs: [...this.refs.values()], imports: this.imports, exportAliases: this.exportAliases, ...(ui ? { ui } : {}) };
  }

  // --- utilitaires ------------------------------------------------------------------------------------------

  private line(pos: number): number {
    // Nombre de « \n » avant pos (recherche dichotomique), + 1.
    let lo = 0;
    let hi = this.newlines.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.newlines[mid] < pos) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  }
  private startLine(n: ts.Node): number {
    return this.line(n.getStart(this.sf));
  }
  private endLine(n: ts.Node): number {
    return this.line(n.getEnd());
  }
  private typeText(n: ts.Node | undefined): string {
    if (!n) return "";
    const t = maskLiterals(n.getText(this.sf).replace(/\s+/g, " ")); // avant la coupe (sinon la quote fermante manque)
    return t.length > 80 ? `${t.slice(0, 79)}…` : t;
  }
  private signature(name: string, node: ts.SignatureDeclaration): string | null {
    const params = node.parameters.map((p) => {
      const n = bindingNameText(p.name);
      const shown = n.length > 40 ? `${n.slice(0, 39)}…` : n;
      return `${p.dotDotDotToken ? "..." : ""}${shown}${p.questionToken || p.initializer ? "?" : ""}${p.type ? `: ${this.typeText(p.type)}` : ""}`;
    });
    const isAsync = hasModifier(node, ts.SyntaxKind.AsyncKeyword);
    return cleanText(`${isAsync ? "async " : ""}${name}(${params.join(", ")})${node.type ? `: ${this.typeText(node.type)}` : ""}`, MAX_SIGNATURE);
  }
  /**
   * Première ligne du commentaire de documentation (« /** … *\/ ») placé juste avant le nœud. Lu dans les
   * commentaires de tête (API publique, sans pointeurs parents : l'arbre est construit sans eux).
   */
  private doc(node: ts.Node): string | null {
    const text = this.sf.text;
    const ranges = ts.getLeadingCommentRanges(text, node.pos);
    const last = ranges?.[ranges.length - 1];
    if (!last || last.kind !== ts.SyntaxKind.MultiLineCommentTrivia || !text.startsWith("/**", last.pos) || last.end - last.pos < 5) return null;
    for (const raw of text.slice(last.pos + 3, last.end - 2).split("\n")) {
      const line = raw.replace(/^\s*\*?\s?/, "").trim();
      if (!line) continue;
      return line.startsWith("@") ? null : cleanDoc(line, MAX_DOCSTRING);
    }
    return null;
  }

  private addSymbol(s: ExtractedSymbol): ExtractedSymbol | null {
    if (this.symbols.length >= MAX_SYMBOLS_PER_FILE) {
      this.truncated = true;
      return null;
    }
    s.name = cleanName(s.name) || "?";
    let local = cleanName(s.local) || s.name;
    if (this.symbolByLocal.has(local)) {
      let i = 2;
      while (this.symbolByLocal.has(`${local} (${i})`)) i += 1;
      local = `${local} (${i})`;
    }
    s.local = local;
    this.symbols.push(s);
    this.symbolByLocal.set(local, s);
    return s;
  }

  private addRef(from: string, toName: string, kind: RefKind, line: number, extra: Pick<ExtractedRef, "sql" | "sqlCandidate" | "table" | "tableCandidate" | "hint"> = {}) {
    // Une référence SQL (fonction, table) et un appel du code de même nom restent distincts.
    const key = `${from}\u0000${toName}\u0000${kind}\u0000${extra.sql ? "s" : extra.table ? "t" : ""}`;
    const prev = this.refs.get(key);
    if (prev) {
      if (line < prev.line) prev.line = line;
      // Un appel certain (« .rpc('f') ») l'emporte sur un candidat (« f( » dans une chaîne SQL).
      if (prev.sqlCandidate && !extra.sqlCandidate) delete prev.sqlCandidate;
      if (prev.tableCandidate && !extra.tableCandidate) delete prev.tableCandidate;
      if (!prev.hint && extra.hint) prev.hint = extra.hint;
      return;
    }
    if (this.refs.size >= MAX_REFS_PER_FILE) {
      this.truncated = true;
      return;
    }
    const flags: Partial<ExtractedRef> = {};
    if (extra.sql) flags.sql = true;
    if (extra.sqlCandidate) flags.sqlCandidate = true;
    if (extra.table) flags.table = true;
    if (extra.tableCandidate) flags.tableCandidate = true;
    if (extra.hint) flags.hint = extra.hint;
    this.refs.set(key, { from, toName, kind, line, ...flags });
  }

  /**
   * CC LOT 5 — composant chargé à la demande : référence de la constante vers le composant exporté par le module
   * importé (résolue comme un import ; « qui l'appelle » d'une page montre la route qui la charge).
   */
  private addLazyRef(from: string, lazy: { spec: string; imported: string }, line: number) {
    const toName = lazy.imported === "default" ? from : lazy.imported;
    const key = `${from}\u0000${toName}\u0000reference\u0000m`;
    if (this.refs.has(key)) return;
    if (this.refs.size >= MAX_REFS_PER_FILE) {
      this.truncated = true;
      return;
    }
    this.refs.set(key, { from, toName, kind: "reference", line, module: lazy.spec, imported: lazy.imported });
  }

  /** CC LOT 5 — contexte de l'extraction de l'interface : symbole courant, constantes visibles, lignes. */
  private uiCtx(ctx: Ctx): UiContext {
    return {
      sym: ctx.sym,
      initOf: (name: string) => {
        const d = this.lookupDecl(ctx.scope, name);
        return d ? this.constInitByDecl.get(d.node) : undefined;
      },
      isParam: (name: string) => {
        const d = this.lookupDecl(ctx.scope, name);
        return !!d && this.paramDecls.has(d.node);
      },
      line: (n: ts.Node) => this.startLine(n),
    };
  }

  /** CC LOT 4 — requête SQL écrite dans une chaîne du code : tables visées et fonctions SQL appelées (candidates). */
  private onSqlString(text: string, node: ts.Node, ctx: Ctx) {
    if (ctx.inType || !looksLikeSql(text)) return;
    const s = sqlStringRefs(text, this.startLine(node));
    for (const t of s.tables) this.addRef(ctx.sym, t.name, t.kind, t.line, { table: true, tableCandidate: true });
    for (const c of s.calls) this.addRef(ctx.sym, c.name, "call", c.line, { sql: true, sqlCandidate: true });
  }

  /** Noms lus dans une expression (bornés) : gardes d'une route, initialisation d'une variable. */
  private namesIn(e: ts.Node, out: string[], depth = 0) {
    if (out.length >= MAX_GUARD_NAMES || depth > 8) return;
    if (ts.isIdentifier(e)) {
      out.push(e.text);
      return;
    }
    if (ts.isFunctionLike(e)) return; // le corps d'un gestionnaire n'est pas une garde
    ts.forEachChild(e, (c) => this.namesIn(c, out, depth + 1));
  }

  /** Initialisation d'une variable vue depuis `sym` : symbole courant, puis ses conteneurs (plugin → route), puis le module. */
  private initNames(sym: string, name: string): string[] | undefined {
    let cur: string | null = sym;
    for (let i = 0; i < 6 && cur; i++) {
      const found = this.localInits.get(`${cur}\u0000${name}`);
      if (found) return found;
      cur = this.symbolByLocal.get(cur)?.parent ?? null;
    }
    return this.localInits.get(`\u0000${name}`);
  }

  private recordInit(sym: string | null, name: string, init: ts.Expression | undefined) {
    if (!init || isFunctionLike(unwrap(init)) || this.localInits.size >= 5_000) return;
    const names: string[] = [];
    this.namesIn(init, names);
    if (names.length) this.localInits.set(`${sym ?? ""}\u0000${name}`, names);
  }

  // --- portées lexicales (CC LOT 4) ------------------------------------------------------------------------

  /** Déclaration la plus proche d'un nom, de la portée courante vers le module ; null : nom global ou inconnu. */
  private lookupDecl(scope: Scope | null, name: string): { node: ts.Identifier; root: boolean } | null {
    let s = scope;
    for (let i = 0; s && i < MAX_SCOPE_WALK; i++, s = s.parent) {
      const d = s.decls.get(name);
      if (d) return { node: d, root: s.root };
    }
    return null;
  }

  /** Portée ouverte par un nœud (bloc, fonction, boucle, « catch », expression de classe nommée), ou null. */
  private scopeFor(node: ts.Node, ctx: Ctx): Scope | null {
    if (ctx.inType) return null;
    const decls = new Map<string, ts.Identifier>();
    if (ts.isBlock(node) || ts.isModuleBlock(node)) this.declareStatements(decls, node.statements);
    else if (ts.isCaseBlock(node)) for (const c of node.clauses) this.declareStatements(decls, c.statements);
    else if (ts.isFunctionLike(node)) {
      if ((ts.isFunctionExpression(node) || ts.isClassExpression(node)) && node.name) decls.set(node.name.text, node.name);
      for (const p of node.parameters) {
        this.declareBinding(decls, p.name);
        if (ts.isIdentifier(p.name)) this.paramDecls.add(p.name);
      }
    } else if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
      if (node.initializer && ts.isVariableDeclarationList(node.initializer)) for (const d of node.initializer.declarations) this.declareBinding(decls, d.name);
    } else if (ts.isCatchClause(node)) {
      if (node.variableDeclaration) this.declareBinding(decls, node.variableDeclaration.name);
    } else if (ts.isClassExpression(node) && node.name) decls.set(node.name.text, node.name);
    else return null;
    return { decls, parent: ctx.scope, root: false };
  }

  /** Noms déclarés par des instructions (hissés au début de leur bloc) ; fabriques et enveloppes RPC notées au passage. */
  private declareStatements(decls: Map<string, ts.Identifier>, statements: ts.NodeArray<ts.Statement>) {
    for (const st of statements) {
      if (ts.isFunctionDeclaration(st) && st.name) {
        // Surcharges : la déclaration qui porte un corps l'emporte sur les signatures.
        if (!decls.has(st.name.text) || st.body) decls.set(st.name.text, st.name);
        this.noteRpcWrapper(st.name, st);
      } else if ((ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) && st.name) {
        if (!decls.has(st.name.text)) decls.set(st.name.text, st.name);
      } else if (ts.isModuleDeclaration(st) && ts.isIdentifier(st.name)) {
        if (!decls.has(st.name.text)) decls.set(st.name.text, st.name);
      } else if (ts.isVariableStatement(st)) {
        const isConst = (st.declarationList.flags & ts.NodeFlags.Const) !== 0;
        for (const d of st.declarationList.declarations) {
          this.declareBinding(decls, d.name);
          if (!ts.isIdentifier(d.name)) continue;
          // CC LOT 5 — « element={home} » : valeur d'une constante, retrouvée par sa déclaration (portée lexicale).
          if (isConst && d.initializer && this.constInitByDecl.size < MAX_CONST_INITS) this.constInitByDecl.set(d.name, d.initializer);
          const fn = functionInitializer(d.initializer);
          if (fn) this.noteRpcWrapper(d.name, fn);
          else if (isConst) this.recordInstance(d.name, d.initializer);
        }
      } else if (ts.isImportDeclaration(st) && st.importClause) {
        const c = st.importClause;
        if (c.name) decls.set(c.name.text, c.name);
        if (c.namedBindings) {
          if (ts.isNamespaceImport(c.namedBindings)) decls.set(c.namedBindings.name.text, c.namedBindings.name);
          else for (const el of c.namedBindings.elements) decls.set(el.name.text, el.name);
        }
      } else if (ts.isImportEqualsDeclaration(st)) decls.set(st.name.text, st.name);
    }
  }

  /** Noms d'un motif de liaison (« x », « { a, b: { c } } », « [d, ...e] »), bornés. */
  private declareBinding(decls: Map<string, ts.Identifier>, name: ts.BindingName, depth = 0) {
    if (ts.isIdentifier(name)) {
      if (!decls.has(name.text)) decls.set(name.text, name);
      return;
    }
    if (depth > 16) return;
    for (const el of name.elements) if (!ts.isOmittedExpression(el)) this.declareBinding(decls, el.name, depth + 1);
  }

  /**
   * Nom nu déclaré localement (paramètre, variable, fonction d'un bloc) : mis de côté, relié après le parcours à la
   * fonction locale qu'il désigne, s'il en désigne une. Rend faux si le nom n'est pas local (module, global).
   */
  private pendName(ctx: Ctx, from: string, name: string, kind: RefKind, line: number, valueOnly: boolean): boolean {
    const d = this.lookupDecl(ctx.scope, name);
    if (!d || d.root) return false;
    if (this.pendingNames.length >= MAX_PENDING_NAMES) {
      this.truncated = true;
      return false;
    }
    this.pendingNames.push({ from, name, kind, line, decl: d.node, valueOnly });
    return true;
  }

  /**
   * CC LOT 4 — `const x = fabrique(…)` / `new Classe(…)` / `await fabrique(…)`, la fabrique ou la classe étant une liaison
   * du module (import ou définition de premier niveau) : « x.m() » devient « fabrique.m », que la résolution relie à la
   * méthode rendue par la fabrique ou à la méthode de la classe. Seulement pour une constante (jamais réaffectée).
   */
  private recordInstance(name: ts.Identifier, init: ts.Expression | undefined) {
    if (!init || this.instanceByDecl.size >= 5_000) return;
    let e = unwrap(init);
    if (ts.isAwaitExpression(e)) e = unwrap(e.expression);
    const callee = ts.isCallExpression(e) || ts.isNewExpression(e) ? unwrap(e.expression) : null;
    if (callee && ts.isIdentifier(callee) && callee.text !== "require" && this.moduleBindings.has(callee.text)) this.instanceByDecl.set(name, callee.text);
  }

  /**
   * CC LOT 4 — fonction nommée déclarée dans le corps d'un symbole : symbole à part (« plugin.requireReadable »), enfant de
   * son conteneur ; les appels qu'elle contient lui sont attribués, et non plus à tout le conteneur.
   */
  private localFunction(name: ts.Identifier, decl: ts.FunctionDeclaration | ts.VariableDeclaration, fn: ts.SignatureDeclaration, ctx: Ctx) {
    this.token(ctx.sym, name.text);
    const s = this.addSymbol({ local: `${ctx.sym}.${name.text}`, name: name.text, kind: this.kindForFunction(name.text), lineStart: this.startLine(decl), lineEnd: this.endLine(decl), signature: this.signature(name.text, fn), exported: false, docstring: this.doc(decl), parent: ctx.sym, tokens: [] });
    if (s) this.localFnByDecl.set(name, s.local);
    if (s && ts.isFunctionDeclaration(decl)) this.markFactory(decl, s.local);
    else if (s && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) this.markFactory(fn, s.local);
    this.visitChildren(decl, { ...ctx, sym: s?.local ?? ctx.sym, inFunction: true });
  }

  /**
   * Fonction qui transmet son paramètre comme nom de la fonction appelée par un RPC (« (fn, args) => x.rpcService(fn,
   * args) ») : ses appels nommés sur place (« svc('notify_turn_event') ») sont des appels de fonctions SQL.
   * Un RPC qui nomme déjà sa fonction (« (id) => x.rpc('notify', id) ») n'en fait pas une enveloppe.
   */
  private noteRpcWrapper(name: ts.Identifier, fn: ts.SignatureDeclaration & { body?: ts.Node }) {
    if (!fn.body || this.rpcWrapperByDecl.size >= 1_000) return;
    const params = new Set(fn.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : "")).filter(Boolean));
    if (!params.size) return;
    let seen = 0;
    let hint: string | null = null;
    const scan = (n: ts.Node): boolean => {
      if (++seen > 2_000) return false;
      if (ts.isCallExpression(n)) {
        const c = unwrap(n.expression);
        const fname = ts.isPropertyAccessExpression(c) ? c.name.text : ts.isIdentifier(c) ? c.text : null;
        const firstArgs = n.arguments.slice(0, 2).map(unwrap);
        if (fname && /^rpc/i.test(fname) && !firstArgs.some((a) => ts.isStringLiteralLike(a)) && firstArgs.some((a) => ts.isIdentifier(a) && params.has(a.text))) {
          hint = (ts.isPropertyAccessExpression(c) ? receiverHint(c.expression) : undefined) ?? "-";
          return true;
        }
      }
      if (n !== fn.body && ts.isFunctionLike(n)) return false;
      return !!ts.forEachChild(n, (ch) => (scan(ch) ? true : undefined));
    };
    if (scan(fn.body) && hint) this.rpcWrapperByDecl.set(name, hint);
  }

  /** Objets littéraux rendus par le corps propre d'une fonction (pas par ses fonctions imbriquées). */
  private markFactory(fn: ts.FunctionLikeDeclaration, owner: string) {
    const body = fn.body;
    if (!body) return;
    if (!ts.isBlock(body)) {
      const e = unwrap(body);
      if (ts.isObjectLiteralExpression(e)) this.factoryObjects.set(e, owner);
      return;
    }
    const scan = (n: ts.Node, depth: number) => {
      if (depth > 16) return;
      if (ts.isReturnStatement(n)) {
        const e = n.expression ? unwrap(n.expression) : null;
        if (e && ts.isObjectLiteralExpression(e)) this.factoryObjects.set(e, owner);
        return;
      }
      // Instructions seulement : une fonction imbriquée rend ses propres objets.
      if (!(ts.isStatement(n) || ts.isCaseBlock(n) || ts.isCaseClause(n) || ts.isDefaultClause(n) || ts.isCatchClause(n)) || ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) return;
      ts.forEachChild(n, (c) => scan(c, depth + 1));
    };
    for (const st of body.statements) scan(st, 0);
  }

  /** Objet rendu par une fabrique : une méthode par propriété-fonction (« createX.send »), enfant de la fabrique. */
  private onFactoryObject(obj: ts.ObjectLiteralExpression, owner: string, ctx: Ctx) {
    const exported = this.symbolByLocal.get(owner)?.exported ?? false;
    for (const p of obj.properties) {
      const pname = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : null;
      const fn = ts.isMethodDeclaration(p) ? p : ts.isPropertyAssignment(p) ? functionInitializer(p.initializer) : null;
      if (pname && fn) {
        const m = this.addSymbol({ local: `${owner}.${pname}`, name: pname, kind: "method", lineStart: this.startLine(p), lineEnd: this.endLine(p), signature: this.signature(pname, fn), exported, docstring: this.doc(p), parent: owner, tokens: [] });
        this.visitChildren(p, { ...ctx, sym: m?.local ?? ctx.sym, inFunction: true });
      } else this.visit(p, ctx, obj);
    }
  }

  /**
   * CC LOT 4 — noms nus déclarés localement, reliés après le parcours (une déclaration « function » est hissée : elle
   * peut suivre son usage) à la déclaration la plus proche dans la portée lexicale : fonction locale → son symbole ;
   * autre déclaration locale (paramètre, variable) → le nom tel qu'écrit pour un appel, rien pour une valeur.
   */
  private bindLocalCalls() {
    for (const p of this.pendingNames) {
      const local = this.localFnByDecl.get(p.decl);
      if (local) {
        if (local !== p.from) this.addRef(p.from, local, p.kind, p.line);
      } else if (!p.valueOnly) this.addRef(p.from, p.name, p.kind, p.line);
    }
  }

  /**
   * Authentification et limitation de débit déclarées par les options d'une route (« g.auth(RATE_LIMITS.post) »,
   * « { preHandler: [app.authenticate] } », variable « guard » initialisée plus haut) : vrai, faux, ou null
   * (rien de reconnu : jamais deviné).
   */
  private guardFlags(opts: ts.Expression[], ctx: Ctx): { auth: boolean | null; rateLimited: boolean | null } {
    const names: string[] = [];
    for (const o of opts) this.namesIn(o, names);
    for (const n of [...names]) for (const x of this.initNames(ctx.sym, n) ?? []) if (names.length < MAX_GUARD_NAMES * 2) names.push(x);
    const auth = names.some((n) => AUTH_REQUIRED.test(n)) ? true : names.some((n) => AUTH_OPTIONAL.test(n)) ? false : null;
    const rateLimited = names.some((n) => RATE_LIMIT.test(n)) ? true : null;
    return { auth, rateLimited };
  }

  private token(sym: string, t: string) {
    let set = this.tokens.get(sym);
    if (!set) this.tokens.set(sym, (set = new Set()));
    if (set.size < MAX_TOKENS_PER_MODULE * 2) set.add(t);
  }

  private kindForFunction(name: string): SymbolKind {
    return this.isComponentFile && /^[A-Z]/.test(name) ? "component" : "function";
  }

  /** Premier passage : noms de premier niveau (déclarations hissées) et liaisons importées. */
  private collectModuleBindings() {
    for (const st of this.sf.statements) {
      if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) this.moduleBindings.add(st.name.text);
      else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name)) {
            const init = d.initializer ? unwrap(d.initializer) : undefined;
            if (functionInitializer(d.initializer) || (init && (ts.isClassExpression(init) || ts.isObjectLiteralExpression(init)))) this.moduleBindings.add(d.name.text);
            // CC LOT 4 — requête SQL en constante (« const SQL_FEED = `SELECT … FROM t` ») : son usage est suivi.
            else if (init && (ts.isStringLiteralLike(init) || ts.isTemplateExpression(init)) && looksLikeSql(ts.isTemplateExpression(init) ? init.head.text + init.templateSpans.map((s) => ` NULL ${s.literal.text}`).join("") : init.text)) this.moduleBindings.add(d.name.text);
            if (init && ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === "require") {
              this.moduleBindings.add(d.name.text);
              this.importBindings.add(d.name.text);
            }
          } else if (ts.isObjectBindingPattern(d.name) && d.initializer) {
            const init = unwrap(d.initializer);
            if (ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === "require") {
              for (const el of d.name.elements) if (ts.isIdentifier(el.name)) {
                this.moduleBindings.add(el.name.text);
                this.importBindings.add(el.name.text);
              }
            }
          }
        }
      } else if (ts.isImportDeclaration(st) && st.importClause) {
        const c = st.importClause;
        if (c.name) this.addImportBinding(c.name.text);
        if (c.namedBindings) {
          if (ts.isNamespaceImport(c.namedBindings)) this.addImportBinding(c.namedBindings.name.text);
          else for (const el of c.namedBindings.elements) this.addImportBinding(el.name.text);
        }
      } else if (ts.isImportEqualsDeclaration(st)) this.addImportBinding(st.name.text);
    }
  }
  private addImportBinding(n: string) {
    this.moduleBindings.add(n);
    this.importBindings.add(n);
  }

  // --- parcours -------------------------------------------------------------------------------------------

  /** Enfants d'un nœud (sans liens « parent » posés par le compilateur : le parent est transmis ici). */
  private visitChildren(node: ts.Node, ctx: Ctx) {
    if (this.depth >= MAX_DEPTH) {
      this.truncated = true;
      return;
    }
    this.depth += 1;
    try {
      const scope = this.scopeFor(node, ctx);
      const inner = scope ? { ...ctx, scope } : ctx;
      ts.forEachChild(node, (child) => this.visit(child, inner, node));
    } finally {
      this.depth -= 1;
    }
  }

  private visit(node: ts.Node, ctx: Ctx, parent: ts.Node | undefined): void {
    if (ts.isTypeNode(node) && !ctx.inType) {
      this.visitChildren(node, { ...ctx, inType: true });
      return;
    }
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      this.onIdentifier(node, ctx, parent);
      return;
    }
    const topLevel = !ctx.inFunction && ctx.sym === MODULE_LOCAL;
    switch (node.kind) {
      case ts.SyntaxKind.ImportDeclaration:
        this.onImport(node as ts.ImportDeclaration);
        return this.visitChildren(node, { ...ctx, inType: true });
      case ts.SyntaxKind.ImportEqualsDeclaration: {
        const d = node as ts.ImportEqualsDeclaration;
        if (ts.isExternalModuleReference(d.moduleReference) && ts.isStringLiteralLike(d.moduleReference.expression)) {
          this.imports.push({ specifier: d.moduleReference.expression.text, kind: "require", line: this.startLine(d), bindings: [{ local: d.name.text, imported: "*" }] });
        }
        return;
      }
      case ts.SyntaxKind.ExportDeclaration:
        this.onExportDeclaration(node as ts.ExportDeclaration);
        return;
      case ts.SyntaxKind.ExportAssignment:
        return this.onExportAssignment(node as ts.ExportAssignment, ctx);
      case ts.SyntaxKind.FunctionDeclaration: {
        const f = node as ts.FunctionDeclaration;
        if (topLevel && f.body) {
          const isDefault = hasModifier(f, ts.SyntaxKind.DefaultKeyword);
          const name = f.name?.text ?? "default";
          const s = this.addSymbol({
            local: name,
            name,
            kind: this.kindForFunction(name),
            lineStart: this.startLine(f),
            lineEnd: this.endLine(f),
            signature: this.signature(name, f),
            exported: hasModifier(f, ts.SyntaxKind.ExportKeyword),
            ...(isDefault ? { isDefault: true } : {}),
            docstring: this.doc(f),
            parent: null,
            tokens: [],
          });
          if (s) this.markFactory(f, s.local);
          return this.visitChildren(f, { ...ctx, sym: s?.local ?? ctx.sym, inFunction: true });
        }
        if (ctx.inFunction && !ctx.inType && ctx.sym !== MODULE_LOCAL && f.name && f.body) return this.localFunction(f.name, f, f, ctx);
        return this.visitChildren(node, { ...ctx, inFunction: true });
      }
      case ts.SyntaxKind.ClassDeclaration: {
        const c = node as ts.ClassDeclaration;
        if (topLevel) return this.onClass(c, c.name?.text ?? "default", hasModifier(c, ts.SyntaxKind.ExportKeyword), hasModifier(c, ts.SyntaxKind.DefaultKeyword), ctx);
        return this.visitChildren(node, ctx);
      }
      case ts.SyntaxKind.InterfaceDeclaration:
      case ts.SyntaxKind.TypeAliasDeclaration:
      case ts.SyntaxKind.EnumDeclaration: {
        const d = node as ts.InterfaceDeclaration | ts.TypeAliasDeclaration | ts.EnumDeclaration;
        if (topLevel) {
          const kind: SymbolKind = ts.isInterfaceDeclaration(d) ? "interface" : ts.isTypeAliasDeclaration(d) ? "type" : "enum";
          const tp = !ts.isEnumDeclaration(d) && d.typeParameters?.length ? `<${d.typeParameters.map((p) => p.name.text).join(", ")}>` : "";
          const s = this.addSymbol({ local: d.name.text, name: d.name.text, kind, lineStart: this.startLine(d), lineEnd: this.endLine(d), signature: cleanText(`${kind === "enum" ? "enum" : kind === "interface" ? "interface" : "type"} ${d.name.text}${tp}`, MAX_SIGNATURE), exported: hasModifier(d, ts.SyntaxKind.ExportKeyword), docstring: this.doc(d), parent: null, tokens: [] });
          return this.visitChildren(d, { ...ctx, sym: s?.local ?? ctx.sym, inType: !ts.isEnumDeclaration(d) });
        }
        return this.visitChildren(node, { ...ctx, inType: !ts.isEnumDeclaration(d) });
      }
      case ts.SyntaxKind.VariableStatement:
        if (topLevel) return this.onTopLevelVariables(node as ts.VariableStatement, ctx);
        if (ctx.inFunction && !ctx.inType && ctx.sym !== MODULE_LOCAL) return this.onLocalVariables(node as ts.VariableStatement, ctx);
        return this.visitChildren(node, ctx);
      case ts.SyntaxKind.ObjectLiteralExpression: {
        if (!ctx.inType) this.ui.onObjectLiteral(node as ts.ObjectLiteralExpression, this.uiCtx(ctx));
        const owner = this.factoryObjects.get(node);
        if (owner) return this.onFactoryObject(node as ts.ObjectLiteralExpression, owner, ctx);
        return this.visitChildren(node, ctx);
      }
      case ts.SyntaxKind.CallExpression:
        return this.onCall(node as ts.CallExpression, ctx);
      case ts.SyntaxKind.NewExpression: {
        const n = node as ts.NewExpression;
        this.callRef(n.expression, "instantiate", ctx, this.startLine(n));
        return this.visitChildren(node, ctx);
      }
      // CC LOT 5 — « <Routes> » : arbre de routes de l'interface (le parcours continue : composants référencés).
      case ts.SyntaxKind.JsxElement:
        if (!ctx.inType) this.ui.onJsxElement(node as ts.JsxElement, this.uiCtx(ctx));
        return this.visitChildren(node, ctx);
      case ts.SyntaxKind.JsxOpeningElement:
      case ts.SyntaxKind.JsxSelfClosingElement: {
        const j = node as ts.JsxOpeningElement | ts.JsxSelfClosingElement;
        const tag = j.tagName;
        if ((ts.isIdentifier(tag) && /^[A-Z]/.test(tag.text)) || ts.isPropertyAccessExpression(tag)) this.callRef(tag as ts.Expression, "instantiate", ctx, this.startLine(j));
        if (!ctx.inType) this.ui.onJsxAttributes(j, this.uiCtx(ctx));
        return this.visitChildren(node, ctx);
      }
      case ts.SyntaxKind.PropertyAssignment:
        if (!ctx.inType) this.ui.onPropertyAssignment(node as ts.PropertyAssignment, this.uiCtx(ctx));
        return this.visitChildren(node, ctx);
      case ts.SyntaxKind.Decorator: {
        const d = node as ts.Decorator;
        const target = ts.isCallExpression(d.expression) ? d.expression.expression : d.expression;
        this.callRef(target, "decorate", ctx, this.startLine(d));
        return this.visitChildren(node, ctx);
      }
      case ts.SyntaxKind.ExpressionStatement:
        if (topLevel && this.onCommonJsExport(node as ts.ExpressionStatement, ctx)) return;
        return this.visitChildren(node, ctx);
      // CC LOT 4 — SQL écrit dans une chaîne ou un gabarit (« `SELECT … FROM t WHERE id = ${id}` »).
      case ts.SyntaxKind.StringLiteral:
      case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
        this.onSqlString((node as ts.StringLiteralLike).text, node, ctx);
        return;
      case ts.SyntaxKind.TemplateExpression: {
        const t = node as ts.TemplateExpression;
        this.onSqlString(t.head.text + t.templateSpans.map((s) => ` NULL ${s.literal.text}`).join(""), node, ctx);
        return this.visitChildren(node, ctx);
      }
      case ts.SyntaxKind.VariableDeclaration: {
        const d = node as ts.VariableDeclaration;
        if (ts.isIdentifier(d.name) && !ctx.inType) {
          this.recordInit(ctx.sym, d.name.text, d.initializer);
        }
        return this.visitChildren(node, ctx);
      }
      // CC LOT 5 — chemin rendu par une fonction (lien ou appel fabriqué par un utilitaire).
      case ts.SyntaxKind.ReturnStatement: {
        const r = node as ts.ReturnStatement;
        if (r.expression && !ctx.inType) this.ui.onReturned(r.expression, this.uiCtx(ctx));
        return this.visitChildren(node, ctx);
      }
      default:
        if (ts.isArrowFunction(node) && !ts.isBlock(node.body) && !ctx.inType) {
          // Corps-expression lu avant d'entrer dans la portée de la flèche : ses propres paramètres comptent comme tels.
          const own = new Set(node.parameters.flatMap((p) => (ts.isIdentifier(p.name) ? [p.name.text] : [])));
          const base = this.uiCtx(ctx);
          this.ui.onReturned(node.body, { ...base, isParam: (n) => own.has(n) || base.isParam(n), initOf: (n) => (own.has(n) ? undefined : base.initOf(n)) });
        }
        if (ts.isFunctionLike(node)) return this.visitChildren(node, { ...ctx, inFunction: true });
        return this.visitChildren(node, ctx);
    }
  }

  private onIdentifier(node: ts.Identifier | ts.PrivateIdentifier, ctx: Ctx, parent: ts.Node | undefined) {
    this.token(ctx.sym, node.text);
    if (ctx.inType || !ts.isIdentifier(node) || this.consumed.has(node)) return;
    // CC LOT 4 — nom déclaré localement (portée lexicale) : peut-être une fonction locale passée en valeur
    // (« preHandler: requireAuthor », déclarée avant ou après), sinon il masque une liaison du module de même nom.
    const d = this.lookupDecl(ctx.scope, node.text);
    const local = d && !d.root;
    if (!local && !this.moduleBindings.has(node.text)) return;
    const p = parent;
    if (!p) return;
    // Noms déclarés, membres et clés : pas un usage de la liaison.
    if ((ts.isPropertyAccessExpression(p) && p.name === node) || (ts.isPropertyAssignment(p) && p.name === node) || (ts.isMethodDeclaration(p) && p.name === node) || (ts.isPropertyDeclaration(p) && p.name === node)) return;
    if ((ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p) || ts.isFunctionExpression(p) || ts.isClassExpression(p)) && p.name === node) return;
    if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isExportSpecifier(p) || ts.isImportEqualsDeclaration(p) || ts.isQualifiedName(p) || ts.isJsxAttribute(p) || ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) return;
    if (ts.isExportAssignment(p)) return;
    if (local) {
      this.pendName(ctx, ctx.sym, node.text, "reference", this.startLine(node), true);
      return;
    }
    if (ctx.sym === node.text) return;
    this.addRef(ctx.sym, node.text, "reference", this.startLine(node));
  }

  /** Appel, instanciation, décorateur, élément JSX : référence par nom écrit (filtrage des appels du langage). */
  private callRef(callee: ts.Expression, kind: RefKind, ctx: Ctx, line: number) {
    const c = calleeName(callee);
    // Les identifiants du nom appelé ne sont pas comptés en plus comme « usages » de liaison.
    this.consumeChain(callee);
    if (!c) return;
    // CC LOT 4 — « svc.send() » où « const svc = createMailer(core) » : « createMailer.send ».
    if (c.root && c.member !== null && c.root !== "this" && c.text === `${c.root}.${c.member}` && this.instanceByDecl.size) {
      const d = this.lookupDecl(ctx.scope, c.root);
      const inst = d ? this.instanceByDecl.get(d.node) : undefined;
      if (inst) return this.addRef(ctx.sym, `${inst}.${c.member}`, kind, line);
    }
    if (c.root && c.member === null && BUILTIN_ROOTS.has(c.root) && !this.moduleBindings.has(c.root)) return;
    if (c.root && c.member !== null && BUILTIN_ROOTS.has(c.root) && !this.moduleBindings.has(c.root)) return;
    if (c.member !== null && c.root !== "this" && COMMON_METHODS.has(c.member) && !(c.root && this.moduleBindings.has(c.root))) return;
    if (c.text === "super" || c.text === "this") return;
    // CC LOT 4 — nom nu déclaré localement : relié après le parcours à la déclaration la plus proche.
    if (c.member === null && c.root === c.text && this.pendName(ctx, ctx.sym, c.text, kind, line, false)) return;
    this.addRef(ctx.sym, c.text, kind, line);
  }

  private consumeChain(e: ts.Expression) {
    let cur: ts.Node = e;
    for (let i = 0; i < 30 && cur; i++) {
      if (ts.isIdentifier(cur)) {
        this.consumed.add(cur);
        return;
      }
      if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur) || ts.isParenthesizedExpression(cur) || ts.isNonNullExpression(cur) || ts.isAsExpression(cur)) cur = cur.expression;
      else return;
    }
  }

  private onImport(d: ts.ImportDeclaration) {
    if (!ts.isStringLiteralLike(d.moduleSpecifier)) return;
    const c = d.importClause;
    const bindings: { local: string; imported: string }[] = [];
    if (c?.name) bindings.push({ local: c.name.text, imported: "default" });
    if (c?.namedBindings) {
      if (ts.isNamespaceImport(c.namedBindings)) bindings.push({ local: c.namedBindings.name.text, imported: "*" });
      else for (const el of c.namedBindings.elements) bindings.push({ local: el.name.text, imported: (el.propertyName ?? el.name).text });
    }
    this.imports.push({ specifier: d.moduleSpecifier.text, kind: c?.isTypeOnly ? "type_only" : "import", line: this.startLine(d), bindings });
  }

  private onExportDeclaration(d: ts.ExportDeclaration) {
    const spec = d.moduleSpecifier && ts.isStringLiteralLike(d.moduleSpecifier) ? d.moduleSpecifier.text : null;
    const bindings: { local: string; imported: string }[] = [];
    if (!d.exportClause) bindings.push({ local: "*", imported: "*" });
    else if (ts.isNamespaceExport(d.exportClause)) bindings.push({ local: d.exportClause.name.text, imported: "*" });
    else for (const el of d.exportClause.elements) bindings.push({ local: el.name.text, imported: (el.propertyName ?? el.name).text });
    if (spec) this.imports.push({ specifier: spec, kind: d.isTypeOnly ? "type_only" : "import", line: this.startLine(d), bindings, reexport: true });
    else for (const b of bindings) if (b.local !== "*") this.exportAliases[b.local] = b.imported;
  }

  private onExportAssignment(d: ts.ExportAssignment, ctx: Ctx) {
    const e = unwrap(d.expression);
    if (ts.isIdentifier(e)) {
      this.exportAliases.default = e.text;
      this.consumed.add(e);
      return this.visitChildren(d, ctx);
    }
    const fn = functionInitializer(d.expression);
    if (fn) {
      const name = fn.name && ts.isIdentifier(fn.name) ? fn.name.text : "default";
      const s = this.addSymbol({ local: "default", name, kind: this.kindForFunction(name), lineStart: this.startLine(d), lineEnd: this.endLine(d), signature: this.signature(name, fn), exported: true, isDefault: true, docstring: this.doc(d), parent: null, tokens: [] });
      return this.visitChildren(d, { ...ctx, sym: s?.local ?? ctx.sym, inFunction: true });
    }
    if (ts.isClassExpression(e)) return this.onClass(e, e.name?.text ?? "default", true, true, ctx);
    if (ts.isObjectLiteralExpression(e)) return this.onServiceObject("default", d, e, true, true, ctx);
    return this.visitChildren(d, ctx);
  }

  /** module.exports = { a, b } / module.exports = fn / exports.x = function () {} (CommonJS). */
  private onCommonJsExport(st: ts.ExpressionStatement, ctx: Ctx): boolean {
    const e = st.expression;
    if (!ts.isBinaryExpression(e) || e.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return false;
    const left = calleeName(e.left);
    if (!left) return false;
    const right = unwrap(e.right);
    if (left.text === "module.exports") {
      if (ts.isIdentifier(right)) this.exportAliases.default = right.text;
      else if (ts.isObjectLiteralExpression(right)) {
        for (const p of right.properties) {
          if (ts.isShorthandPropertyAssignment(p)) this.exportAliases[p.name.text] = p.name.text;
          else if (ts.isPropertyAssignment(p) && ts.isIdentifier(unwrap(p.initializer)) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) this.exportAliases[p.name.text] = (unwrap(p.initializer) as ts.Identifier).text;
        }
      }
      this.visitChildren(st, ctx);
      return true;
    }
    const m = /^(?:module\.)?exports\.([A-Za-z_$][\w$]*)$/.exec(left.text);
    if (!m) return false;
    const fn = functionInitializer(e.right);
    if (fn) {
      const s = this.addSymbol({ local: m[1], name: m[1], kind: this.kindForFunction(m[1]), lineStart: this.startLine(st), lineEnd: this.endLine(st), signature: this.signature(m[1], fn), exported: true, docstring: this.doc(st), parent: null, tokens: [] });
      this.visitChildren(st, { ...ctx, sym: s?.local ?? ctx.sym, inFunction: true });
      return true;
    }
    if (ts.isIdentifier(right)) this.exportAliases[m[1]] = right.text;
    this.visitChildren(st, ctx);
    return true;
  }

  private onTopLevelVariables(st: ts.VariableStatement, ctx: Ctx) {
    const exported = hasModifier(st, ts.SyntaxKind.ExportKeyword);
    const isConst = (st.declarationList.flags & ts.NodeFlags.Const) !== 0;
    for (const d of st.declarationList.declarations) {
      const init = d.initializer ? unwrap(d.initializer) : undefined;
      // Imports CommonJS : const x = require('y') / const { a, b } = require('y').
      if (init && ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === "require" && init.arguments.length && ts.isStringLiteralLike(init.arguments[0])) {
        const bindings = ts.isIdentifier(d.name)
          ? [{ local: d.name.text, imported: "*" }]
          : ts.isObjectBindingPattern(d.name)
            ? d.name.elements.filter((el) => ts.isIdentifier(el.name)).map((el) => ({ local: (el.name as ts.Identifier).text, imported: el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : (el.name as ts.Identifier).text }))
            : [];
        this.imports.push({ specifier: init.arguments[0].text, kind: "require", line: this.startLine(d), bindings });
        this.consumed.add(init.expression);
        continue;
      }
      if (!ts.isIdentifier(d.name)) {
        this.visitChildren(d, ctx);
        continue;
      }
      const name = d.name.text;
      this.recordInit(null, name, d.initializer);
      // CC LOT 5 — composant chargé à la demande (« lazy(() => import('./p')) ») ; constante « RouteObject[] ».
      const lazy = isConst ? lazyImportOf(d.initializer) : null;
      if (isConst) this.ui.onRouteConstant(d, this.uiCtx({ ...ctx, sym: name }));
      const fn = functionInitializer(d.initializer);
      if (fn) {
        const s = this.addSymbol({ local: name, name, kind: this.kindForFunction(name), lineStart: this.startLine(d), lineEnd: this.endLine(d), signature: this.signature(name, fn), exported, docstring: this.doc(d) ?? this.doc(st), parent: null, tokens: [] });
        if (s) this.markFactory(fn, s.local);
        if (s && lazy) this.addLazyRef(s.local, lazy, this.startLine(d));
        this.visitChildren(d, { ...ctx, sym: s?.local ?? ctx.sym, inFunction: true });
        continue;
      }
      if (init && ts.isClassExpression(init)) {
        this.onClass(init, name, exported, false, ctx);
        continue;
      }
      if (init && ts.isObjectLiteralExpression(init)) {
        this.onServiceObject(name, d, init, exported, false, ctx);
        continue;
      }
      const s = this.addSymbol({ local: name, name, kind: isConst ? "constant" : "variable", lineStart: this.startLine(d), lineEnd: this.endLine(d), signature: cleanText(`${isConst ? "const" : "let"} ${name}${d.type ? `: ${this.typeText(d.type)}` : ""}`, MAX_SIGNATURE), exported, docstring: this.doc(d) ?? this.doc(st), parent: null, tokens: [] });
      if (s && lazy) this.addLazyRef(s.local, lazy, this.startLine(d));
      this.visitChildren(d, { ...ctx, sym: s?.local ?? ctx.sym });
    }
  }

  /** CC LOT 4 — déclarations dans un corps de fonction : fonctions nommées → symboles locaux ; le reste est parcouru. */
  private onLocalVariables(st: ts.VariableStatement, ctx: Ctx) {
    for (const m of st.modifiers ?? []) this.visit(m, ctx, st);
    for (const d of st.declarationList.declarations) {
      const fn = ts.isIdentifier(d.name) ? functionInitializer(d.initializer) : null;
      if (fn && ts.isIdentifier(d.name)) this.localFunction(d.name, d, fn, ctx);
      else this.visit(d, ctx, st.declarationList);
    }
  }

  /** Objet de service de premier niveau : une méthode par propriété-fonction (« svc.create »). */
  private onServiceObject(name: string, decl: ts.Node, obj: ts.ObjectLiteralExpression, exported: boolean, isDefault: boolean, ctx: Ctx) {
    const s = this.addSymbol({ local: name, name, kind: "constant", lineStart: this.startLine(decl), lineEnd: this.endLine(decl), signature: cleanText(`const ${name}`, MAX_SIGNATURE), exported, ...(isDefault ? { isDefault: true } : {}), docstring: this.doc(decl), parent: null, tokens: [] });
    const objSym = s?.local ?? ctx.sym;
    for (const p of obj.properties) {
      const pname = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : null;
      const fn = ts.isMethodDeclaration(p) ? p : ts.isPropertyAssignment(p) ? functionInitializer(p.initializer) : null;
      if (pname && fn) {
        const m = this.addSymbol({ local: `${objSym}.${pname}`, name: pname, kind: "method", lineStart: this.startLine(p), lineEnd: this.endLine(p), signature: this.signature(pname, fn), exported, docstring: this.doc(p), parent: objSym, tokens: [] });
        this.visitChildren(p, { ...ctx, sym: m?.local ?? objSym, inFunction: true });
      } else this.visit(p, { ...ctx, sym: objSym }, obj);
    }
  }

  private onClass(c: ts.ClassDeclaration | ts.ClassExpression, name: string, exported: boolean, isDefault: boolean, ctx: Ctx) {
    const heritage = (c.heritageClauses ?? []).map((h) => `${h.token === ts.SyntaxKind.ExtendsKeyword ? "extends" : "implements"} ${h.types.map((t) => this.typeText(t.expression)).join(", ")}`);
    const s = this.addSymbol({ local: name, name, kind: "class", lineStart: this.startLine(c), lineEnd: this.endLine(c), signature: cleanText(`class ${name}${heritage.length ? ` ${heritage.join(" ")}` : ""}`, MAX_SIGNATURE), exported, ...(isDefault ? { isDefault: true } : {}), docstring: this.doc(c), parent: null, tokens: [] });
    const cls = s?.local ?? name;
    const inner: Ctx = { ...ctx, sym: cls, cls };
    for (const h of c.heritageClauses ?? []) {
      for (const t of h.types) this.callRef(t.expression, h.token === ts.SyntaxKind.ExtendsKeyword ? "extend" : "implement", inner, this.startLine(t));
      this.visitChildren(h, { ...inner, inType: h.token !== ts.SyntaxKind.ExtendsKeyword });
    }
    for (const mod of ts.getDecorators(c) ?? []) this.visit(mod, inner, c);
    for (const m of c.members) {
      const mname = ts.isConstructorDeclaration(m) ? "constructor" : m.name && (ts.isIdentifier(m.name) || ts.isPrivateIdentifier(m.name) || ts.isStringLiteral(m.name)) ? m.name.text : null;
      const fn: ts.SignatureDeclaration | null = ts.isMethodDeclaration(m) || ts.isConstructorDeclaration(m) || ts.isGetAccessor(m) || ts.isSetAccessor(m) ? m : ts.isPropertyDeclaration(m) ? functionInitializer(m.initializer) : null;
      if (mname && fn) {
        const ms = this.addSymbol({ local: `${cls}.${mname}`, name: mname, kind: "method", lineStart: this.startLine(m), lineEnd: this.endLine(m), signature: this.signature(mname, fn), exported, docstring: this.doc(m), parent: cls, tokens: [] });
        for (const dec of (ts.canHaveDecorators(m) ? ts.getDecorators(m) : undefined) ?? []) this.visit(dec, { ...inner, sym: ms?.local ?? cls }, m);
        this.visitChildren(m, { ...inner, sym: ms?.local ?? cls, inFunction: true });
      } else this.visit(m, inner, c);
    }
  }

  private onCall(call: ts.CallExpression, ctx: Ctx) {
    const line = this.startLine(call);
    const callee = unwrap(call.expression);
    // import('x') dynamique, require('x') hors déclaration.
    if (call.expression.kind === ts.SyntaxKind.ImportKeyword && call.arguments.length && ts.isStringLiteralLike(call.arguments[0])) {
      this.imports.push({ specifier: call.arguments[0].text, kind: "dynamic", line, bindings: [] });
      return this.visitChildren(call, ctx);
    }
    if (ts.isIdentifier(callee) && callee.text === "require" && call.arguments.length && ts.isStringLiteralLike(call.arguments[0])) {
      this.imports.push({ specifier: call.arguments[0].text, kind: "require", line, bindings: [] });
      this.consumed.add(callee);
      return this.visitChildren(call, ctx);
    }
    const receiver = ts.isPropertyAccessExpression(callee) ? unwrap(callee.expression) : null;
    const receiverName = receiver && ts.isIdentifier(receiver) && (ROUTE_RECEIVERS.has(receiver.text) || this.receiverPrefix.has(receiver.text)) ? receiver.text : null;
    // Déclaration de route : app.get('/x', [options,] async (req, reply) => { … }).
    if (receiverName && ts.isPropertyAccessExpression(callee) && HTTP_METHODS.has(callee.name.text)) {
      const first = call.arguments[0];
      if (first && ts.isStringLiteralLike(first) && first.text.startsWith("/")) {
        // CC LOT 5 — sans gestionnaire écrit (« api.get('/x') », « instance.post('/x', body) »), c'est peut-être un appel
        // client : relevé aussi pour l'interface (le modèle ne le relie jamais à sa propre déclaration).
        if (!ctx.inType && !call.arguments.some((a) => isFunctionLike(unwrap(a)))) this.ui.onCall(call, this.uiCtx(ctx));
        return this.onRoute(call, callee, receiverName, first.text, ctx, line);
      }
    }
    // CC LOT 4 — montage d'un plugin de routes : app.register(plugin, { prefix }) ; app.use('/x', router).
    if (receiverName && ts.isPropertyAccessExpression(callee) && (callee.name.text === "register" || callee.name.text === "use") && call.arguments.length) {
      if (this.onMount(call, callee.name.text, receiverName, ctx, line)) return;
    }
    // Ligne de l'appel : celle du nom appelé (« .select( » d'une chaîne écrite sur plusieurs lignes).
    const callLine = ts.isPropertyAccessExpression(callee) ? this.startLine(callee.name) : line;
    // CC LOT 5 — arbre de routes objet, appel d'un chemin (API ou navigation) : relevés, rien n'est consommé.
    if (!ctx.inType) this.ui.onCall(call, this.uiCtx(ctx));
    this.onDatabaseCall(call, callee, ctx, callLine);
    this.callRef(call.expression, "call", ctx, callLine);
    this.visitChildren(call, ctx);
  }

  private onRoute(call: ts.CallExpression, callee: ts.PropertyAccessExpression, receiverName: string, rawPath: string, ctx: Ctx, line: number) {
    const handlerIdx = [...call.arguments].map((a, i) => (isFunctionLike(unwrap(a)) ? i : -1)).filter((i) => i > 0).pop();
    const method = callee.name.text === "all" ? "ALL" : callee.name.text.toUpperCase();
    const routePath = scrubRoutePath(rawPath);
    const routeName = `${method} ${routePath}`;
    this.consumeChain(callee);
    this.token(ctx.sym, callee.name.text);
    const lastIdx = handlerIdx ?? call.arguments.length - 1;
    const guards = this.guardFlags(call.arguments.slice(1, Math.max(1, lastIdx)), ctx);
    const prefix = this.receiverPrefix.get(receiverName) ?? "";
    const route: Record<string, unknown> = { method, path: routePath, receiver: receiverName, ...(prefix ? { prefix: scrubRoutePath(prefix) } : {}), auth: guards.auth, rate_limited: guards.rateLimited };
    if (handlerIdx === undefined) {
      // Gestionnaire nommé (« router.post('/x', controller.create) ») : la route est un symbole qui y renvoie.
      const s = this.addSymbol({ local: routeName, name: routeName, kind: "route_handler", lineStart: this.startLine(call), lineEnd: this.endLine(call), signature: cleanText(routeName, MAX_SIGNATURE), exported: false, docstring: null, parent: ctx.sym === MODULE_LOCAL ? null : ctx.sym, tokens: [], meta: { route } });
      const sym = s?.local ?? ctx.sym;
      if (s && ctx.sym !== MODULE_LOCAL) this.addRef(ctx.sym, s.local, "reference", line);
      const last = call.arguments.length > 1 ? unwrap(call.arguments[call.arguments.length - 1]) : null;
      const target = last && (ts.isIdentifier(last) || ts.isPropertyAccessExpression(last)) ? calleeName(last) : null;
      if (target && !target.text.startsWith("*") && !target.text.includes("…") && !(target.member === null && this.pendName(ctx, sym, target.text, "reference", line, false))) this.addRef(sym, target.text, "reference", line);
      call.arguments.forEach((a) => this.visit(a, { ...ctx, sym }, call));
      return;
    }
    const h = unwrap(call.arguments[handlerIdx]) as ts.ArrowFunction | ts.FunctionExpression;
    const s = this.addSymbol({ local: routeName, name: routeName, kind: "route_handler", lineStart: this.startLine(h), lineEnd: this.endLine(h), signature: cleanText(routeName, MAX_SIGNATURE), exported: false, docstring: null, parent: ctx.sym === MODULE_LOCAL ? null : ctx.sym, tokens: [], meta: { route } });
    if (s && ctx.sym !== MODULE_LOCAL) this.addRef(ctx.sym, s.local, "reference", line);
    // CC LOT 4 — les options (gardes, « preHandler ») sont des dépendances de la route : attribuées à son gestionnaire.
    const sym = s?.local ?? ctx.sym;
    call.arguments.forEach((a, i) => {
      if (i === handlerIdx) this.visitChildren(h, { ...ctx, sym, inFunction: true });
      else this.visit(a, { ...ctx, sym }, call);
    });
  }

  /**
   * Montage : plugin écrit sur place (« app.register(async (v1) => { v1.register(postsRoutes) }, { prefix: '/v1' }) » :
   * son paramètre devient un receveur de routes, préfixe compris) ou plugin nommé (montage gardé pour le calcul
   * des chemins complets). Rend vrai si l'appel a été entièrement parcouru ici.
   */
  private onMount(call: ts.CallExpression, verb: string, receiverName: string, ctx: Ctx, line: number): boolean {
    const base = this.receiverPrefix.get(receiverName) ?? "";
    let targetArg: ts.Expression | undefined;
    let own = "";
    if (verb === "register") {
      targetArg = call.arguments[0];
      const opts = call.arguments[1] ? unwrap(call.arguments[1]) : null;
      if (opts && ts.isObjectLiteralExpression(opts)) {
        for (const p of opts.properties) {
          if (ts.isPropertyAssignment(p) && p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === "prefix" && ts.isStringLiteralLike(unwrap(p.initializer))) own = (unwrap(p.initializer) as ts.StringLiteralLike).text;
        }
      }
    } else {
      // Express : app.use('/api', router) ; app.use(router).
      const first = unwrap(call.arguments[0]);
      if (ts.isStringLiteralLike(first)) {
        if (!first.text.startsWith("/") || call.arguments.length < 2) return false;
        own = first.text;
        targetArg = call.arguments[call.arguments.length - 1];
      } else targetArg = call.arguments[0];
    }
    if (!targetArg) return false;
    const prefix = joinRoutePath(base, own === "/" ? "" : own).replace(/^\/$/, "");
    const target = unwrap(targetArg);
    if (isFunctionLike(target)) {
      const p0 = target.parameters[0]?.name;
      if (!p0 || !ts.isIdentifier(p0)) return false;
      this.consumeChain(call.expression);
      const had = this.receiverPrefix.has(p0.text);
      const saved = this.receiverPrefix.get(p0.text);
      this.receiverPrefix.set(p0.text, prefix);
      try {
        for (const a of call.arguments) {
          if (a === targetArg) this.visitChildren(target, { ...ctx, inFunction: true });
          else this.visit(a, ctx, call);
        }
      } finally {
        if (had) this.receiverPrefix.set(p0.text, saved!);
        else this.receiverPrefix.delete(p0.text);
      }
      return true;
    }
    if ((ts.isIdentifier(target) || ts.isPropertyAccessExpression(target)) && this.mounts.length < MAX_MOUNTS_PER_FILE) {
      const c = calleeName(target);
      // Montage écrit au niveau du module sur une variable (« api.use('/feed', feed) ») : le receveur est ce routeur.
      const onModuleVar = ctx.sym === MODULE_LOCAL && !this.receiverPrefix.has(receiverName);
      if (c && !c.text.startsWith("*") && !c.text.includes("…")) this.mounts.push({ from: ctx.sym, target: c.text, prefix: scrubRoutePath(prefix), line, ...(onModuleVar ? { receiver: receiverName } : {}) });
    }
    return false;
  }

  /**
   * CC LOT 4 — accès aux bases écrits dans le code :
   *   - fonctions SQL : « x.rpc('f') » (certain) et toute fonction ou méthode dont le nom commence par « rpc »
   *     (« rpcService('f') », « core.base1.rpc(jeton, 'f') », « const rpc = base1Caller(…) ; rpc('f') ») : première
   *     chaîne parmi les deux premiers arguments, retenue si une fonction SQL de ce nom est définie ;
   *   - tables : « x.from('t').select() / .insert() / .update() / .upsert() / .delete() » (supabase-js, knex) ;
   *     « storage.from('seau') » (fichiers) écarté.
   * L'indice de base (« base1 ») est le dernier nom du receveur, ou ce qui initialise la variable appelée.
   */
  private onDatabaseCall(call: ts.CallExpression, callee: ts.Expression, ctx: Ctx, callLine: number) {
    const fnName = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : null;
    if (fnName && /^rpc/i.test(fnName)) {
      const arg = call.arguments.slice(0, 2).map(unwrap).find((a) => ts.isStringLiteralLike(a)) as ts.StringLiteralLike | undefined;
      if (arg && SQL_NAME.test(arg.text)) {
        const exact = ts.isPropertyAccessExpression(callee) && fnName === "rpc";
        let hint: string | undefined;
        if (ts.isPropertyAccessExpression(callee)) hint = receiverHint(callee.expression);
        else {
          const init = this.initNames(ctx.sym, fnName);
          hint = init?.find((n) => n !== fnName && n.length <= 40)?.toLowerCase();
        }
        this.addRef(ctx.sym, arg.text, "call", this.startLine(arg), { sql: true, ...(exact ? {} : { sqlCandidate: true }), ...(hint ? { hint } : {}) });
      }
    } else if (ts.isIdentifier(callee) && call.arguments.length && (this.instanceByDecl.size || this.rpcWrapperByDecl.size)) {
      // CC LOT 4 — appelant gardé dans une constante (« const as = base1Caller(core, req); as('list_home_items') »)
      // ou enveloppe d'un RPC (« svc('notify_turn_event') ») : candidat, base suggérée par la fabrique ou le RPC.
      const arg = unwrap(call.arguments[0]);
      if (ts.isStringLiteralLike(arg) && SQL_NAME.test(arg.text)) {
        // Portée lexicale : un paramètre ou une variable de même nom masque l'enveloppe ou l'instance.
        const d = this.lookupDecl(ctx.scope, callee.text);
        const wrapped = d ? this.rpcWrapperByDecl.get(d.node) : undefined;
        const made = wrapped || !d ? null : this.instanceByDecl.get(d.node);
        const raw = wrapped ?? made;
        if (raw) {
          const hint = raw !== "-" && raw.length <= 40 ? raw.toLowerCase() : undefined;
          this.addRef(ctx.sym, arg.text, "call", this.startLine(arg), { sql: true, sqlCandidate: true, ...(hint ? { hint } : {}) });
        }
      }
    } else if (ts.isCallExpression(callee) && call.arguments.length) {
      // CC LOT 4 — appelant rendu par un appel (« base1Caller(core, req)('item_visible', {…}) ») et nommé sur place :
      // candidat seulement (gardé si une fonction SQL du projet porte ce nom), base suggérée par la fabrique.
      const arg = unwrap(call.arguments[0]);
      if (ts.isStringLiteralLike(arg) && SQL_NAME.test(arg.text)) {
        const hint = receiverHint(callee);
        this.addRef(ctx.sym, arg.text, "call", this.startLine(arg), { sql: true, sqlCandidate: true, ...(hint ? { hint } : {}) });
      }
    }
    if (ts.isPropertyAccessExpression(callee)) {
      const method = callee.name.text;
      const inner = unwrap(callee.expression);
      if (TABLE_METHODS[method] && ts.isCallExpression(inner)) {
        const t = this.tableOfFrom(inner);
        if (t) {
          this.tableCalls.add(inner);
          this.addRef(ctx.sym, t.name, TABLE_METHODS[method], callLine, { table: true, tableCandidate: true, ...(t.hint ? { hint: t.hint } : {}) });
        }
      } else if (method === "from" && !this.tableCalls.has(call)) {
        const t = this.tableOfFrom(call);
        if (t) this.addRef(ctx.sym, t.name, "reference", callLine, { table: true, tableCandidate: true, ...(t.hint ? { hint: t.hint } : {}) });
      }
    }
  }

  /** « x.from('t') » → table t (hors « Array.from », « storage.from », « Buffer.from »…). */
  private tableOfFrom(call: ts.CallExpression): { name: string; hint?: string } | null {
    const callee = unwrap(call.expression);
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "from" || call.arguments.length !== 1) return null;
    const arg = unwrap(call.arguments[0]);
    if (!ts.isStringLiteralLike(arg) || !TABLE_NAME.test(arg.text)) return null;
    const c = calleeName(callee);
    if (!c || (c.root && BUILTIN_ROOTS.has(c.root) && !this.moduleBindings.has(c.root))) return null;
    if (/(^|\.)storage(\.|$)/i.test(c.text)) return null;
    return { name: arg.text, hint: receiverHint(callee.expression) };
  }
}
