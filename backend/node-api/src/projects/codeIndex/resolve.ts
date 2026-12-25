// CC LOT 3 — résolution, dans UN dépôt : modules importés → fichiers du dépôt, puis appels → symbole appelé.
//
// Modules : chemins relatifs (avec la correspondance « ./x.js » → x.ts des projets ESM), fichiers index, alias
// des tsconfig (« @/… », baseUrl), paquets du dépôt (package.json « name »), modules Python relatifs et absolus.
// Appels : nom défini dans le fichier, liaison importée (nommée, par défaut, espace de noms), ré-exports suivis
// (4 niveaux), « this.m() » / « self.m() » dans une classe, méthodes d'objets de service, fonctions SQL par nom.
// Ce qui ne se résout pas reste une référence PAR NOM (to_name), signalée comme telle dans les réponses.
import path from "node:path";
import ts from "typescript";
import { MODULE_LOCAL, type ExtractedImport, type ExtractedRef, type ExtractedSymbol, type FileExtraction } from "./types.js";

export interface IndexedFile {
  id: string;
  repositoryId: string;
  repositoryName: string;
  path: string;
  language: FileExtraction["language"] | null;
  size: number | null;
  sha256: string | null;
  lineCount: number | null;
  state: "indexed" | "failed" | "excluded";
  reason: string | null;
  extraction: FileExtraction | null;
  /** Nom local du symbole → identifiant (attribué avant l'écriture). */
  symbolIds: Map<string, string>;
}

interface TsPaths {
  dir: string;
  base: string;
  paths: [string, string[]][];
}

export interface RepoContext {
  files: Map<string, IndexedFile>;
  tsPaths: TsPaths[];
  packages: Map<string, { dir: string; entries: string[] }>;
  pySuffix: Map<string, string[]>;
}

