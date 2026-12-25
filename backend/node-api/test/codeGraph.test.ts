// CC LOT 4 — Code Knowledge Graph : tests unitaires (sans base). Rejeu des migrations, risques déclarés, définitions
// SQL actuelles, références du code vers les bases (RPC, tables, SQL écrit), fonctions locales et fabriques,
// chemins complets des API, analyse d'impact (liens certains puis par nom), paramètres de la route.
import { describe, expect, it } from "vitest";
import { languageFor } from "../src/projects/codeIndex/indexer";
import { extractPython } from "../src/projects/codeIndex/pyExtractor";
import { buildRepoContext, pickSqlDefinition, SymbolResolver, type IndexedFile, type SqlCanon } from "../src/projects/codeIndex/resolve";
import { extractSql } from "../src/projects/codeIndex/sqlExtractor";
import { looksLikeSql, sqlStringRefs } from "../src/projects/codeIndex/sqlLex";
import { extractTypeScript } from "../src/projects/codeIndex/tsExtractor";
import type { ExtractedRef, FileExtraction } from "../src/projects/codeIndex/types";
import { buildApiModel } from "../src/projects/graph/apiModel";
import { buildSourceModels, buildSqlCanon, exposedViaApi, functionRisk, policyRisk, sourceTokens, sqlStates, type MigrationInput, type PolicyModel } from "../src/projects/graph/dbModel";
import { impactOf, resolveTarget, type ProjectGraph } from "../src/projects/graph/graph";
import { parseImpactQuery } from "../src/routes/graph";

const MIG1 = `create table public.profiles (id uuid primary key, name text);
create table public.posts (id uuid primary key, author uuid references public.profiles(id), body text);
alter table public.posts enable row level security;
create policy "posts read" on public.posts for select to anon using (true);
create policy "posts write" on public.posts for insert to public with check (true);
create function public.can_see(p uuid) returns boolean language sql security definer as $$ select true from public.posts where id = p $$;
create function public.feed() returns setof posts language sql security definer set search_path = public as $$ select * from posts where can_see(id) $$;
create index posts_author_idx on public.posts (author);
create function public.old_fn() returns int language sql as $$ select 1 $$;
`;
const MIG2 = `create or replace function public.can_see(p uuid) returns boolean language sql security definer set search_path = public as $$ select exists(select 1 from public.posts where id = p) $$;
drop function if exists public.old_fn();
`;
const B1 = "backend1/database/base1-coeur/supabase/migrations";
const B2 = "backend1/database/base2-activite/migrations";

/** Arêtes « avant » (de → vers) déduites des arêtes entrantes, comme loadGraph. */
function outEdgesOf(edges: Record<string, { from: string; kind: string; line: number }[]>) {
  const out = new Map<string, { to: string; kind: string; line: number }[]>();
  for (const [to, list] of Object.entries(edges)) for (const e of list) out.set(e.from, [...(out.get(e.from) ?? []), { to, kind: e.kind, line: e.line }]);
  return out;
}

function migration(p: string, text: string): MigrationInput {
  return { repositoryId: "r1", repositoryName: "repo", path: p, sha256: null, ddl: extractSql(p, text).ddl ?? [] };
}

