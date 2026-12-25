// CC LOT 4 — Code Knowledge Graph sur un VRAI Postgres (base de test soulbah_test) : bases relevées par REJEU des
// migrations (jamais exécutées, aucune connexion : authorized = false, environnement LOCAL), risques déclarés,
// endpoints à chemin complet, usages de tables, analyse d'impact par la route, réindexation sans écriture, droits
// (admin ; clé agent et compte sans rôle refusés), canari absent du graphe, audit en compteurs, dépôt archivé :
// plus rien de visible. Projet de test dédié (« cc04-test »). JWT simulé (x-test-user) ; le reste est réel.
// Sauté sans TEST_DATABASE_URL.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { retireRepositories } from "../helpers/retireRepositories";

const DB_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const RUN = DB_URL !== "";
const SUPER = "a0000000-0000-4000-8000-0000000000e1";
const ADMIN = "a0000000-0000-4000-8000-0000000000e2";
const PLAIN = "a0000000-0000-4000-8000-0000000000e3";
const USERS = [SUPER, ADMIN, PLAIN];
const SLUG = "cc04-test";
const CANARY = "CANARI_SECRET_cc04_graphe_jamais_lu";
const FIXTURES = path.join(process.cwd(), ".test-tmp");
if (RUN) {
  process.env.DATABASE_URL = DB_URL;
  process.env.DATABASE_SSL = "false";
  process.env.PG_SSL_CA = "";
  process.env.SOULBAH_ENV = "test";
  process.env.HOST = "127.0.0.1";
  process.env.AUTH_MODE = "dev-local";
  process.env.DEV_LOCAL_TOKEN = randomBytes(32).toString("hex");
  process.env.DEV_LOCAL_USER_ID = SUPER;
  process.env.SOULBAH_APPROVAL_SECRET = randomBytes(32).toString("hex");
  process.env.IA_SERVICE_URL = "http://127.0.0.1:9";
  process.env.SOULBAH_TRUSTED_CORE_KEY = randomBytes(32).toString("base64");
}

vi.mock("../../src/auth.js", async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return {
    ...orig,
    requireUser: async (request: { headers: Record<string, unknown>; user?: unknown }, reply: { status: (n: number) => { send: (b: unknown) => Promise<unknown> } }) => {
      const u = request.headers["x-test-user"];
      if (typeof u !== "string" || !u) {
        await reply.status(401).send({ error: "Non authentifié" });
        return;
      }
      request.user = { id: u, email: `${u.slice(-2)}@cc04.test` };
    },
  };
});

type Row = Record<string, unknown>;
type Pool = { query: (sql: string, values?: unknown[]) => Promise<{ rows: Row[]; rowCount: number | null }>; end: () => Promise<void> };

