// CC LOT 2 — Project Registry sur un VRAI Postgres (base de test soulbah_test) : routes du Control Center
// (liste, fiche, dépôt en lecture seule, environnements LOCAL → PRODUCTION, analyse), droits (admin /
// super_admin + confirmation renforcée, clé agent refusée), STOP, audit, et la preuve de sortie du lot :
// « aucun fichier exclu jamais lu » — les ouvertures disque sont espionnées pendant l'analyse, et le canari
// des fichiers secrets n'apparaît ni dans la réponse ni en base. JWT simulé (x-test-user) ; le reste est réel.
// Sauté sans TEST_DATABASE_URL.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { retireRepositories } from "../helpers/retireRepositories";

const DB_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const RUN = DB_URL !== "";
const SUPER = "a0000000-0000-4000-8000-0000000000c1";
const ADMIN = "a0000000-0000-4000-8000-0000000000c2";
const PLAIN = "a0000000-0000-4000-8000-0000000000c3";
const USERS = [SUPER, ADMIN, PLAIN];
const SLUG = "224connect";
const CANARY = "CANARI_SECRET_cc02_routes_jamais_lu";
// Fixtures hors de %TEMP% : sous Windows, %TEMP% est dans AppData, emplacement refusé par le registre (à raison).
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
      request.user = { id: u, email: `${u.slice(-2)}@cc02.test` };
    },
  };
});

type Row = Record<string, unknown>;
type Pool = { query: (sql: string, values?: unknown[]) => Promise<{ rows: Row[]; rowCount: number | null }>; end: () => Promise<void>; connect: () => Promise<{ query: Pool["query"]; release: () => void }> };

/** Projet factice : du code légitime, et des fichiers secrets « canari » aux noms exclus. */
const LEGIT: Record<string, string> = {
  "package.json": JSON.stringify({ name: "fixture-224", version: "3.4.5", private: true, workspaces: ["backend1", "frontend"] }),
  "backend1/package.json": JSON.stringify({ name: "backend1", version: "1.2.0", scripts: { dev: "tsx src/server.ts" }, dependencies: { fastify: "^5.0.0", pg: "^8.11.0" }, devDependencies: { vitest: "^3.0.0" } }),
  "backend1/src/server.ts": "app.get('/health', h);\napp.post('/api/channels', h);\nfastify.delete('/api/channels/:id', h);\n",
  "backend1/src/resetPassword.ts": "app.post('/api/auth/reset-password', h);\n",
  "backend1/migrations/001_init.sql": "create table t(id int);",
  "backend1/migrations/002_channels.sql": "create table c(id int);",
  "backend2/pyproject.toml": '[project]\nname = "backend2"\nversion = "0.9.0"\ndependencies = ["fastapi>=0.110", "uvicorn"]\n',
  "backend2/app/main.py": "@app.get('/py/health')\ndef h(): ...\n@router.post('/py/items')\ndef i(): ...\n",
  "frontend/package.json": JSON.stringify({ name: "frontend", version: "0.1.0", dependencies: { react: "^18.3.0" }, devDependencies: { vite: "^5.0.0" } }),
  "frontend/src/App.tsx": "export default function App() { return null; }\n",
};
const SECRETS = [
  ".env",
  ".env.supabase-cloud",
  "backend1/.env",
  "backend1/config/secrets.json",
  "backend1/credentials.yml",
  "backend1/keys/server.pem",
  "deploy/id_ed25519",
  ".claude/settings.local.json",
  ".copilot/session.json",
  ".local/state.json",
  ".soulbah/trusted_core.key",
  "notes/API keys.rtf",
  "backend1/.data/app.sqlite",
  "backend1/apikey.txt",
];

