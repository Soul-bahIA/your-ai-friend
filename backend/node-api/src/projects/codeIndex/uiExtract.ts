// CC LOT 5 — UI / User Flow Intelligence : ce que l'interface d'un frontend déclare, tiré de l'AST TypeScript (aucune
// exécution, aucun typage) pendant l'extraction d'un fichier (tsExtractor.ts).
//
//  - Arbres de routes React Router : JSX (« <Routes><Route path element>… »), objets (« createBrowserRouter([{ path,
//    element, children }]) », « useRoutes([...]) », constante typée « RouteObject[] »). Pour chaque route : chemin tel
//    qu'écrit (relatif au parent), route index, ÉCRAN (composant le plus intérieur de « element », ou « Component »),
//    enveloppes autour de l'écran (« <Permit permission="x"> », « member('gate', <Page/>) ») avec leurs valeurs
//    littérales de permission, conditions (« hasPermission(me, 'x') ? <A/> : <Navigate/> »), redirections.
//  - Appels d'un CHEMIN : « call('/v1/x', …, { method: 'POST' }) », « api.get(`/v1/x/${id}`) », « navigate('/x') »,
//    « <Link to="/x"> » — un motif normalisé (segments dynamiques « :* », requête retirée). Le modèle (graph/uiModel.ts)
//    décide ensuite si c'est un appel d'API (endpoint connu) ou une navigation (route connue).
// Rien n'est deviné ici : un chemin non littéral reste inconnu, une route au chemin calculé est comptée « dynamique ».
import ts from "typescript";
import { redactText } from "../../v2/security/redactSecrets.js";
import { EMAIL_LIKE, maskTokenWords, tokenLooksSecret, wellFormedText } from "./types.js";

export interface UiWrapper {
  /** Composant (« Permit », « RequireLogin ») ou fonction enveloppe (« account », appel). */
  name: string;
  call: boolean;
  /** Valeurs littérales : propriétés de permission d'un composant, arguments littéraux d'une fonction (« args »). */
  props: Record<string, string[]>;
}

export interface UiRouteDecl {
  tree: number;
  /** Indice (dans `routes` du fichier) de la route parente ; null : racine de l'arbre. */
  parent: number | null;
  /** Chemin tel qu'écrit (relatif au parent), null : route sans chemin (mise en page) ou chemin calculé. */
  path: string | null;
  /** Chemin non littéral (« path={ROUTES.x} ») : la route n'est pas placée. */
  pathDynamic: boolean;
  index: boolean;
  /** Écran : composant tel qu'écrit (« NotePage », « Pages.Home »), null si aucun (mise en page, redirection). */
  screen: string | null;
  /** Route objet chargée à la demande (« lazy: () => import('./x') ») : module de l'écran. */
  lazySpec?: string;
  wrappers: UiWrapper[];
  /** Valeurs littérales lues dans les conditions qui choisissent l'élément (« hasPermission(me, 'x') »). */
  conditions: string[];
  /** Autres composants possibles de l'élément (branche d'une condition, enfants multiples). */
  alternatives: string[];
  /** Redirection (« <Navigate to="/x"/> ») : chemin littéral. */
  redirect: string | null;
  line: number;
}

export interface UiTree {
  id: number;
  /** Symbole (nom local) qui déclare l'arbre : composant qui rend « <Routes> », constante des routes… */
  from: string;
  line: number;
  kind: "jsx" | "object";
}

export interface UiPathCall {
  /** Symbole appelant (nom local). */
  from: string;
  /** Nom appelé tel qu'écrit (« call », « api.post », « navigate »), ou balise JSX (« Link ») pour un lien. */
  callee: string;
  kind: "call" | "link";
  method: string | null;
  /** Motif normalisé : « /v1/notes/:* » (segments dynamiques « :* »), sans requête. */
  path: string;
  /** based : base dynamique en tête retirée ; tail : suffixe dynamique (requête) retiré ; partial : segment mêlé. */
  flags: string[];
  line: number;
}

/**
 * Fonction qui PRÉFIXE le chemin reçu en paramètre (« fetch(`${base}/console/v1${path}`) ») : ses appelants qui lui
 * passent « /x » appellent en réalité « /console/v1/x ».
 */
export interface UiPrefixer {
  from: string;
  prefix: string;
  /** Fonction appelée avec le chemin préfixé (« fetch », « navigate ») : dit si l'aide appelle une API ou navigue. */
  callee: string;
  /** Méthode HTTP de cet appel (« { method: 'POST' } », « api.post »), transmise aux appelants qui n'en disent rien. */
  method: string | null;
  line: number;
}

/** Fonction qui transmet son paramètre-chemin à une autre (« (path) => consoleRequest(path, s) ») : elle hérite du préfixe. */
export interface UiForwarder {
  from: string;
  callee: string;
  /** Méthode HTTP de l'appel qui transmet (« (p) => api.delete(p) ») : héritée par les appelants. */
  method: string | null;
  line: number;
}

export interface UiExtraction {
  trees: UiTree[];
  routes: UiRouteDecl[];
  calls: UiPathCall[];
  prefixers: UiPrefixer[];
  forwarders: UiForwarder[];
  truncated: boolean;
}

export const MAX_UI_ROUTES = 2_000;
export const MAX_UI_CALLS = 3_000;
const MAX_PREFIXERS = 200;
const MAX_WRAPPERS = 8;
const MAX_VALUES = 5;
const MAX_VALUE_LENGTH = 100;
const MAX_ELEMENT_DEPTH = 12;
const MAX_INIT_DEPTH = 3;
const MAX_ROUTE_DEPTH = 30;
const MAX_PATH_LENGTH = 300;
const MAX_SEGMENTS = 30;

/** Propriétés d'une enveloppe qui portent une permission, un rôle, une porte d'accès. */
export const PERMISSION_PROP = /^(permission|permissions|perm|perms|role|roles|scope|scopes|require|requires|required|allowed|allow|right|rights|gate|feature|features|ability|abilities|can|access|level|policy|policies|group|groups|plan|plans)$/i;
/** Méthodes des chaînes : « s.startsWith('/x') » n'appelle aucun chemin. */
const STRING_METHODS = new Set(["startsWith", "endsWith", "includes", "indexOf", "lastIndexOf", "replace", "replaceAll", "match", "matchAll", "split", "concat", "test", "exec", "search", "localeCompare", "slice", "substring", "padStart", "padEnd", "trim", "has", "set", "delete", "add", "push", "log", "warn", "error", "info", "debug", "t", "translate", "i18n", "require", "import"]);
/** Méthodes de tableau : une fonction qui leur est passée ne fabrique pas un chemin appelé. */
const ARRAY_METHODS = new Set(["map", "flatMap", "filter", "forEach", "reduce", "reduceRight", "find", "findIndex", "findLast", "findLastIndex", "some", "every", "sort", "toSorted", "then", "catch", "finally"]);
const HTTP_VERBS: Record<string, string> = { get: "GET", post: "POST", put: "PUT", patch: "PATCH", delete: "DELETE", del: "DELETE" };
const ROUTER_FACTORIES = new Set(["createBrowserRouter", "createHashRouter", "createMemoryRouter", "createStaticRouter", "useRoutes"]);
/** Balises transparentes : un écran enveloppé par elles reste l'écran. */
const REDIRECTS = new Set(["Navigate", "Redirect"]);
/** Balises de routage : jamais un écran ni une enveloppe ; un arbre imbriqué dans un élément de route. */
const ROUTING_TAGS = new Set(["Route", "Routes", "Switch"]);
const TREE_TAGS = new Set(["Routes", "Switch"]);
const MAX_NESTED_TREES = 5;
/**
 * Méthodes de chaîne ou de collection qui sont aussi des verbes d'un client HTTP (« api.delete('/x') ») ou d'une
 * navigation (« history.push('/x') », « location.replace('/x') ») : gardées quand le receveur en est un.
 */