describe("bases : rejeu des migrations (jamais exécutées)", () => {
  const files = [migration(`${B1}/20260101000000_init.sql`, MIG1), migration(`${B1}/20260102000000_more.sql`, MIG2)];
  const [m] = buildSourceModels(files);

  it("tables, colonnes, clé étrangère, RLS, politiques, index, fonctions actuelles", () => {
    expect(m.name).toBe("base1-coeur");
    expect(m.kind).toBe("supabase");
    expect([...m.tables.keys()].sort()).toEqual(["public.posts", "public.profiles"]);
    const posts = m.tables.get("public.posts")!;
    expect(posts.rls).toBe(true);
    expect(posts.columns.map((c) => c.name)).toEqual(["id", "author", "body"]);
    expect(posts.fks.length).toBe(1);
    expect(m.policies.size).toBe(2);
    expect(m.indexes.size).toBe(1);
    // old_fn supprimée par la 2e migration ; can_see redéfinie (définition actuelle : 2e fichier).
    const fns = [...m.functions.values()];
    expect(fns.map((f) => f.name).sort()).toEqual(["can_see", "feed"]);
    expect(fns.find((f) => f.name === "can_see")!.def.path).toBe(`${B1}/20260102000000_more.sql`);
  });

  it("risques déclarés : règles explicites, jamais un score", () => {
    const canSeeOld = { ...m.functions.get([...m.functions.keys()].find((k) => k.startsWith("public.can_see"))!)!, searchPathSet: false };
    expect(functionRisk(m, canSeeOld)).toBe("risky"); // SECURITY DEFINER sans search_path
    const feed = [...m.functions.values()].find((f) => f.name === "feed")!;
    expect(feed.searchPathSet).toBe(true);
    expect(functionRisk(m, { ...feed, grants: new Set(["anon"]) })).toBe("review"); // appelable par un anonyme
    expect(functionRisk(m, { ...feed, securityDefiner: false })).toBe("unknown");
    expect(exposedViaApi({ kind: "postgres" }, feed)).toBeNull();
    expect(exposedViaApi({ kind: "supabase" }, { ...feed, grants: new Set(["service_role"]) })).toBe(false);
    const pol = (p: Partial<PolicyModel>): PolicyModel => ({ name: "p", table: "public.t", command: "SELECT", roles: ["anon"], permissive: true, using: "true", check: null, def: { repositoryId: "r1", path: "x", local: null, line: 1 }, ...p });
    expect(policyRisk(pol({ command: "INSERT", using: null, check: "(true)" }))).toBe("risky");
    expect(policyRisk(pol({}))).toBe("review");
    expect(policyRisk(pol({ roles: ["authenticated"] }))).toBe("unknown");
    expect(policyRisk(pol({ permissive: false, command: "INSERT", check: "true" }))).toBe("unknown");
  });

  it("état des définitions de l'index : actuelle, redéfinie, supprimée", () => {
    const syms = files.flatMap((f) => extractSql(f.path, f.path.endsWith("init.sql") ? MIG1 : MIG2).symbols.filter((s) => s.kind === "sql_function").map((s) => ({ repositoryId: "r1", path: f.path, local: s.local, kind: s.kind, sqlKind: (s.meta?.sql_kind as string) ?? null, qname: s.local, table: null })));
    const st = sqlStates([m], syms);
    const state = (p: string, name: string) => st.get(`r1\u0000${p}\u0000${syms.find((s) => s.path === p && s.local.endsWith(name))!.local}`);
    expect(state(`${B1}/20260101000000_init.sql`, "can_see")).toBe("superseded");
    expect(state(`${B1}/20260102000000_more.sql`, "can_see")).toBe("current");
    expect(state(`${B1}/20260101000000_init.sql`, "feed")).toBe("current");
    expect(state(`${B1}/20260101000000_init.sql`, "old_fn")).toBe("dropped");
  });
});

describe("définitions SQL : quelle base vise un appel", () => {
  const files = [migration(`${B1}/20260101000000_a.sql`, "create function public.refresh() returns int language sql as $$ select 1 $$;\n"), migration(`${B2}/20260101000000_b.sql`, "create function public.refresh() returns int language sql as $$ select 2 $$;\n")];
  const models = buildSourceModels(files);
  const canon: SqlCanon = buildSqlCanon(models, (d) => `${d.path}#${d.line}`);
  const defs = canon.functions.get("refresh")!;

  it("mots des dossiers de migrations", () => {
    expect(sourceTokens(B1)).toEqual(["backend1", "base1", "coeur"]);
    expect(defs.length).toBe(2);
  });
  it("corps SQL de la même base, puis indice de l'appel, sinon AMBIGU (jamais au hasard)", () => {
    expect(pickSqlDefinition(canon, defs, { repositoryId: "r1", path: `${B2}/20260201000000_c.sql` })!.path).toContain("base2-activite");
    expect(pickSqlDefinition(canon, defs, { repositoryId: "r1", path: "backend1/src/x.ts" }, "base1")!.path).toContain("base1-coeur");
    expect(pickSqlDefinition(canon, defs, { repositoryId: "r1", path: "backend1/src/x.ts" }, "base2as")!.path).toContain("base2-activite");
    expect(pickSqlDefinition(canon, defs, { repositoryId: "r1", path: "backend1/src/x.ts" })).toBeNull();
    expect(pickSqlDefinition(canon, [defs[0]], { repositoryId: "r1", path: "elsewhere.ts" })).toBe(defs[0]);
  });
});

describe("SQL écrit dans le code", () => {
  it("requêtes reconnues, appel de fonction sans FROM compris ; texte ordinaire ignoré", () => {
    expect(looksLikeSql("select public.suggest_items($1::uuid, $2::text)")).toBe(true);
    expect(looksLikeSql("SELECT p.id FROM posts p WHERE p.id = $1")).toBe(true);
    expect(looksLikeSql("Select the right option for you")).toBe(false);
    expect(sqlStringRefs("select public.suggest_items($1)", 1).calls.map((c) => c.name)).toEqual(["public.suggest_items"]);
    const s = sqlStringRefs("UPDATE likes SET n = n + 1 WHERE id IN (SELECT id FROM posts)", 3);
    expect(s.tables.map((t) => `${t.name}:${t.kind}`).sort()).toEqual(["likes:write", "posts:read"]);
  });
});