const TS_TRY = [".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
const posix = path.posix;

/** Contexte de résolution d'un dépôt (fichiers de code, tsconfig, package.json : textes déjà lus par le lecteur). */
export function buildRepoContext(files: IndexedFile[], configs: { path: string; text: string }[]): RepoContext {
  const ctx: RepoContext = { files: new Map(files.map((f) => [f.path, f])), tsPaths: [], packages: new Map(), pySuffix: new Map() };
  for (const c of configs) {
    const dir = posix.dirname(c.path) === "." ? "" : posix.dirname(c.path);
    const base = posix.basename(c.path).toLowerCase();
    if (base.startsWith("tsconfig") && base.endsWith(".json")) {
      const parsed = ts.parseConfigFileTextToJson(c.path, c.text);
      const opts = (parsed.config as { compilerOptions?: { baseUrl?: unknown; paths?: unknown } } | undefined)?.compilerOptions;
      const paths = opts?.paths && typeof opts.paths === "object" ? Object.entries(opts.paths as Record<string, unknown>).filter((e): e is [string, string[]] => Array.isArray(e[1])).map(([k, v]) => [k, v.filter((x) => typeof x === "string")] as [string, string[]]) : [];
      const baseUrl = typeof opts?.baseUrl === "string" ? posix.normalize(posix.join(dir, opts.baseUrl)) : dir;
      if (paths.length || typeof opts?.baseUrl === "string") ctx.tsPaths.push({ dir, base: baseUrl === "." ? "" : baseUrl, paths });
    } else if (base === "package.json") {
      try {
        const pkg = JSON.parse(c.text) as { name?: unknown; main?: unknown; module?: unknown; types?: unknown };
        if (typeof pkg.name === "string" && pkg.name.length <= 214) {
          const entries = [pkg.types, pkg.module, pkg.main].filter((x): x is string => typeof x === "string").map((e) => posix.normalize(posix.join(dir, e)));
          ctx.packages.set(pkg.name, { dir, entries: [...entries, posix.join(dir, "src/index"), posix.join(dir, "index")] });
        }
      } catch {
        // package.json illisible : ignoré
      }
    }
  }
  ctx.tsPaths.sort((a, b) => b.dir.length - a.dir.length);
  for (const f of files) {
    if (f.language !== "python" && !f.path.endsWith(".py")) continue;
    const parts = f.path.split("/");
    for (let i = 0; i < parts.length; i++) {
      const suffix = parts.slice(i).join("/");
      const list = ctx.pySuffix.get(suffix) ?? [];
      list.push(f.path);
      ctx.pySuffix.set(suffix, list);
    }
  }
  return ctx;
}

function tryTsFile(ctx: RepoContext, raw: string): IndexedFile | null {
  const base = posix.normalize(raw).replace(/^\.\//, "");
  if (!base || base.startsWith("..") || base.startsWith("/")) return null;
  const direct = ctx.files.get(base);
  if (direct && direct.language !== "python" && direct.language !== "sql") return direct;
  const js = /^(.*)\.(m|c)?jsx?$/.exec(base);
  if (js) {
    for (const ext of [".ts", ".tsx", ".mts", ".cts", ".d.ts"]) {
      const f = ctx.files.get(js[1] + ext);
      if (f) return f;
    }
  }
  for (const ext of TS_TRY) {
    const f = ctx.files.get(base + ext);
    if (f) return f;
  }
  for (const ext of TS_TRY) {
    const f = ctx.files.get(`${base}/index${ext}`);
    if (f) return f;
  }
  return null;
}

/** Module importé par un fichier TypeScript/JavaScript → fichier du dépôt, ou null (module externe). */
export function resolveTsModule(ctx: RepoContext, fromPath: string, spec: string): IndexedFile | null {
  if (spec.startsWith(".")) return tryTsFile(ctx, posix.join(posix.dirname(fromPath), spec));
  for (const t of ctx.tsPaths) {
    if (t.dir && !fromPath.startsWith(`${t.dir}/`)) continue;
    for (const [pattern, targets] of t.paths) {
      const star = pattern.indexOf("*");
      let rest: string | null = null;
      if (star < 0) rest = pattern === spec ? "" : null;
      else if (spec.startsWith(pattern.slice(0, star)) && spec.endsWith(pattern.slice(star + 1)) && spec.length >= pattern.length - 1) rest = spec.slice(star, spec.length - (pattern.length - star - 1));
      if (rest === null) continue;
      for (const target of targets) {
        const f = tryTsFile(ctx, posix.join(t.base, target.replace("*", rest)));
        if (f) return f;
      }
    }
    if (!t.paths.length || t.base) {
      const f = t.base ? tryTsFile(ctx, posix.join(t.base, spec)) : null;
      if (f) return f;
    }
  }
  for (const [name, pkg] of ctx.packages) {
    if (spec !== name && !spec.startsWith(`${name}/`)) continue;
    const sub = spec.slice(name.length).replace(/^\//, "");
    if (sub) return tryTsFile(ctx, posix.join(pkg.dir, sub)) ?? tryTsFile(ctx, posix.join(pkg.dir, "src", sub));
    for (const e of pkg.entries) {
      const f = tryTsFile(ctx, e);
      if (f) return f;
    }
  }
  return null;
}

/** Modules de premier niveau de la bibliothèque standard Python : jamais résolus vers un fichier du dépôt. */
const PY_STDLIB = new Set(
  "__future__ _thread abc aifc argparse array ast asynchat asyncio asyncore atexit audioop base64 bdb binascii bisect builtins bz2 cProfile calendar cgi cgitb chunk cmath cmd code codecs codeop collections colorsys compileall concurrent configparser contextlib contextvars copy copyreg crypt csv ctypes curses dataclasses datetime dbm decimal difflib dis distutils doctest email encodings ensurepip enum errno faulthandler fcntl filecmp fileinput fnmatch fractions ftplib functools gc getopt getpass gettext glob graphlib grp gzip hashlib heapq hmac html http idlelib imaplib imghdr imp importlib inspect io ipaddress itertools json keyword lib2to3 linecache locale logging lzma mailbox mailcap marshal math mimetypes mmap modulefinder msilib msvcrt multiprocessing netrc nis nntplib ntpath numbers operator optparse os ossaudiodev pathlib pdb pickle pickletools pipes pkgutil platform plistlib poplib posix posixpath pprint profile pstats pty pwd py_compile pyclbr pydoc queue quopri random re readline reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex shutil signal site smtpd smtplib sndhdr socket socketserver spwd sqlite3 sre_compile sre_constants sre_parse ssl stat statistics string stringprep struct subprocess sunau symtable sys sysconfig syslog tabnanny tarfile telnetlib tempfile termios textwrap threading time timeit tkinter token tokenize tomllib trace traceback tracemalloc tty turtle turtledemo types typing unicodedata unittest urllib uu uuid venv warnings wave weakref webbrowser winreg winsound wsgiref xdrlib xml xmlrpc zipapp zipfile zipimport zlib zoneinfo".split(" "),
);

/**
 * Ordre des définitions SQL (fonctions, tables) : chemin, puis dépôt, puis ligne. La DERNIÈRE dans cet ordre
 * (migrations rejouées dans l'ordre des fichiers) est celle que visent les appels ; même ordre à la consultation.
 */
export function sqlDefinitionOrder(a: { path: string; repository: string; line: number }, b: { path: string; repository: string; line: number }): number {
  return a.path.localeCompare(b.path) || a.repository.localeCompare(b.repository) || a.line - b.line;
}

function commonPrefix(a: string, b: string): number {
  const pa = a.split("/");
  const pb = b.split("/");
  let i = 0;
  while (i < pa.length && i < pb.length && pa[i] === pb[i]) i += 1;
  return i;
}

/** Module Python (« a.b », « .x », « .. ») → fichier du dépôt (module ou paquet __init__), ou null. */
export function resolvePyModule(ctx: RepoContext, fromPath: string, spec: string): IndexedFile | null {
  const level = /^\.*/.exec(spec)![0].length;
  const mod = spec.slice(level);
  const parts = mod ? mod.split(".") : [];
  if (level > 0) {
    let dir = posix.dirname(fromPath);
    for (let i = 1; i < level; i++) dir = posix.dirname(dir);
    const base = posix.join(dir === "." ? "" : dir, ...parts);
    return ctx.files.get(`${base}.py`) ?? ctx.files.get(posix.join(base, "__init__.py")) ?? null;
  }
  if (!parts.length || PY_STDLIB.has(parts[0])) return null;
  for (const suffix of [`${parts.join("/")}.py`, `${parts.join("/")}/__init__.py`]) {
    // Import absolu : le module doit partir d'une RACINE DE SOURCES plausible — racine du dépôt, dossier qui
    // n'est pas lui-même un paquet, ou dossier parent du fichier qui importe (script lancé depuis là) — jamais
    // d'un fichier homonyme au fond d'un autre paquet (« tools/report.py » → « backend/app/utils.py »).
    const candidates = (ctx.pySuffix.get(suffix) ?? []).filter((c) => {
      const root = c.slice(0, c.length - suffix.length).replace(/\/$/, "");
      return !root || !ctx.files.has(`${root}/__init__.py`) || fromPath.startsWith(`${root}/`);
    });
    if (!candidates.length) continue;
    const best = [...candidates].sort((x, y) => commonPrefix(y, fromPath) - commonPrefix(x, fromPath) || x.length - y.length)[0];
    return ctx.files.get(best) ?? null;
  }
  return null;
}

export function resolveModule(ctx: RepoContext, file: IndexedFile, imp: ExtractedImport): IndexedFile | null {
  return file.language === "python" ? resolvePyModule(ctx, file.path, imp.specifier) : resolveTsModule(ctx, file.path, imp.specifier);
}

// --- symboles -----------------------------------------------------------------------------------------------

interface Binding {
  target: IndexedFile | null;
  imported: string;
}

/**
 * CC LOT 4 — définitions SQL ACTUELLES de chaque base du projet (schéma obtenu en rejouant ses migrations,
 * graph/dbModel.ts) : nom simple (minuscules) → définitions (base, schéma, symbole de l'instruction qui la définit).
 */
export interface SqlCanon {
  sources: { repositoryId: string; dir: string; tokens: string[] }[];
  functions: Map<string, SqlCanonDef[]>;
  tables: Map<string, SqlCanonDef[]>;
}
export interface SqlCanonDef {
  source: number;
  schema: string;
  id: string;
  path: string;
  line: number;
}

const segments = (p: string) => p.split("/").filter(Boolean);
function sharedSegments(a: string, b: string): number {
  const pa = segments(a);
  const pb = segments(b);
  let i = 0;
  while (i < pa.length && i < pb.length && pa[i] === pb[i]) i += 1;
  return i;
}

/**
 * Choix d'une définition SQL parmi celles des bases du projet. Une seule base la définit : celle-là. Sinon, dans
 * l'ordre : la base dont les migrations contiennent le fichier appelant (corps d'une fonction de la même base) ;
 * la seule base désignée par l'indice de l'appel (« core.base1.rpc » → dossier « base1-coeur ») ; la base la plus
 * proche du fichier (dossiers communs, si une seule l'est). Sinon AMBIGU : null (référence gardée par nom, jamais
 * rattachée au hasard). Dans une base, une surcharge : la dernière définie.
 */
export function pickSqlDefinition(canon: SqlCanon, defs: SqlCanonDef[], from: { repositoryId: string; path: string }, hint?: string): SqlCanonDef | null {
  if (!defs.length) return null;
  const last = (list: SqlCanonDef[]) => list.reduce((a, b) => (sqlDefinitionOrder({ path: b.path, repository: "", line: b.line }, { path: a.path, repository: "", line: a.line }) > 0 ? b : a));
  const bySource = new Map<number, SqlCanonDef[]>();
  for (const d of defs) {
    const l = bySource.get(d.source) ?? [];
    l.push(d);
    bySource.set(d.source, l);
  }
  if (bySource.size === 1) return last(defs);
  const ids = [...bySource.keys()];
  const own = ids.filter((i) => canon.sources[i].repositoryId === from.repositoryId && from.path.startsWith(`${canon.sources[i].dir}/`));
  if (own.length === 1) return last(bySource.get(own[0])!);
  if (hint) {
    const h = hint.toLowerCase();
    const hinted = ids.filter((i) => canon.sources[i].tokens.some((t) => t.length >= 3 && h.startsWith(t)));
    if (hinted.length === 1) return last(bySource.get(hinted[0])!);
  }
  const near = ids.map((i) => ({ i, n: canon.sources[i].repositoryId === from.repositoryId ? sharedSegments(canon.sources[i].dir, from.path) : 0 }));
  const best = Math.max(...near.map((x) => x.n));
  const top = near.filter((x) => x.n === best);
  if (best > 0 && top.length === 1) return last(bySource.get(top[0].i)!);
  return null;
}

/** Nom SQL écrit (« Schema.Nom », « nom ») → { schéma ou null, nom simple }, en minuscules. */
function sqlNameParts(raw: string): { schema: string | null; simple: string } {
  const parts = raw.toLowerCase().split(".");
  return { schema: parts.length >= 2 ? parts[parts.length - 2] : null, simple: parts[parts.length - 1] };
}

export class SymbolResolver {
  private readonly bindings = new Map<string, Map<string, Binding>>();
  private readonly moduleTargets = new Map<string, Map<string, IndexedFile | null>>();
  /** Fonctions SQL du projet : nom (simple et qualifié) → identifiant de la DERNIÈRE définition. */
  private readonly sqlFunctions = new Map<string, string>();
  private readonly sqlTables = new Map<string, string>();
  /** Export d'un fichier déjà cherché (recherche complète) : rien n'est recalculé. */
  private readonly exportMemo = new Map<string, { file: IndexedFile; local: string } | null>();

  constructor(
    private readonly contexts: Map<string, RepoContext>,
    allFiles: IndexedFile[],
    private readonly canon: SqlCanon | null = null,
  ) {
    const sqlFiles = allFiles
      .filter((f) => f.extraction && f.language === "sql")
      .sort((a, b) => sqlDefinitionOrder({ path: a.path, repository: a.repositoryName, line: 0 }, { path: b.path, repository: b.repositoryName, line: 0 }));
    for (const f of sqlFiles) {
      for (const s of f.extraction!.symbols) {
        const id = f.symbolIds.get(s.local);
        if (!id) continue;
        if (s.kind === "sql_function") {
          this.sqlFunctions.set(s.local.replace(/ \(\d+\)$/, ""), id);
          this.sqlFunctions.set(s.name, id);
        } else if (s.kind === "sql_table") {
          this.sqlTables.set(s.local.replace(/ \(\d+\)$/, ""), id);
          if (!this.sqlTables.has(s.name) || s.local === s.name) this.sqlTables.set(s.name, id);
        }
      }
    }
  }

  hasSqlFunction(name: string): boolean {
    return !!this.canonDefs("functions", name)?.length || this.lastDefinition(this.sqlFunctions, name) !== null;
  }

  /** CC LOT 4 — une table (ou vue) de ce nom est-elle définie dans le projet ? */
  hasSqlTable(name: string): boolean {
    return !!this.canonDefs("tables", name)?.length || this.lastDefinition(this.sqlTables, name) !== null;
  }

  /**
   * Dernière définition d'un nom hors modèle des bases. Un nom QUALIFIÉ n'est cherché que tel quel : « auth.users »
   * (table de la plateforme, jamais dans les migrations du projet) ne désigne pas « public.users ».
   */
  private lastDefinition(map: Map<string, string>, raw: string): string | null {
    const exact = map.get(raw) ?? map.get(raw.toLowerCase());
    if (exact) return exact;
    const { schema, simple } = sqlNameParts(raw);
    // Sans schéma, ou « public » (schéma d'un nom défini sans schéma) : le nom simple. Autre schéma : rien.
    return schema === null || schema === "public" ? (map.get(simple) ?? null) : null;
  }

  /** Définitions actuelles d'un nom (schéma écrit respecté ; sans schéma : « public » d'abord, s'il en a). */
  private canonDefs(kind: "functions" | "tables", raw: string): SqlCanonDef[] | null {
    if (!this.canon) return null;
    const { schema, simple } = sqlNameParts(raw);
    const all = this.canon[kind].get(simple);
    if (!all?.length) return null;
    if (schema) return all.filter((d) => d.schema === schema);
    const pub = all.filter((d) => d.schema === "public");
    return pub.length ? pub : all;
  }

  /** Fonction ou table SQL visée : définition actuelle choisie par `pickSqlDefinition`, sinon (hors migrations) la dernière. */
  private resolveSql(kind: "functions" | "tables", file: IndexedFile, ref: ExtractedRef): string | null {
    const defs = this.canonDefs(kind, ref.toName);
    if (defs?.length && this.canon) return pickSqlDefinition(this.canon, defs, { repositoryId: file.repositoryId, path: file.path }, ref.hint)?.id ?? null;
    return this.lastDefinition(kind === "functions" ? this.sqlFunctions : this.sqlTables, ref.toName);
  }

  /** Fichier cible de chaque import (mis en cache) : sert aussi aux dépendances entre fichiers. */
  moduleOf(file: IndexedFile, imp: ExtractedImport): IndexedFile | null {
    let m = this.moduleTargets.get(file.id);
    if (!m) this.moduleTargets.set(file.id, (m = new Map()));
    const key = imp.specifier;
    if (!m.has(key)) {
      const ctx = this.contexts.get(file.repositoryId);
      m.set(key, ctx ? resolveModule(ctx, file, imp) : null);
    }
    return m.get(key) ?? null;
  }

  private bindingsOf(file: IndexedFile): Map<string, Binding> {
    let b = this.bindings.get(file.id);
    if (b) return b;
    b = new Map();
    const isPy = file.language === "python";
    const ctx = this.contexts.get(file.repositoryId);
    for (const imp of file.extraction?.imports ?? []) {
      if (imp.reexport) continue;
      const moduleTarget = this.moduleOf(file, imp);
      for (const bd of imp.bindings) {
        if (bd.local === "*") continue;
        let target = moduleTarget;
        let imported = bd.imported;
        // Python « from paquet import nom » : nom peut être un SOUS-MODULE (paquet avec ou sans __init__.py).
        if (isPy && imported !== "*" && ctx && (!target || !this.exportOf(target, imported))) {
          const sub = resolvePyModule(ctx, file.path, imp.specifier.endsWith(".") ? `${imp.specifier}${imported}` : `${imp.specifier}.${imported}`);
          if (sub) {
            target = sub;
            imported = "*";
          }
        }
        b.set(bd.local, { target, imported });
      }
    }
    this.bindings.set(file.id, b);
    return b;
  }

  private symbolByLocal(file: IndexedFile, local: string): string | null {
    return file.symbolIds.get(local) ?? null;
  }

  /**
   * Symbole exporté `name` d'un fichier (alias, défaut, ré-exports suivis sur 4 niveaux). Chaque couple (fichier,
   * nom) est visité UNE fois par recherche (un « export * » en boucle ou en éventail ne coûte plus fan-out^5), et
   * le résultat d'une recherche complète est gardé.
   */
  exportOf(file: IndexedFile, name: string): { file: IndexedFile; local: string } | null {
    const key = `${file.id}\u0000${name}`;
    if (this.exportMemo.has(key)) return this.exportMemo.get(key)!;
    const found = this.exportSearch(file, name, 0, new Set());
    this.exportMemo.set(key, found);
    return found;
  }

  private exportSearch(file: IndexedFile, name: string, depth: number, visited: Set<string>): { file: IndexedFile; local: string } | null {
    const ex = file.extraction;
    if (!ex || depth > 4) return null;
    const key = `${file.id}\u0000${name}`;
    if (visited.has(key)) return null;
    visited.add(key);
    if (name === "*") return { file, local: MODULE_LOCAL };
    const aliases = ex.exportAliases;
    const alias = (n: string) => (aliases && Object.prototype.hasOwnProperty.call(aliases, n) ? aliases[n] : undefined);
    if (name === "default") {
      const local = alias("default") ?? ex.symbols.find((s) => s.isDefault)?.local;
      if (local && file.symbolIds.has(local)) return { file, local };
    } else {
      const local = alias(name) ?? name;
      const s = ex.symbols.find((x) => x.local === local && x.kind !== "module");
      if (s) return { file, local: s.local };
    }
    // Ré-exports (TS) et liaisons importées (Python : « from x import y » rend y importable depuis ce module).
    for (const imp of ex.imports) {
      const isPy = file.language === "python";
      if (!imp.reexport && !isPy) continue;
      for (const b of imp.bindings) {
        if (b.local === name) {
          const t = this.moduleOf(file, imp);
          if (t) return this.exportSearch(t, b.imported, depth + 1, visited);
        }
        if (b.local === "*" && b.imported === "*" && imp.reexport) {
          const t = this.moduleOf(file, imp);
          const r = t ? this.exportSearch(t, name, depth + 1, visited) : null;
          if (r) return r;
        }
      }
    }
    return null;
  }

  private classOf(file: IndexedFile, from: string): string | null {
    const s = file.extraction?.symbols.find((x) => x.local === from);
    if (!s) return null;
    if (s.kind === "class") return s.local;
    if (s.parent) {
      const p = file.extraction!.symbols.find((x) => x.local === s.parent);
      if (p?.kind === "class") return p.local;
    }
    return null;
  }

  /** Symbole d'un membre (« objet.m » / « Classe.m ») défini dans un fichier. */
  private member(file: IndexedFile, owner: string, member: string): string | null {
    return this.symbolByLocal(file, `${owner}.${member}`);
  }

  /** Identifiant du symbole appelé, ou null (référence par nom). */
  resolve(file: IndexedFile, ref: ExtractedRef): string | null {
    if (ref.sql) return this.resolveSql("functions", file, ref);
    if (ref.table || file.language === "sql") return this.resolveSql("tables", file, ref);
    // CC LOT 5 — composant chargé à la demande : export du module importé dynamiquement.
    if (ref.module !== undefined) {
      const target = this.moduleOf(file, { specifier: ref.module, kind: "dynamic", line: ref.line, bindings: [] });
      if (!target) return null;
      const r = this.exportOf(target, ref.imported ?? "default");
      return r ? r.file.symbolIds.get(r.local) ?? null : null;
    }
    const parts = ref.toName.split(".");
    if (parts[0] === "*" || parts.includes("…")) return null;
    const bindings = this.bindingsOf(file);
    const isPy = file.language === "python";

    if (parts.length === 1) {
      const name = parts[0];
      const top = file.extraction?.symbols.find((s) => s.local === name && s.kind !== "module");
      if (top) return this.symbolByLocal(file, top.local);
      const b = bindings.get(name);
      if (b) return this.fromBinding(b);
      return null;
    }
    const [root, ...rest] = parts;
    // CC LOT 4 — symbole du même fichier nommé en entier (fonction locale « plugin.aide », méthode rendue par une fabrique).
    if (root !== "this" && root !== "self" && root !== "cls") {
      const exact = this.symbolByLocal(file, ref.toName);
      if (exact) return exact;
    }
    if (root === "this" || root === "self" || root === "cls") {
      const cls = this.classOf(file, ref.from);
      return cls && rest.length === 1 ? this.member(file, cls, rest[0]) : null;
    }
    // Objet de service ou classe du même fichier (« svc.create », « Classe.statique »).
    if (rest.length === 1) {
      const own = this.member(file, root, rest[0]);
      if (own) return own;
    }
    // Liaison importée : espace de noms (import * as ns / import module), objet ou classe importés.
    let b = bindings.get(root);
    let restParts = rest;
    if (!b && isPy) {
      // « import a.b.c » : la liaison locale est « a.b.c » ; on prend le plus long préfixe connu.
      for (let k = parts.length - 1; k >= 1 && !b; k--) {
        const pre = parts.slice(0, k).join(".");
        if (bindings.has(pre)) {
          b = bindings.get(pre);
          restParts = parts.slice(k);
        }
      }
    }
    if (!b || restParts.length !== 1 || !b.target) return null;
    if (b.imported === "*") {
      const r = this.exportOf(b.target, restParts[0]);
      return r ? r.file.symbolIds.get(r.local) ?? null : null;
    }
    const owner = this.exportOf(b.target, b.imported);
    return owner ? this.member(owner.file, owner.local, restParts[0]) : null;
  }

  private fromBinding(b: Binding): string | null {
    if (!b.target) return null;
    if (b.imported === "*") return b.target.symbolIds.get(MODULE_LOCAL) ?? null;
    const r = this.exportOf(b.target, b.imported);
    return r ? r.file.symbolIds.get(r.local) ?? null : null;
  }
}

/** Symbole englobant d'une référence (ou module, s'il a été écarté par une borne). */
export function fromSymbolId(file: IndexedFile, ref: ExtractedRef): string | null {
  return file.symbolIds.get(ref.from) ?? file.symbolIds.get(MODULE_LOCAL) ?? null;
}

export type { ExtractedSymbol };
