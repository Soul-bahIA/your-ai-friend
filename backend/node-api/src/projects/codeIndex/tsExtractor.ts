// CC LOT 3 — extraction TypeScript / JavaScript par AST (compilateur TypeScript, analyse syntaxique seule : aucun
// typage, aucune résolution de module par le compilateur, aucun accès disque ; le texte vient de ProjectReader).
//
// Symboles : fonctions, classes et méthodes, interfaces, types, énumérations, constantes et variables de premier
// niveau, méthodes d'objets de service (« export const svc = { create() {} } »), composants React (nom en
// majuscule dans un .tsx/.jsx), gestionnaires de routes (« app.get('/x', async () => …) », même dans un plugin).
// Références : appels, « new », éléments JSX, héritage, décorateurs, et usages d'une liaison de module (fonction
// importée passée en argument : « app.register(routesCanaux) »). Les appels très courants sur des valeurs locales
// (« tableau.map », « texte.trim ») et les globales du langage (console, JSON, Math…) ne sont pas retenus.
import ts from "typescript";
import path from "node:path";
import { scrubRoutePath } from "../baseline.js";
import {
  cleanName,
  cleanDoc,
  cleanText,
  cleanTokens,
  maskLiterals,
  MAX_DOCSTRING,
  MAX_IMPORTS_PER_FILE,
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
  tokenLooksSecret,
  type SymbolKind,
} from "./types.js";