const refsOf = (ex: FileExtraction) => ex.refs.map((r) => `${r.from} -> ${r.toName} ${r.kind}${r.sql ? (r.sqlCandidate ? " sql?" : " sql") : ""}${r.table ? (r.tableCandidate ? " table?" : " table") : ""}${r.hint ? ` [${r.hint}]` : ""}`);

describe("TypeScript : appels vers les bases et routes", () => {
  const ex = extractTypeScript(
    "backend1/src/modules/posts/routes.ts",
    `import { base1Caller } from '../../core/base';
const SQL_FEED = \`SELECT p.id FROM posts p WHERE p.author = \${'a'}\`;
export const postsRoutes = async (app, { core }) => {
  const g = guards(core);
  const guard = g.auth(RATE_LIMITS.post);
  app.post('/posts', g.auth(RATE_LIMITS.post), async (req) => {
    await core.base1.rpc(token, 'create_post', { a: 1 });
    await core.base2.rpcService('svc_fn');
    await supabase.from('posts').select('*').eq('id', 1);
    await supabase.from('comments').insert({});
    await supabase.storage.from('media').upload('x');
    Array.from('abc');
    await db.query(SQL_FEED);
    await db.query('UPDATE likes SET n = n + 1 WHERE id = $1');
    await base1Caller(core, req)('item_visible', {});
  });
  app.get('/posts/:id', guard, async () => {});
  app.get('/open', g.open(), async () => {});
};`,
  );
  const refs = refsOf(ex);

  it("RPC certain (« .rpc »), candidat (autre nom), indice de base ; appelant rendu par un appel", () => {
    expect(refs).toContain("POST /posts -> create_post call sql [base1]");
    expect(refs).toContain("POST /posts -> svc_fn call sql? [base2]");
    expect(refs).toContain("POST /posts -> item_visible call sql? [base1caller]");
  });
  it("tables lues / écrites (« .from('t').select() »), hors Array.from et storage.from ; SQL en constante et en chaîne", () => {
    expect(refs).toContain("POST /posts -> posts read table? [supabase]");
    expect(refs).toContain("POST /posts -> comments write table? [supabase]");
    expect(refs.some((r) => /-> (media|abc) /.test(r))).toBe(false);
    expect(refs).toContain("SQL_FEED -> posts read table?");
    expect(refs).toContain("POST /posts -> SQL_FEED reference");
    expect(refs).toContain("POST /posts -> likes write table?");
  });
  it("authentification déclarée par les gardes (variable comprise), jamais devinée", () => {
    const route = (name: string) => ex.symbols.find((s) => s.local === name)!.meta!.route as Record<string, unknown>;
    expect(route("POST /posts")).toMatchObject({ method: "POST", path: "/posts", auth: true, rate_limited: true });
    expect(route("GET /posts/:id")).toMatchObject({ auth: true });
    expect(route("GET /open")).toMatchObject({ auth: false });
  });
  it("les options d'une route (gardes) sont des dépendances de son gestionnaire", () => {
    expect(refs).toContain("POST /posts -> g.auth call");
  });
});

