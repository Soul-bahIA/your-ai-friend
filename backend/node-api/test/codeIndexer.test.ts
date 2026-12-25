// CC LOT 3 — Code Indexer : extraction (TypeScript/JavaScript, Python, SQL), résolution des imports et des
// appels, bornes et masquage, entrées hostiles. Sans base de données (voir integration/codeIndex.pg.test.ts).
import { describe, expect, it } from "vitest";
import { languageFor, looksMinified, readMany } from "../src/projects/codeIndex/indexer";
import { ExclusionList, wildcardMatch } from "../src/projects/exclusions";
import { editDistance, validLookupName } from "../src/projects/codeIndex/lookup";
import { batchTimeoutMs, extractPython, findPython, fromPython, PYTHON_ISOLATION_FLAGS, PY_SCRIPT } from "../src/projects/codeIndex/pyExtractor";

const PYTHON = await findPython();
import { buildRepoContext, fromSymbolId, SymbolResolver, type IndexedFile } from "../src/projects/codeIndex/resolve";
import { extractSql, splitSql } from "../src/projects/codeIndex/sqlExtractor";
import { extractTypeScript } from "../src/projects/codeIndex/tsExtractor";
import { cleanSpecifier, cleanText, MODULE_LOCAL, TEST_FILE, tokenLooksSecret, type FileExtraction } from "../src/projects/codeIndex/types";

const sym = (ex: FileExtraction, local: string) => ex.symbols.find((s) => s.local === local);
const refsTo = (ex: FileExtraction, toName: string) => ex.refs.filter((r) => r.toName === toName);
// Faux secret de test : long, lettres et chiffres, faible entropie (gitleaks tourne en CI).
const FAKE_SECRET = "abcabc123123abcabc123123abcabc";