describe.skipIf(!RUN)("Project Registry (CC LOT 2) sur Postgres réel", () => {
  let app: FastifyInstance;
  let pool: Pool;
  let admin: import("pg").Client;
  let totpLib: typeof import("../../src/trustedCore/totp");
  let st: typeof import("../../src/trustedCore/systemState");
  let ExclusionListCls: typeof import("../../src/projects/exclusions").ExclusionList;
  const secrets: Record<string, string> = {};
  const lastStep = new Map<string, number>();
  const tokens: Record<string, string> = {};
  const ip: Record<string, string> = { [SUPER]: "127.0.0.21", [ADMIN]: "127.0.0.22", [PLAIN]: "127.0.0.23" };
  let root = "";
  let auditSeq0 = 0;
  let projectId = "";

  function nextCode(user: string): string {
    const secret = totpLib.base32Decode(secrets[user])!;
    const cur = totpLib.timeStep(Date.now() / 1000);
    const step = Math.max(cur, (lastStep.get(user) ?? -1) + 1);
    if (step > cur + 1) throw new Error("test : plus de deux codes TOTP dans le même pas de 30 s");
    lastStep.set(user, step);
    return totpLib.hotp(secret, step);
  }
  const as = (user: string) => ({ "x-test-user": user, "x-admin-session": tokens[user] ?? "" });

  async function unlocked(fn: (c: { query: Pool["query"] }) => Promise<unknown>) {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('soulbah.trusted_core', 'unlocked', true), set_config('soulbah.actor', 'test:cc02', true), set_config('soulbah.change_reason', 'tests CC LOT 2', true)");
      await fn(c);
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  async function setStop(on: boolean) {
    await unlocked((c) => c.query(`UPDATE soulbah.system_state SET emergency_stop = $1, emergency_stop_reason = $2, emergency_stop_at = CASE WHEN $1 THEN now() END WHERE id = 1`, [on, on ? "tests CC LOT 2" : null]));
    st.invalidateSystemState();
  }

  async function cleanupProject() {
    if (!projectId) return;
    for (const t of ["project_dependencies", "project_components", "project_versions", "project_environments"]) {
      await pool.query(`DELETE FROM soulbah.${t} WHERE project_id = $1`, [projectId]);
    }
    await retireRepositories(pool, projectId);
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
    st = await import("../../src/trustedCore/systemState");
    ({ ExclusionList: ExclusionListCls } = await import("../../src/projects/exclusions"));
    const { bootstrapAdmin } = await import("../../src/trustedCore/bootstrap");
    const { buildApp } = await import("../../src/app");
    app = await buildApp({ mediaDir: path.join(os.tmpdir(), "soulbah-pg-cc02-media") });
    const pg = (await import("pg")).default;
    admin = new pg.Client({ connectionString: DB_URL });
    await admin.connect();
    auditSeq0 = Number((await pool.query("SELECT coalesce(max(seq), 0) AS s FROM soulbah.audit_logs")).rows[0].s);
    projectId = String((await pool.query("SELECT id FROM soulbah.projects WHERE slug = $1", [SLUG])).rows[0].id);
    await cleanupProject();
    await unlocked((c) => c.query("DELETE FROM soulbah.principal_roles WHERE principal_type = 'user' AND principal_id = ANY($1::uuid[])", [USERS]));
    for (const u of USERS) await pool.query("INSERT INTO auth.users (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [u, `${u.slice(-2)}@cc02.test`]);
    await pool.query("DELETE FROM soulbah.admin_credentials WHERE user_id = ANY($1::uuid[])", [USERS]);
    secrets[SUPER] = (await bootstrapAdmin(admin, { userId: SUPER, role: "super_admin", actor: "console:test-cc02" })).secretBase32;
    // Le rôle admin s'attribue normalement par le PDG (LOT 1, testé) ; ici directement, chemin habilité.
    await unlocked((c) => c.query("INSERT INTO soulbah.principal_roles (principal_type, principal_id, role_id) SELECT 'user', $1, id FROM soulbah.roles WHERE name = 'admin'", [ADMIN]));
    secrets[ADMIN] = (await bootstrapAdmin(admin, { userId: ADMIN, actor: "console:test-cc02" })).secretBase32;
    for (const u of [SUPER, ADMIN]) {
      const r = await app.inject({ method: "POST", url: "/api/admin/session", headers: { "x-test-user": u }, remoteAddress: ip[u], payload: { code: nextCode(u) } });
      expect(r.statusCode, r.body).toBe(201);
      tokens[u] = r.json().token;
    }
    await setStop(false);
    fs.mkdirSync(FIXTURES, { recursive: true });
    root = fs.mkdtempSync(path.join(FIXTURES, "cc02-routes-"));
    for (const [rel, content] of Object.entries(LEGIT)) writeFixture(rel, content);
    for (const rel of SECRETS) writeFixture(rel, `${CANARY} ${rel}`);
    writeFixture("node_modules/left-pad/package.json", JSON.stringify({ name: "left-pad", dependencies: { evil: "1" } }));
  }, 120_000);

  afterAll(async () => {
    try {
      await setStop(false);
      await cleanupProject();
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

  it("liste et fiche : admin seulement (clé agent et compte sans rôle refusés) ; liste d'exclusion obligatoire visible", async () => {
    const list = await app.inject({ method: "GET", url: "/api/admin/projects", headers: as(ADMIN) });
    expect(list.statusCode, list.body).toBe(200);
    const body = list.json();
    expect(body.projects.map((p: Row) => p.slug).sort()).toEqual(expect.arrayContaining(["224connect", "224solutions", "soulbah"]));
    expect(body.environments).toEqual(["LOCAL", "DEV", "TEST", "STAGING", "PRODUCTION"]);
    expect(body.exclusions.mandatory).toEqual(expect.arrayContaining([".env", ".env.*", "*.pem", ".claude", ".copilot", ".local", ".soulbah", "*.rtf"]));
    const sheet = await app.inject({ method: "GET", url: `/api/admin/projects/${SLUG}`, headers: as(ADMIN) });
    expect(sheet.statusCode).toBe(200);
    expect(sheet.json().environments.map((e: Row) => `${e.environment_name}:${e.configured}`)).toEqual(["LOCAL:false", "DEV:false", "TEST:false", "STAGING:false", "PRODUCTION:false"]);
    expect((await app.inject({ method: "GET", url: "/api/admin/projects/inconnu", headers: as(ADMIN) })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/admin/projects/..%2Fx", headers: as(ADMIN) })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/admin/projects", headers: { ...as(ADMIN), "x-agent-key": "sbk_x" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/admin/projects", headers: { "x-test-user": PLAIN } })).statusCode).toBe(401);
  });

  it("dépôt : super_admin + confirmation renforcée + raison ; lecture seule forcée ; emplacements dangereux refusés ; audité", async () => {
    const add = (user: string, payload: Row) => app.inject({ method: "POST", url: `/api/admin/projects/${SLUG}/repositories`, headers: as(user), payload });
    const ok = { name: "monorepo", location: root, reason: "registre CC LOT 2", patterns: ["docs/private/**"] };
    expect((await add(ADMIN, ok)).statusCode).toBe(403);
    expect((await add(SUPER, { ...ok, reason: "" })).statusCode).toBe(400);
    expect((await add(SUPER, { ...ok, access: "read_write" })).statusCode).toBe(400);
    expect((await add(SUPER, { ...ok, location: "relatif/projet" })).statusCode).toBe(400);
    expect((await add(SUPER, { ...ok, location: os.homedir() })).json().error).toMatch(/dossier personnel/);
    expect((await add(SUPER, { ...ok, location: path.join(root, ".claude") })).json().error).toMatch(/secrets/);
    expect((await add(SUPER, { ...ok, location: path.join(root, "absent") })).json().error).toMatch(/introuvable/);
    expect((await add(SUPER, { ...ok, patterns: ["../x"] })).statusCode).toBe(400);
    expect((await add(SUPER, { ...ok, patterns: ["docs\\private"] })).statusCode).toBe(400);
    expect((await add(SUPER, { ...ok, location: "\\\\localhost\\C$\\Users" })).json().error).toMatch(/réseau/);
    expect((await add(SUPER, { ...ok, location: path.join(os.homedir(), "AppData") })).json().error).toMatch(/AppData/);
    // Confirmation renforcée expirée → refus tant qu'aucun code TOTP frais n'est fourni.
    await pool.query("UPDATE soulbah.admin_sessions SET step_up_at = now() - interval '10 minutes' WHERE user_id = $1 AND revoked_at IS NULL", [SUPER]);
    const noStep = await add(SUPER, ok);
    expect(noStep.statusCode).toBe(403);
    expect(noStep.json()).toMatchObject({ step_up_required: true });
    // Requête invalide AVEC un code : refusée avant la confirmation, le code n'est PAS dépensé (anti-rejeu intact).
    const code = nextCode(SUPER);
    const invalid = await add(SUPER, { ...ok, location: path.join(root, "absent"), totp_code: code });
    expect(invalid.statusCode).toBe(400);
    const created = await add(SUPER, { ...ok, totp_code: code });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().repository).toMatchObject({ name: "monorepo", access: "read_only", vcs: "none", location: fs.realpathSync.native(root) });
    expect(created.json().repository.excluded_patterns).toEqual(expect.arrayContaining([".env*", "docs/private/**"]));
    expect((await add(SUPER, ok)).statusCode).toBe(409);
    const audit = await pool.query("SELECT actor, data FROM soulbah.audit_logs WHERE action = 'project.repository_added' AND seq > $1", [auditSeq0]);
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].actor).toBe(`user:${SUPER}`);
    expect(audit.rows[0].data).toMatchObject({ project: SLUG, access: "read_only", reason: "registre CC LOT 2" });
  });

  it("environnements LOCAL → PRODUCTION : URL http(s) sans identifiants, super_admin, audités", async () => {
    const put = (user: string, env: string, payload: Row) => app.inject({ method: "PUT", url: `/api/admin/projects/${SLUG}/environments/${env}`, headers: as(user), payload });
    expect((await put(ADMIN, "LOCAL", { base_url: "http://127.0.0.1:3000", is_active: true, reason: "dev local" })).statusCode).toBe(403);
    expect((await put(SUPER, "QA", { base_url: null, is_active: false, reason: "inconnu" })).statusCode).toBe(400);
    expect((await put(SUPER, "PRODUCTION", { base_url: "https://user:pass@224.example", is_active: true, reason: "prod" })).statusCode).toBe(400);
    expect((await put(SUPER, "PRODUCTION", { base_url: "ftp://224.example", is_active: true, reason: "prod" })).statusCode).toBe(400);
    expect((await put(SUPER, "PRODUCTION", { base_url: "https://224.example", is_active: "oui", reason: "prod" })).statusCode).toBe(400);
    const local = await put(SUPER, "local", { base_url: "http://127.0.0.1:3000", is_active: true, reason: "dev local" });
    expect(local.statusCode, local.body).toBe(200);
    expect((await put(SUPER, "PRODUCTION", { base_url: "https://224.example", is_active: false, reason: "référence production (lecture)" })).statusCode).toBe(200);
    const sheet = (await app.inject({ method: "GET", url: `/api/admin/projects/${SLUG}`, headers: as(ADMIN) })).json();
    expect(sheet.environments.map((e: Row) => `${e.environment_name}:${e.configured}:${e.base_url}`)).toEqual([
      "LOCAL:true:http://127.0.0.1:3000",
      "DEV:false:null",
      "TEST:false:null",
      "STAGING:false:null",
      "PRODUCTION:true:https://224.example",
    ]);
    const audit = await pool.query("SELECT data FROM soulbah.audit_logs WHERE action = 'project.environment_set' AND seq > $1 ORDER BY seq", [auditSeq0]);
    expect(audit.rows.map((a) => (a.data as Row).environment)).toEqual(["LOCAL", "PRODUCTION"]);
  });

  it("analyse (preuve de sortie) : baseline complète, AUCUN fichier exclu ouvert ni listé, aucun canari en réponse ni en base", async () => {
    const touched: string[] = [];
    const realRoot = fs.realpathSync.native(root).toLowerCase();
    const rec = (p: unknown) => {
      const s = String(p instanceof URL ? p.pathname : p);
      if (path.resolve(s).toLowerCase().startsWith(realRoot)) touched.push(path.relative(realRoot, path.resolve(s).toLowerCase()).split(path.sep).join("/"));
    };
    const origRead = fsp.readFile.bind(fsp);
    const origDir = fsp.readdir.bind(fsp);
    const origOpen = fsp.open.bind(fsp);
    const s1 = vi.spyOn(fsp, "readFile").mockImplementation(((p: Parameters<typeof fsp.readFile>[0], o?: unknown) => (rec(p), origRead(p, o as never))) as typeof fsp.readFile);
    const s2 = vi.spyOn(fsp, "readdir").mockImplementation(((p: Parameters<typeof fsp.readdir>[0], o?: unknown) => (rec(p), origDir(p, o as never))) as typeof fsp.readdir);
    const s3 = vi.spyOn(fsp, "open").mockImplementation(((p: Parameters<typeof fsp.open>[0], ...r: unknown[]) => (rec(p), origOpen(p, ...(r as [])))) as typeof fsp.open);
    let scan;
    try {
      scan = await app.inject({ method: "POST", url: `/api/admin/projects/${SLUG}/scan`, headers: as(ADMIN), payload: {} });
    } finally {
      s1.mockRestore();
      s2.mockRestore();
      s3.mockRestore();
    }
    expect(scan.statusCode, scan.body).toBe(200);
    const out = scan.json().repositories[0];
    const exclusions = new ExclusionListCls(["docs/private/**"]);
    // Rien d'exclu n'a été touché : ni ouvert, ni listé (dossiers), quelle que soit la règle.
    expect(touched.length).toBeGreaterThan(5);
    for (const t of touched.filter(Boolean)) expect(exclusions.match(t), t).toBeNull();
    for (const secret of SECRETS) expect(touched.some((t) => t === secret.toLowerCase() || t.startsWith(`${secret.toLowerCase()}/`)), secret).toBe(false);
    expect(touched.some((t) => t.startsWith("node_modules"))).toBe(false);
    for (const o of out.opened as string[]) expect(exclusions.match(o), o).toBeNull();
    // Baseline : version, composants, dépendances, migrations, routes.
    const b = out.baseline;
    expect(b.version).toBe("3.4.5");
    expect(b.components.map((c: Row) => `${c.key}:${c.kind}`).sort()).toEqual(["backend1:backend", "backend2:backend", "frontend:frontend", "root:other"]);
    expect(b.migrations).toEqual([expect.objectContaining({ dir: "backend1/migrations", count: 2, first: "001_init.sql", last: "002_channels.sql" })]);
    expect(b.routes.map((r: Row) => `${r.method} ${r.path}`).sort()).toEqual(
      ["DELETE /api/channels/:id", "GET /health", "GET /py/health", "POST /api/auth/reset-password", "POST /api/channels", "POST /py/items"].sort(),
    );
    expect(b.reader.excluded.secret).toBeGreaterThanOrEqual(10);
    // Aucun contenu de secret, ni dans la réponse, ni en base (dépôt, composants, dépendances, versions, audit).
    expect(scan.body).not.toContain(CANARY);
    const dump = await pool.query(
      `SELECT (SELECT coalesce(jsonb_agg(r), '[]') FROM soulbah.project_repositories r WHERE r.project_id = $1)::text
            || (SELECT coalesce(jsonb_agg(c), '[]') FROM soulbah.project_components c WHERE c.project_id = $1)::text
            || (SELECT coalesce(jsonb_agg(d), '[]') FROM soulbah.project_dependencies d WHERE d.project_id = $1)::text
            || (SELECT coalesce(jsonb_agg(v), '[]') FROM soulbah.project_versions v WHERE v.project_id = $1)::text
            || (SELECT coalesce(jsonb_agg(a.data), '[]') FROM soulbah.audit_logs a WHERE a.seq > $2)::text AS all`,
      [projectId, auditSeq0],
    );
    expect(String(dump.rows[0].all)).not.toContain(CANARY);
    // Stockage : dépendances par composant, version LOCAL, audit sans contenu.
    const deps = await pool.query("SELECT c.key, d.name, d.is_dev FROM soulbah.project_dependencies d JOIN soulbah.project_components c ON c.id = d.component_id WHERE d.project_id = $1 ORDER BY 1, 2", [projectId]);
    expect(deps.rows.map((d) => `${d.key}:${d.name}${d.is_dev ? ":dev" : ""}`)).toEqual([
      "monorepo.backend1:fastify",
      "monorepo.backend1:pg",
      "monorepo.backend1:vitest:dev",
      "monorepo.backend2:fastapi",
      "monorepo.backend2:uvicorn",
      "monorepo.frontend:react",
      "monorepo.frontend:vite:dev",
    ]);
    expect(deps.rows.some((d) => d.name === "evil")).toBe(false);
    const ver = await pool.query("SELECT version, environment_name FROM soulbah.project_versions WHERE project_id = $1", [projectId]);
    expect(ver.rows).toEqual([{ version: "3.4.5", environment_name: "LOCAL" }]);
    const audit = await pool.query("SELECT data FROM soulbah.audit_logs WHERE action = 'project.scanned' AND seq > $1", [auditSeq0]);
    expect(audit.rows[0].data).toMatchObject({ project: SLUG, repository: "monorepo", components: 4, routes: 6, vcs: "none" });
    // La fiche reflète l'analyse.
    const sheet = (await app.inject({ method: "GET", url: `/api/admin/projects/${SLUG}`, headers: as(ADMIN) })).json();
    expect(sheet.repositories[0].baseline.version).toBe("3.4.5");
    expect(sheet.versions[0]).toMatchObject({ version: "3.4.5", environment_name: "LOCAL" });
    const list = (await app.inject({ method: "GET", url: "/api/admin/projects", headers: as(ADMIN) })).json();
    expect(list.projects.find((p: Row) => p.slug === SLUG).last_scan).toMatchObject({ version: "3.4.5", components: 4, routes: 6 });
  });

  it("nouvelle analyse : la baseline suit le dépôt (dépendance retirée → retirée) ; analyses simultanées refusées", async () => {
    writeFixture("backend1/package.json", JSON.stringify({ name: "backend1", version: "1.3.0", dependencies: { fastify: "^5.1.0" } }));
    const scan = () => app.inject({ method: "POST", url: `/api/admin/projects/${SLUG}/scan`, headers: as(ADMIN), payload: {} });
    // Déterministe : le test tient le verrou consultatif du projet ; la 1re analyse lit puis attend à l'écriture,
    // la 2e est refusée (une analyse à la fois) ; le verrou relâché, la 1re aboutit.
    const lockArgs = [projectId];
    await admin.query("SELECT pg_advisory_lock(hashtext('soulbah.project_scan'), hashtext($1))", lockArgs);
    let first: Promise<Awaited<ReturnType<typeof scan>>> | null = null;
    try {
      first = scan();
      const deadline = Date.now() + 30_000;
      while ((await pool.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rows[0].n === 0) {
        if (Date.now() > deadline) throw new Error("la 1re analyse n'a pas atteint sa phase d'écriture");
        await new Promise((r) => setTimeout(r, 50));
      }
      const b = await scan();
      expect(b.statusCode).toBe(409);
      expect(b.json().error).toMatch(/déjà en cours/);
    } finally {
      await admin.query("SELECT pg_advisory_unlock(hashtext('soulbah.project_scan'), hashtext($1))", lockArgs);
    }
    expect((await first!).statusCode).toBe(200);
    const deps = await pool.query("SELECT c.key, d.name, d.version FROM soulbah.project_dependencies d JOIN soulbah.project_components c ON c.id = d.component_id WHERE d.project_id = $1 AND c.key = 'monorepo.backend1' ORDER BY 2", [projectId]);
    expect(deps.rows).toEqual([{ key: "monorepo.backend1", name: "fastify", version: "^5.1.0" }]);
  });

  it("plusieurs dépôts : aucun écrasement entre dépôts ; composant disparu → retiré avec ses dépendances", async () => {
    const second = fs.mkdtempSync(path.join(FIXTURES, "cc02-second-"));
    try {
      fs.writeFileSync(path.join(second, "package.json"), JSON.stringify({ name: "pwa", version: "9.9.9", dependencies: { react: "^18.3.0" } }));
      const add = await app.inject({
        method: "POST",
        url: `/api/admin/projects/${SLUG}/repositories`,
        headers: as(SUPER),
        payload: { name: "pwa", location: second, reason: "second dépôt" }, // confirmation encore valable (< 5 min)
      });
      expect(add.statusCode, add.body).toBe(201);
      // Le premier dépôt perd son composant frontend (manifeste supprimé).
      fs.rmSync(path.join(root, "frontend", "package.json"));
      const r = await app.inject({ method: "POST", url: `/api/admin/projects/${SLUG}/scan`, headers: as(ADMIN), remoteAddress: "127.0.0.31", payload: {} });
      expect(r.statusCode, r.body).toBe(200);
      const comps = await pool.query(
        "SELECT c.key, r.name AS repo FROM soulbah.project_components c JOIN soulbah.project_repositories r ON r.id = c.repository_id WHERE c.project_id = $1 ORDER BY 1",
        [projectId],
      );
      expect(comps.rows.map((c) => `${c.repo}:${c.key}`)).toEqual(["monorepo:monorepo.backend1", "monorepo:monorepo.backend2", "monorepo:monorepo.root", "pwa:pwa.root"]);
      const deps = await pool.query("SELECT c.key, d.name FROM soulbah.project_dependencies d LEFT JOIN soulbah.project_components c ON c.id = d.component_id WHERE d.project_id = $1 ORDER BY 1, 2", [projectId]);
      expect(deps.rows.map((d) => `${d.key}:${d.name}`)).toEqual(["monorepo.backend1:fastify", "monorepo.backend2:fastapi", "monorepo.backend2:uvicorn", "pwa.root:react"]);
      const versions = (await app.inject({ method: "GET", url: `/api/admin/projects/${SLUG}`, headers: as(ADMIN) })).json().versions;
      expect(versions.map((v: Row) => v.version).sort()).toEqual(["3.4.5", "9.9.9"]);
    } finally {
      await pool.query("DELETE FROM soulbah.project_dependencies WHERE component_id IN (SELECT c.id FROM soulbah.project_components c JOIN soulbah.project_repositories r ON r.id = c.repository_id WHERE r.name = 'pwa' AND r.project_id = $1)", [projectId]);
      await pool.query("DELETE FROM soulbah.project_components WHERE repository_id IN (SELECT id FROM soulbah.project_repositories WHERE name = 'pwa' AND project_id = $1)", [projectId]);
      await pool.query("DELETE FROM soulbah.project_repositories WHERE name = 'pwa' AND project_id = $1", [projectId]);
      fs.rmSync(second, { recursive: true, force: true });
    }
  });

  it("STOP SOULBAH : analyse refusée (423) ; reprise après levée", async () => {
    await setStop(true);
    const r = await app.inject({ method: "POST", url: `/api/admin/projects/${SLUG}/scan`, headers: as(ADMIN), payload: {} });
    expect(r.statusCode).toBe(423);
    expect(r.json().error).toMatch(/STOP/);
    await setStop(false);
    expect((await app.inject({ method: "POST", url: `/api/admin/projects/${SLUG}/scan`, headers: as(ADMIN), payload: {} })).statusCode).toBe(200);
  });
});