describe("TypeScript : fonctions locales, fabriques, instances", () => {
  const svc = extractTypeScript(
    "src/messaging/service.ts",
    `export function createMailer(core) {
  const helper = (x) => core.base1.rpc(x, 'item_visible', {});
  function openDirect(me) { return helper(me); }
  if (!core) return { state: 'gone' };
  return {
    openDirect,
    async send(me) { return core.base1.rpc(me, 'item_visible', {}); },
    list: async () => [1].map((x) => ({ inner: () => x })),
  };
}`,
  );
  const routes = extractTypeScript(
    "src/messaging/routes.ts",
    `import { createMailer } from './service';
import { Repo } from './repo';
export const votesRoutes = async (app, { core }) => {
  const svc = createMailer(core);
  const repo = new Repo();
  const as = base1Caller(core, req);
  const call = <T>(fn: string, a: unknown) => core.base1.rpcService<T>(fn, a);
  const requireReadable = async (t) => core.base1.rpc(t, 'item_visible', {});
  app.put('/votes', async (req) => {
    await requireReadable(req.t);
    await svc.send(1);
    await repo.find(1);
    await call('notify_turn_event', {});
    return later();
  });
  app.get('/x', { preHandler: requireReadable }, async () => {});
  function later() { return 1; }
};`,
  );

  it("méthodes rendues par une fabrique et fonctions locales : symboles enfants de leur conteneur", () => {
    const locals = svc.symbols.map((s) => `${s.kind} ${s.local} <${s.parent}>`);
    expect(locals).toEqual(expect.arrayContaining(["function createMailer.helper <createMailer>", "function createMailer.openDirect <createMailer>", "method createMailer.send <createMailer>", "method createMailer.list <createMailer>"]));
    expect(locals.some((l) => l.includes("inner"))).toBe(false); // objet d'une fonction imbriquée : pas la fabrique
    expect(refsOf(svc)).toContain("createMailer.send -> item_visible call sql [base1]");
  });
  it("appels d'une fonction locale (hissée ou non), d'une instance ou du résultat d'une fabrique, d'une enveloppe RPC", () => {
    const r = refsOf(routes);
    expect(r).toContain("PUT /votes -> votesRoutes.requireReadable call");
    expect(r).toContain("PUT /votes -> votesRoutes.later call");
    expect(r).toContain("PUT /votes -> createMailer.send call");
    expect(r).toContain("PUT /votes -> Repo.find call");
    expect(r).toContain("PUT /votes -> notify_turn_event call sql? [base1]");
    expect(r).toContain("GET /x -> votesRoutes.requireReadable reference");
    expect(r).toContain("votesRoutes.requireReadable -> item_visible call sql [base1]");
  });
});

/** Mini-dépôt : extraction, identifiants déterministes, résolution. */
async function repo(files: Record<string, string>) {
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
  const resolver = new SymbolResolver(new Map([["r1", buildRepoContext(indexed, [])]]), indexed);
  const byPath = new Map(indexed.map((f) => [f.path, f]));
  const resolveRef = (p: string, pick: (r: ExtractedRef) => boolean) => {
    const f = byPath.get(p)!;
    const ref = f.extraction!.refs.find(pick);
    if (!ref) throw new Error(`référence absente dans ${p}`);
    return resolver.resolve(f, ref);
  };
  return { indexed, resolver, resolveRef };
}

describe("résolution : fonctions locales et méthodes de fabrique", () => {
  it("« plugin.aide » et « fabrique.m » (importée) sont résolus vers leur symbole", async () => {
    const r = await repo({
      "src/service.ts": "export function createSvc(core) { return { send() { return 1; } }; }\n",
      "src/routes.ts": "import { createSvc } from './service';\nexport const plugin = async (app) => {\n  const svc = createSvc(1);\n  const aide = () => 1;\n  app.get('/a', async () => { aide(); return svc.send(); });\n};\n",
    });
    expect(r.resolveRef("src/routes.ts", (x) => x.toName === "plugin.aide")).toBe("src/routes.ts#plugin.aide");
    expect(r.resolveRef("src/routes.ts", (x) => x.toName === "createSvc.send")).toBe("src/service.ts#createSvc.send");
  });

  it("Python : type d'une variable locale (annotation, constructeur, retour annoté d'une méthode du module)", async () => {
    const r = await repo({
      "app/service.py": "class RankingService:\n    async def page(self, n):\n        return n\n",
      "app/routes.py": [
        "from typing import Protocol",
        "from fastapi import APIRouter, Request",
        "from .service import RankingService",
        "class Provider(Protocol):",
        "    async def ranking_service(self) -> RankingService: ...",
        'router = APIRouter(prefix="/internal/rank")',
        '@router.post("/top")',
        "async def top_items(request: Request):",
        "    provider: Provider = request.app.state.services",
        "    service = await provider.ranking_service()",
        "    x = RankingService()",
        "    x = other()",
        "    x.page(2)",
        "    return await service.page(1)",
        "",
      ].join("\n"),
    });
    expect(r.resolveRef("app/routes.py", (x) => x.toName === "RankingService.page")).toBe("app/service.py#RankingService.page");
    expect(r.resolveRef("app/routes.py", (x) => x.toName === "Provider.ranking_service")).toBe("app/routes.py#Provider.ranking_service");
    // Variable réaffectée avec un autre type : jamais devinée.
    expect(r.indexed.find((f) => f.path === "app/routes.py")!.extraction!.refs.some((x) => x.toName === "x.page")).toBe(true);
  });
});

