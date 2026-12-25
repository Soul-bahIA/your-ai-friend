// CC LOT 3 — Code Indexer sur un VRAI Postgres (base de test soulbah_test) : routes du Control Center (état,
// indexation, « où est défini X, qui l'appelle »), droits (admin ; clé agent et compte sans rôle refusés), preuve
// « aucun fichier exclu jamais lu » pendant l'indexation, canari absent de la réponse et de la base, résolution
// TypeScript / Python / SQL, réindexation PAR DIFFÉRENCE (rien de réécrit sans changement ; fichier modifié ou
// supprimé suivi), STOP (423, avant et SOUS VERROU avant d'écrire), une indexation à la fois (409), audit.
// Projet de test dédié (« cc03-test ») : l'historique d'indexation est en ajout seul, ses dépôts sont archivés,
// jamais supprimés. JWT simulé (x-test-user) ; le reste est réel. Sauté sans TEST_DATABASE_URL.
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
const SUPER = "a0000000-0000-4000-8000-0000000000c4";
const ADMIN = "a0000000-0000-4000-8000-0000000000c5";
const PLAIN = "a0000000-0000-4000-8000-0000000000c6";
const USERS = [SUPER, ADMIN, PLAIN];
const SLUG = "cc03-test";
const CANARY = "CANARI_SECRET_cc03_index_jamais_lu";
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
      request.user = { id: u, email: `${u.slice(-2)}@cc03.test` };
    },
  };
});

type Row = Record<string, unknown>;
type Pool = { query: (sql: string, values?: unknown[]) => Promise<{ rows: Row[]; rowCount: number | null }>; end: () => Promise<void> };

/** Dépôt factice : TypeScript (alias tsconfig), Python (import relatif), SQL (fonction redéfinie), tests. */
const CODE: Record<string, string> = {
  "package.json": JSON.stringify({ name: "fixture-cc03", version: "1.0.0", private: true }),
  "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }',
  "src/db.ts": "/** Exécute une requête. */\nexport function query(sql: string) { return sql; }\nexport const repo = { save(x: unknown) { return query(String(x)); } };\n",
  "src/channels.ts": [
    "import { query } from './db.js';",
    "import { repo } from '@/db';",
    "export function createChannel(name: string) {",
    "  query(name);",
    "  repo.save(name);",
    "}",
    "app.get('/api/channels', async () => createChannel('x'));",
  ].join("\n"),
  "src/channels.test.ts": "import { createChannel } from './channels';\nit('crée', () => { createChannel('t'); });\n",
  // « c.query » : méthode d'un objet de type inconnu → appel PAR NOM de « query » (à vérifier, non résolu).
  "src/rpc.ts": "export async function role() { return supabase.rpc('get_role'); }\nexport function viaClient(c: any) { return c.query('x'); }\n",
  "backend2/app/__init__.py": "",
  "backend2/app/billing.py": "def compute_total(x):\n    return x\n",
  "backend2/app/main.py": "from .billing import compute_total\n\ndef run():\n    return compute_total(1)\n",
  "backend2/app/broken.py": "def oops(:\n    pass\n",
  "db/migrations/001_roles.sql": "create function public.get_role() returns text as $$ select 'a' $$ language sql;\n",
  "db/migrations/002_roles.sql": "create or replace function public.get_role() returns text as $$ select 'b' $$ language sql;\ncreate function public.caller() returns text as $$ select public.get_role() $$ language sql;\n",
  // Empaqueté (une ligne de 32 Ko) : lu, empreinte calculée, écarté de l'index (les « *.min.js » sont du bruit).
  "public/bundle.js": "var a=1;".repeat(4_000),
};
/** Fichiers aux noms exclus, dont du CODE (extension indexable) : jamais ouverts, listés ni indexés. */
const SECRETS = [".env", "src/.env.local", "config/secrets.json", "keys/server.pem", ".claude/hooks/hook.ts", ".claude/settings.local.json", "notes/API keys.rtf", "apikey.txt", "node_modules/lib/index.js", "src/id_rsa"];

