// CC LOT 3 — extraction Python par AST (module standard `ast` : analyse syntaxique seule, aucun import ni exécution
// du code analysé).
//
// Garanties :
//   - l'interpréteur est lancé ISOLÉ : `-I` (ni variables PYTHON*, ni dossier courant ou du script dans sys.path, ni
//     site utilisateur), `-S` (aucun site-packages ni fichier .pth), `-B` (aucun .pyc écrit) ; dossier courant =
//     dossier temporaire du système ; environnement réduit au strict nécessaire ;
//   - il ne reçoit QUE le texte des fichiers, par son entrée standard, après passage par ProjectReader (exclusions
//     décidées avant toute ouverture) : il n'ouvre aucun fichier du projet et n'en reçoit aucun chemin absolu ;
//   - délai par lot, sortie plafonnée, STOP SOULBAH surveillé pendant le lot (le processus est tué) ; un lot qui
//     échoue est coupé en deux jusqu'à isoler le fichier fautif (marqué « failed ») ;
//   - Python absent : les fichiers Python sont marqués « failed » (python absent), l'indexation continue.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scrubRoutePath } from "../baseline.js";
import {
  cleanName,
  cleanDoc,
  cleanText,
  cleanTokens,
  MAX_DOCSTRING,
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
  type RefKind,
  type SymbolKind,
} from "./types.js";

/** Drapeaux d'isolement de l'interpréteur (vérifiés par la preuve sur la trace des lancements). */
export const PYTHON_ISOLATION_FLAGS = ["-I", "-S", "-B"] as const;

const BATCH_MAX_BYTES = 1024 * 1024;
const BATCH_MAX_FILES = 150;
/** Lots analysés en parallèle (deux interpréteurs au plus). */
const BATCH_CONCURRENCY = 2;
/** Délai d'un lot : 15 s + 30 ms par Ko, 90 s au plus (un fichier pathologique isolé par moitiés coûte ~2 min, pas 12). */
const BATCH_TIMEOUT_MS = 90_000;
export const batchTimeoutMs = (bytes: number) => Math.min(BATCH_TIMEOUT_MS, 15_000 + Math.ceil(bytes / 1024) * 30);
const MAX_STDOUT = 96 * 1024 * 1024;