describe("API : chemins complets (montages, préfixes) et authentification", () => {
  it("Fastify (plugin écrit sur place sous /v1) et FastAPI (préfixe du routeur, dépendances)", async () => {
    const r = await repo({
      "backend1/src/app.ts": "import { postsRoutes } from './posts';\nexport async function buildApp(app) {\n  await app.register(async (v1) => {\n    await v1.register(postsRoutes, core);\n  }, { prefix: '/v1' });\n}\n",
      "backend1/src/posts.ts": "export const postsRoutes = async (app, { core }) => {\n  const g = guards(core);\n  app.get('/posts/:id', g.open(), async () => 1);\n  app.post('/posts', g.auth(RATE_LIMITS.post), async () => 1);\n};\n",
      "backend2/app/main.py": "from fastapi import FastAPI\nfrom .rank import router as rank_router\napp = FastAPI()\napp.include_router(rank_router)\n",
      "backend2/app/rank.py": 'from fastapi import APIRouter, Depends\nrouter = APIRouter(prefix="/internal/rank", dependencies=[Depends(require_internal_key)])\n@router.post("/top")\nasync def top_items():\n    return 1\n',
    });
    const api = buildApiModel(r.indexed, r.resolver, [
      { id: "c1", name: "api-node", repositoryId: "r1", path: "backend1" },
      { id: "c2", name: "intelligence", repositoryId: "r1", path: "backend2" },
    ]);
    const eps = api.endpoints.map((e) => `${e.service} ${e.method} ${e.path} auth=${e.auth}`).sort();
    expect(eps).toEqual(["api-node GET /v1/posts/:id auth=false", "api-node POST /v1/posts auth=true", "intelligence POST /internal/rank/top auth=true"]);
    expect(api.stats.mounts_resolved).toBe(api.stats.mounts);
  });
});

// --- analyse d'impact (graphe construit à la main) ---------------------------------------------------------------

function graph(): ProjectGraph {
  const files = [
    { path: "db/migrations/1_init.sql", language: "sql", repository: "repo", test: false },
    { path: "src/repo.py", language: "python", repository: "repo", test: false },
    { path: "src/service.py", language: "python", repository: "repo", test: false },
    { path: "src/routes.py", language: "python", repository: "repo", test: false },
    { path: "tests/test_service.py", language: "python", repository: "repo", test: true },
    { path: "db/migrations/0_old.sql", language: "sql", repository: "repo", test: false },
  ];
  const n = (id: string, kind: string, qualified: string, file: number, extra: Partial<{ sqlKind: string; sqlState: string; table: string }> = {}) => [id, { id, kind, name: qualified.split(".").pop()!, qualified, line: 1, lineEnd: 9, file, sqlKind: extra.sqlKind ?? null, sqlState: extra.sqlState ?? null, table: extra.table ?? null }] as const;
  const nodes = new Map([
    n("fn", "sql_function", "public.can_see", 0, { sqlKind: "function", sqlState: "current" }),
    n("fnOld", "sql_function", "public.can_see", 5, { sqlKind: "function", sqlState: "superseded" }),
    n("feed", "sql_function", "public.feed", 0, { sqlKind: "function", sqlState: "current" }),
    n("proto", "class", "ContentRepository", 1),
    n("protoM", "method", "ContentRepository.viewer", 1),
    n("pg", "class", "PgRepo", 1),
    n("pgM", "method", "PgRepo.viewer", 1),
    n("svcM", "method", "Service.build", 2),
    n("handler", "route_handler", "top_items", 3),
    n("t1", "function", "test_build", 4),
  ]);
  const edges: Record<string, { from: string; kind: string; line: number }[]> = {
    fn: [{ from: "feed", kind: "call", line: 1 }, { from: "fnOld", kind: "call", line: 1 }, { from: "pgM", kind: "call", line: 3 }],
    svcM: [{ from: "handler", kind: "call", line: 2 }, { from: "t1", kind: "call", line: 2 }],
  };
  const codeNames = new Map<string, string[]>([["viewer", ["protoM", "pgM"]], ["build", ["svcM"]], ["contentrepository", ["proto"]], ["pgrepo", ["pg"]], ["top_items", ["handler"]]]);
  return {
    projectId: "p",
    version: "v",
    loadedMs: 0,
    nodes,
    files,
    inEdges: new Map(Object.entries(edges)),
    outEdges: outEdgesOf(edges),
    byName: new Map([["viewer", [{ from: "svcM", kind: "call", line: 5, toName: "self.content.viewer", targetKind: null }]]]),
    endpoints: new Map([["handler", [{ method: "POST", path: "/internal/rank/top", service: "intelligence", auth: true }]]]),
    tables: [],
    functions: [{ id: "dbf", name: "can_see", schema: "public", args: "uuid", source: "base1-coeur", def: "fn", risk: "unknown", exposed: true, securityDefiner: true }],
    policies: [],
    triggers: [],
    relations: [],
    codeNames,
    bases: new Map(),
    declarations: new Set(["protoM"]),
    classes: new Map([["1\u0000ContentRepository", "proto"], ["1\u0000PgRepo", "pg"]]),
  };
}