const CLIENT_VERBS = new Set(["delete", "push", "replace"]);
const CLIENT_RECEIVER = /^(router|history|navigation|navigator|location|window|nav|api|apis|http|https|client|axios|instance|request|requests|fetcher|ky|ofetch|\$http|rest|backend|service)$|(Api|Http|Client|Request|Fetcher|Router|History|Navigation)$/;
/** Nom d'un paramètre qui porte un chemin à prolonger (« path », « url », « endpoint », « subPath »). */
const PATH_PARAM = /^(path|url|uri|endpoint|route|href|to|target|resource|p|pathname|subpath|rel)$|(Path|Url|URL|Uri|URI|Endpoint|Route)$/i;
const STATIC_ASSET = /\.(svg|png|jpe?g|gif|webp|avif|ico|css|scss|js|mjs|cjs|map|json|txt|xml|html?|woff2?|ttf|otf|mp[34]|webm|wav|ogg|pdf|zip|csv)$/i;

function unwrapExpr(e: ts.Expression): ts.Expression {
  let cur = e;
  for (let i = 0; i < 20; i++) {
    if (ts.isParenthesizedExpression(cur) || ts.isNonNullExpression(cur) || ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isTypeAssertionExpression(cur)) cur = cur.expression;
    else break;
  }
  return cur;
}