// Script exécuté par l'interpréteur isolé. Entrée : JSON {files: [{path, text}]} ; sortie : JSON ASCII.
export const PY_SCRIPT = String.raw`
import ast, json, re, sys
BUILTINS = set("print len str int float bool list dict set tuple range enumerate zip map filter sorted reversed min max sum any all abs round isinstance issubclass hasattr getattr setattr delattr type super open repr format id hash iter next vars dir callable divmod pow chr ord hex oct bin bytes bytearray frozenset object property staticmethod classmethod Exception ValueError TypeError KeyError RuntimeError NotImplementedError AttributeError IndexError StopIteration input globals locals exec eval compile __import__ memoryview slice complex breakpoint help".split())
COMMON = set("append extend insert remove pop clear copy count index sort reverse get items keys values update setdefault popitem join split rsplit strip lstrip rstrip lower upper title capitalize startswith endswith replace format encode decode find rfind isdigit isalpha isalnum splitlines add discard union intersection difference read write close readline readlines seek flush info debug warning error exception critical log isoformat strftime strptime timestamp total_seconds group groups match search sub fullmatch findall finditer".split())
ROUTE_ATTRS = {"get": "GET", "post": "POST", "put": "PUT", "patch": "PATCH", "delete": "DELETE", "options": "OPTIONS", "head": "HEAD", "websocket": "WS", "api_route": "ANY", "route": "ANY"}
MAX_DEPTH = 400

def dotted(node):
    parts = []
    cur = node
    for _ in range(30):
        if isinstance(cur, ast.Attribute):
            parts.insert(0, cur.attr)
            cur = cur.value
        else:
            break
    if isinstance(cur, ast.Name):
        chain = [cur.id] + parts
        root = cur.id
    elif parts:
        chain = ["*", parts[-1]]
        root = None
    else:
        return None
    member = parts[-1] if parts else None
    if len(chain) > 4:
        chain = [chain[0], "\u2026"] + chain[-2:]
    return (".".join(chain)[:200], root, member, len(parts) + 1)

LITERAL = r"'[^'\n]{16,}?'|\"[^\"\n]{16,}?\""

def unparse(n):
    try:
        t = ast.unparse(n)
    except Exception:
        return "?"
    t = " ".join(t.split())
    # Chaînes longues masquées AVANT la coupe (une chaîne coupée perdrait sa quote fermante et passerait).
    t = re.sub(LITERAL, lambda m: m.group(0)[0] + "\u2026" + m.group(0)[0], t)
    return t if len(t) <= 80 else t[:79] + "\u2026"

def signature(node):
    a = node.args
    out = []
    pos = list(a.posonlyargs) + list(a.args)
    nd = len(a.defaults)
    for i, arg in enumerate(pos):
        s = arg.arg + (": " + unparse(arg.annotation) if arg.annotation is not None else "")
        if i >= len(pos) - nd:
            s += "=\u2026"
        out.append(s)
    if a.vararg is not None:
        out.append("*" + a.vararg.arg)
    elif a.kwonlyargs:
        out.append("*")
    for i, arg in enumerate(a.kwonlyargs):
        s = arg.arg + (": " + unparse(arg.annotation) if arg.annotation is not None else "")
        if a.kw_defaults[i] is not None:
            s += "=\u2026"
        out.append(s)
    if a.kwarg is not None:
        out.append("**" + a.kwarg.arg)
    pre = "async def " if isinstance(node, ast.AsyncFunctionDef) else "def "
    ret = " -> " + unparse(node.returns) if node.returns is not None else ""
    return pre + node.name + "(" + ", ".join(out) + ")" + ret

def first_doc(node):
    try:
        d = ast.get_docstring(node, clean=True)
    except Exception:
        return None
    if not d:
        return None
    return d.strip().split("\n")[0][:400]

def route_of(fn):
    for d in fn.decorator_list:
        if isinstance(d, ast.Call) and isinstance(d.func, ast.Attribute) and d.func.attr in ROUTE_ATTRS:
            p = None
            if d.args and isinstance(d.args[0], ast.Constant) and isinstance(d.args[0].value, str):
                p = d.args[0].value
            for k in d.keywords:
                if k.arg == "path" and isinstance(k.value, ast.Constant) and isinstance(k.value.value, str):
                    p = k.value.value
            if p is not None and p.startswith("/"):
                return {"method": ROUTE_ATTRS[d.func.attr], "path": p[:300]}
    return None

class Extractor:
    def __init__(self, path, text):
        self.path = path
        self.text = text
        self.symbols = []
        self.by_local = {}
        self.tokens = {}
        self.refs = {}
        self.imports = []
        self.module_bindings = set()
        self.all_names = None
        self.truncated = False

    def add_symbol(self, s):
        if len(self.symbols) >= 2000:
            self.truncated = True
            return None
        local = s["local"]
        if local in self.by_local:
            i = 2
            while local + " (" + str(i) + ")" in self.by_local:
                i += 1
            local = local + " (" + str(i) + ")"
            s["local"] = local
        self.symbols.append(s)
        self.by_local[local] = s
        return local

    def token(self, sym, t):
        st = self.tokens.setdefault(sym, {})
        if len(st) < 3000:
            st[t] = None

    def ref(self, frm, name, kind, line, sql=False):
        key = (frm, name, kind)
        prev = self.refs.get(key)
        if prev is not None:
            if line < prev["line"]:
                prev["line"] = line
            return
        if len(self.refs) >= 6000:
            self.truncated = True
            return
        r = {"from": frm, "toName": name, "kind": kind, "line": line}
        if sql:
            r["sql"] = True
        self.refs[key] = r

    def exported(self, name):
        if self.all_names is not None:
            return name in self.all_names
        return not name.startswith("_")

    def call_ref(self, sym, func, kind, line):
        d = dotted(func)
        if d is None:
            return
        text, root, member, nparts = d
        if member is None and root in BUILTINS and root not in self.module_bindings:
            return
        if member is not None and member in COMMON and not (root is not None and root in self.module_bindings) and not (root in ("self", "cls") and nparts == 2):
            return
        self.ref(sym, text, kind, line)

    def run(self, tree):
        lines = self.text.count("\n") + 1 if self.text else 0
        base = self.path.rsplit("/", 1)[-1]
        self.add_symbol({"local": "<module>", "name": base, "kind": "module", "lineStart": 1, "lineEnd": max(1, lines), "signature": None, "exported": False, "docstring": first_doc(tree), "parent": None})
        for st in tree.body:
            if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                self.module_bindings.add(st.name)
            elif isinstance(st, ast.Import):
                for a in st.names:
                    self.module_bindings.add(a.asname or a.name.split(".")[0])
            elif isinstance(st, ast.ImportFrom):
                for a in st.names:
                    if a.name != "*":
                        self.module_bindings.add(a.asname or a.name)
            elif isinstance(st, ast.Assign):
                for t in st.targets:
                    if isinstance(t, ast.Name) and t.id == "__all__" and isinstance(st.value, (ast.List, ast.Tuple)):
                        self.all_names = set(e.value for e in st.value.elts if isinstance(e, ast.Constant) and isinstance(e.value, str))
        for st in tree.body:
            self.visit(st, "<module>", None, False, 0, False)
        for s in self.symbols:
            s["tokens"] = list(self.tokens.get(s["local"], {}))[:3000]
        return {"lines": lines, "symbols": self.symbols, "refs": list(self.refs.values()), "imports": self.imports, "truncated": self.truncated}

    def visit_all(self, nodes, sym, cls, in_func, depth, callee=False):
        for n in nodes:
            if n is not None:
                self.visit(n, sym, cls, in_func, depth, callee)

    def visit(self, node, sym, cls, in_func, depth, callee):
        if depth > MAX_DEPTH:
            self.truncated = True
            return
        d1 = depth + 1
        t = type(node)
        if t in (ast.FunctionDef, ast.AsyncFunctionDef):
            if not in_func:
                local = (cls + "." + node.name) if cls else node.name
                route = None if cls else route_of(node)
                kind = "method" if cls else ("route_handler" if route else "function")
                s = {"local": local, "name": node.name, "kind": kind, "lineStart": node.lineno, "lineEnd": getattr(node, "end_lineno", None) or node.lineno, "signature": signature(node), "exported": self.exported(cls.split(".")[0] if cls else node.name) and not node.name.startswith("__") or node.name == "__init__", "docstring": first_doc(node), "parent": cls}
                if route:
                    s["meta"] = {"route": route}
                got = self.add_symbol(s) or sym
                for dec in node.decorator_list:
                    self.call_ref(got, dec.func if isinstance(dec, ast.Call) else dec, "decorate", dec.lineno)
                    self.visit(dec, got, cls, False, d1, False)
                self.args_tokens(node.args, got, cls, d1)
                if node.returns is not None:
                    self.visit(node.returns, got, cls, True, d1, False)
                self.visit_all(node.body, got, cls, True, d1)
                return
            self.token(sym, node.name)
            self.visit_all(node.decorator_list, sym, cls, True, d1)
            self.args_tokens(node.args, sym, cls, d1)
            self.visit_all(node.body, sym, cls, True, d1)
            return
        if t is ast.ClassDef:
            if not in_func:
                local = (cls + "." + node.name) if cls else node.name
                bases = ", ".join(unparse(b) for b in node.bases)
                s = {"local": local, "name": node.name, "kind": "class", "lineStart": node.lineno, "lineEnd": getattr(node, "end_lineno", None) or node.lineno, "signature": "class " + node.name + ("(" + bases + ")" if bases else ""), "exported": self.exported(local.split(".")[0]), "docstring": first_doc(node), "parent": cls}
                got = self.add_symbol(s) or sym
                for b in node.bases:
                    self.call_ref(got, b, "extend", b.lineno)
                    self.visit(b, got, local, False, d1, True)
                for dec in node.decorator_list:
                    self.call_ref(got, dec.func if isinstance(dec, ast.Call) else dec, "decorate", dec.lineno)
                    self.visit(dec, got, local, False, d1, False)
                self.visit_all(node.body, got, local, False, d1)
                return
            self.token(sym, node.name)
            for ch in ast.iter_child_nodes(node):
                self.visit(ch, sym, cls, True, d1, False)
            return
        if t is ast.Call:
            if isinstance(node.func, ast.Attribute) and node.func.attr == "rpc" and node.args and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str):
                v = node.args[0].value
                if 0 < len(v) <= 63 and (v[0].isalpha() or v[0] == "_") and all(c.isalnum() or c == "_" for c in v):
                    self.ref(sym, v, "call", node.args[0].lineno, True)
            # Ligne de l'appel : celle du nom appelé (attribut d'une chaîne écrite sur plusieurs lignes).
            self.call_ref(sym, node.func, "call", (getattr(node.func, "end_lineno", None) or node.lineno) if isinstance(node.func, ast.Attribute) else node.lineno)
            self.visit(node.func, sym, cls, in_func, d1, True)
            self.visit_all(node.args, sym, cls, in_func, d1)
            for k in node.keywords:
                if k.arg:
                    self.token(sym, k.arg)
                self.visit(k.value, sym, cls, in_func, d1, False)
            return
        if t is ast.Name:
            self.token(sym, node.id)
            if not callee and isinstance(node.ctx, ast.Load) and node.id in self.module_bindings and node.id != sym:
                self.ref(sym, node.id, "reference", node.lineno)
            return
        if t is ast.Attribute:
            self.token(sym, node.attr)
            self.visit(node.value, sym, cls, in_func, d1, callee)
            return
        if t is ast.Import:
            for a in node.names:
                self.token(sym, a.asname or a.name.split(".")[0])
                self.imports.append({"specifier": a.name, "kind": "import", "line": node.lineno, "bindings": [{"local": a.asname or a.name, "imported": "*"}], "level": 0})
            return
        if t is ast.ImportFrom:
            spec = "." * (node.level or 0) + (node.module or "")
            binds = []
            for a in node.names:
                binds.append({"local": a.asname or a.name, "imported": a.name})
                self.token(sym, a.asname or a.name)
            self.imports.append({"specifier": spec, "kind": "import", "line": node.lineno, "bindings": binds, "level": node.level or 0})
            return
        if t in (ast.Assign, ast.AnnAssign) and sym == "<module>" and not in_func and cls is None:
            targets = node.targets if t is ast.Assign else [node.target]
            names = [x.id for x in targets if isinstance(x, ast.Name)]
            if len(names) == 1 and names[0] != "__all__" and not (names[0].startswith("__") and names[0].endswith("__")):
                n = names[0]
                sig = ("const " if n.isupper() else "") + n + (": " + unparse(node.annotation) if t is ast.AnnAssign else "")
                s = {"local": n, "name": n, "kind": "constant" if n.isupper() else "variable", "lineStart": node.lineno, "lineEnd": getattr(node, "end_lineno", None) or node.lineno, "signature": sig, "exported": self.exported(n), "docstring": None, "parent": None}
                got = self.add_symbol(s) or sym
                if node.value is not None:
                    self.visit(node.value, got, cls, False, d1, False)
                return
        for ch in ast.iter_child_nodes(node):
            self.visit(ch, sym, cls, in_func, d1, False)

    def args_tokens(self, a, sym, cls, depth):
        for arg in list(a.posonlyargs) + list(a.args) + list(a.kwonlyargs) + [a.vararg, a.kwarg]:
            if arg is None:
                continue
            self.token(sym, arg.arg)
            if arg.annotation is not None:
                self.visit(arg.annotation, sym, cls, True, depth, False)
        self.visit_all(a.defaults, sym, cls, True, depth)
        self.visit_all([x for x in a.kw_defaults if x is not None], sym, cls, True, depth)

def main():
    data = json.loads(sys.stdin.buffer.read().decode("utf-8", "replace"))
    out = []
    for f in data.get("files", []):
        path = f.get("path", "")
        text = f.get("text", "")
        if text.startswith("\ufeff"):
            text = text[1:]
        try:
            tree = ast.parse(text, filename="<projet>")
            r = Extractor(path, text).run(tree)
            r["path"] = path
            out.append(r)
        except SyntaxError:
            out.append({"path": path, "error": "erreur de syntaxe"})
        except (RecursionError, MemoryError):
            out.append({"path": path, "error": "imbrication excessive"})
        except Exception:
            out.append({"path": path, "error": "analyse impossible"})
    sys.stdout.buffer.write(json.dumps(out, ensure_ascii=True).encode("ascii"))

main()
`;