describe("analyse d'impact", () => {
  it("fonction SQL : appelants SQL et code certains, historique jamais traversé", () => {
    const g = graph();
    const { target } = resolveTarget(g, { kind: "function", name: "can_see", source: "base1" });
    const r = impactOf(g, target!);
    expect(r.sql_functions.map((x) => x.label)).toEqual(["function public.feed"]);
    expect(r.direct.map((x) => x.label).sort()).toEqual(["PgRepo.viewer", "function public.feed"]);
    expect(r.history).toBe(1);
    expect(r.endpoints).toEqual([]); // l'appel « self.content.viewer » n'est suivi par nom que depuis la cible
  });

  it("méthode : lien par nom (déclaration d'un protocole écartée), endpoint marqué incertain, tests à part", () => {
    const g = graph();
    const { target } = resolveTarget(g, { kind: "function", name: "PgRepo.viewer" });
    const r = impactOf(g, target!);
    expect(r.stats.by_name_links).toBe(1);
    expect(r.direct.map((x) => `${x.label}${x.certain ? "" : "?"}`)).toEqual(["Service.build?"]);
    expect(r.endpoints.map((e) => `${e.method} ${e.path} ${e.certain ? "certain" : "par nom"} via ${e.via.join(" < ")}`)).toEqual(["POST /internal/rank/top par nom via Service.build"]);
    expect(r.tests.map((x) => x.label)).toEqual(["test_build"]);
    expect(r.direct.some((x) => x.label === "test_build")).toBe(false);
  });

  it("deux implémentations sans lien de classe : aucun lien par nom (jamais au hasard)", () => {
    const g = graph();
    g.declarations.clear();
    const { target } = resolveTarget(g, { kind: "function", name: "PgRepo.viewer" });
    const r = impactOf(g, target!);
    expect(r.stats.by_name_links).toBe(0);
    expect(r.endpoints).toEqual([]);
  });

  it("nom ambigu : la liste des candidats est rendue", () => {
    const { target, candidates } = resolveTarget(graph(), { kind: "function", name: "viewer" });
    expect(target).toBeNull();
    expect(candidates.map((c) => c.label).sort()).toEqual(["ContentRepository.viewer", "PgRepo.viewer"]);
  });
});

describe("route d'impact : paramètres validés", () => {
  it("accepte nom, sorte, base, fichier, ligne ; refuse le reste", () => {
    expect(parseImpactQuery({ name: "item_visible", kind: "function", source: "base1", line: "17" })).toEqual({ name: "item_visible", kind: "function", source: "base1", line: 17 });
    expect(parseImpactQuery({ name: "x", sql: "drop" })).toMatch(/inconnu/);
    expect(parseImpactQuery({ name: "x", kind: "view" })).toMatch(/kind/);
    expect(parseImpactQuery({ name: "x", line: "0" })).toMatch(/line/);
    expect(parseImpactQuery({ symbol: "not-a-uuid" })).toMatch(/symbol/);
    expect(parseImpactQuery({ kind: "table" })).toMatch(/requis/);
    expect(parseImpactQuery({ name: "x\u0000y" })).toMatch(/name/);
  });
});

// --- corrections issues des trois relectures (CC LOT 4) -------------------------------------------------------------

describe("relectures : SQL écrit dans le code", () => {
  it("temps borné sur des commentaires en série ; prose écartée, requêtes gardées", () => {
    const t0 = Date.now();
    for (let i = 0; i < 50; i++) looksLikeSql(`${"/**/".repeat(40)}${"x".repeat(500)}`);
    looksLikeSql(`/*${"*".repeat(5_000)}`);
    looksLikeSql(`${"-- c\n".repeat(2_000)}SELECT 1`);
    expect(Date.now() - t0).toBeLessThan(1_000);
    for (const prose of ["Delete from favorites", "Insert into playlist failed", "With love from friends", "Update from server", "Merge into one account"]) expect(looksLikeSql(prose)).toBe(false);
    expect(looksLikeSql("/* q */ DELETE FROM favorites WHERE id = $1")).toBe(true);
    expect(looksLikeSql("delete from favorites where id = $1")).toBe(true);
    expect(looksLikeSql("INSERT INTO playlist (id) VALUES ($1)")).toBe(true);
    expect(looksLikeSql("with x as (select 1) select * from x")).toBe(true);
  });
});