describe("extraction TypeScript / JavaScript", () => {
  const SRC = `
import { db as database } from "./db.js";
import * as util from "../lib/util";
import Default from "./def";
import type { Shape } from "./types";
export { helper } from "./helpers";
export * from "./reexported";

/** Crée un canal. */
export async function createChannel(name: string, opts: { secret?: string } = { secret: "${FAKE_SECRET}" }): Promise<void> {
  const row = await database.query(name);
  util.log(row);
  Default();
  await supabase.rpc("get_user_role", { id: 1 });
}

export class ChannelService extends BaseService implements Disposable {
  @Inject() private repo!: Repo;
  constructor(private readonly x = 42) { super(); }
  async list() { return this.load(); }
  private load() { return new Channel(); }
}

export interface ChannelDto { id: string }
export type ChannelId = string;
export enum Kind { A, B }
export const MAX_CHANNELS = 10;
let counter = 0;

export const channelApi = {
  create(n: string) { return createChannel(n); },
  remove: (id: string) => database.delete(id),
};

app.get("/api/channels/:id", async (req, reply) => { return createChannel("x"); });
router.post("/api/channels", handler);
export default function main() { createChannel("y"); }
`;
  const ex = extractTypeScript("backend1/src/channels.ts", SRC);

  it("symboles : module, fonctions, classe et méthodes, interface, type, enum, constantes, objet de service, routes, défaut", () => {
    expect(ex.error).toBeUndefined();
    expect(ex.language).toBe("typescript");
    expect(sym(ex, MODULE_LOCAL)?.kind).toBe("module");
    expect(sym(ex, "createChannel")).toMatchObject({ kind: "function", exported: true, docstring: "Crée un canal." });
    expect(sym(ex, "ChannelService")).toMatchObject({ kind: "class", exported: true });
    expect(sym(ex, "ChannelService.list")).toMatchObject({ kind: "method", parent: "ChannelService" });
    expect(sym(ex, "ChannelService.load")?.kind).toBe("method");
    expect(sym(ex, "ChannelDto")?.kind).toBe("interface");
    expect(sym(ex, "ChannelId")?.kind).toBe("type");
    expect(sym(ex, "Kind")?.kind).toBe("enum");
    expect(sym(ex, "MAX_CHANNELS")?.kind).toBe("constant");
    expect(sym(ex, "channelApi.create")).toMatchObject({ kind: "method", parent: "channelApi" });
    expect(sym(ex, "channelApi.remove")?.kind).toBe("method");
    const routes = ex.symbols.filter((s) => s.kind === "route_handler").map((s) => s.name);
    expect(routes).toEqual(expect.arrayContaining(["GET /api/channels/:id", "POST /api/channels"]));
    expect(ex.symbols.find((s) => s.isDefault)?.name).toBe("main");
    // Lignes 1-indexées, fin ≥ début.
    for (const s of ex.symbols) expect(s.lineEnd).toBeGreaterThanOrEqual(s.lineStart);
    expect(sym(ex, "createChannel")!.lineStart).toBe(10);
  });

  it("signatures SANS valeurs par défaut (un secret en valeur par défaut n'est jamais stocké)", () => {
    const sig = sym(ex, "createChannel")!.signature!;
    expect(sig).toContain("createChannel(name: string");
    expect(sig).not.toContain(FAKE_SECRET);
    expect(JSON.stringify(ex)).not.toContain(FAKE_SECRET);
    expect(sym(ex, "ChannelService")!.signature).toMatch(/extends BaseService/);
  });

  it("références : appels, instanciation, héritage, implémentation, décorateur, rpc SQL", () => {
    const calls = (from: string) => ex.refs.filter((r) => r.from === from).map((r) => `${r.kind}:${r.toName}`);
    expect(calls("createChannel")).toEqual(expect.arrayContaining(["call:database.query", "call:util.log", "call:Default"]));
    expect(refsTo(ex, "get_user_role")).toEqual([expect.objectContaining({ kind: "call", sql: true, from: "createChannel" })]);
    expect(calls("ChannelService.list")).toContain("call:this.load");
    expect(calls("ChannelService.load")).toContain("instantiate:Channel");
    expect(calls("ChannelService")).toEqual(expect.arrayContaining(["extend:BaseService", "implement:Disposable"]));
    expect(ex.refs.some((r) => r.kind === "decorate" && r.toName === "Inject")).toBe(true);
    expect(calls("channelApi.create")).toContain("call:createChannel");
    expect(calls("main")).toContain("call:createChannel");
    expect(ex.refs).toEqual(expect.arrayContaining([expect.objectContaining({ from: "POST /api/channels", toName: "handler", kind: "reference" })]));
    expect(ex.refs.filter((r) => r.toName === "createChannel").some((r) => r.from === "GET /api/channels/:id")).toBe(true);
    // Une référence par (symbole, nom, type) : la première ligne est gardée.
    const keys = ex.refs.map((r) => `${r.from}|${r.toName}|${r.kind}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("imports, ré-exports et liaisons", () => {
    const spec = (s: string) => ex.imports.find((i) => i.specifier === s);
    expect(spec("./db.js")!.bindings).toEqual([{ local: "database", imported: "db" }]);
    expect(spec("../lib/util")!.bindings).toEqual([{ local: "util", imported: "*" }]);
    expect(spec("./def")!.bindings).toEqual([{ local: "Default", imported: "default" }]);
    expect(spec("./types")!.kind).toBe("type_only");
    expect(spec("./helpers")).toMatchObject({ reexport: true, bindings: [{ local: "helper", imported: "helper" }] });
    expect(spec("./reexported")).toMatchObject({ reexport: true });
  });

  it("composants React (.tsx), CommonJS, require et import dynamique", () => {
    const tsx = extractTypeScript("frontend/src/App.tsx", `import { Button } from "./ui";\nexport function App() { return <div><Button onClick={go} /></div>; }\nfunction go() {}\n`);
    expect(tsx.language).toBe("tsx");
    expect(sym(tsx, "App")?.kind).toBe("component");
    expect(tsx.refs).toEqual(expect.arrayContaining([expect.objectContaining({ from: "App", toName: "Button", kind: "instantiate" })]));
    const cjs = extractTypeScript("lib/x.cjs", `const fs = require("./fsx");\nfunction a() { fs.read(); }\nmodule.exports = { a };\nexports.b = function () { return import("./lazy"); };\n`);
    expect(cjs.language).toBe("javascript");
    expect(cjs.imports.map((i) => `${i.kind}:${i.specifier}`)).toEqual(expect.arrayContaining(["require:./fsx", "dynamic:./lazy"]));
    expect(sym(cjs, "a")).toBeDefined();
    expect(sym(cjs, "b")?.exported).toBe(true);
  });

  it("index lexical : identifiants par symbole, sans jeton ressemblant à un secret", () => {
    const t = extractTypeScript("a.ts", `export function f() { const accessKey = "${FAKE_SECRET}"; const ${FAKE_SECRET}x = 1; return computeTotal(accessKey); }\n`);
    const tokens = sym(t, "f")!.tokens;
    expect(tokens).toEqual(expect.arrayContaining(["computeTotal", "accessKey"]));
    expect(tokens.some((k) => k.includes(FAKE_SECRET))).toBe(false);
    expect(tokenLooksSecret(`${FAKE_SECRET}x`)).toBe(true);
    expect(tokenLooksSecret("createChannelForUser")).toBe(false);
  });

  it("entrées hostiles : imbrication extrême, binaire, texte vide — jamais d'exception", () => {
    const deep = `const x = ${"(".repeat(20_000)}1${")".repeat(20_000)};`;
    const r = extractTypeScript("deep.ts", deep);
    expect(r.symbols.length + (r.error ? 1 : 0)).toBeGreaterThan(0);
    const bin = extractTypeScript("bin.js", "\u0000\u0001\u0002function\u0000(((");
    expect(bin.language).toBe("javascript");
    expect(extractTypeScript("empty.ts", "").symbols.map((s) => s.kind)).toEqual(["module"]);
    const longName = "a".repeat(5_000);
    const ln = extractTypeScript("long.ts", `export function ${longName}() {}\n`);
    for (const s of ln.symbols) expect(s.local.length).toBeLessThanOrEqual(200);
  });
});

describe("extraction SQL (migrations)", () => {
  const SQL = `
-- commentaire ; avec point-virgule
/* bloc /* imbriqué ; */ toujours commentaire ; */
CREATE TABLE IF NOT EXISTS public.channels (id uuid primary key, name text default 'a;b');
create or replace function public.get_user_role(p_user uuid, p_default text default 'x')
returns text language plpgsql security definer as $fn$
begin
  perform public.require_active_caller();
  insert into public.channels(name) values ('it''s; fine');
  return raise_code('E1');
end;
$fn$;
CREATE TRIGGER channels_touch BEFORE UPDATE ON public.channels FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
CREATE POLICY channels_read ON public.channels FOR SELECT USING (public.get_user_role(auth.uid()) = 'admin');
CREATE INDEX idx_channels_name ON public.channels (name);
ALTER TABLE public.channels ADD COLUMN topic text;
CREATE TYPE public.channel_kind AS ENUM ('a', 'b');
select E'\\';' as tricky;
`;
  const ex = extractSql("db/migrations/20260101000000_channels.sql", SQL);

  it("lecteur lexical : commentaires imbriqués, chaînes, corps $tag$ — découpage juste", () => {
    const st = splitSql(SQL);
    expect(st.map((s) => s.code.trim().split(/\s+/).slice(0, 2).join(" ").toLowerCase())).toEqual([
      "create table",
      "create or",
      "create trigger",
      "create policy",
      "create index",
      "alter table",
      "create type",
      "select e''",
    ]);
    expect(st[0].startLine).toBe(4);
    expect(st[1].bodies).toHaveLength(1);
    expect(st[1].code).not.toContain("require_active_caller");
    expect(splitSql("select 1; -- fin sans retour")).toHaveLength(1);
    expect(splitSql("create function f() returns int as $$ select 1; ").length).toBe(1); // $$ non fermé : jusqu'à la fin
  });

  it("symboles : migration, table, fonction (signature sans valeurs par défaut), déclencheur, politique, index, type", () => {
    expect(ex.error).toBeUndefined();
    expect(sym(ex, MODULE_LOCAL)?.kind).toBe("migration");
    expect(ex.symbols.find((s) => s.kind === "sql_table" && s.name === "channels")).toBeDefined();
    const fn = ex.symbols.find((s) => s.kind === "sql_function" && s.name === "get_user_role")!;
    expect(fn.local).toBe("public.get_user_role");
    expect(fn.signature).toMatch(/get_user_role\(p_user uuid, p_default text.*\) returns text/);
    expect(fn.signature).not.toMatch(/default 'x'/i);
    expect(fn.lineStart).toBe(5);
    expect(ex.symbols.some((s) => s.kind === "other" && s.name === "channels_touch")).toBe(true);
    expect(ex.symbols.some((s) => s.kind === "other" && s.name === "channels_read")).toBe(true);
    expect(ex.symbols.some((s) => s.name === "channel_kind")).toBe(true);
  });

  it("références : appels depuis les corps, écritures, déclencheur → table et fonction, politique → fonction", () => {
    const from = (local: string) => ex.refs.filter((r) => r.from === local).map((r) => `${r.kind}:${r.toName}`);
    expect(from("public.get_user_role")).toEqual(expect.arrayContaining(["call:public.require_active_caller", "call:raise_code"]));
    expect(ex.refs.find((r) => r.toName === "raise_code")).toMatchObject({ sql: true, sqlCandidate: true });
    expect(ex.refs.some((r) => r.kind === "write" && r.toName === "public.channels")).toBe(true);
    const trig = ex.symbols.find((s) => s.name === "channels_touch")!.local;
    expect(from(trig)).toEqual(expect.arrayContaining(["call:public.touch_updated_at"]));
    const pol = ex.symbols.find((s) => s.name === "channels_read")!.local;
    expect(from(pol)).toEqual(expect.arrayContaining(["call:public.get_user_role"]));
    // Ligne EXACTE de chaque appel (corps de fonction compris), malgré commentaires, chaînes et corps multilignes.
    expect(ex.refs.find((r) => r.toName === "public.require_active_caller")!.line).toBe(8);
    expect(ex.refs.find((r) => r.toName === "raise_code")!.line).toBe(10);
    expect(ex.refs.find((r) => r.from === pol && r.toName === "public.get_user_role")!.line).toBe(14);
    const tricky = extractSql("t.sql", "select 1;\n/* a\nb\n*/ select 'x\ny', \"q\nq\", f_one(1),\n  f_two($$\n\n$$, $b$ select f_three(1)\n $b$);\n");
    expect(Object.fromEntries(tricky.refs.map((r) => [r.toName, r.line]))).toMatchObject({ f_one: 6, f_two: 7, f_three: 9 });
    // Mots-clés SQL jamais pris pour des appels.
    expect(ex.refs.some((r) => /^(values|returns|uuid|text|primary|exists|on)$/i.test(r.toName))).toBe(false);
  });

  it("entrées hostiles : chaîne non fermée, texte énorme sans point-virgule — linéaire, sans exception", () => {
    const t0 = Date.now();
    const big = extractSql("x.sql", `select '${"a".repeat(500_000)}`);
    expect(big.error).toBeUndefined();
    const flood = extractSql("y.sql", "create function ".repeat(50_000));
    expect(flood.symbols.length).toBeLessThanOrEqual(2_000);
    expect(Date.now() - t0).toBeLessThan(5_000);
  });
});

describe("conversion défensive de la sortie Python", () => {
  it("types, bornes, masquage : rien d'inattendu ne passe", () => {
    const ex = fromPython({
      path: "a.py",
      lines: 3,
      symbols: [
        { local: MODULE_LOCAL, name: "a.py", kind: "module", lineStart: 1, lineEnd: 3, tokens: ["x", FAKE_SECRET] },
        { local: "f", name: "f", kind: "function", lineStart: 2, lineEnd: 1, signature: "f(a, b=…)", docstring: `clé ${FAKE_SECRET}`, exported: "oui" },
        { local: "g", name: "g", kind: "shell_command", lineStart: 2 },
        { local: 42, name: "h", kind: "function", lineStart: -5 },
      ],
      refs: [
        { from: "f", toName: "g", kind: "call", line: 2 },
        { from: "f", toName: "rm", kind: "exec", line: 2 },
        { from: "f", toName: "get_role", kind: "call", line: "2", sql: true },
      ],
      imports: [{ specifier: ".x", bindings: [{ local: "y", imported: "y" }, { local: 1 }], level: 1 }, { specifier: "" }],
    });
    expect(ex.symbols.map((s) => s.local)).toEqual([MODULE_LOCAL, "f"]);
    const f = ex.symbols[1];
    expect(f.lineEnd).toBe(2);
    expect(f.exported).toBe(false);
    expect(JSON.stringify(ex)).not.toContain(FAKE_SECRET);
    expect(ex.refs.map((r) => `${r.kind}:${r.toName}:${r.line}`)).toEqual(["call:g:2", "call:get_role:1"]);
    expect(ex.imports).toEqual([{ specifier: ".x", kind: "import", line: 1, bindings: [{ local: "y", imported: "y" }], level: 1 }]);
    expect(fromPython({ path: "b.py", error: "erreur de syntaxe", lines: 4 })).toMatchObject({ error: "erreur de syntaxe", symbols: [] });
  });

  it("interpréteur isolé : -I -S -B, script sans accès disque ni réseau ni processus", () => {
    expect([...PYTHON_ISOLATION_FLAGS]).toEqual(["-I", "-S", "-B"]);
    expect(PY_SCRIPT).not.toMatch(/\b(open|exec|eval|compile|__import__)\s*\(/);
    expect(PY_SCRIPT).not.toMatch(/import\s+(os|subprocess|socket|shutil|pathlib|urllib|http)\b/);
  });
});

describe.skipIf(!PYTHON)("extraction Python (ast, interpréteur isolé)", () => {
  it("fonctions, classes et méthodes, routes FastAPI, constantes, imports, appels ; erreurs isolées par fichier", async () => {
    const files = [
      {
        path: "backend2/app/main.py",
        text: [
          '"""Service principal."""',
          "from fastapi import APIRouter",
          "from .services import billing as bill",
          "import app.utils.text as T",
          "",
          "router = APIRouter()",
          "MAX_ITEMS = 50",
          "",
          "@router.get('/py/items/{item_id}')",
          `async def get_item(item_id: int, token: str = "${FAKE_SECRET}"):`,
          '    """Lit un objet."""',
          "    total = bill.compute_total(item_id)",
          "    return T.slugify(str(total))",
          "",
          "class Repo(BaseRepo):",
          "    def load(self, x):",
          "        return self.parse(x)",
          "    def parse(self, x):",
          "        return x",
        ].join("\n"),
      },
      { path: "backend2/app/broken.py", text: "def oops(:\n  pass\n" },
    ];
    const out = await extractPython(files);
    const ex = out.get("backend2/app/main.py")!;
    expect(ex.error).toBeUndefined();
    expect(sym(ex, MODULE_LOCAL)?.docstring).toBe("Service principal.");
    expect(sym(ex, "get_item")).toMatchObject({ kind: "route_handler", docstring: "Lit un objet.", meta: { route: { method: "GET", path: "/py/items/{item_id}" } } });
    expect(sym(ex, "get_item")!.signature).not.toContain(FAKE_SECRET);
    expect(JSON.stringify(ex)).not.toContain(FAKE_SECRET);
    expect(sym(ex, "Repo")?.kind).toBe("class");
    expect(sym(ex, "Repo.load")).toMatchObject({ kind: "method", parent: "Repo" });
    expect(sym(ex, "MAX_ITEMS")?.kind).toBe("constant");
    expect(ex.refs.filter((r) => r.from === "get_item").map((r) => r.toName)).toEqual(expect.arrayContaining(["bill.compute_total", "T.slugify"]));
    expect(ex.refs.some((r) => r.from === "Repo.load" && r.toName === "self.parse")).toBe(true);
    expect(ex.refs.some((r) => r.from === "Repo" && r.kind === "extend" && r.toName === "BaseRepo")).toBe(true);
    expect(ex.imports.find((i) => i.specifier === ".services")).toMatchObject({ level: 1, bindings: [{ local: "bill", imported: "billing" }] });
    expect(ex.imports.find((i) => i.specifier === "app.utils.text")!.bindings).toEqual([{ local: "T", imported: "*" }]);
    expect(out.get("backend2/app/broken.py")).toMatchObject({ error: "erreur de syntaxe" });
  }, 60_000);

  it("abandon par l'appelant : l'interpréteur est arrêté, l'erreur est propagée", async () => {
    const ac = new AbortController();
    const p = extractPython([{ path: "x.py", text: "x = 1\n" }], { signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toThrow(/abandonnée/);
  });
});

/** Mini-dépôt : extraction, identifiants déterministes, contexte de résolution. */
async function repo(files: Record<string, string>, configs: Record<string, string> = {}) {
  const indexed: IndexedFile[] = [];
  const py: { path: string; text: string }[] = [];
  for (const [p, text] of Object.entries(files)) {
    const language = languageFor(p)!;
    const f: IndexedFile = { id: `file:${p}`, repositoryId: "r1", repositoryName: "repo", path: p, language, size: text.length, sha256: null, lineCount: 1, state: "indexed", reason: null, extraction: null, symbolIds: new Map() };
    indexed.push(f);
    if (language === "python") py.push({ path: p, text });
    else f.extraction = language === "sql" ? extractSql(p, text) : extractTypeScript(p, text);
  }
  if (py.length) {
    const out = await extractPython(py);
    for (const f of indexed) if (f.language === "python") f.extraction = out.get(f.path)!;
  }
  for (const f of indexed) for (const s of f.extraction?.symbols ?? []) f.symbolIds.set(s.local, `${f.path}#${s.local}`);
  const ctx = buildRepoContext(indexed, Object.entries(configs).map(([path, text]) => ({ path, text })));
  const resolver = new SymbolResolver(new Map([["r1", ctx]]), indexed);
  const byPath = new Map(indexed.map((f) => [f.path, f]));
  /** Cible résolue de la référence `toName` faite depuis `from` dans `path`. */
  const target = (path: string, from: string, toName: string) => {
    const f = byPath.get(path)!;
    const ref = f.extraction!.refs.find((r) => r.from === from && r.toName === toName);
    if (!ref) throw new Error(`référence absente : ${path} ${from} → ${toName} (${f.extraction!.refs.map((r) => `${r.from}→${r.toName}`).join(", ")})`);
    return resolver.resolve(f, ref);
  };
  const module = (path: string, spec: string) => {
    const f = byPath.get(path)!;
    return resolver.moduleOf(f, f.extraction!.imports.find((i) => i.specifier === spec)!)?.path ?? null;
  };
  return { target, module, byPath, resolver };
}

describe("résolution : où est défini X, qui l'appelle", () => {
  it("TypeScript : import nommé et renommé (./x.js → x.ts), défaut, espace de noms, ré-exports, alias tsconfig, paquet du dépôt", async () => {
    const r = await repo(
      {
        "packages/core/src/db.ts": "export function query(sql: string) {}\nexport const db = { insert(x: unknown) {} };\nexport default function connect() {}\n",
        "packages/core/src/index.ts": "export { query as runQuery } from './db.js';\nexport * from './util';\n",
        "packages/core/src/util.ts": "export function slug(s: string) { return s; }\nexport class Store { save() { this.flush(); }\n flush() {} }\n",
        "apps/api/src/routes.ts": [
          "import { query as q, db } from '../../../packages/core/src/db.js';",
          "import connect from '../../../packages/core/src/db';",
          "import * as core from '@core/index';",
          "import { slug, runQuery } from '@acme/core';",
          "export function handler() { q('x'); db.insert(1); connect(); core.slug('a'); slug('b'); runQuery('c'); core.runQuery('d'); }",
        ].join("\n"),
      },
      {
        "apps/api/tsconfig.json": '{ /* commentaire */ "compilerOptions": { "baseUrl": ".", "paths": { "@core/*": ["../../packages/core/src/*"] } } }',
        "packages/core/package.json": JSON.stringify({ name: "@acme/core", main: "src/index.ts" }),
      },
    );
    const at = (n: string) => r.target("apps/api/src/routes.ts", "handler", n);
    expect(at("q")).toBe("packages/core/src/db.ts#query");
    expect(at("db.insert")).toBe("packages/core/src/db.ts#db.insert");
    expect(at("connect")).toBe("packages/core/src/db.ts#connect");
    expect(at("core.slug")).toBe("packages/core/src/util.ts#slug");
    expect(at("slug")).toBe("packages/core/src/util.ts#slug");
    expect(at("runQuery")).toBe("packages/core/src/db.ts#query");
    expect(at("core.runQuery")).toBe("packages/core/src/db.ts#query");
    expect(r.target("packages/core/src/util.ts", "Store.save", "this.flush")).toBe("packages/core/src/util.ts#Store.flush");
    expect(r.module("apps/api/src/routes.ts", "@core/index")).toBe("packages/core/src/index.ts");
    expect(r.module("apps/api/src/routes.ts", "@acme/core")).toBe("packages/core/src/index.ts");
  });

  it("non résolu reste « par nom » : appel d'une bibliothèque, d'un global, chaîne trop longue", async () => {
    const r = await repo({ "a.ts": "import { z } from 'zod';\nexport function f() { z.object({}); window.alert('x'); a.b.c.d.e.f(); }\n" });
    expect(r.target("a.ts", "f", "z.object")).toBeNull();
    expect(r.module("a.ts", "zod")).toBeNull();
  });

  it.skipIf(!PYTHON)("Python : import relatif, sous-module, module absolu, self.m", async () => {
    const r = await repo({
      "backend2/app/__init__.py": "",
      "backend2/app/services/__init__.py": "",
      "backend2/app/services/billing.py": "def compute_total(x):\n    return x\n",
      "backend2/app/utils/text.py": "def slugify(s):\n    return s\n",
      "backend2/app/main.py": [
        "from .services import billing",
        "from .services.billing import compute_total as ct",
        "import app.utils.text",
        "def run():",
        "    billing.compute_total(1)",
        "    ct(2)",
        "    app.utils.text.slugify('x')",
        "class Job:",
        "    def go(self):",
        "        self.done()",
        "    def done(self):",
        "        pass",
      ].join("\n"),
    });
    expect(r.target("backend2/app/main.py", "run", "billing.compute_total")).toBe("backend2/app/services/billing.py#compute_total");
    expect(r.target("backend2/app/main.py", "run", "ct")).toBe("backend2/app/services/billing.py#compute_total");
    expect(r.target("backend2/app/main.py", "run", "app.utils.text.slugify")).toBe("backend2/app/utils/text.py#slugify");
    expect(r.target("backend2/app/main.py", "Job.go", "self.done")).toBe("backend2/app/main.py#Job.done");
  }, 60_000);

  it("SQL : la DERNIÈRE définition d'une fonction (ordre des migrations) ; appel rpc depuis TypeScript", async () => {
    const r = await repo({
      "db/migrations/001_a.sql": "create function public.get_role() returns text as $$ select 'a' $$ language sql;\n",
      "db/migrations/002_b.sql": "create or replace function public.get_role() returns text as $$ select 'b' $$ language sql;\ncreate function public.caller() returns text as $$ select public.get_role() $$ language sql;\n",
      "src/api.ts": "export async function role() { return supabase.rpc('get_role'); }\n",
    });
    expect(r.target("db/migrations/002_b.sql", "public.caller", "public.get_role")).toBe("db/migrations/002_b.sql#public.get_role");
    expect(r.target("src/api.ts", "role", "get_role")).toBe("db/migrations/002_b.sql#public.get_role");
    expect(r.resolver.hasSqlFunction("public.get_role")).toBe(true);
    expect(r.resolver.hasSqlFunction("absent_fn")).toBe(false);
  });

  it("symbole englobant : le module quand la référence vient du niveau fichier", async () => {
    const r = await repo({ "m.ts": "import { x } from './x';\nx();\n", "x.ts": "export function x() {}\n" });
    const f = r.byPath.get("m.ts")!;
    const ref = f.extraction!.refs.find((x) => x.toName === "x")!;
    expect(fromSymbolId(f, ref)).toBe(`m.ts#${MODULE_LOCAL}`);
    expect(r.target("m.ts", MODULE_LOCAL, "x")).toBe("x.ts#x");
  });
});

describe("utilitaires", () => {
  it("langage par extension ; code minifié écarté", () => {
    expect(["a.ts", "a.tsx", "a.mts", "a.js", "a.cjs", "a.py", "a.sql", "a.md", "a.json", "a.d.ts"].map(languageFor)).toEqual(["typescript", "tsx", "typescript", "javascript", "javascript", "python", "sql", null, null, "typescript"]);
    expect(looksMinified("vendor/x.min.js", "a")).toBe(true);
    expect(looksMinified("a.js", "x".repeat(30_000))).toBe(true);
    expect(looksMinified("a.js", "x\n".repeat(30_000))).toBe(false);
  });

  it("nom recherché ; distance d'édition bornée ; fichiers de test reconnus", () => {
    expect(validLookupName("  authOf ")).toBe("authOf");
    expect(validLookupName("GET /api/x")).toBe("GET /api/x");
    for (const bad of ["", "   ", "a".repeat(201), "a\u0000b", "a\nb", 42, null]) expect(validLookupName(bad)).toBeNull();
    expect(editDistance("authoff", "authof")).toBe(1);
    expect(editDistance("requireadmn", "requireadmin")).toBe(1);
    expect(editDistance("abc", "xyz")).toBe(3);
    expect(editDistance("abc", "abcdefgh")).toBe(3);
    for (const p of ["src/a.test.ts", "tests/x.py", "backend2/tests/test_x.py", "x_test.py", "src/__tests__/a.tsx", "e2e/a.ts"]) expect(TEST_FILE.test(p)).toBe(true);
    for (const p of ["src/attestation.ts", "src/testing-utils.ts", "contest/a.ts"]) expect(TEST_FILE.test(p)).toBe(false);
  });
});

describe("corrections des relectures (LOT 3)", () => {
  it("lectures : la première erreur (STOP) arrête TOUTES les lectures ; plus rien ne lit ensuite", async () => {
    let reads = 0;
    let checks = 0;
    let stopped = false;
    let afterStop = 0;
    const reader = {
      readSource: async () => {
        await new Promise((r) => setTimeout(r, 2));
        reads += 1;
        if (stopped) afterStop += 1;
        return { ok: false as const, reason: "missing" as const };
      },
    };
    const checkpoint = async () => {
      if (++checks > 50) {
        stopped = true;
        throw Object.assign(new Error("STOP"), { status: 423 });
      }
    };
    const rels = Array.from({ length: 2_000 }, (_, i) => `f${i}.ts`);
    await expect(readMany(reader, rels, checkpoint)).rejects.toThrow("STOP");
    const settled = reads;
    await new Promise((r) => setTimeout(r, 50));
    expect(reads).toBe(settled); // rien ne lit plus une fois la main rendue
    expect(afterStop).toBeLessThanOrEqual(7); // seulement les lectures déjà en cours
    expect(reads).toBeLessThan(60);
  });

  it("numéros de ligne comme un éditeur : U+2028 et « \\r » seul ne comptent pas ; « E'…\\<saut>' » compte", () => {
    const ts = extractTypeScript("a.ts", `const s = "a\u2028b";\nexport function f() {}\n`);
    expect(sym(ts, "f")!.lineStart).toBe(2);
    const sql = extractSql("m.sql", "select E'a\\\nb';\ncreate function public.g() returns int as $$ select 1 $$ language sql;\n");
    expect(sym(sql, "public.g")!.lineStart).toBe(3);
  });

  it("ré-exports hostiles (« export * » en boucle et en éventail) : résolution bornée, rapide", async () => {
    const barrel = Array.from({ length: 60 }, () => 'export * from "./barrel";').join("\n");
    const r = await repo({ "src/barrel.ts": `${barrel}\nexport function real() {}\n`, "src/use.ts": 'import * as ns from "./barrel";\nexport function u() { ns.missing(); ns.real(); }\n' });
    const t0 = Date.now();
    expect(r.target("src/use.ts", "u", "ns.missing")).toBeNull();
    expect(r.target("src/use.ts", "u", "ns.real")).toBe("src/barrel.ts#real");
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it("alias d'export : « toString » ou « constructor » ne rencontrent jamais Object.prototype", async () => {
    const r = await repo({ "a.ts": "function toString() {}\nfunction constructor() {}\nexport { toString, constructor };\n", "b.ts": "import { toString, constructor } from './a';\nexport function g() { toString(); constructor(); }\n" });
    expect(r.target("b.ts", "g", "toString")).toBe("a.ts#toString");
    expect(r.target("b.ts", "g", "constructor")).toBe("a.ts#constructor");
  });

  it.skipIf(!PYTHON)("Python : BOM accepté ; import absolu jamais vers un homonyme d'un autre paquet ni la bibliothèque standard", async () => {
    const out = await extractPython([{ path: "bom.py", text: "\ufeffdef f():\n    return 1\n" }]);
    expect(out.get("bom.py")!.error).toBeUndefined();
    expect(out.get("bom.py")!.symbols.map((x) => x.local)).toContain("f");
    // Annotation coupée à 80 caractères : le littéral est masqué AVANT la coupe.
    const lit = await extractPython([{ path: "lit.py", text: `def k(x: Literal["${FAKE_SECRET}${FAKE_SECRET}${FAKE_SECRET}"]):\n    pass\n` }]);
    expect(JSON.stringify(lit.get("lit.py")!.symbols)).not.toContain("abcabc");
    const r = await repo({
      "backend/app/__init__.py": "",
      "backend/app/logging.py": "def getLogger(n):\n    return n\n",
      "backend/app/utils.py": "def helper():\n    pass\n",
      "tools/report.py": "import logging\nimport utils\ndef run():\n    logging.getLogger('x')\n    utils.helper()\n",
      "backend/app/sub/__init__.py": "",
      "backend/app/sub/job.py": "import utils\ndef go():\n    utils.helper()\n",
    });
    expect(r.target("tools/report.py", "run", "logging.getLogger")).toBeNull();
    expect(r.module("tools/report.py", "logging")).toBeNull();
    expect(r.target("tools/report.py", "run", "utils.helper")).toBeNull();
    // Dossier parent du fichier (script lancé depuis là) : accepté.
    expect(r.target("backend/app/sub/job.py", "go", "utils.helper")).toBe("backend/app/utils.py#helper");
  }, 60_000);

  it("masquage : URL d'import, accès cfg[\"…\"](), chemin de route Python, littéral long coupé dans un type", () => {
    expect(cleanSpecifier(`https://cdn.example.test/lib.js?apikey=${FAKE_SECRET}#x`)).toBe("https://cdn.example.test/lib.js");
    expect(cleanSpecifier(`pkg/${FAKE_SECRET}`)).not.toContain(FAKE_SECRET);
    expect(cleanSpecifier("@scope/pkg/sub")).toBe("@scope/pkg/sub");
    const ex = extractTypeScript("c.ts", `export function f(cfg: any) { cfg["${FAKE_SECRET}"](); cfg["run"](); cfg["media.review_required"](); cfg["a/b c"](); }\nexport function h(k: "${FAKE_SECRET}${FAKE_SECRET}${FAKE_SECRET}") {}\n`);
    expect(JSON.stringify(ex.refs)).not.toContain(FAKE_SECRET);
    // Nom d'événement gardé (pas une valeur) ; clé quelconque masquée.
    expect(ex.refs.map((r) => r.toName)).toEqual(expect.arrayContaining(["cfg.run", "cfg.media.review_required", "cfg.…"]));
    expect(JSON.stringify(ex.refs)).not.toContain("a/b c");
    expect(sym(ex, "h")!.signature).not.toContain("abcabc");
    const py = fromPython({ path: "r.py", lines: 2, symbols: [{ local: "hook", name: "hook", kind: "route_handler", lineStart: 1, lineEnd: 2, meta: { route: { method: "POST", path: `/hook/${FAKE_SECRET}?t=${FAKE_SECRET}` } } }], refs: [], imports: [] });
    expect(JSON.stringify(py.symbols)).not.toContain(FAKE_SECRET);
    expect(cleanText(`f(x: "it's a value ${FAKE_SECRET}")`, 300)).not.toContain(FAKE_SECRET);
  });

  it("exclusions : un « * » littéral dans un nom ne trompe plus le motif", () => {
    expect(wildcardMatch("service-account*.json", "service-account*x.json")).toBe(true);
    expect(wildcardMatch("*serviceaccount*.json", "*σserviceaccount.json")).toBe(true);
    expect(wildcardMatch("a*b", "a*b")).toBe(true);
    expect(wildcardMatch("a?c", "a*c")).toBe(true);
    expect(wildcardMatch("ab", "a*")).toBe(false);
    expect(new ExclusionList([]).match("keys/service-account*x.json")).not.toBeNull();
  });

  it("délai d'un lot Python proportionnel à sa taille (borné)", () => {
    expect(batchTimeoutMs(0)).toBe(15_000);
    expect(batchTimeoutMs(1024 * 1024)).toBe(45_720);
    expect(batchTimeoutMs(100 * 1024 * 1024)).toBe(90_000);
  });
});