// --- interpréteur ---------------------------------------------------------------------------------------

let resolvedPython: string | null | undefined;
let probing: Promise<string | null> | null = null;
let absentSince = 0;
/** « Python absent » est revérifié après ce délai (installation sans redémarrer le serveur). */
const ABSENT_RECHECK_MS = 60_000;

let workDir: string | null = null;
/**
 * Dossier de travail de l'interpréteur : privé (créé par mkdtemp, droits 0700) et vide, jamais le dossier
 * temporaire partagé (un « python.exe » ou un module déposé là ne peut pas être pris).
 */
function pythonCwd(): string {
  if (workDir && fs.existsSync(workDir)) return workDir;
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "soulbah-py-"));
  return workDir;
}

/** Environnement minimal de l'interpréteur (Windows a besoin de SYSTEMROOT ; -I ignore déjà les PYTHON*). */
function pythonEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ["SYSTEMROOT", "SystemRoot", "WINDIR", "PATH", "Path", "TEMP", "TMP", "TMPDIR"]) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}

/** Version (majeure × 100 + mineure) d'un interpréteur candidat, sans bloquer la boucle d'événements. */
function probeVersion(candidate: string): Promise<number> {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const end = (v: number) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(candidate, [...PYTHON_ISOLATION_FLAGS, "-c", "import sys; print(sys.version_info[0] * 100 + sys.version_info[1])"], { cwd: pythonCwd(), env: pythonEnv(), windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return resolve(0);
    }
    const timer = setTimeout(() => {
      child.kill();
      end(0);
    }, 15_000);
    child.stdout?.on("data", (b: Buffer) => {
      if (out.length < 64) out += b.toString("ascii");
    });
    child.on("error", () => end(0));
    child.on("close", (code) => end(code === 0 ? Number(out.trim()) || 0 : 0));
  });
}