describe("relectures : portée lexicale TypeScript", () => {
  const ex = extractTypeScript(
    "src/plugin.ts",
    `import { createSvc } from './svc';
export const plugin = async (app, core) => {
  const svc = createSvc(core);
  if (core) {
    const helper = () => 1;
    helper();
  }
  app.get('/a', async () => {
    helper();
    svc.ping();
  });
  app.get('/b', async (svc, helper) => {
    svc.ping();
    helper();
  });
  app.get('/c', { preHandler: requireAuthor }, async () => {});
  function requireAuthor() { return 1; }
  const notify = (userId) => core.base1.rpc('notify_user', userId);
  notify('abc_def');
  const relay = (fn, a) => core.base1.rpcService(fn, a);
  relay('game_turn', {});
  {
    const relay = (x) => x;
    relay('not_sql');
  }
};`,
  );
  const r = refsOf(ex);

  it("fonction locale d'un bloc : visible dans ce bloc seulement", () => {
    expect(r).toContain("plugin -> plugin.helper call");
    expect(r).toContain("GET /a -> helper call");
    expect(r).not.toContain("GET /a -> plugin.helper call");
  });
  it("un paramètre masque une instance ou une fonction locale de même nom", () => {
    expect(r).toContain("GET /a -> createSvc.ping call");
    expect(r).not.toContain("GET /b -> createSvc.ping call");
    expect(r).not.toContain("GET /b -> plugin.helper call");
  });
  it("fonction hissée passée en valeur avant sa déclaration", () => {
    expect(r).toContain("GET /c -> plugin.requireAuthor reference");
  });
  it("enveloppe RPC : jamais quand le RPC nomme déjà sa fonction ; masquée par une déclaration plus proche", () => {
    expect(r).toContain("plugin.notify -> notify_user call sql [base1]");
    expect(r.some((x) => x.includes("abc_def"))).toBe(false);
    expect(r).toContain("plugin -> game_turn call sql? [base1]");
    expect(r.some((x) => x.includes("not_sql"))).toBe(false);
  });
});

describe("relectures : résolution et types", () => {
  it("Python : variable reliée par une boucle, un with ou un déballage : type oublié", async () => {
    const r = await repo({
      "app/service.py": "class Service:\n    def page(self):\n        return 1\n",
      "app/routes.py": [
        "from .service import Service",
        "def a(items):",
        "    s = Service()",
        "    for s in items:",
        "        s.page()",
        "def b(ctx):",
        "    t = Service()",
        "    with ctx as t:",
        "        t.page()",
        "def c(pair):",
        "    u = Service()",
        "    u, v = pair",
        "    u.page()",
        "def d():",
        "    w = Service()",
        "    w.page()",
        "",
      ].join("\n"),
    });
    const refs = r.indexed.find((f) => f.path === "app/routes.py")!.extraction!.refs.map((x) => `${x.from} -> ${x.toName}`);
    expect(refs).toEqual(expect.arrayContaining(["a -> s.page", "b -> t.page", "c -> u.page", "d -> Service.page"]));
    expect(refs.filter((x) => x.endsWith("Service.page"))).toEqual(["d -> Service.page"]);
  });

  it("table d'un autre schéma (« auth.users ») : jamais la table publique de même nom", async () => {
    const r = await repo({
      "db/migrations/20260101000000_a.sql": "create table public.users (id uuid primary key);\n",
      "src/a.ts": "export async function f(db) {\n  await db.query('SELECT id FROM auth.users WHERE id = $1');\n  await db.query('SELECT id FROM users WHERE id = $1');\n}\n",
    });
    expect(r.resolveRef("src/a.ts", (x) => x.toName === "auth.users")).toBeNull();
    expect(r.resolveRef("src/a.ts", (x) => x.toName === "users")).not.toBeNull();
  });
});