const MIG = "backend1/database/base1-coeur/supabase/migrations";
/** Dépôt factice : une base Supabase (deux migrations), une API Fastify montée sous /v1, une API FastAPI, un test. */
const CODE: Record<string, string> = {
  "package.json": JSON.stringify({ name: "fixture-cc04", version: "1.0.0", private: true }),
  [`${MIG}/20260101000000_init.sql`]: [
    "create table public.profiles (id uuid primary key, name text);",
    "create table public.posts (id uuid primary key, author uuid references public.profiles(id), body text);",
    "alter table public.posts enable row level security;",
    'create policy "posts open write" on public.posts for insert to public with check (true);',
    "create function public.can_see(p uuid) returns boolean language sql security definer as $$ select true from public.posts where id = p $$;",
    "create function public.feed() returns setof posts language sql stable as $$ select * from public.posts where public.can_see(id) $$;",
    "create function public.touch() returns trigger language plpgsql as $$ begin return new; end $$;",
    "create trigger posts_touch before update on public.posts for each row execute function public.touch();",
    "create function public.legacy(p uuid) returns boolean language sql as $$ select public.can_see(p) $$;",
    "",
  ].join("\n"),
  [`${MIG}/20260102000000_more.sql`]: "create or replace function public.can_see(p uuid) returns boolean language sql security definer as $$ select exists(select 1 from public.posts where id = p) $$;\ndrop function public.legacy(uuid);\n",
  "backend1/src/app.ts": "import { postsRoutes } from './posts';\nexport async function buildApp(app, core) {\n  await app.register(async (v1) => {\n    await v1.register(postsRoutes, core);\n  }, { prefix: '/v1' });\n}\n",
  "backend1/src/posts.ts": [
    "export const postsRoutes = async (app, { core }) => {",
    "  const g = guards(core);",
    "  const visible = (t: string, id: string) => core.base1.rpc(t, 'can_see', { p: id });",
    "  app.get('/feed', g.open(), async (req) => core.base1.rpc(req.t, 'feed', {}));",
    "  app.post('/posts/:id/like', g.auth(RATE_LIMITS.like), async (req) => {",
    "    await visible(req.t, req.params.id);",
    "    return supabase.from('posts').select('id');",
    "  });",
    "  app.get('/profiles', g.open(), async () => supabase.from('profiles').select('*'));",
    "};",
    "",
  ].join("\n"),
  "backend1/src/posts.test.ts": "import { postsRoutes } from './posts';\nit('monte', () => { postsRoutes({}, { core: {} }); });\n",
  "backend2/app/__init__.py": "",
  "backend2/app/main.py": "from fastapi import FastAPI\nfrom .rank import router as rank_router\napp = FastAPI()\napp.include_router(rank_router)\n",
  "backend2/app/rank.py": 'from fastapi import APIRouter, Depends\nSQL_FEED = "select public.feed()"\nrouter = APIRouter(prefix="/internal/rank", dependencies=[Depends(require_internal_key)])\n\n@router.post("/top")\nasync def top_items(db=Depends(get_db)):\n    return await db.fetch(SQL_FEED)\n',
};
const SECRETS = [".env", "backend1/.env.local", "config/secrets.json", `${MIG}/.env`];