/**
 * Interpréteur Python 3.9 ou plus (« ast.unparse ») : SOULBAH_PYTHON, sinon python, sinon python3 ; null sinon.
 * Recherche asynchrone (jamais de blocage du serveur), mise en cache ; l'absence est revérifiée après une minute.
 */
export async function findPython(): Promise<string | null> {
  if (resolvedPython !== undefined && (resolvedPython !== null || Date.now() - absentSince < ABSENT_RECHECK_MS)) return resolvedPython;
  probing ??= (async () => {
    const candidates = [process.env.SOULBAH_PYTHON, "python", "python3"].filter((c): c is string => !!c);
    for (const c of candidates) {
      if ((await probeVersion(c)) >= 309) return c;
    }
    return null;
  })().then((found) => {
    resolvedPython = found;
    if (!found) absentSince = Date.now();
    probing = null;
    return found;
  });
  return probing;
}

/** Interpréteur déjà trouvé (sans recherche) : pour un rapport après une analyse. */
export function knownPython(): string | null {
  return resolvedPython ?? null;
}

/** Pour les tests : oublie l'interpréteur retenu. */
export function resetPythonCache() {
  resolvedPython = undefined;
  probing = null;
}

interface RawPy {
  path: string;
  error?: string;
  lines?: number;
  truncated?: boolean;
  symbols?: Record<string, unknown>[];
  refs?: Record<string, unknown>[];
  imports?: Record<string, unknown>[];
}