/** Nom écrit d'une balise ou d'une expression nommée (« A », « A.B ») ; null sinon. */
export function dottedName(e: ts.Node): string | null {
  const parts: string[] = [];
  let cur: ts.Node = e;
  for (let i = 0; i < 6; i++) {
    if (ts.isIdentifier(cur)) {
      parts.unshift(cur.text);
      return parts.join(".").slice(0, 200);
    }
    if (ts.isPropertyAccessExpression(cur)) {
      parts.unshift(cur.name.text);
      cur = cur.expression;
      continue;
    }
    if (ts.isParenthesizedExpression(cur) || ts.isNonNullExpression(cur) || ts.isAsExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    return null;
  }
  return null;
}

/** Balise d'un composant (majuscule ou nom pointé), pas un élément HTML (« div »). */
function componentTag(j: ts.JsxOpeningLikeElement): string | null {
  const name = dottedName(j.tagName);
  if (!name) return null;
  const last = name.split(".").pop() ?? name;
  return /^[A-Z]/.test(last) || name.includes(".") ? name : null;
}

function openingOf(n: ts.Node): ts.JsxOpeningLikeElement | null {
  if (ts.isJsxElement(n)) return n.openingElement;
  if (ts.isJsxSelfClosingElement(n)) return n;
  return null;
}

function attr(j: ts.JsxOpeningLikeElement, name: string): ts.JsxAttribute | null {
  for (const p of j.attributes.properties) if (ts.isJsxAttribute(p) && ts.isIdentifier(p.name) && p.name.text === name) return p;
  return null;
}

/** Valeur d'un attribut : expression (« {x} »), chaîne (« "x" »), true (attribut seul), null (absent). */
function attrValue(j: ts.JsxOpeningLikeElement, name: string): ts.Expression | true | null {
  const a = attr(j, name);
  if (!a) return null;
  if (!a.initializer) return true;
  if (ts.isStringLiteral(a.initializer)) return a.initializer;
  if (ts.isJsxExpression(a.initializer) && a.initializer.expression) return unwrapExpr(a.initializer.expression);
  return null;
}

function literalText(e: ts.Expression | true | null | undefined): string | null {
  if (!e || e === true) return null;
  const u = unwrapExpr(e);
  return ts.isStringLiteralLike(u) ? u.text : null;
}

/**
 * Valeur littérale bornée (permission, rôle) : jamais gardée si elle contient un caractère de contrôle, une adresse
 * électronique, un secret reconnu (motifs de redactText) ou un mot qui ressemble à un jeton.
 */
function cleanValue(s: string): string | null {
  const one = s.replace(/\s+/g, " ").trim();
  if (!one || one.length > MAX_VALUE_LENGTH || wellFormedText(one) !== one || EMAIL_LIKE.test(one)) return null;
  if (one.split(/[\s.:/-]/).some(tokenLooksSecret) || maskTokenWords(one) !== one || redactText(one) !== one) return null;
  return one;
}

/** Fonction de contrôle d'accès appelée dans une condition (« hasPermission(me, 'x') », « can('x') », « hasRole »). */
const PERMISSION_CALL = /(perm|role|can|allow|access|authori|scope|right|abilit|policy|entitle)/i;

/** Valeurs littérales passées à une fonction de contrôle d'accès dans une condition (jamais « status === 'ready' »). */
function permissionLiterals(e: ts.Node, out: string[], depth = 0) {
  if (out.length >= MAX_VALUES || depth > 6) return;
  if (ts.isCallExpression(e)) {
    const name = dottedName(e.expression);
    if (name && PERMISSION_CALL.test(name.split(".").pop() ?? "")) {
      for (const a of e.arguments) literalsIn(a, out);
      return;
    }
  }
  if (ts.isFunctionLike(e) || ts.isJsxElement(e) || ts.isJsxSelfClosingElement(e) || ts.isJsxFragment(e)) return;
  ts.forEachChild(e, (c) => permissionLiterals(c, out, depth + 1));
}

/** Chaînes littérales d'une expression (bornées) : valeurs d'une propriété de permission, d'une condition. */
function literalsIn(e: ts.Node, out: string[], depth = 0) {
  if (out.length >= MAX_VALUES || depth > 6) return;
  if (ts.isStringLiteralLike(e)) {
    const v = cleanValue(e.text);
    if (v && !out.includes(v)) out.push(v);
    return;
  }
  if (ts.isFunctionLike(e) || ts.isJsxElement(e) || ts.isJsxSelfClosingElement(e) || ts.isJsxFragment(e)) return;
  ts.forEachChild(e, (c) => literalsIn(c, out, depth + 1));
}

/** Motif d'un chemin écrit en morceaux (littéraux, null = partie dynamique) ; null si ce n'est pas un chemin. */
export function pathPattern(parts: (string | null)[]): { path: string; flags: string[] } | null {
  const flags = new Set<string>();
  let i = 0;
  while (i < parts.length && parts[i] === "") i += 1;
  if (parts[i] === null) {
    // Base dynamique en tête (« `${API}/v1/x` ») : retirée si un chemin littéral suit.
    const next = parts[i + 1];
    if (typeof next !== "string" || !next.startsWith("/") || next.startsWith("//")) return null;
    flags.add("based");
    i += 1;
  }
  const first = parts[i];
  if (typeof first !== "string" || !first.startsWith("/") || first.startsWith("//")) return null;
  let s = "";
  for (let k = i; k < parts.length; k++) {
    const p = parts[k];
    if (p === null) {
      s += "\u0001";
      continue;
    }
    const q = p.search(/[?#]/);
    if (q >= 0) {
      s += p.slice(0, q);
      break;
    }
    s += p;
  }
  if (s.length > MAX_PATH_LENGTH * 2) return null;
  // Caractère de contrôle (hors marqueur interne) ou demi-paire isolée : pas un chemin (jamais stocké).
  if (wellFormedText(s.replace(/\u0001/g, "")) !== s.replace(/\u0001/g, "")) return null;
  const raw = s.split("/").filter((x) => x !== "");
  if (raw.length > MAX_SEGMENTS) return null;
  const segs: string[] = [];
  for (let k = 0; k < raw.length; k++) {
    const seg = raw[k];
    if (!seg.includes("\u0001")) {
      if (/[\s"'`<>{}\\]/.test(seg)) return null;
      segs.push(tokenLooksSecret(seg) || EMAIL_LIKE.test(seg) ? "[masqué]" : seg);
      continue;
    }
    if (/^\u0001+$/.test(seg)) {
      segs.push(":*");
      continue;
    }
    const isLast = k === raw.length - 1 && s.endsWith(seg);
    const lead = seg.replace(/\u0001+$/, "");
    // « item-${slug} » (morceau de segment, pas une requête) reste un segment dynamique.
    if (isLast && !lead.includes("\u0001") && seg.endsWith("\u0001") && !/[-_.:@~]$/.test(lead)) {
      // Suffixe dynamique collé au dernier segment (« /v1/x${qs(f)} ») : une requête, retirée.
      if (/[\s"'`<>{}\\]/.test(lead)) return null;
      segs.push(lead);
      flags.add("tail");
      continue;
    }
    segs.push(":*");
    flags.add("partial");
  }
  const last = segs[segs.length - 1];
  if (last && STATIC_ASSET.test(last)) return null;
  const path = `/${segs.join("/")}`;
  if (path.length > MAX_PATH_LENGTH) return null;
  return { path, flags: [...flags] };
}

/** Morceaux d'une expression qui écrit un chemin : chaîne, gabarit (étiqueté ou non), concaténation « + ». */
function pathParts(e: ts.Expression, depth = 0): (string | ts.Expression)[] | null {
  const u = unwrapExpr(e);
  if (ts.isStringLiteralLike(u)) return [u.text];
  if (ts.isTemplateExpression(u)) {
    const out: (string | ts.Expression)[] = [u.head.text];
    for (const sp of u.templateSpans) out.push(unwrapExpr(sp.expression), sp.literal.text);
    return out;
  }
  if (ts.isTaggedTemplateExpression(u)) return pathParts(u.template as ts.Expression, depth + 1);
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.PlusToken && depth < 8) {
    const left = pathParts(u.left, depth + 1) ?? [unwrapExpr(u.left)];
    const right = pathParts(u.right, depth + 1) ?? [unwrapExpr(u.right)];
    return [...left, ...right];
  }
  return null;
}

/** Expression rendue par une fonction fléchée ou anonyme : son corps-expression, ou un « return x » unique. */
function returnedExpression(f: ts.ArrowFunction | ts.FunctionExpression): ts.Expression | null {
  if (!ts.isBlock(f.body)) return f.body;
  const st = f.body.statements;
  return st.length === 1 && ts.isReturnStatement(st[0]) && st[0].expression ? st[0].expression : null;
}

const literalParts = (parts: (string | ts.Expression)[]) => parts.map((p) => (typeof p === "string" ? p : null));

export function pathOf(e: ts.Expression): { path: string; flags: string[] } | null {
  const parts = pathParts(e);
  return parts ? pathPattern(literalParts(parts)) : null;
}

/**
 * Chemins possibles d'une expression de lien : les deux branches d'une condition (« a ? '/x' : '/y' », « p ?? '/' »),
 * la valeur d'une constante locale (« const to = … ; <Link to={to}> »).
 */
function pathsOf(e: ts.Expression, ctx: UiContext, depth = 0): { path: string; flags: string[] }[] {
  const u = unwrapExpr(e);
  if (depth > 3) return [];
  if (ts.isConditionalExpression(u)) return [...pathsOf(u.whenTrue, ctx, depth + 1), ...pathsOf(u.whenFalse, ctx, depth + 1)];
  if (ts.isBinaryExpression(u) && (u.operatorToken.kind === ts.SyntaxKind.BarBarToken || u.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) return [...pathsOf(u.left, ctx, depth + 1), ...pathsOf(u.right, ctx, depth + 1)];
  if (ts.isIdentifier(u)) {
    const init = ctx.initOf(u.text);
    return init ? pathsOf(init, ctx, depth + 1) : [];
  }
  const p = pathOf(u);
  return p ? [p] : [];
}

/** Paramètre qui CONTINUE un chemin (« `${base}/api${path}` », « '/api' + path ») : préfixe, pas un chemin appelé. */
function continuedParam(parts: (string | ts.Expression)[], ctx: UiContext): ts.Identifier | null {
  const tail = parts[parts.length - 1];
  const beforeTail = parts.length >= 2 ? parts[parts.length - 2] : null;
  const lastIdent = tail === "" && beforeTail && typeof beforeTail !== "string" ? beforeTail : typeof tail !== "string" ? tail : null;
  if (!lastIdent || !ts.isIdentifier(lastIdent) || !ctx.isParam(lastIdent.text) || !PATH_PARAM.test(lastIdent.text)) return null;
  const before = parts[parts.lastIndexOf(lastIdent) - 1];
  // « /x/${id} » (segment), « /x?q=${q} » (requête), « /item-${id} » (morceau de segment) : un appel, pas un préfixe.
  if (typeof before !== "string" || before.endsWith("/") || /[?#=]/.test(before) || /[-_.]$/.test(before)) return null;
  return lastIdent;
}

/** Arbres de routes (« <Routes> », « <Switch> ») rendus DANS un élément de route : routes descendantes de celle-ci. */
function nestedTrees(n: ts.Node | undefined, out: ts.JsxElement[], depth = 0) {
  if (!n || depth > MAX_ELEMENT_DEPTH * 2 || out.length >= MAX_NESTED_TREES) return;
  if (ts.isJsxElement(n)) {
    const last = dottedName(n.openingElement.tagName)?.split(".").pop() ?? "";
    if (TREE_TAGS.has(last)) {
      out.push(n);
      return;
    }
  }
  // Une fonction (« render={() => …} » excepté, lu par l'appelant) n'est pas rendue ici.
  if (depth > 0 && ts.isFunctionLike(n)) return;
  ts.forEachChild(n, (c) => nestedTrees(c, out, depth + 1));
}

/** Clés d'un objet route (« { path, element } ») : son « path » est une déclaration, pas un lien. */
const ROUTE_OBJECT_KEYS = new Set(["element", "Component", "component", "children", "lazy", "index", "loader", "errorElement", "ErrorBoundary", "render", "redirectTo", "exact"]);

/** Méthode HTTP déclarée par les options d'un appel (« { method: 'POST' } »), ou par le nom appelé (« api.post »). */
function methodOf(call: ts.CallExpression, calleeLast: string | null): string | null {
  for (const a of call.arguments) {
    const u = unwrapExpr(a);
    if (!ts.isObjectLiteralExpression(u)) continue;
    for (const p of u.properties) {
      if (ts.isPropertyAssignment(p) && p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === "method") {
        const v = literalText(p.initializer);
        if (v && /^[A-Za-z]{3,7}$/.test(v)) return v.toUpperCase();
      }
    }
  }
  if (calleeLast) {
    const verb = HTTP_VERBS[calleeLast.toLowerCase()];
    if (verb) return verb;
    const m = /^(get|post|put|patch|delete|del)(?:Json|JSON|Request|Api|Data)?$/.exec(calleeLast);
    if (m) return HTTP_VERBS[m[1].toLowerCase()];
  }
  return null;
}

/** Chargement à la demande dans une expression : « import('x') », « import('x').then(m => m.X | ({ default: m.X })) ». */
function importIn(e: ts.Node | undefined, depth = 0, scanBlock = false): { spec: string; imported: string | null } | null {
  if (!e || depth > 4) return null;
  let u: ts.Node = e;
  if (ts.isExpression(u)) u = unwrapExpr(u);
  if (ts.isBlock(u)) {
    const ret = u.statements.find(ts.isReturnStatement);
    const r = ret?.expression ? importIn(ret.expression, depth + 1) : null;
    if (r || !scanBlock) return r;
    // « async lazy() { const { Component } = await import('./p'); return { Component } } » : premier import() du bloc
    // (route objet seulement : ailleurs, une fonction qui importe n'est pas un composant chargé à la demande).
    let found: { spec: string; imported: string | null } | null = null;
    const scan = (x: ts.Node, d: number) => {
      if (found || d > 8) return;
      if (ts.isCallExpression(x) && x.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const a = x.arguments[0];
        if (a && ts.isStringLiteralLike(a)) found = { spec: a.text, imported: null };
        return;
      }
      if (ts.isFunctionLike(x)) return;
      ts.forEachChild(x, (c) => scan(c, d + 1));
    };
    for (const st of u.statements.slice(0, 20)) scan(st, 0);
    return found;
  }
  if (ts.isAwaitExpression(u)) return importIn(u.expression, depth + 1);
  if (!ts.isCallExpression(u)) return null;
  if (u.expression.kind === ts.SyntaxKind.ImportKeyword) {
    const a = u.arguments[0];
    return a && ts.isStringLiteralLike(a) ? { spec: a.text, imported: null } : null;
  }
  // import('x').then(sélecteur)
  if (ts.isPropertyAccessExpression(u.expression) && u.expression.name.text === "then") {
    const base = importIn(u.expression.expression, depth + 1);
    if (!base) return null;
    const sel = u.arguments[0] ? unwrapExpr(u.arguments[0]) : null;
    const picked = sel ? selectorName(sel) : null;
    return { spec: base.spec, imported: picked ?? base.imported };
  }
  return null;
}

/** Nom exporté choisi par un sélecteur : « (m) => m.X », « (m) => ({ default: m.X }) », « ({ X }) => ({ default: X }) ». */
function selectorName(fn: ts.Expression): string | null {
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return null;
  const p = fn.parameters[0];
  if (!p) return null;
  let body: ts.Node | undefined = fn.body;
  if (body && ts.isBlock(body)) body = body.statements.find(ts.isReturnStatement)?.expression;
  if (!body || !ts.isExpression(body)) return null;
  let b = unwrapExpr(body);
  if (ts.isObjectLiteralExpression(b)) {
    const d = b.properties.find((x) => x.name && ts.isIdentifier(x.name) && x.name.text === "default");
    if (!d) return null;
    if (ts.isShorthandPropertyAssignment(d)) return null;
    if (!ts.isPropertyAssignment(d)) return null;
    b = unwrapExpr(d.initializer);
  }
  if (ts.isPropertyAccessExpression(b) && ts.isIdentifier(b.expression) && ts.isIdentifier(p.name) && b.expression.text === p.name.text) return b.name.text;
  if (ts.isIdentifier(b) && ts.isObjectBindingPattern(p.name)) {
    for (const el of p.name.elements) {
      if (ts.isIdentifier(el.name) && el.name.text === b.text) return el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
    }
  }
  return null;
}

/**
 * Composant chargé à la demande : « lazy(() => import('./p')) », « lazyPage(() => import('./p'), (m) => m.X) »,
 * « lazy(() => import('./p').then((m) => ({ default: m.X }))) », éventuellement dans une condition.
 */
export function lazyImportOf(init: ts.Expression | undefined, depth = 0): { spec: string; imported: string } | null {
  if (!init || depth > 3) return null;
  const e = unwrapExpr(init);
  if (ts.isConditionalExpression(e)) return lazyImportOf(e.whenTrue, depth + 1) ?? lazyImportOf(e.whenFalse, depth + 1);
  if (!ts.isCallExpression(e)) return null;
  let spec: string | null = null;
  let imported: string | null = null;
  for (const a of e.arguments) {
    const u = unwrapExpr(a);
    if (!ts.isArrowFunction(u) && !ts.isFunctionExpression(u)) continue;
    if (!spec) {
      const r = importIn(u.body);
      if (r) {
        spec = r.spec;
        imported = r.imported;
        continue;
      }
    } else if (!imported) {
      imported = selectorName(u);
    }
  }
  return spec ? { spec, imported: imported ?? "default" } : null;
}

export interface UiContext {
  /** Symbole courant (attribution). */
  sym: string;
  /** Initialisation d'une constante visible (portée lexicale), pour « element={home} ». */
  initOf: (name: string) => ts.Expression | undefined;
  /** Le nom désigne-t-il un paramètre de la fonction englobante (ou d'une fonction parente) ? */
  isParam: (name: string) => boolean;
  line: (n: ts.Node) => number;
}

interface ElementInfo {
  screen: string | null;
  wrappers: UiWrapper[];
  conditions: string[];
  alternatives: string[];
  redirect: string | null;
}

/** Collecte de l'interface d'un fichier (bornée). */
export class UiCollector {
  readonly trees: UiTree[] = [];
  readonly routes: UiRouteDecl[] = [];
  readonly calls: UiPathCall[] = [];
  readonly prefixers: UiPrefixer[] = [];
  readonly forwarders: UiForwarder[] = [];
  truncated = false;
  private readonly seenTrees = new WeakSet<ts.Node>();
  private readonly seenCalls = new Set<string>();

  result(): UiExtraction | undefined {
    if (!this.trees.length && !this.calls.length && !this.prefixers.length && !this.forwarders.length) return undefined;
    return { trees: this.trees, routes: this.routes, calls: this.calls, prefixers: this.prefixers, forwarders: this.forwarders, truncated: this.truncated };
  }

  // --- routes JSX -----------------------------------------------------------------------------------------

  /** « <Routes> » / « <Switch> » : un arbre de routes. */
  onJsxElement(node: ts.JsxElement, ctx: UiContext) {
    const tag = dottedName(node.openingElement.tagName);
    const last = tag?.split(".").pop();
    if (last !== "Routes" && last !== "Switch") return;
    if (this.seenTrees.has(node)) return;
    this.seenTrees.add(node);
    const tree = this.newTree(ctx, node, "jsx");
    this.jsxChildren(node.children, tree, null, ctx, 0);
  }

  /** « createRoutesFromElements(<Route …>) », fabriques de routeur (« createBrowserRouter([...]) », « useRoutes([...]) »). */
  onCall(call: ts.CallExpression, ctx: UiContext) {
    const name = dottedName(call.expression);
    const last = name?.split(".").pop() ?? null;
    if (last === "createRoutesFromElements" || last === "createRoutesFromChildren") {
      const arg = call.arguments[0] ? unwrapExpr(call.arguments[0]) : null;
      if (arg && !this.seenTrees.has(arg)) {
        this.seenTrees.add(arg);
        const tree = this.newTree(ctx, call, "jsx");
        if (ts.isJsxElement(arg) || ts.isJsxSelfClosingElement(arg)) this.jsxRoute(arg, tree, null, ctx, 0);
        else if (ts.isJsxFragment(arg)) this.jsxChildren(arg.children, tree, null, ctx, 0);
      }
    } else if (last && ROUTER_FACTORIES.has(last)) {
      const arr = this.routeArray(call.arguments[0], ctx, 0);
      if (arr && !this.seenTrees.has(arr)) {
        this.seenTrees.add(arr);
        const tree = this.newTree(ctx, call, "object");
        this.objectRoutes(arr, tree, null, ctx, 0);
      }
    }
    this.onPathCall(call, name, last, ctx);
  }

  /** Constante typée « RouteObject[] » (ou « satisfies RouteObject[] ») : un arbre de routes objet. */
  onRouteConstant(decl: ts.VariableDeclaration, ctx: UiContext) {
    const init = decl.initializer;
    // Arbre sans liens vers les parents (createSourceFile sans setParentNodes) : jamais getText(), on lit les nœuds.
    const mentions = (t: ts.Node | undefined, depth = 0): boolean => {
      if (!t || depth > 6) return false;
      if (ts.isIdentifier(t)) return t.text === "RouteObject";
      let found = false;
      ts.forEachChild(t, (c) => {
        if (!found && mentions(c, depth + 1)) found = true;
      });
      return found;
    };
    if (!mentions(decl.type) && !(init && ts.isSatisfiesExpression(init) && mentions(init.type))) return;
    const arr = init ? unwrapExpr(init) : null;
    if (!arr || !ts.isArrayLiteralExpression(arr) || this.seenTrees.has(arr)) return;
    this.seenTrees.add(arr);
    const tree = this.newTree(ctx, decl, "object");
    this.objectRoutes(arr, tree, null, ctx, 0);
  }

  private newTree(ctx: UiContext, node: ts.Node, kind: UiTree["kind"]): number {
    const id = this.trees.length;
    this.trees.push({ id, from: ctx.sym, line: ctx.line(node), kind });
    return id;
  }

  private jsxChildren(children: ts.NodeArray<ts.JsxChild>, tree: number, parent: number | null, ctx: UiContext, depth: number) {
    for (const ch of children) this.jsxChild(ch, tree, parent, ctx, depth);
  }

  private jsxChild(ch: ts.Node, tree: number, parent: number | null, ctx: UiContext, depth: number) {
    if (depth > MAX_ROUTE_DEPTH) return;
    if (ts.isJsxElement(ch) || ts.isJsxSelfClosingElement(ch)) {
      const op = openingOf(ch)!;
      if (this.isRouteTag(op)) this.jsxRoute(ch, tree, parent, ctx, depth);
      else if (ts.isJsxElement(ch)) this.jsxChildren(ch.children, tree, parent, ctx, depth + 1);
      return;
    }
    if (ts.isJsxFragment(ch)) {
      this.jsxChildren(ch.children, tree, parent, ctx, depth + 1);
      return;
    }
    if (ts.isJsxExpression(ch) && ch.expression) this.jsxExpression(ch.expression, tree, parent, ctx, depth + 1);
  }

  /** « {cond && <Route/>} », « {cond ? <Route/> : null} », « {list.map((x) => <Route …/>)} », « {[<Route/>]} ». */
  private jsxExpression(e: ts.Expression, tree: number, parent: number | null, ctx: UiContext, depth: number) {
    if (depth > MAX_ROUTE_DEPTH) return;
    const u = unwrapExpr(e);
    if (ts.isJsxElement(u) || ts.isJsxSelfClosingElement(u) || ts.isJsxFragment(u)) return this.jsxChild(u, tree, parent, ctx, depth);
    if (ts.isConditionalExpression(u)) {
      this.jsxExpression(u.whenTrue, tree, parent, ctx, depth + 1);
      this.jsxExpression(u.whenFalse, tree, parent, ctx, depth + 1);
      return;
    }
    if (ts.isBinaryExpression(u) && (u.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || u.operatorToken.kind === ts.SyntaxKind.BarBarToken || u.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
      this.jsxExpression(u.right, tree, parent, ctx, depth + 1);
      return;
    }
    if (ts.isArrayLiteralExpression(u)) {
      for (const el of u.elements) this.jsxExpression(el, tree, parent, ctx, depth + 1);
      return;
    }
    if (ts.isCallExpression(u) && ts.isPropertyAccessExpression(u.expression) && u.expression.name.text === "map") {
      const cb = u.arguments[0] ? unwrapExpr(u.arguments[0]) : null;
      if (cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) {
        const body = ts.isBlock(cb.body) ? cb.body.statements.find(ts.isReturnStatement)?.expression : cb.body;
        if (body) this.jsxExpression(body, tree, parent, ctx, depth + 1);
      }
    }
  }

  /** Balise de route : « Route », ou un composant « …Route » qui porte un chemin (« <PrivateRoute path=… /> »). */
  private isRouteTag(op: ts.JsxOpeningLikeElement): boolean {
    const name = dottedName(op.tagName);
    const last = name?.split(".").pop() ?? "";
    if (last === "Route") return true;
    return /Route$/.test(last) && /^[A-Z]/.test(last) && (attr(op, "path") !== null || attr(op, "index") !== null);
  }

  private jsxRoute(node: ts.JsxElement | ts.JsxSelfClosingElement, tree: number, parent: number | null, ctx: UiContext, depth: number) {
    if (this.routes.length >= MAX_UI_ROUTES) {
      this.truncated = true;
      return;
    }
    const op = openingOf(node)!;
    const tag = dottedName(op.tagName) ?? "Route";
    const pathV = attrValue(op, "path");
    const path = literalText(pathV);
    const pathDynamic = pathV !== null && pathV !== true && path === null;
    const idx = attrValue(op, "index");
    const index = idx === true || (!!idx && idx.kind === ts.SyntaxKind.TrueKeyword);
    let info: ElementInfo = { screen: null, wrappers: [], conditions: [], alternatives: [], redirect: null };
    const element = attrValue(op, "element");
    const comp = attrValue(op, "Component") ?? attrValue(op, "component");
    const render = attrValue(op, "render");
    let renderBody: ts.Node | undefined;
    if (element && element !== true) info = this.element(element, ctx, 0);
    else if (comp && comp !== true) info.screen = dottedName(comp);
    else if (render && render !== true && (ts.isArrowFunction(render) || ts.isFunctionExpression(render))) {
      renderBody = ts.isBlock(render.body) ? render.body.statements.find(ts.isReturnStatement)?.expression : render.body;
      if (renderBody) info = this.element(renderBody, ctx, 0);
    }
    // Composant « …Route » maison : enveloppe (garde éventuelle, « <PrivateRoute> »).
    if (tag.split(".").pop() !== "Route") info.wrappers.unshift({ name: tag, call: false, props: this.permissionProps(op) });
    const hasRouteChildren = ts.isJsxElement(node) && node.children.some((c) => this.containsRoute(c, 0));
    // Route v5 : « <Route path="/x"><Page/></Route> » (enfant composant, pas de route imbriquée).
    if (!info.screen && !element && !comp && ts.isJsxElement(node) && !hasRouteChildren) {
      const child = node.children.find((c) => (ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c)) && componentTag(openingOf(c)!) && !ROUTING_TAGS.has(dottedName(openingOf(c)!.tagName)?.split(".").pop() ?? ""));
      if (child) info = this.element(child as ts.Expression, ctx, 0);
    }
    // Arbres rendus dans l'élément (« element={<Layout><Routes>…</Routes></Layout>} », « <Route path><Switch>… » v5) :
    // leurs routes descendent de celle-ci.
    const nested: ts.JsxElement[] = [];
    if (element && element !== true) nestedTrees(element, nested);
    nestedTrees(renderBody, nested);
    if (ts.isJsxElement(node) && !hasRouteChildren) for (const c of node.children) nestedTrees(c, nested);
    const i = this.routes.length;
    this.routes.push({ tree, parent, path: path !== null ? path.slice(0, MAX_PATH_LENGTH) : null, pathDynamic, index, screen: info.screen, wrappers: info.wrappers.slice(0, MAX_WRAPPERS), conditions: info.conditions, alternatives: info.alternatives, redirect: info.redirect, line: ctx.line(op) });
    if (ts.isJsxElement(node) && hasRouteChildren) this.jsxChildren(node.children, tree, i, ctx, depth + 1);
    this.nestTrees(nested, tree, i, ctx, depth + 1);
  }

  /** Arbres imbriqués dans l'élément d'une route : déjà vus (jamais relus en arbre racine), enfants de la route. */
  private nestTrees(nested: ts.JsxElement[], tree: number, parent: number, ctx: UiContext, depth: number) {
    for (const t of nested) {
      if (this.seenTrees.has(t)) continue;
      this.seenTrees.add(t);
      this.jsxChildren(t.children, tree, parent, ctx, depth);
    }
  }

  private containsRoute(n: ts.Node, depth: number): boolean {
    if (depth > 6) return false;
    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) {
      if (this.isRouteTag(openingOf(n)!)) return true;
      return ts.isJsxElement(n) && !componentTag(n.openingElement) ? n.children.some((c) => this.containsRoute(c, depth + 1)) : false;
    }
    if (ts.isJsxFragment(n)) return n.children.some((c) => this.containsRoute(c, depth + 1));
    if (ts.isJsxExpression(n) && n.expression) {
      let found = false;
      const visit = (x: ts.Node, d: number) => {
        if (found || d > 6) return;
        if ((ts.isJsxElement(x) || ts.isJsxSelfClosingElement(x)) && this.isRouteTag(openingOf(x)!)) {
          found = true;
          return;
        }
        ts.forEachChild(x, (c) => visit(c, d + 1));
      };
      visit(n.expression, depth);
      return found;
    }
    return false;
  }

  /** Propriétés littérales de permission d'une balise (« permission="users.read" », « roles={['a', 'b']} »). */
  private permissionProps(op: ts.JsxOpeningLikeElement): Record<string, string[]> {
    const out: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
    let n = 0;
    for (const p of op.attributes.properties) {
      if (n >= MAX_VALUES || !ts.isJsxAttribute(p) || !ts.isIdentifier(p.name) || !PERMISSION_PROP.test(p.name.text)) continue;
      const values: string[] = [];
      if (p.initializer && ts.isStringLiteral(p.initializer)) {
        const v = cleanValue(p.initializer.text);
        if (v) values.push(v);
      } else if (p.initializer && ts.isJsxExpression(p.initializer) && p.initializer.expression) {
        const e = unwrapExpr(p.initializer.expression);
        if (ts.isStringLiteralLike(e) || ts.isArrayLiteralExpression(e)) literalsIn(e, values);
      }
      if (values.length) {
        out[p.name.text] = values;
        n += 1;
      }
    }
    return out;
  }

  /** Écran et enveloppes d'un élément de route. */
  private element(e: ts.Node, ctx: UiContext, depth: number): ElementInfo {
    const info: ElementInfo = { screen: null, wrappers: [], conditions: [], alternatives: [], redirect: null };
    this.walkElement(e, info, ctx, depth, 0);
    info.alternatives = info.alternatives.filter((a) => a !== info.screen).slice(0, MAX_VALUES);
    info.conditions = info.conditions.slice(0, MAX_VALUES);
    return info;
  }

  private walkElement(e0: ts.Node, info: ElementInfo, ctx: UiContext, depth: number, initDepth: number): void {
    if (depth > MAX_ELEMENT_DEPTH) return;
    const e = ts.isExpression(e0) ? unwrapExpr(e0) : e0;
    if (ts.isJsxFragment(e)) {
      const kids = e.children.filter((c) => ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c) || (ts.isJsxExpression(c) && c.expression));
      if (kids[0]) this.walkElement(kids[0], info, ctx, depth + 1, initDepth);
      for (const k of kids.slice(1)) this.noteAlternative(k, info);
      return;
    }
    if (ts.isJsxExpression(e)) {
      if (e.expression) this.walkElement(e.expression, info, ctx, depth + 1, initDepth);
      return;
    }
    const op = openingOf(e);
    if (op) {
      const tag = componentTag(op);
      if (!tag) {
        // Élément HTML (« <div> ») : l'écran est dans ses enfants.
        if (ts.isJsxElement(e)) {
          const kids = e.children.filter((c) => ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c) || (ts.isJsxExpression(c) && c.expression));
          if (kids[0]) this.walkElement(kids[0], info, ctx, depth + 1, initDepth);
        }
        return;
      }
      const last = tag.split(".").pop()!;
      if (REDIRECTS.has(last)) {
        const to = attrValue(op, "to");
        const p = to && to !== true ? pathOf(to) : null;
        info.redirect = p?.path ?? info.redirect;
        return;
      }
      // « <Outlet/> » ; « <Routes> » / « <Route> » imbriqués : routes descendantes (relevées par l'appelant), pas un écran.
      if (last === "Outlet" || ROUTING_TAGS.has(last)) return;
      const routing = (c: ts.Node) => ROUTING_TAGS.has(dottedName(openingOf(c)!.tagName)?.split(".").pop() ?? "");
      const kids = ts.isJsxElement(e) ? e.children.filter((c) => ((ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c)) && componentTag(openingOf(c)!) && !routing(c)) || (ts.isJsxExpression(c) && c.expression && this.yieldsComponent(c.expression, 0))) : [];
      if (!kids.length) {
        info.screen = tag;
        return;
      }
      if (info.wrappers.length < MAX_WRAPPERS) info.wrappers.push({ name: tag, call: false, props: this.permissionProps(op) });
      this.walkElement(kids[0], info, ctx, depth + 1, initDepth);
      for (const k of kids.slice(1)) this.noteAlternative(k, info);
      return;
    }
    if (ts.isCallExpression(e)) {
      const name = dottedName(e.expression);
      const last = name?.split(".").pop() ?? null;
      if (last === "createElement" && e.arguments[0]) {
        const c = dottedName(e.arguments[0]);
        if (c && /^[A-Z]/.test(c.split(".").pop() ?? "")) info.screen = c;
        return;
      }
      const args: string[] = [];
      const inner: ts.Expression[] = [];
      for (const a of e.arguments) {
        const u = unwrapExpr(a);
        if (ts.isStringLiteralLike(u)) {
          const v = cleanValue(u.text);
          if (v && args.length < MAX_VALUES) args.push(v);
        } else if (this.yieldsComponent(u, 0)) inner.push(u);
      }
      if (name && info.wrappers.length < MAX_WRAPPERS) info.wrappers.push({ name, call: true, props: args.length ? { args } : {} });
      if (inner[0]) this.walkElement(inner[0], info, ctx, depth + 1, initDepth);
      for (const k of inner.slice(1)) this.noteAlternative(k, info);
      return;
    }
    if (ts.isConditionalExpression(e)) {
      permissionLiterals(e.condition, info.conditions);
      const a: ElementInfo = { screen: null, wrappers: [], conditions: [], alternatives: [], redirect: null };
      const b: ElementInfo = { screen: null, wrappers: [], conditions: [], alternatives: [], redirect: null };
      this.walkElement(e.whenTrue, a, ctx, depth + 1, initDepth);
      this.walkElement(e.whenFalse, b, ctx, depth + 1, initDepth);
      // Branche principale : celle qui montre un écran (l'autre redirige ou ne montre rien).
      const [main, other] = a.screen || !b.screen ? [a, b] : [b, a];
      info.screen = main.screen;
      info.wrappers.push(...main.wrappers.slice(0, MAX_WRAPPERS - info.wrappers.length));
      info.conditions.push(...main.conditions);
      info.redirect = main.redirect ?? other.redirect;
      if (other.screen) info.alternatives.push(other.screen);
      info.alternatives.push(...main.alternatives, ...other.alternatives);
      return;
    }
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      permissionLiterals(e.left, info.conditions);
      this.walkElement(e.right, info, ctx, depth + 1, initDepth);
      return;
    }
    if (ts.isIdentifier(e) && initDepth < MAX_INIT_DEPTH) {
      // « element={home} » : constante du même composant (portée lexicale).
      const init = ctx.initOf(e.text);
      if (init) this.walkElement(init, info, ctx, depth + 1, initDepth + 1);
    }
  }

  private noteAlternative(k: ts.Node, info: ElementInfo) {
    const sub: ElementInfo = { screen: null, wrappers: [], conditions: [], alternatives: [], redirect: null };
    this.walkElement(k, sub, { sym: "", initOf: () => undefined, isParam: () => false, line: () => 0 }, MAX_ELEMENT_DEPTH - 2, MAX_INIT_DEPTH);
    if (sub.screen) info.alternatives.push(sub.screen);
  }

  /** L'expression peut-elle rendre un composant (JSX, appel qui en reçoit un, condition, constante) ? */
  private yieldsComponent(e: ts.Expression, depth: number): boolean {
    if (depth > 4) return false;
    const u = unwrapExpr(e);
    if (ts.isJsxElement(u) || ts.isJsxSelfClosingElement(u)) return !!componentTag(openingOf(u)!) || ts.isJsxElement(u);
    if (ts.isJsxFragment(u)) return true;
    if (ts.isCallExpression(u)) return u.arguments.some((a) => this.yieldsComponent(a, depth + 1)) || dottedName(u.expression)?.split(".").pop() === "createElement";
    if (ts.isConditionalExpression(u)) return this.yieldsComponent(u.whenTrue, depth + 1) || this.yieldsComponent(u.whenFalse, depth + 1);
    if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return this.yieldsComponent(u.right, depth + 1);
    return false;
  }

  // --- routes objet ---------------------------------------------------------------------------------------

  private routeArray(e: ts.Expression | undefined, ctx: UiContext, depth: number): ts.ArrayLiteralExpression | null {
    if (!e || depth > MAX_INIT_DEPTH) return null;
    const u = unwrapExpr(e);
    if (ts.isArrayLiteralExpression(u)) return u;
    if (ts.isIdentifier(u)) return this.routeArray(ctx.initOf(u.text), ctx, depth + 1);
    return null;
  }

  private objectRoutes(arr: ts.ArrayLiteralExpression, tree: number, parent: number | null, ctx: UiContext, depth: number) {
    if (depth > MAX_ROUTE_DEPTH) return;
    for (const el of arr.elements) {
      if (ts.isSpreadElement(el)) {
        const inner = this.routeArray(el.expression, ctx, 0);
        if (inner && !this.seenTrees.has(inner)) {
          this.seenTrees.add(inner);
          this.objectRoutes(inner, tree, parent, ctx, depth + 1);
        }
        continue;
      }
      const o = unwrapExpr(el);
      if (!ts.isObjectLiteralExpression(o)) continue;
      if (this.routes.length >= MAX_UI_ROUTES) {
        this.truncated = true;
        return;
      }
      const prop = (n: string) => {
        const p = o.properties.find((x) => x.name && (ts.isIdentifier(x.name) || ts.isStringLiteral(x.name)) && x.name.text === n);
        if (!p) return null;
        if (ts.isPropertyAssignment(p)) return unwrapExpr(p.initializer);
        if (ts.isShorthandPropertyAssignment(p)) return p.name;
        if (ts.isMethodDeclaration(p)) return p as unknown as ts.Expression;
        return null;
      };
      const pathE = prop("path");
      const path = pathE ? literalText(pathE) : null;
      const indexE = prop("index");
      const index = !!indexE && indexE.kind === ts.SyntaxKind.TrueKeyword;
      let info: ElementInfo = { screen: null, wrappers: [], conditions: [], alternatives: [], redirect: null };
      const element = prop("element");
      const comp = prop("Component") ?? prop("component");
      const lazy = prop("lazy");
      let lazySpec: string | undefined;
      if (element) info = this.element(element, ctx, 0);
      else if (comp) info.screen = dottedName(comp);
      if (lazy && (ts.isArrowFunction(lazy) || ts.isFunctionExpression(lazy) || ts.isMethodDeclaration(lazy))) {
        const r = lazy.body ? importIn(lazy.body, 0, true) : null;
        if (r) lazySpec = r.spec;
      }
      const i = this.routes.length;
      this.routes.push({ tree, parent, path: path !== null ? path.slice(0, MAX_PATH_LENGTH) : null, pathDynamic: !!pathE && path === null, index, screen: info.screen, ...(lazySpec ? { lazySpec } : {}), wrappers: info.wrappers.slice(0, MAX_WRAPPERS), conditions: info.conditions, alternatives: info.alternatives, redirect: info.redirect, line: ctx.line(o) });
      const children = prop("children");
      const kids = children ? this.routeArray(children, ctx, 0) : null;
      if (kids) this.objectRoutes(kids, tree, i, ctx, depth + 1);
      const nested: ts.JsxElement[] = [];
      if (element) nestedTrees(element, nested);
      this.nestTrees(nested, tree, i, ctx, depth + 1);
    }
  }

  // --- appels d'un chemin ---------------------------------------------------------------------------------

  private pushCall(c: UiPathCall) {
    const key = `${c.from}\u0000${c.callee}\u0000${c.method ?? ""}\u0000${c.path}\u0000${c.kind}`;
    if (this.seenCalls.has(key)) return;
    if (this.calls.length >= MAX_UI_CALLS) {
      this.truncated = true;
      return;
    }
    this.seenCalls.add(key);
    this.calls.push(c);
  }

  private onPathCall(call: ts.CallExpression, name: string | null, last: string | null, ctx: UiContext) {
    if (call.expression.kind === ts.SyntaxKind.ImportKeyword) return;
    if (last && STRING_METHODS.has(last)) {
      // « api.delete('/x') », « history.push('/x') » : verbe d'un client ou d'une navigation, pas d'une collection.
      const receiver = name?.split(".").slice(-2, -1)[0];
      if (!CLIENT_VERBS.has(last) || !receiver || !CLIENT_RECEIVER.test(receiver)) return;
    }
    for (const a of call.arguments.slice(0, 2)) {
      let u = unwrapExpr(a);
      // Paramètre transmis tel quel (« (path) => consoleRequest(path, s) »), ou fabrique de chemin reçue et appelée
      // (« (path) => consoleRequest(path(cursor), s) ») : la fonction hérite du préfixe de l'appelée.
      const forwarded = ts.isIdentifier(u) ? u : ts.isCallExpression(u) && ts.isIdentifier(u.expression) ? u.expression : null;
      if (forwarded && name && ctx.isParam(forwarded.text)) {
        if (this.forwarders.length < MAX_PREFIXERS && !this.forwarders.some((f) => f.from === ctx.sym && f.callee === name)) this.forwarders.push({ from: ctx.sym, callee: name.slice(0, 200), method: methodOf(call, last), line: ctx.line(call) });
        continue;
      }
      // Fabrique de chemin passée en argument (« usePaged(clé, (cursor) => '/x' + qs(…)) ») : son résultat est le
      // chemin appelé par la fonction qui la reçoit. Jamais pour une méthode de tableau (« items.map(x => '/a/' + x) »).
      if ((ts.isArrowFunction(u) || ts.isFunctionExpression(u)) && !(last && ARRAY_METHODS.has(last))) {
        const body = returnedExpression(u);
        if (!body) continue;
        u = body;
      }
      const callee = (name ?? "?").slice(0, 200);
      const parts = pathParts(u);
      if (!parts) {
        // « navigate(ok ? '/a' : '/b') », « fetch(url) » (constante locale) : chaque chemin possible.
        const alts = pathsOf(u, ctx);
        for (const p of alts) this.pushCall({ from: ctx.sym, callee, kind: "call", method: methodOf(call, last), path: p.path, flags: p.flags, line: ctx.line(call) });
        if (alts.length) return;
        continue;
      }
      // Préfixe posé devant un paramètre qui CONTINUE le chemin (« `${base}/console/v1${path}` », « '/api' + path ») :
      // une fonction qui préfixe, pas un appel. Un paramètre qui forme un segment (« `/v1/x/${id}` ») reste un appel.
      const lastIdent = continuedParam(parts, ctx);
      if (lastIdent) {
        const cut = parts.slice(0, parts.lastIndexOf(lastIdent));
        const prefix = pathPattern(literalParts(cut));
        if (prefix && !prefix.path.includes(":*") && prefix.path !== "/") {
          if (this.prefixers.length < MAX_PREFIXERS && !this.prefixers.some((x) => x.from === ctx.sym && x.prefix === prefix.path)) this.prefixers.push({ from: ctx.sym, prefix: prefix.path, callee, method: methodOf(call, last), line: ctx.line(call) });
          return;
        }
      }
      const p = pathPattern(literalParts(parts));
      if (!p) continue;
      this.pushCall({ from: ctx.sym, callee, kind: "call", method: methodOf(call, last), path: p.path, flags: p.flags, line: ctx.line(call) });
      return;
    }
  }

  /** « <Link to="/x"> », « <a href="/x"> », « <Navigate to={…}> », « to={{ pathname: '/x' }} », « to={cond ? a : b} ». */
  onJsxAttributes(op: ts.JsxOpeningLikeElement, ctx: UiContext) {
    const tag = dottedName(op.tagName) ?? "?";
    for (const name of ["to", "href"]) {
      const v = attrValue(op, name);
      if (!v || v === true) continue;
      let target: ts.Expression = v;
      if (ts.isObjectLiteralExpression(v)) {
        const p = v.properties.find((x) => ts.isPropertyAssignment(x) && x.name && ts.isIdentifier(x.name) && x.name.text === "pathname") as ts.PropertyAssignment | undefined;
        if (!p) continue;
        target = p.initializer;
      }
      for (const p of pathsOf(target, ctx)) this.pushCall({ from: ctx.sym, callee: tag.slice(0, 200), kind: "link", method: null, path: p.path, flags: p.flags, line: ctx.line(op) });
    }
  }

  /** Lien dans un objet (« { to: '/compte', label } » d'une liste de navigation). */
  onPropertyAssignment(p: ts.PropertyAssignment, ctx: UiContext) {
    if (!p.name || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) return;
    const key = p.name.text;
    if (key !== "to" && key !== "href" && key !== "pathname") return;
    for (const v of pathsOf(p.initializer, ctx)) this.pushCall({ from: ctx.sym, callee: key, kind: "link", method: null, path: v.path, flags: v.flags, line: ctx.line(p) });
  }

  /**
   * « { kind: 'open', path: `/x/${id}` } », « { method: 'POST', path: '/v1/x' } » : chemin porté par un objet, classé
   * ensuite (endpoint ou route). Jamais pour un objet route (« { path, element } » : une déclaration).
   */
  onObjectLiteral(o: ts.ObjectLiteralExpression, ctx: UiContext) {
    let pathInit: ts.Expression | null = null;
    let method: string | null = null;
    let line = 0;
    for (const x of o.properties) {
      const key = x.name && (ts.isIdentifier(x.name) || ts.isStringLiteral(x.name)) ? x.name.text : null;
      if (!key) continue;
      if (ROUTE_OBJECT_KEYS.has(key)) return;
      if (!ts.isPropertyAssignment(x)) continue;
      if (key === "path") {
        pathInit = x.initializer;
        line = ctx.line(x);
      } else if (key === "method") {
        const m = unwrapExpr(x.initializer);
        if (ts.isStringLiteralLike(m) && /^[a-z]{3,7}$/i.test(m.text)) method = m.text.toUpperCase();
      }
    }
    if (!pathInit) return;
    const parts = pathParts(pathInit);
    if (parts && continuedParam(parts, ctx)) return;
    for (const p of pathsOf(pathInit, ctx)) this.pushCall({ from: ctx.sym, callee: "path", kind: "call", method, path: p.path, flags: p.flags, line });
  }

  /** Chemin RENDU par une fonction (« return `/carnets/${id}` », « (id) => `/atelier/x/${id}` ») : classé ensuite. */
  onReturned(e: ts.Expression, ctx: UiContext) {
    const parts = pathParts(e);
    if (parts && continuedParam(parts, ctx)) return;
    const u = unwrapExpr(e);
    if (!parts && !ts.isConditionalExpression(u) && !ts.isBinaryExpression(u)) return;
    for (const p of pathsOf(e, ctx)) this.pushCall({ from: ctx.sym, callee: "return", kind: "call", method: null, path: p.path, flags: p.flags, line: ctx.line(e) });
  }
}