describe("relectures : API (routeurs imbriqués, dépendances)", () => {
  it("Express : routeur monté dans un routeur ; FastAPI : include_router en chaîne ; session ≠ authentification", async () => {
    const r = await repo({
      "web/src/users.ts": "import { Router } from 'express';\nexport const router = Router();\nrouter.get('/:id', (req, res) => res.json(1));\n",
      "web/src/api.ts": "import { Router } from 'express';\nimport { router as users } from './users';\nexport const api = Router();\napi.use('/users', users);\n",
      "web/src/app.ts": "import express from 'express';\nimport { api } from './api';\nconst app = express();\napp.use('/api', api);\n",
      "svc/app/main.py": 'from fastapi import FastAPI\nfrom .v1 import api\napp = FastAPI()\napp.include_router(api, prefix="/v1")\n',
      "svc/app/v1.py": 'from fastapi import APIRouter\nfrom .items import router as items_router\napi = APIRouter()\napi.include_router(items_router, prefix="/items")\n',
      "svc/app/items.py": 'from fastapi import APIRouter, Depends\nrouter = APIRouter()\n@router.get("/{id}")\nasync def get_item(id: int, session = Depends(get_session)):\n    return 1\n',
    });
    const api = buildApiModel(r.indexed, r.resolver, [
      { id: "c1", name: "web", repositoryId: "r1", path: "web" },
      { id: "c2", name: "svc", repositoryId: "r1", path: "svc" },
    ]);
    const eps = api.endpoints.map((e) => `${e.service} ${e.method} ${e.path} auth=${e.auth}`).sort();
    expect(eps).toEqual(["svc GET /v1/items/{id} auth=null", "web GET /api/users/:id auth=null"]);
  });

  it("montages en chaîne et en cycle : préfixes bornés, temps borné", async () => {
    const files: Record<string, string> = {};
    const N = 24;
    for (let i = 0; i < N; i++) files[`src/r${i}.ts`] = `import { p${i + 1} } from './r${i + 1}';\nimport { p0 } from './r0';\nexport const p${i} = async (app) => {\n  await app.register(p${i + 1}, { prefix: '/a' });\n  await app.register(p${i + 1}, { prefix: '/b' });\n  await app.register(p0, { prefix: '/c' });\n};\n`;
    files[`src/r${N}.ts`] = `export const p${N} = async (app) => {\n  app.get('/leaf', async () => 1);\n};\n`;
    const r = await repo(files);
    const t0 = Date.now();
    const api = buildApiModel(r.indexed, r.resolver, [{ id: "c1", name: "s", repositoryId: "r1", path: "src" }]);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(api.endpoints.length).toBeGreaterThan(0);
    expect(api.endpoints.length).toBeLessThanOrEqual(10);
  });
});

describe("relectures : rejeu des migrations", () => {
  it("SET SCHEMA déplace les index ; clé étrangère sans nom → nom par défaut ; nom inutilisable écarté", () => {
    const [m] = buildSourceModels([
      migration(
        `${B1}/20260101000000_a.sql`,
        `create table public.a (id uuid primary key);
create table public.b (id uuid primary key, a_id uuid references public.a(id));
alter table public.b add column a2 uuid;
alter table public.b add foreign key (a2) references public.a(id);
create index b_a_idx on public.b (a_id);
create schema archive;
alter table public.b set schema archive;
drop index archive.b_a_idx;
create table "." (id int);
`,
      ),
    ]);
    expect([...m.tables.keys()].sort()).toEqual(["archive.b", "public.a"]);
    expect(m.tables.get("archive.b")!.fks.map((f) => f.name).sort()).toEqual(["b_a2_fkey", "b_a_id_fkey"]);
    expect(m.indexes.size).toBe(0);
    expect(m.stats.unmodelled.invalid_name).toBe(1);
  });
});

describe("relectures : analyse d'impact", () => {
  it("fonction libre du code : aucun lien par nom ; fonction SQL : seulement des appels SQL", () => {
    const g = graph();
    g.nodes.set("free", { id: "free", kind: "function", name: "viewer2", qualified: "viewer2", line: 1, lineEnd: 2, file: 2, sqlKind: null, sqlState: null, table: null });
    g.codeNames.set("viewer2", ["free"]);
    g.byName.set("viewer2", [{ from: "handler", kind: "call", line: 3, toName: "viewer2", targetKind: null }]);
    g.byName.set("can_see", [
      { from: "handler", kind: "call", line: 4, toName: "can_see", targetKind: null },
      { from: "svcM", kind: "call", line: 6, toName: "can_see", targetKind: "sql_function" },
    ]);
    const free = resolveTarget(g, { kind: "function", name: "viewer2" }).target!;
    expect(impactOf(g, free).stats.by_name_links).toBe(0);
    const fn = resolveTarget(g, { kind: "function", name: "can_see", source: "base1" }).target!;
    const r = impactOf(g, fn);
    expect(r.direct.map((x) => x.label)).toContain("Service.build");
    expect(r.direct.map((x) => x.label)).not.toContain("top_items");
  });

  it("base demandée sans la fonction : candidats d'une autre base signalés", () => {
    const g = graph();
    g.bases = new Map();
    const res = resolveTarget(g, { kind: "function", name: "can_see", source: "base2" });
    expect(res.target).toBeNull();
    expect(res.note).toBe("other_source");
    expect(res.candidates.length).toBeGreaterThan(0);
  });
});