const SYMBOL_KINDS = new Set<SymbolKind>(["module", "class", "function", "method", "constant", "variable", "route_handler"]);
const REF_KINDS = new Set<RefKind>(["call", "reference", "extend", "decorate"]);
const str = (v: unknown, max = 600) => (typeof v === "string" ? v.slice(0, max) : "");
const int = (v: unknown, dflt = 1) => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : dflt);

/** Conversion défensive de la sortie de l'interpréteur (bornes et masquage appliqués ici, côté node). */
export function fromPython(raw: RawPy): FileExtraction {
  if (raw.error) return { language: "python", lineCount: int(raw.lines, 0), symbols: [], refs: [], imports: [], error: str(raw.error, 100) || "analyse impossible" };
  const symbols: ExtractedSymbol[] = [];
  for (const s of (raw.symbols ?? []).slice(0, MAX_SYMBOLS_PER_FILE)) {
    const kind = str(s.kind) as SymbolKind;
    const local = cleanName(str(s.local));
    if (!SYMBOL_KINDS.has(kind) || !local) continue;
    const lineStart = int(s.lineStart);
    const route = s.meta && typeof s.meta === "object" ? (s.meta as { route?: { method?: unknown; path?: unknown } }).route : undefined;
    symbols.push({
      local,
      name: cleanName(str(s.name)) || local,
      kind,
      lineStart,
      lineEnd: Math.max(lineStart, int(s.lineEnd, lineStart)),
      signature: cleanText(str(s.signature, 2_000), MAX_SIGNATURE),
      exported: s.exported === true,
      docstring: cleanDoc(str(s.docstring, 2_000), MAX_DOCSTRING),
      parent: typeof s.parent === "string" ? cleanName(s.parent) : null,
      tokens: cleanTokens(Array.isArray(s.tokens) ? (s.tokens as unknown[]).filter((t): t is string => typeof t === "string") : [], local === MODULE_LOCAL ? MAX_TOKENS_PER_MODULE : MAX_TOKENS_PER_SYMBOL),
      ...(route ? { meta: { route: { method: str(route.method, 10), path: scrubRoutePath(str(route.path, 2_000)) } } } : {}),
    });
  }
  const refs: ExtractedRef[] = [];
  for (const r of (raw.refs ?? []).slice(0, MAX_REFS_PER_FILE)) {
    const kind = str(r.kind) as RefKind;
    const toName = str(r.toName, 200);
    if (!REF_KINDS.has(kind) || !toName) continue;
    refs.push({ from: cleanName(str(r.from)) || MODULE_LOCAL, toName, kind, line: int(r.line), ...(r.sql === true ? { sql: true } : {}) });
  }
  const imports: ExtractedImport[] = [];
  for (const i of (raw.imports ?? []).slice(0, 2_000)) {
    const bindings = Array.isArray(i.bindings)
      ? (i.bindings as Record<string, unknown>[]).slice(0, 200).map((b) => ({ local: str(b.local, 200), imported: str(b.imported, 200) })).filter((b) => b.local && b.imported)
      : [];
    const spec = str(i.specifier, 300);
    if (!spec) continue;
    imports.push({ specifier: spec, kind: "import", line: int(i.line), bindings, level: typeof i.level === "number" ? i.level : 0 });
  }
  const lineCount = int(raw.lines, 0);
  const module = symbols.find((s) => s.local === MODULE_LOCAL);
  if (module && raw.truncated) module.meta = { truncated: true };
  return { language: "python", lineCount, symbols, refs, imports };
}