describe.skipIf(!RUN)("Code Knowledge Graph (CC LOT 4) sur Postgres réel", () => {
  let app: FastifyInstance;
  let pool: Pool;
  let admin: import("pg").Client;
  let totpLib: typeof import("../../src/trustedCore/totp");
  let pythonAvailable = false;
  const secrets: Record<string, string> = {};
  const lastStep = new Map<string, number>();
  const tokens: Record<string, string> = {};
  const ip: Record<string, string> = { [SUPER]: "127.0.0.51", [ADMIN]: "127.0.0.52", [PLAIN]: "127.0.0.53" };
  let root = "";
  let auditSeq0 = 0;
  let projectId = "";
  let calls = 0;

  function nextCode(user: string): string {
    const secret = totpLib.base32Decode(secrets[user])!;
    const cur = totpLib.timeStep(Date.now() / 1000);
    const step = Math.max(cur, (lastStep.get(user) ?? -1) + 1);
    if (step > cur + 1) throw new Error("test : plus de deux codes TOTP dans le même pas de 30 s");
    lastStep.set(user, step);
    return totpLib.hotp(secret, step);
  }
  const as = (user: string) => ({ "x-test-user": user, "x-admin-session": tokens[user] ?? "" });
  const index = () => app.inject({ method: "POST", url: `/api/admin/projects/${SLUG}/code/index`, headers: as(ADMIN), remoteAddress: `127.0.4.${++calls}`, payload: {} });
  const get = (url: string, headers: Record<string, string> = as(ADMIN)) => app.inject({ method: "GET", url: `/api/admin/projects/${SLUG}/graph${url}`, headers });
  const impact = (qs: string) => get(`/impact?${qs}`);

  async function unlocked(fn: (c: { query: Pool["query"] }) => Promise<unknown>) {
    const c = await (pool as unknown as { connect: () => Promise<{ query: Pool["query"]; release: () => void }> }).connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('soulbah.trusted_core', 'unlocked', true), set_config('soulbah.actor', 'test:cc04', true), set_config('soulbah.change_reason', 'tests CC LOT 4', true)");
      await fn(c);
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  function writeFixture(rel: string, content: string) {
    const full = path.join(root, ...rel.split("/"));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }

  beforeAll(async () => {
    ({ pool } = (await import("../../src/db")) as unknown as { pool: Pool });
    const db = (await import("../../src/db")) as unknown as { initDb: () => Promise<void> };
    await db.initDb();
    totpLib = await import("../../src/trustedCore/totp");
    pythonAvailable = !!(await (await import("../../src/projects/codeIndex/pyExtractor")).findPython());
    const { bootstrapAdmin } = await import("../../src/trustedCore/bootstrap");
    const { buildApp } = await import("../../src/app");
    app = await buildApp({ mediaDir: path.join(os.tmpdir(), "soulbah-pg-cc04-media") });
    const pg = (await import("pg")).default;
    admin = new pg.Client({ connectionString: DB_URL });
    await admin.connect();
    auditSeq0 = Number((await pool.query("SELECT coalesce(max(seq), 0) AS s FROM soulbah.audit_logs")).rows[0].s);
    await pool.query("INSERT INTO soulbah.projects (slug, name, kind, description) VALUES ($1, 'Projet de test CC LOT 4', 'other', 'tests d''intégration du Code Knowledge Graph') ON CONFLICT (slug) DO NOTHING", [SLUG]);
    projectId = String((await pool.query("SELECT id FROM soulbah.projects WHERE slug = $1", [SLUG])).rows[0].id);
    await retireRepositories(pool, projectId);
    await unlocked((c) => c.query("DELETE FROM soulbah.principal_roles WHERE principal_type = 'user' AND principal_id = ANY($1::uuid[])", [USERS]));
    for (const u of USERS) await pool.query("INSERT INTO auth.users (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [u, `${u.slice(-2)}@cc04.test`]);
    await pool.query("DELETE FROM soulbah.admin_credentials WHERE user_id = ANY($1::uuid[])", [USERS]);
    secrets[SUPER] = (await bootstrapAdmin(admin, { userId: SUPER, role: "super_admin", actor: "console:test-cc04" })).secretBase32;
    await unlocked((c) => c.query("INSERT INTO soulbah.principal_roles (principal_type, principal_id, role_id) SELECT 'user', $1, id FROM soulbah.roles WHERE name = 'admin'", [ADMIN]));
    secrets[ADMIN] = (await bootstrapAdmin(admin, { userId: ADMIN, actor: "console:test-cc04" })).secretBase32;
    for (const u of [SUPER, ADMIN]) {
      const r = await app.inject({ method: "POST", url: "/api/admin/session", headers: { "x-test-user": u }, remoteAddress: ip[u], payload: { code: nextCode(u) } });
      expect(r.statusCode, r.body).toBe(201);
      tokens[u] = r.json().token;
    }
    fs.mkdirSync(FIXTURES, { recursive: true });
    root = fs.mkdtempSync(path.join(FIXTURES, "cc04-graph-"));
    for (const [rel, content] of Object.entries(CODE)) writeFixture(rel, content);
    for (const rel of SECRETS) writeFixture(rel, `${CANARY}=1\n`);
    const add = await app.inject({ method: "POST", url: `/api/admin/projects/${SLUG}/repositories`, headers: as(SUPER), payload: { name: "fixture", location: root, reason: "tests CC LOT 4" } });
    expect(add.statusCode, add.body).toBe(201);
  }, 120_000);

  afterAll(async () => {
    try {
      if (projectId) await retireRepositories(pool, projectId);
      await unlocked((c) => c.query("DELETE FROM soulbah.principal_roles WHERE principal_type = 'user' AND principal_id = ANY($1::uuid[])", [USERS]));
      await pool.query("DELETE FROM user_roles WHERE user_id = ANY($1::uuid[])", [USERS]);
      await pool.query("DELETE FROM profiles WHERE user_id = ANY($1::uuid[])", [USERS]);
      await pool.query("DELETE FROM auth.users WHERE id = ANY($1::uuid[])", [USERS]);
    } finally {
      if (root) fs.rmSync(root, { recursive: true, force: true });
      await admin.end().catch(() => {});
      await app.close();
      await pool.end();
    }
  });

  it("droits et entrées : admin seulement (clé agent, compte sans rôle refusés) ; paramètres validés", async () => {
    for (const u of ["", "/endpoints", "/impact?name=posts"]) {
      expect((await get(u, { "x-test-user": PLAIN })).statusCode, u).toBe(401);
      expect((await get(u, { ...as(ADMIN), "x-agent-key": "sbk_x" })).statusCode, u).toBe(403);
    }
    expect((await app.inject({ method: "GET", url: "/api/admin/projects/inconnu/graph", headers: as(ADMIN) })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/admin/projects/..%2Fx/graph", headers: as(ADMIN) })).statusCode).toBe(400);
    expect((await impact("name=x&sql=1")).statusCode).toBe(400);
    expect((await impact("kind=view&name=x")).statusCode).toBe(400);
    expect((await impact("symbol=pas-un-uuid")).statusCode).toBe(400);
    expect((await get("/endpoints?q=")).statusCode).toBe(400);
    expect((await get("/endpoints?x=1")).statusCode).toBe(400);
    // Avant toute indexation : aucune base, aucun endpoint, aucune cible.
    expect((await get("")).json().databases).toEqual([]);
    expect((await impact("name=posts")).json()).toEqual({ found: false, candidates: [], note: null });
  });

  it("indexation : bases relevées par REJEU (sans connexion), risques déclarés, endpoints à chemin complet, usages", async () => {
    const r = await index();
    expect(r.statusCode, r.body).toBe(200);
    const intel = r.json().intelligence;
    expect(r.body).not.toContain(CANARY);
    expect(intel.databases).toEqual([expect.objectContaining({ name: "base1-coeur", kind: "supabase", migrations: 2, tables: 2, functions: 3, policies: 1, risky_policies: 1, risky_functions: 1, triggers: 1 })]);
    const src = (await pool.query("SELECT name, kind, environment_name, authorized, read_only, connection_ref, migrations_path, repository_id IS NOT NULL AS has_repo FROM soulbah.db_sources WHERE project_id = $1", [projectId])).rows;
    expect(src).toEqual([{ name: "base1-coeur", kind: "supabase", environment_name: "LOCAL", authorized: false, read_only: true, connection_ref: null, migrations_path: MIG, has_repo: true }]);
    // Fonction redéfinie : une seule ligne, définie par la 2e migration ; ancienne définition marquée « superseded ».
    const fn = (await pool.query(
      `SELECT f.name, f.security_definer, f.risk, f.exposed_via_api, cf.path FROM soulbah.db_functions f JOIN soulbah.db_schemas sc ON sc.id = f.schema_id
       JOIN soulbah.db_sources so ON so.id = sc.source_id LEFT JOIN soulbah.code_symbols s ON s.id = f.definition_symbol_id LEFT JOIN soulbah.code_files cf ON cf.id = s.file_id
       WHERE so.project_id = $1 AND f.name = 'can_see'`,
      [projectId],
    )).rows;
    expect(fn).toEqual([{ name: "can_see", security_definer: true, risk: "risky", exposed_via_api: true, path: `${MIG}/20260102000000_more.sql` }]);
    const states = (await pool.query("SELECT s.metadata->>'sql_state' AS st, f.path FROM soulbah.code_symbols s JOIN soulbah.code_files f ON f.id = s.file_id WHERE s.project_id = $1 AND s.qualified_name = 'public.can_see' ORDER BY f.path", [projectId])).rows;
    expect(states.map((x) => x.st)).toEqual(["superseded", "current"]);
    // Endpoints : préfixe du plugin écrit sur place, authentification déclarée ; FastAPI : préfixe du routeur, dépendance.
    const eps = (await get("/endpoints")).json().endpoints.map((e: Row) => `${e.method} ${e.path} auth=${e.auth_required}`).sort();
    expect(eps).toEqual(["GET /v1/feed auth=false", "GET /v1/profiles auth=false", "POST /v1/posts/:id/like auth=true", ...(pythonAvailable ? ["POST /internal/rank/top auth=true"] : [])].sort());
    // Une ligne par (table, symbole) : le gestionnaire de route, et le corps ACTUEL des fonctions SQL (jamais l'ancien).
    const usages = (await pool.query(`SELECT t.name, u.kind, f.path FROM soulbah.db_table_usages u JOIN soulbah.db_tables t ON t.id = u.table_id JOIN soulbah.db_schemas sc ON sc.id = t.schema_id JOIN soulbah.db_sources so ON so.id = sc.source_id JOIN soulbah.code_files f ON f.id = u.file_id WHERE so.project_id = $1 AND u.kind <> 'unknown' ORDER BY 1, 2, 3`, [projectId])).rows;
    expect(usages).toEqual([
      { name: "posts", kind: "read", path: `${MIG}/20260101000000_init.sql` }, // feed()
      { name: "posts", kind: "read", path: `${MIG}/20260102000000_more.sql` }, // can_see() redéfinie
      { name: "posts", kind: "read", path: "backend1/src/posts.ts" }, // POST /posts/:id/like
      { name: "profiles", kind: "read", path: "backend1/src/posts.ts" }, // GET /profiles
    ]);
    // Vue d'ensemble : comptes, risques, aucun contenu de fichier.
    const overview = (await get("")).json();
    expect(overview.databases).toEqual([expect.objectContaining({ name: "base1-coeur", risky_functions: 1, review_functions: 0, risky_policies: 1, review_policies: 0, tables_without_rls: 1 })]);
    expect(overview.listed_max).toBe(100);
    expect(overview.risky_functions).toEqual([expect.objectContaining({ name: "can_see", risk: "risky" })]);
    expect(overview.policies_to_review).toEqual([expect.objectContaining({ name: "posts open write", risk: "risky" })]);
  }, 120_000);

  it("analyse d'impact par la route : fonction SQL, table, fonction locale du code ; candidats si ambigu", async () => {
    const can = (await impact("kind=function&name=can_see&source=base1")).json();
    expect(can.found).toBe(true);
    expect(can.sql_functions.map((x: Row) => x.label)).toEqual(["function public.feed"]);
    const paths = can.endpoints.map((e: Row) => `${e.method} ${e.path}${e.certain ? "" : " ?"}`).sort();
    expect(paths).toEqual(["GET /v1/feed", "POST /v1/posts/:id/like", ...(pythonAvailable ? ["POST /internal/rank/top"] : [])].sort());
    expect(can.endpoints.find((e: Row) => e.path === "/v1/posts/:id/like").via).toEqual(["postsRoutes.visible"]);
    expect(can.history).toBe(1); // fonction supprimée depuis (« legacy ») : comptée, jamais traversée
    expect(can.direct.map((x: Row) => x.label)).not.toContain("function public.legacy");
    const posts = (await impact("kind=table&name=posts")).json();
    expect(posts.found).toBe(true);
    expect(posts.policies).toEqual([expect.objectContaining({ name: "posts open write", on_target: true, risk: "risky" })]);
    expect(posts.triggers).toEqual([expect.objectContaining({ name: "posts_touch", on_target: true, function: "public.touch" })]);
    expect(posts.referencing_tables).toEqual([]);
    expect(posts.endpoints.map((e: Row) => e.path).sort()).toEqual(["/v1/feed", "/v1/posts/:id/like", ...(pythonAvailable ? ["/internal/rank/top"] : [])].sort());
    expect(posts.totals).toEqual(expect.objectContaining({ endpoints: posts.endpoints.length, policies: 1, triggers: 1, referencing_tables: 0, tables_using: 0 }));
    expect(posts.tables_using).toEqual([]);
    const profiles = (await impact("kind=table&name=profiles")).json();
    expect(profiles.referencing_tables).toEqual([expect.objectContaining({ name: "public.posts" })]);
    const visible = (await impact("kind=function&name=visible&file=backend1/src/posts.ts")).json();
    expect(visible.found).toBe(true);
    expect(visible.endpoints.map((e: Row) => e.path)).toEqual(["/v1/posts/:id/like"]);
    expect((await impact("name=nexiste_pas")).json()).toEqual({ found: false, candidates: [], note: null });
    // Tables distinctes par endpoint (une table lue deux fois — directement et par une fonction SQL — compte une fois).
    const byPath = new Map<string, Row>((await get("/endpoints")).json().endpoints.map((e: Row) => [String(e.path), e]));
    expect(byPath.get("/v1/posts/:id/like")).toEqual(expect.objectContaining({ tables: 1 }));
    expect(byPath.get("/v1/profiles")).toEqual(expect.objectContaining({ tables: 1, db_functions: 0 }));
    // Filtre des endpoints : « % » et « _ » sont des caractères, pas des jokers.
    expect((await get("/endpoints?q=%25")).json().endpoints).toEqual([]);
    expect((await get("/endpoints?q=like")).json().endpoints.map((e: Row) => e.path)).toEqual(["/v1/posts/:id/like"]);
  });

  it("réindexation sans changement : RIEN réécrit (code ni graphe) ; audit en compteurs, sans SQL ni canari", async () => {
    const r = await index();
    expect(r.statusCode, r.body).toBe(200);
    for (const [table, w] of Object.entries(r.json().intelligence.writes as Record<string, { inserted: number; updated: number; deleted: number }>)) expect(w, table).toEqual({ inserted: 0, updated: 0, deleted: 0 });
    const audits = (await pool.query("SELECT data::text AS d FROM soulbah.audit_logs WHERE seq > $1 AND action = 'project.code_graph_built' ORDER BY seq", [auditSeq0])).rows.map((x) => String(x.d));
    expect(audits.length).toBe(2);
    for (const d of audits) {
      expect(d).not.toMatch(/select|create\s+function|\$\$/i);
      expect(d).not.toContain(CANARY);
      expect(d).not.toContain("base1-coeur"); // compteurs seulement : aucun nom de base ni chemin
    }
    // Canari absent de tout le graphe (bases, API, instantanés).
    const dump = await pool.query(
      `SELECT (SELECT coalesce(string_agg(row_to_json(x)::text, ''), '') FROM soulbah.db_sources x WHERE project_id = $1)
           || (SELECT coalesce(string_agg(row_to_json(e)::text, ''), '') FROM soulbah.api_endpoints e JOIN soulbah.api_services sv ON sv.id = e.service_id WHERE sv.project_id = $1)
           || (SELECT coalesce(string_agg(row_to_json(s)::text, ''), '') FROM soulbah.db_snapshots s JOIN soulbah.db_sources so ON so.id = s.source_id WHERE so.project_id = $1) AS d`,
      [projectId],
    );
    expect(String(dump.rows[0].d)).not.toContain(CANARY);
  }, 120_000);

  it("dépôt archivé : ses bases et ses endpoints ne sont plus visibles", async () => {
    expect(await retireRepositories(pool, projectId)).toEqual({ deleted: 0, archived: 1 });
    const overview = (await get("")).json();
    expect(overview.databases).toEqual([]);
    expect(overview.services).toEqual([]);
    expect((await get("/endpoints")).json().endpoints).toEqual([]);
    expect((await impact("kind=table&name=posts")).json().found).toBe(false);
    // Nouveau dépôt avec les mêmes migrations : les bases périmées du dépôt archivé sont retirées, le nom est repris.
    const copy = fs.mkdtempSync(path.join(FIXTURES, "cc04-graph-bis-"));
    try {
      fs.cpSync(root, copy, { recursive: true });
      const add = await app.inject({ method: "POST", url: `/api/admin/projects/${SLUG}/repositories`, headers: as(SUPER), payload: { name: "fixture-bis", location: copy, reason: "tests CC LOT 4 (dépôt après archivage)" } });
      expect(add.statusCode, add.body).toBe(201);
      const r = await index();
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().intelligence.writes.db_sources_retired).toEqual({ inserted: 0, updated: 0, deleted: 1 });
      expect((await pool.query("SELECT name FROM soulbah.db_sources WHERE project_id = $1", [projectId])).rows).toEqual([{ name: "base1-coeur" }]);
      expect((await get("")).json().databases).toEqual([expect.objectContaining({ name: "base1-coeur", repository: "fixture-bis" })]);
    } finally {
      await retireRepositories(pool, projectId);
      fs.rmSync(copy, { recursive: true, force: true });
    }
  }, 120_000);
});