describe.skipIf(!RUN)("Code Indexer (CC LOT 3) sur Postgres réel", () => {
  let app: FastifyInstance;
  let pool: Pool;
  let admin: import("pg").Client;
  let totpLib: typeof import("../../src/trustedCore/totp");
  let st: typeof import("../../src/trustedCore/systemState");
  let ExclusionListCls: typeof import("../../src/projects/exclusions").ExclusionList;
  let pythonAvailable = false;
  const secrets: Record<string, string> = {};
  const lastStep = new Map<string, number>();
  const tokens: Record<string, string> = {};
  const ip: Record<string, string> = { [SUPER]: "127.0.0.41", [ADMIN]: "127.0.0.42", [PLAIN]: "127.0.0.43" };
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
  // Une adresse par indexation : la limite de débit (4/min) n'interfère pas avec les contrôles.
  const index = (payload: unknown = {}) => app.inject({ method: "POST", url: `/api/admin/projects/${SLUG}/code/index`, headers: as(ADMIN), remoteAddress: `127.0.3.${++calls}`, payload: payload as Row });
  const lookup = (name: string, extra = "") => app.inject({ method: "GET", url: `/api/admin/projects/${SLUG}/code/lookup?name=${encodeURIComponent(name)}${extra}`, headers: as(ADMIN) });

  async function unlocked(fn: (c: { query: Pool["query"] }) => Promise<unknown>) {
    const c = await (pool as unknown as { connect: () => Promise<{ query: Pool["query"]; release: () => void }> }).connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('soulbah.trusted_core', 'unlocked', true), set_config('soulbah.actor', 'test:cc03', true), set_config('soulbah.change_reason', 'tests CC LOT 3', true)");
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
    await unlocked((c) => c.query(`UPDATE soulbah.system_state SET emergency_stop = $1, emergency_stop_reason = $2, emergency_stop_at = CASE WHEN $1 THEN now() END WHERE id = 1`, [on, on ? "tests CC LOT 3" : null]));
    st.invalidateSystemState();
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
    pythonAvailable = !!(await (await import("../../src/projects/codeIndex/pyExtractor")).findPython());
    const { bootstrapAdmin } = await import("../../src/trustedCore/bootstrap");
    const { buildApp } = await import("../../src/app");
    app = await buildApp({ mediaDir: path.join(os.tmpdir(), "soulbah-pg-cc03-media") });
    const pg = (await import("pg")).default;
    admin = new pg.Client({ connectionString: DB_URL });
    await admin.connect();
    auditSeq0 = Number((await pool.query("SELECT coalesce(max(seq), 0) AS s FROM soulbah.audit_logs")).rows[0].s);
    await pool.query("INSERT INTO soulbah.projects (slug, name, kind, description) VALUES ($1, 'Projet de test CC LOT 3', 'other', 'tests d''intégration du Code Indexer') ON CONFLICT (slug) DO NOTHING", [SLUG]);
    projectId = String((await pool.query("SELECT id FROM soulbah.projects WHERE slug = $1", [SLUG])).rows[0].id);
    await retireRepositories(pool, projectId);
    await unlocked((c) => c.query("DELETE FROM soulbah.principal_roles WHERE principal_type = 'user' AND principal_id = ANY($1::uuid[])", [USERS]));
    for (const u of USERS) await pool.query("INSERT INTO auth.users (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [u, `${u.slice(-2)}@cc03.test`]);
    await pool.query("DELETE FROM soulbah.admin_credentials WHERE user_id = ANY($1::uuid[])", [USERS]);
    secrets[SUPER] = (await bootstrapAdmin(admin, { userId: SUPER, role: "super_admin", actor: "console:test-cc03" })).secretBase32;
    await unlocked((c) => c.query("INSERT INTO soulbah.principal_roles (principal_type, principal_id, role_id) SELECT 'user', $1, id FROM soulbah.roles WHERE name = 'admin'", [ADMIN]));
    secrets[ADMIN] = (await bootstrapAdmin(admin, { userId: ADMIN, actor: "console:test-cc03" })).secretBase32;
    for (const u of [SUPER, ADMIN]) {
      const r = await app.inject({ method: "POST", url: "/api/admin/session", headers: { "x-test-user": u }, remoteAddress: ip[u], payload: { code: nextCode(u) } });
      expect(r.statusCode, r.body).toBe(201);
      tokens[u] = r.json().token;
    }
    await setStop(false);
    fs.mkdirSync(FIXTURES, { recursive: true });
    root = fs.mkdtempSync(path.join(FIXTURES, "cc03-index-"));
    for (const [rel, content] of Object.entries(CODE)) writeFixture(rel, content);
    for (const rel of SECRETS) writeFixture(rel, `export const leaked = "${CANARY}"; // ${rel}\n`);
    // Session ouverte à l'instant : confirmation renforcée encore valable pour l'enregistrement du dépôt.
    const add = await app.inject({ method: "POST", url: `/api/admin/projects/${SLUG}/repositories`, headers: as(SUPER), payload: { name: "fixture", location: root, reason: "tests CC LOT 3" } });
    expect(add.statusCode, add.body).toBe(201);
  }, 120_000);

  afterAll(async () => {
    try {
      await setStop(false);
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
    const url = `/api/admin/projects/${SLUG}/code`;
    expect((await app.inject({ method: "GET", url, headers: { "x-test-user": PLAIN } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url, headers: { ...as(ADMIN), "x-agent-key": "sbk_x" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: `${url}/index`, headers: { ...as(ADMIN), "x-agent-key": "sbk_x" }, payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/admin/projects/inconnu/code", headers: as(ADMIN) })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/admin/projects/..%2Fx/code", headers: as(ADMIN) })).statusCode).toBe(400);
    expect((await index({ full: true })).statusCode).toBe(400);
    expect((await lookup("")).statusCode).toBe(400);
    expect((await lookup("a".repeat(201))).statusCode).toBe(400);
    expect((await lookup("x", "&sql=1")).statusCode).toBe(400);
    expect((await lookup("x", "&definition=pas-un-uuid")).statusCode).toBe(400);
    // Avant toute indexation : dépôt connu, aucun état.
    const overview = await app.inject({ method: "GET", url, headers: as(ADMIN) });
    expect(overview.statusCode).toBe(200);
    expect(overview.json().repositories).toEqual([expect.objectContaining({ name: "fixture", access: "read_only", state: null })]);
  });

  it("indexation (preuve de sortie) : AUCUN fichier exclu ouvert ni listé ; canari absent de la réponse et de la base", async () => {
    const touched: string[] = [];
    const realRoot = fs.realpathSync.native(root).toLowerCase();
    const rec = (p: unknown) => {
      const s = String(p instanceof URL ? p.pathname : p);
      if (path.resolve(s).toLowerCase().startsWith(realRoot)) touched.push(path.relative(realRoot, path.resolve(s).toLowerCase()).split(path.sep).join("/"));
    };
    const orig = { open: fsp.open.bind(fsp), readdir: fsp.readdir.bind(fsp), readFile: fsp.readFile.bind(fsp), lstat: fsp.lstat.bind(fsp), stat: fsp.stat.bind(fsp) };
    const spies = [
      vi.spyOn(fsp, "open").mockImplementation(((p: Parameters<typeof fsp.open>[0], ...r: unknown[]) => (rec(p), orig.open(p, ...(r as [])))) as typeof fsp.open),
      vi.spyOn(fsp, "readdir").mockImplementation(((p: Parameters<typeof fsp.readdir>[0], o?: unknown) => (rec(p), orig.readdir(p, o as never))) as typeof fsp.readdir),
      vi.spyOn(fsp, "readFile").mockImplementation(((p: Parameters<typeof fsp.readFile>[0], o?: unknown) => (rec(p), orig.readFile(p, o as never))) as typeof fsp.readFile),
      vi.spyOn(fsp, "lstat").mockImplementation(((p: Parameters<typeof fsp.lstat>[0], o?: unknown) => (rec(p), orig.lstat(p, o as never))) as typeof fsp.lstat),
      vi.spyOn(fsp, "stat").mockImplementation(((p: Parameters<typeof fsp.stat>[0], o?: unknown) => (rec(p), orig.stat(p, o as never))) as typeof fsp.stat),
    ];
    let r;
    try {
      r = await index();
    } finally {
      for (const s of spies) s.mockRestore();
    }
    expect(r.statusCode, r.body).toBe(200);
    const body = r.json();
    const rep = body.repositories[0];
    const exclusions = new ExclusionListCls([]);
    expect(touched.length).toBeGreaterThan(10);
    for (const t of touched.filter(Boolean)) expect(exclusions.match(t), t).toBeNull();
    for (const secret of SECRETS.map((x) => x.toLowerCase())) expect(touched.some((t) => t === secret || t.startsWith(`${secret}/`)), secret).toBe(false);
    expect(touched.some((t) => t.startsWith("node_modules") || t.startsWith(".claude"))).toBe(false);
    expect(rep.files_opened).toBe(rep.reader.opened);
    expect(r.body).not.toContain(CANARY);
    // Rapport : fichiers par langage, minifié écarté, Python en erreur isolée, symboles, références résolues.
    expect(rep.by_language.typescript).toEqual({ indexed: 4, failed: 0, excluded: 0 });
    expect(rep.by_language.sql).toEqual({ indexed: 2, failed: 0, excluded: 0 });
    expect(rep.by_language.javascript).toEqual({ indexed: 0, failed: 0, excluded: 1 });
    expect(rep.excluded_reasons).toEqual({ minified: 1 });
    expect(rep.by_language.python).toEqual(pythonAvailable ? { indexed: 3, failed: 1, excluded: 0 } : { indexed: 0, failed: 4, excluded: 0 });
    expect(rep.references.resolved).toBeGreaterThan(5);
    expect(body.writes.symbols.inserted).toBe(rep.symbols);
    expect(body.timings).toEqual({ read_extract_ms: expect.any(Number), resolve_ms: expect.any(Number), write_ms: expect.any(Number) });
    // Base : aucun chemin exclu, aucun canari (fichiers, symboles, métadonnées, journal, audit).
    const paths = (await pool.query("SELECT path FROM soulbah.code_files WHERE project_id = $1 ORDER BY path", [projectId])).rows.map((x) => x.path as string);
    for (const p of paths) expect(exclusions.match(p), p).toBeNull();
    expect(paths).toContain("src/channels.ts");
    const dump = await pool.query(
      `SELECT (SELECT coalesce(jsonb_agg(f), '[]') FROM soulbah.code_files f WHERE f.project_id = $1)::text
            || (SELECT coalesce(jsonb_agg(s), '[]') FROM soulbah.code_symbols s WHERE s.project_id = $1)::text
            || (SELECT coalesce(jsonb_agg(r), '[]') FROM soulbah.code_references r WHERE r.project_id = $1)::text
            || (SELECT coalesce(jsonb_agg(e), '[]') FROM soulbah.code_change_events e WHERE e.project_id = $1)::text
            || (SELECT coalesce(jsonb_agg(a.data), '[]') FROM soulbah.audit_logs a WHERE a.seq > $2)::text AS all`,
      [projectId, auditSeq0],
    );
    expect(String(dump.rows[0].all)).not.toContain(CANARY);
    expect(String(dump.rows[0].all)).not.toContain("leaked");
    // État et audit.
    const overview = (await app.inject({ method: "GET", url: `/api/admin/projects/${SLUG}/code`, headers: as(ADMIN) })).json();
    expect(overview.repositories[0].state).toMatchObject({ status: "idle", files_total: rep.files.candidates, files_indexed: rep.files.indexed, symbols_total: rep.symbols });
    expect(overview.repositories[0].not_indexed.map((x: Row) => `${x.path}:${x.reason}`)).toEqual(expect.arrayContaining(["public/bundle.js:minified"]));
    // Les ÉCHECS d'abord (à corriger), les fichiers écartés ensuite.
    const states = overview.repositories[0].not_indexed.map((x: Row) => x.state as string);
    expect(states[0]).toBe("failed");
    expect(states.at(-1)).toBe("excluded");
    const audit = await pool.query("SELECT actor, data FROM soulbah.audit_logs WHERE action = 'project.code_indexed' AND seq > $1", [auditSeq0]);
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].actor).toBe(`user:${ADMIN}`);
    expect(audit.rows[0].data).toMatchObject({ project: SLUG, repository: "fixture", symbols: rep.symbols, files_opened: rep.reader.opened });
  });

  it("où est défini X, qui l'appelle : TypeScript (alias tsconfig), Python, SQL (dernière définition), routes, tests signalés", async () => {
    const q = (await lookup("query")).json();
    expect(q.definitions).toEqual([expect.objectContaining({ kind: "function", path: "src/db.ts", line_start: 2, docstring: "Exécute une requête.", exported: true })]);
    expect(q.callers.resolved.map((c: Row) => `${c.path}:${(c.caller as Row).qualified_name}`).sort()).toEqual(["src/channels.ts:createChannel", "src/db.ts:repo.save"]);
    // Appel par nom listé à part (les résolus ne l'évincent pas), sans définition associée.
    expect(q.callers.total_by_name).toBe(1);
    expect(q.callers.by_name).toEqual([expect.objectContaining({ path: "src/rpc.ts", called_as: "c.query", caller: expect.objectContaining({ name: "viaClient" }) })]);
    expect(q.callers.by_name[0].definition_id).toBeUndefined();
    const save = (await lookup("repo.save")).json();
    expect(save.definitions[0]).toMatchObject({ kind: "method", qualified_name: "repo.save" });
    expect(save.callers.resolved).toEqual([expect.objectContaining({ path: "src/channels.ts", called_as: "repo.save" })]);
    const cc = (await lookup("createChannel")).json();
    const callers = [...cc.callers.resolved].map((c: Row) => `${c.path}:${(c.caller as Row).name}:${c.is_test}`).sort();
    expect(callers).toEqual(["src/channels.test.ts:channels.test.ts:true", "src/channels.ts:GET /api/channels:false"]);
    const route = (await lookup("GET /api/channels")).json();
    expect(route.definitions).toEqual([expect.objectContaining({ kind: "route_handler", path: "src/channels.ts", meta: { route: expect.objectContaining({ method: "GET", path: "/api/channels" }) } })]); // CC LOT 4 : + auth, rate_limited, receiver
    const role = (await lookup("get_role")).json();
    expect(role.definitions.map((d: Row) => `${d.path}:${d.latest === true}`)).toEqual(["db/migrations/001_roles.sql:false", "db/migrations/002_roles.sql:true"]);
    const latest = role.definitions.find((d: Row) => d.latest).id as string;
    expect(role.callers.resolved.map((c: Row) => `${c.path}:${(c.caller as Row).name}`).sort()).toEqual(["db/migrations/002_roles.sql:caller", "src/rpc.ts:role"]);
    for (const c of role.callers.resolved) expect(c.definition_id).toBe(latest);
    const first = role.definitions.find((d: Row) => !d.latest).id as string;
    expect((await lookup("get_role", `&definition=${first}`)).json().callers.resolved).toEqual([]);
    if (pythonAvailable) {
      const py = (await lookup("compute_total")).json();
      expect(py.definitions).toEqual([expect.objectContaining({ path: "backend2/app/billing.py", line_start: 1 })]);
      expect(py.callers.resolved).toEqual([expect.objectContaining({ path: "backend2/app/main.py", caller: expect.objectContaining({ name: "run" }) })]);
    }
    // Faute de frappe → suggestion ; occurrences par l'index lexical.
    expect((await lookup("createChanel")).json()).toMatchObject({ definitions: [], suggestions: ["createChannel"] });
    expect(q.occurrences.total).toBeGreaterThanOrEqual(2);
    // Hors ligne : la consultation ne lit aucun fichier.
    const spy = vi.spyOn(fsp, "open");
    try {
      await lookup("query");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("réindexation PAR DIFFÉRENCE : rien réécrit sans changement ; fichier modifié puis supprimé suivis, appelants re-résolus", async () => {
    const same = await index();
    expect(same.statusCode, same.body).toBe(200);
    const w = same.json().writes;
    for (const t of ["files", "symbols", "references", "dependencies"]) expect(w[t], t).toMatchObject({ inserted: 0, updated: 0, deleted: 0 });
    expect(same.json().repositories[0].changes).toMatchObject({ created: 0, modified: 0, deleted: 0 });
    const before = (await lookup("query")).json().definitions[0].id as string;
    // db.ts : une ligne ajoutée en tête → « query » change de ligne (nouvel identifiant), ses appelants suivent.
    writeFixture("src/db.ts", `// en-tête\n${CODE["src/db.ts"]}`);
    fs.rmSync(path.join(root, "src", "rpc.ts"));
    const changed = await index();
    expect(changed.statusCode, changed.body).toBe(200);
    const cw = changed.json().writes;
    expect(cw.files).toMatchObject({ inserted: 0, updated: 1, deleted: 1 });
    expect(cw.symbols.unchanged).toBeGreaterThan(5);
    expect(changed.json().repositories[0].changes).toMatchObject({ created: 0, modified: 1, deleted: 1 });
    const q = (await lookup("query")).json();
    expect(q.definitions).toEqual([expect.objectContaining({ path: "src/db.ts", line_start: 3 })]);
    expect(q.definitions[0].id).not.toBe(before);
    expect(q.callers.resolved.map((c: Row) => c.path).sort()).toEqual(["src/channels.ts", "src/db.ts"]);
    expect((await lookup("get_role")).json().callers.resolved.map((c: Row) => c.path)).toEqual(["db/migrations/002_roles.sql"]);
    const refs = await pool.query("SELECT count(*)::int AS n FROM soulbah.code_references WHERE project_id = $1 AND to_symbol_id = $2", [projectId, before]);
    expect(refs.rows[0].n).toBe(0);
    // Journal du dépôt de CE passage (les passages précédents restent : ajout seul, dépôts archivés).
    const events = await pool.query(
      `SELECT e.path, e.kind FROM soulbah.code_change_events e JOIN soulbah.project_repositories r ON r.id = e.repository_id AND r.authorized
       WHERE e.project_id = $1 AND e.kind IN ('modified', 'deleted') ORDER BY e.path`,
      [projectId],
    );
    expect(events.rows).toEqual([{ path: "src/db.ts", kind: "modified" }, { path: "src/rpc.ts", kind: "deleted" }]);
  });

  it("listage INCOMPLET (dossier illisible) : rien n'est supprimé, aucun événement « deleted » ; listage complet ensuite", async () => {
    const deletedEvents = async () => Number((await pool.query("SELECT count(*)::int AS n FROM soulbah.code_change_events WHERE project_id = $1 AND kind = 'deleted'", [projectId])).rows[0].n);
    const d0 = await deletedEvents();
    const files0 = Number((await pool.query("SELECT count(*)::int AS n FROM soulbah.code_files WHERE project_id = $1", [projectId])).rows[0].n);
    const orig = fsp.readdir.bind(fsp);
    const srcDir = path.join(root, "src");
    const spy = vi.spyOn(fsp, "readdir").mockImplementation(((p: Parameters<typeof fsp.readdir>[0], o?: unknown) => {
      if (path.resolve(String(p)) === srcDir) return Promise.reject(Object.assign(new Error("EPERM"), { code: "EPERM" }));
      return orig(p, o as never);
    }) as typeof fsp.readdir);
    let r: Awaited<ReturnType<typeof index>>;
    try {
      r = await index();
    } finally {
      spy.mockRestore();
    }
    expect(r.statusCode, r.body).toBe(200);
    const rep = r.json().repositories[0];
    expect(rep.listing).toMatchObject({ complete: false, unreadable_dirs: 1 });
    expect(rep.listing.preserved).toBeGreaterThanOrEqual(3);
    expect(r.json().writes.files.deleted).toBe(0);
    expect(r.json().writes.symbols.deleted).toBe(0);
    expect(await deletedEvents()).toBe(d0);
    expect(Number((await pool.query("SELECT count(*)::int AS n FROM soulbah.code_files WHERE project_id = $1", [projectId])).rows[0].n)).toBe(files0);
    // Les fichiers non vus restent consultables tels quels.
    expect((await lookup("query")).json().definitions).toEqual([expect.objectContaining({ path: "src/db.ts" })]);
    const again = await index();
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json().repositories[0].listing).toEqual({ complete: true, unreadable_dirs: 0, preserved: 0 });
  });

  it("STOP pressé PENDANT l'écriture : n'attend pas la fin de l'écriture (< 1 s), qui est annulée (rien d'écrit)", async () => {
    writeFixture("src/during.ts", "export function duringFn() {}\n");
    // Le test bloque l'écriture de l'état de l'index : l'indexation est arrêtée APRÈS l'écriture des symboles,
    // AVANT le COMMIT. Le STOP (UPDATE de system_state) ne doit pas attendre la fin de cette écriture.
    await admin.query("BEGIN");
    await admin.query("LOCK TABLE soulbah.code_index_state IN EXCLUSIVE MODE");
    let pending: ReturnType<typeof index> | null = null;
    let stopMs = -1;
    try {
      pending = index();
      const deadline = Date.now() + 60_000;
      while ((await pool.query("SELECT count(*)::int AS n FROM pg_locks WHERE relation = 'soulbah.code_index_state'::regclass AND NOT granted")).rows[0].n === 0) {
        if (Date.now() > deadline) throw new Error("l'indexation n'a pas atteint l'écriture de l'état");
        await new Promise((res) => setTimeout(res, 50));
      }
      const t0 = Date.now();
      await setStop(true);
      stopMs = Date.now() - t0;
    } finally {
      await admin.query("ROLLBACK");
    }
    const res = await pending!;
    expect(stopMs).toBeGreaterThanOrEqual(0);
    expect(stopMs).toBeLessThan(1_000);
    expect(res.statusCode, res.body).toBe(423);
    await setStop(false);
    expect((await lookup("duringFn")).json().definitions).toEqual([]);
    const state = (await pool.query("SELECT s.status FROM soulbah.code_index_state s JOIN soulbah.project_repositories r ON r.id = s.repository_id WHERE r.project_id = $1 AND r.authorized", [projectId])).rows[0];
    expect(state.status).toBe("idle"); // un STOP n'est pas un échec
    fs.rmSync(path.join(root, "src", "during.ts"));
  });

  it("STOP SOULBAH : refusée (423) avant, et SOUS VERROU avant d'écrire (rien d'écrit) ; une indexation à la fois (409)", async () => {
    await setStop(true);
    const r = await index();
    expect(r.statusCode).toBe(423);
    expect(r.json().error).toMatch(/STOP/);
    await setStop(false);
    const symbols = async () => Number((await pool.query("SELECT count(*)::int AS n FROM soulbah.code_symbols WHERE project_id = $1", [projectId])).rows[0].n);
    const n0 = await symbols();
    writeFixture("src/extra.ts", "export function extraFn() {}\n");
    // Le test tient le verrou consultatif du projet : la 1re indexation lit tout puis attend à l'écriture ; la 2e
    // est refusée (409) ; STOP pendant l'attente → la 1re échoue sous verrou (423), sans rien écrire.
    const lockArgs = [projectId];
    await admin.query("SELECT pg_advisory_lock(hashtext('soulbah.code_index'), hashtext($1))", lockArgs);
    let first: ReturnType<typeof index> | null = null;
    try {
      first = index();
      const deadline = Date.now() + 60_000;
      while ((await pool.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rows[0].n === 0) {
        if (Date.now() > deadline) throw new Error("l'indexation n'a pas atteint sa phase d'écriture");
        await new Promise((res) => setTimeout(res, 50));
      }
      const second = await index();
      expect(second.statusCode).toBe(409);
      expect(second.json().error).toMatch(/déjà en cours/);
      await setStop(true);
    } finally {
      await admin.query("SELECT pg_advisory_unlock(hashtext('soulbah.code_index'), hashtext($1))", lockArgs);
    }
    const res = await first!;
    expect(res.statusCode, res.body).toBe(423);
    expect(await symbols()).toBe(n0);
    await setStop(false);
    const ok = await index();
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().writes.symbols.inserted).toBeGreaterThanOrEqual(2);
    expect((await lookup("extraFn")).json().definitions).toHaveLength(1);
  });

  it("journal en ajout seul : un dépôt indexé est archivé (non autorisé, plus consulté), jamais supprimé", async () => {
    await expect(pool.query("DELETE FROM soulbah.code_change_events WHERE project_id = $1", [projectId])).rejects.toThrow(/ajout seul/);
    const repoId = String((await pool.query("SELECT id FROM soulbah.project_repositories WHERE project_id = $1 AND authorized", [projectId])).rows[0].id);
    await expect(pool.query("DELETE FROM soulbah.project_repositories WHERE id = $1", [repoId])).rejects.toThrow();
    expect(await retireRepositories(pool, projectId)).toEqual({ deleted: 0, archived: 1 });
    expect((await pool.query("SELECT count(*)::int AS n FROM soulbah.code_files WHERE repository_id = $1", [repoId])).rows[0].n).toBe(0);
    expect((await lookup("query")).json().definitions).toEqual([]);
    const overview = (await app.inject({ method: "GET", url: `/api/admin/projects/${SLUG}/code`, headers: as(ADMIN) })).json();
    expect(overview.repositories).toEqual([]);
    expect((await index()).statusCode).toBe(409);
  });
});