/** Exécute un lot ; rend la sortie brute ou lève (échec, délai, STOP). */
function runBatch(python: string, files: { path: string; text: string }[], checkpoint?: () => Promise<void>, signal?: AbortSignal): Promise<RawPy[]> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new PythonAborted());
    const child = spawn(python, [...PYTHON_ISOLATION_FLAGS, "-c", PY_SCRIPT], { cwd: pythonCwd(), env: pythonEnv(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (err: Error | null, value?: RawPy[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(watch);
      signal?.removeEventListener("abort", onAbort);
      if (child.exitCode === null) child.kill();
      if (err) reject(err);
      else resolve(value!);
    };
    const onAbort = () => finish(new PythonAborted());
    signal?.addEventListener("abort", onAbort);
    const timer = setTimeout(() => finish(new Error("délai dépassé")), batchTimeoutMs(files.reduce((n, f) => n + f.text.length, 0)));
    const watch = setInterval(() => {
      if (!checkpoint) return;
      checkpoint().catch((e: unknown) => finish(e instanceof Error ? e : new Error(String(e))));
    }, 500);
    child.stdout.on("data", (b: Buffer) => {
      size += b.length;
      if (size > MAX_STDOUT) return finish(new Error("sortie trop volumineuse"));
      chunks.push(b);
    });
    child.stderr.on("data", () => {
      // ignoré (jamais journalisé : pourrait citer du code)
    });
    child.on("error", (e) => finish(e));
    child.on("close", (code) => {
      if (code !== 0) return finish(new Error(`interpréteur terminé (${code})`));
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("ascii")) as unknown;
        if (!Array.isArray(parsed)) return finish(new Error("sortie inattendue"));
        finish(null, parsed as RawPy[]);
      } catch {
        finish(new Error("sortie illisible"));
      }
    });
    child.stdin.on("error", () => {
      // processus déjà terminé : géré par « close »
    });
    child.stdin.end(Buffer.from(JSON.stringify({ files }), "utf8"));
  });
}