export const TS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "options", "head", "all"]);
const ROUTE_RECEIVERS = new Set(["app", "router", "fastify", "server", "instance", "api", "routes", "r"]);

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
}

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
    const ctx: Ctx = { sym: MODULE_LOCAL, cls: null, inFunction: false, inType: false };
    for (const st of this.sf.statements) this.visit(st, ctx, this.sf);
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
    return { language: this.language, lineCount: this.lineCount, symbols: this.symbols, refs: [...this.refs.values()], imports: this.imports, exportAliases: this.exportAliases };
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

  private addRef(from: string, toName: string, kind: RefKind, line: number, sql = false) {
    const key = `${from}\u0000${toName}\u0000${kind}`;
    const prev = this.refs.get(key);
    if (prev) {
      if (line < prev.line) prev.line = line;
      return;
    }
    if (this.refs.size >= MAX_REFS_PER_FILE) {
      this.truncated = true;
      return;
    }
    this.refs.set(key, { from, toName, kind, line, ...(sql ? { sql: true } : {}) });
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
      ts.forEachChild(node, (child) => this.visit(child, ctx, node));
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
          return this.visitChildren(f, { ...ctx, sym: s?.local ?? ctx.sym, inFunction: true });
        }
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
        return this.visitChildren(node, ctx);
      case ts.SyntaxKind.CallExpression:
        return this.onCall(node as ts.CallExpression, ctx);
      case ts.SyntaxKind.NewExpression: {
        const n = node as ts.NewExpression;
        this.callRef(n.expression, "instantiate", ctx, this.startLine(n));
        return this.visitChildren(node, ctx);
      }
      case ts.SyntaxKind.JsxOpeningElement:
      case ts.SyntaxKind.JsxSelfClosingElement: {
        const j = node as ts.JsxOpeningElement | ts.JsxSelfClosingElement;
        const tag = j.tagName;
        if ((ts.isIdentifier(tag) && /^[A-Z]/.test(tag.text)) || ts.isPropertyAccessExpression(tag)) this.callRef(tag as ts.Expression, "instantiate", ctx, this.startLine(j));
        return this.visitChildren(node, ctx);
      }
      case ts.SyntaxKind.Decorator: {
        const d = node as ts.Decorator;
        const target = ts.isCallExpression(d.expression) ? d.expression.expression : d.expression;
        this.callRef(target, "decorate", ctx, this.startLine(d));
        return this.visitChildren(node, ctx);
      }
      case ts.SyntaxKind.ExpressionStatement:
        if (topLevel && this.onCommonJsExport(node as ts.ExpressionStatement, ctx)) return;
        return this.visitChildren(node, ctx);
      default:
        if (ts.isFunctionLike(node)) return this.visitChildren(node, { ...ctx, inFunction: true });
        return this.visitChildren(node, ctx);
    }
  }

  private onIdentifier(node: ts.Identifier | ts.PrivateIdentifier, ctx: Ctx, parent: ts.Node | undefined) {
    this.token(ctx.sym, node.text);
    if (ctx.inType || !ts.isIdentifier(node) || this.consumed.has(node)) return;
    if (!this.moduleBindings.has(node.text)) return;
    const p = parent;
    if (!p) return;
    // Noms déclarés, membres et clés : pas un usage de la liaison.
    if ((ts.isPropertyAccessExpression(p) && p.name === node) || (ts.isPropertyAssignment(p) && p.name === node) || (ts.isMethodDeclaration(p) && p.name === node) || (ts.isPropertyDeclaration(p) && p.name === node)) return;
    if ((ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p) || ts.isFunctionExpression(p) || ts.isClassExpression(p)) && p.name === node) return;
    if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isExportSpecifier(p) || ts.isImportEqualsDeclaration(p) || ts.isQualifiedName(p) || ts.isJsxAttribute(p) || ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) return;
    if (ts.isExportAssignment(p)) return;
    if (ctx.sym === node.text) return;
    this.addRef(ctx.sym, node.text, "reference", this.startLine(node));
  }

  /** Appel, instanciation, décorateur, élément JSX : référence par nom écrit (filtrage des appels du langage). */
  private callRef(callee: ts.Expression, kind: RefKind, ctx: Ctx, line: number) {
    const c = calleeName(callee);
    // Les identifiants du nom appelé ne sont pas comptés en plus comme « usages » de liaison.
    this.consumeChain(callee);
    if (!c) return;
    if (c.root && c.member === null && BUILTIN_ROOTS.has(c.root) && !this.moduleBindings.has(c.root)) return;
    if (c.root && c.member !== null && BUILTIN_ROOTS.has(c.root) && !this.moduleBindings.has(c.root)) return;
    if (c.member !== null && c.root !== "this" && COMMON_METHODS.has(c.member) && !(c.root && this.moduleBindings.has(c.root))) return;
    if (c.text === "super" || c.text === "this") return;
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
      const fn = functionInitializer(d.initializer);
      if (fn) {
        const s = this.addSymbol({ local: name, name, kind: this.kindForFunction(name), lineStart: this.startLine(d), lineEnd: this.endLine(d), signature: this.signature(name, fn), exported, docstring: this.doc(d) ?? this.doc(st), parent: null, tokens: [] });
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
      this.visitChildren(d, { ...ctx, sym: s?.local ?? ctx.sym });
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
    // Déclaration de route : app.get('/x', [options,] async (req, reply) => { … }).
    if (ts.isPropertyAccessExpression(callee) && HTTP_METHODS.has(callee.name.text) && ts.isIdentifier(unwrap(callee.expression)) && ROUTE_RECEIVERS.has((unwrap(callee.expression) as ts.Identifier).text)) {
      const first = call.arguments[0];
      if (first && ts.isStringLiteralLike(first) && first.text.startsWith("/")) {
        const handlerIdx = [...call.arguments].map((a, i) => (isFunctionLike(unwrap(a)) ? i : -1)).filter((i) => i > 0).pop();
        const method = callee.name.text === "all" ? "ALL" : callee.name.text.toUpperCase();
        const routeName = `${method} ${scrubRoutePath(first.text)}`;
        this.consumeChain(callee);
        this.token(ctx.sym, callee.name.text);
        if (handlerIdx === undefined) {
          // Gestionnaire nommé (« router.post('/x', controller.create) ») : la route est un symbole qui y renvoie.
          const s = this.addSymbol({ local: routeName, name: routeName, kind: "route_handler", lineStart: this.startLine(call), lineEnd: this.endLine(call), signature: cleanText(routeName, MAX_SIGNATURE), exported: false, docstring: null, parent: ctx.sym === MODULE_LOCAL ? null : ctx.sym, tokens: [], meta: { route: { method, path: scrubRoutePath(first.text) } } });
          const sym = s?.local ?? ctx.sym;
          if (s && ctx.sym !== MODULE_LOCAL) this.addRef(ctx.sym, s.local, "reference", line);
          const last = call.arguments.length > 1 ? unwrap(call.arguments[call.arguments.length - 1]) : null;
          const target = last && (ts.isIdentifier(last) || ts.isPropertyAccessExpression(last)) ? calleeName(last) : null;
          if (target && !target.text.startsWith("*") && !target.text.includes("…")) this.addRef(sym, target.text, "reference", line);
          call.arguments.forEach((a) => this.visit(a, { ...ctx, sym }, call));
          return;
        }
        call.arguments.forEach((a, i) => {
          if (i === handlerIdx) {
            const h = unwrap(a) as ts.ArrowFunction | ts.FunctionExpression;
            const s = this.addSymbol({ local: routeName, name: routeName, kind: "route_handler", lineStart: this.startLine(h), lineEnd: this.endLine(h), signature: cleanText(routeName, MAX_SIGNATURE), exported: false, docstring: null, parent: ctx.sym === MODULE_LOCAL ? null : ctx.sym, tokens: [], meta: { route: { method, path: scrubRoutePath(first.text) } } });
            if (s && ctx.sym !== MODULE_LOCAL) this.addRef(ctx.sym, s.local, "reference", line);
            this.visitChildren(h, { ...ctx, sym: s?.local ?? ctx.sym, inFunction: true });
          } else this.visit(a, ctx, call);
        });
        return;
      }
    }
    // Ligne de l'appel : celle du nom appelé (« .select( » d'une chaîne écrite sur plusieurs lignes).
    const callLine = ts.isPropertyAccessExpression(callee) ? this.startLine(callee.name) : line;
    // Fonctions SQL appelées depuis le code : supabase.rpc('nom', …).
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "rpc" && call.arguments.length && ts.isStringLiteralLike(call.arguments[0]) && /^[A-Za-z_][\w$]{0,62}$/.test(call.arguments[0].text)) {
      this.addRef(ctx.sym, call.arguments[0].text, "call", this.startLine(call.arguments[0]), true);
    }
    this.callRef(call.expression, "call", ctx, callLine);
    this.visitChildren(call, ctx);
  }
}