/** Analyse abandonnée par l'appelant (échec ou STOP ailleurs) : l'interpréteur a été arrêté. */
export class PythonAborted extends Error {
  constructor() {
    super("analyse Python abandonnée");
  }
}

/**
 * Extrait un ensemble de fichiers Python (texte déjà lu par ProjectReader). Les erreurs du STOP (levées par
 * `checkpoint`) sont propagées ; toute autre défaillance d'un lot isole le fichier fautif.
 */
export async function extractPython(files: { path: string; text: string }[], opts: { checkpoint?: () => Promise<void>; signal?: AbortSignal } = {}): Promise<Map<string, FileExtraction>> {
  const out = new Map<string, FileExtraction>();
  if (!files.length) return out;
  const python = await findPython();
  if (!python) {
    for (const f of files) out.set(f.path, { language: "python", lineCount: f.text.split("\n").length, symbols: [], refs: [], imports: [], error: "python absent" });
    return out;
  }
  const batches: { path: string; text: string }[][] = [];
  let cur: { path: string; text: string }[] = [];
  let bytes = 0;
  for (const f of files) {
    if (cur.length && (bytes + f.text.length > BATCH_MAX_BYTES || cur.length >= BATCH_MAX_FILES)) {
      batches.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(f);
    bytes += f.text.length;
  }
  if (cur.length) batches.push(cur);

  // Abandon commun : celui de l'appelant, ou la première erreur propagée d'un lot (les autres interpréteurs
  // sont alors arrêtés aussitôt).
  const inner = new AbortController();
  const relay = () => inner.abort();
  if (opts.signal?.aborted) inner.abort();
  opts.signal?.addEventListener("abort", relay);
  const runIsolating = async (batch: { path: string; text: string }[]): Promise<void> => {
    if (opts.checkpoint) await opts.checkpoint();
    let raw: RawPy[];
    try {
      raw = await runBatch(python, batch, opts.checkpoint, inner.signal);
    } catch (e) {
      if (e instanceof PythonAborted) throw e;
      if (opts.checkpoint) await opts.checkpoint(); // un STOP pendant le lot se propage ici
      if (e && typeof e === "object" && "status" in e) throw e;
      if (batch.length === 1) {
        out.set(batch[0].path, { language: "python", lineCount: batch[0].text.split("\n").length, symbols: [], refs: [], imports: [], error: e instanceof Error && e.message === "délai dépassé" ? "délai dépassé" : "analyse impossible" });
        return;
      }
      const mid = Math.ceil(batch.length / 2);
      await runIsolating(batch.slice(0, mid));
      await runIsolating(batch.slice(mid));
      return;
    }
    const byPath = new Map(raw.map((r) => [typeof r?.path === "string" ? r.path : "", r]));
    for (const f of batch) {
      const r = byPath.get(f.path);
      out.set(f.path, r ? fromPython(r) : { language: "python", lineCount: f.text.split("\n").length, symbols: [], refs: [], imports: [], error: "analyse impossible" });
    }
  };
  // Deux interpréteurs au plus ; la première erreur propagée (STOP, abandon) arrête les autres lots.
  let next = 0;
  let failed: unknown = null;
  const worker = async () => {
    while (next < batches.length && failed === null) {
      const b = batches[next++];
      try {
        await runIsolating(b);
      } catch (e) {
        failed ??= e;
        inner.abort();
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(BATCH_CONCURRENCY, batches.length) }, worker));
  } finally {
    opts.signal?.removeEventListener("abort", relay);
  }
  if (failed !== null) throw failed;
  return out;
}
