// CC LOT 5 — écrans et parcours sur un VRAI Postgres (base de test soulbah_test) : interfaces relevées depuis les
// routeurs, chemins complets, écrans (y compris chargés à la demande), contrôles d'accès, appels d'API reliés aux
// endpoints du graphe (préfixe d'un utilitaire de requête compris), navigation, parcours reconstitué avec ses
// fichiers (écran → appel → gestionnaire → table → migration), réindexation sans écriture, droits (admin ; clé agent
// et compte sans rôle refusés), canari absent, audit en compteurs, dépôt archivé : plus rien de visible.
// Projet de test dédié (« cc05-test »), noms inventés. JWT simulé (x-test-user) ; le reste est réel.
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
const SUPER = "a0000000-0000-4000-8000-0000000000f1";
const ADMIN = "a0000000-0000-4000-8000-0000000000f2";
const PLAIN = "a0000000-0000-4000-8000-0000000000f3";
const USERS = [SUPER, ADMIN, PLAIN];
const SLUG = "cc05-test";
const CANARY = "CANARI_SECRET_cc05_ecrans_jamais_lu";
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
      request.user = { id: u, email: `${u.slice(-2)}@cc05.test` };
    },
  };
});

type Row = Record<string, unknown>;
type Pool = { query: (sql: string, values?: unknown[]) => Promise<{ rows: Row[]; rowCount: number | null }>; end: () => Promise<void> };

const MIG = "api/supabase/migrations";
/** Dépôt factice : un frontend (routeur JSX), une console (routes préfixées par son utilitaire), une API Fastify, une base. */
const CODE: Record<string, string> = {
  "package.json": JSON.stringify({ name: "fixture-cc05", version: "1.0.0", private: true, workspaces: ["web", "console", "api"] }),
  "web/package.json": JSON.stringify({ name: "@atelier/web", version: "1.0.0", dependencies: { react: "18.0.0", "react-router-dom": "6.0.0" } }),
  "console/package.json": JSON.stringify({ name: "@atelier/console", version: "1.0.0", dependencies: { react: "18.0.0" } }),
  "api/package.json": JSON.stringify({ name: "@atelier/api", version: "1.0.0", dependencies: { fastify: "5.0.0" } }),
  [`${MIG}/20260101000000_init.sql`]: "create table public.notes (id uuid primary key, body text);\ncreate table public.note_locks (id uuid primary key, note uuid references public.notes(id));\n",
  "api/src/app.ts": "import Fastify from 'fastify';\nimport { notesRoutes } from './notes';\nimport { consoleRoutes } from './console';\nconst app = Fastify();\napp.register(notesRoutes, { prefix: '/v1' });\napp.register(consoleRoutes, { prefix: '/console/v1' });\n",
  "api/src/notes.ts": [
    "export async function notesRoutes(app) {",
    "  app.get('/notes', async () => supabase.from('notes').select('id'));",
    "  app.get('/notes/:id', async () => supabase.from('notes').select('*'));",
    "  app.patch('/notes/:id', async () => supabase.from('notes').update({ body: 'x' }));",
    "}",
    "",
  ].join("\n"),
  "api/src/console.ts": "export async function consoleRoutes(app) {\n  app.get('/notes', async () => supabase.from('notes').select('id'));\n  app.post('/notes/:id/lock', async () => supabase.from('note_locks').insert({}));\n}\n",
  "web/src/App.tsx": [
    "import { Routes, Route, Navigate } from 'react-router-dom';",
    "import { Shell } from './Shell';",
    "import { HomePage } from './pages/HomePage';",
    "import { RequireMember } from './auth/RequireMember';",
    "const NotesPage = lazy(() => import('./pages/notes/NotesPage').then((m) => ({ default: m.NotesPage })));",
    "import { NotePage } from './pages/notes/NotePage';",
    "export function App() {",
    "  return (",
    "    <Routes>",
    '      <Route path="/" element={<Shell />}>',
    "        <Route index element={<HomePage />} />",
    '        <Route path="notes" element={<NotesPage />} />',
    '        <Route path="notes/:id" element={<RequireMember><NotePage /></RequireMember>} />',
    '        <Route path="ancien" element={<Navigate to="/notes" replace />} />',
    "      </Route>",
    "    </Routes>",
    "  );",
    "}",
    "",
  ].join("\n"),
  "web/src/Shell.tsx": "export function Shell() { return <Outlet />; }\n",
  "web/src/auth/RequireMember.tsx": "export function RequireMember({ children }) { return children; }\n",
  "web/src/pages/HomePage.tsx": 'export function HomePage() { return <Link to="/notes">notes</Link>; }\n',
  "web/src/pages/notes/NotesPage.tsx": "import { useNotes } from '../../api/notes';\nexport function NotesPage() { const q = useNotes(); return <Link to={`/notes/${q.id}`}>x</Link>; }\n",
  "web/src/pages/notes/NotePage.tsx": "import { useNote, useSaveNote } from '../../api/notes';\nexport function NotePage({ id }) { useNote(id); useSaveNote(id); return null; }\n",
  "web/src/api/notes.ts": [
    "export const useNotes = () => useQuery({ queryFn: () => call('/v1/notes' + qs({ limit: 20 }), typed()) });",
    "export const useNote = (id) => useQuery({ queryFn: () => call(apiPath`/v1/notes/${id}`, typed()) });",
    "export const useSaveNote = (id) => useMutation({ mutationFn: (b) => call(apiPath`/v1/notes/${id}`, typed(), { method: 'PATCH', body: b }) });",
    "export const legacy = () => call('/v1/legacy/thing', typed());",
    "",
  ].join("\n"),
  "console/src/App.tsx": "import { Routes, Route } from 'react-router-dom';\nimport { NotesAdmin } from './NotesAdmin';\nexport function ConsoleApp() { return <Routes><Route path=\"/notes\" element={<Can permission=\"notes.manage\"><NotesAdmin /></Can>} /></Routes>; }\n",
  "console/src/Can.tsx": "export function Can({ permission, children }) { return children; }\n",
  "console/src/lib/http.ts": "export async function consoleRequest(path, init = {}) { return fetch(`${baseUrl}/console/v1${path}`, init); }\nexport function usePaged(key, path) { return useInfiniteQuery({ queryKey: key, queryFn: ({ pageParam }) => consoleRequest(path(pageParam)) }); }\n",
  "console/src/NotesAdmin.tsx": "import { usePaged, consoleRequest } from './lib/http';\nexport function NotesAdmin({ id }) { usePaged(['n'], (cursor) => '/notes' + qs({ cursor })); consoleRequest(`/notes/${id}/lock`, { method: 'POST' }); return null; }\n",
};
const SECRETS = [".env", "web/.env.local", "config/secrets.json"];

describe.skipIf(!RUN)("Écrans et parcours (CC LOT 5) sur Postgres réel", () => {
  let app: FastifyInstance;
  let pool: Pool;
  let admin: import("pg").Client;
  let totpLib: typeof import("../../src/trustedCore/totp");
  const secrets: Record<string, string> = {};
  const lastStep = new Map<string, number>();
  const tokens: Record<string, string> = {};
  const ip: Record<string, string> = { [SUPER]: "127.0.0.61", [ADMIN]: "127.0.0.62", [PLAIN]: "127.0.0.63" };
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
  const index = () => app.inject({ method: "POST", url: `/api/admin/projects/${SLUG}/code/index`, headers: as(ADMIN), remoteAddress: `127.0.5.${++calls}`, payload: {} });
  const get = (url: string, headers: Record<string, string> = as(ADMIN)) => app.inject({ method: "GET", url: `/api/admin/projects/${SLUG}/ui${url}`, headers, remoteAddress: `127.0.6.${++calls % 250}` });

  async function unlocked(fn: (c: { query: Pool["query"] }) => Promise<unknown>) {
    const c = await (pool as unknown as { connect: () => Promise<{ query: Pool["query"]; release: () => void }> }).connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('soulbah.trusted_core', 'unlocked', true), set_config('soulbah.actor', 'test:cc05', true), set_config('soulbah.change_reason', 'tests CC LOT 5', true)");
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
    const { bootstrapAdmin } = await import("../../src/trustedCore/bootstrap");
    const { buildApp } = await import("../../src/app");
    app = await buildApp({ mediaDir: path.join(os.tmpdir(), "soulbah-pg-cc05-media") });
    const pg = (await import("pg")).default;
    admin = new pg.Client({ connectionString: DB_URL });
    await admin.connect();
    auditSeq0 = Number((await pool.query("SELECT coalesce(max(seq), 0) AS s FROM soulbah.audit_logs")).rows[0].s);
    await pool.query("INSERT INTO soulbah.projects (slug, name, kind, description) VALUES ($1, 'Projet de test CC LOT 5', 'other', 'tests d''intégration des écrans et parcours') ON CONFLICT (slug) DO NOTHING", [SLUG]);
    projectId = String((await pool.query("SELECT id FROM soulbah.projects WHERE slug = $1", [SLUG])).rows[0].id);
    await retireRepositories(pool, projectId);
    await unlocked((c) => c.query("DELETE FROM soulbah.principal_roles WHERE principal_type = 'user' AND principal_id = ANY($1::uuid[])", [USERS]));
    for (const u of USERS) await pool.query("INSERT INTO auth.users (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [u, `${u.slice(-2)}@cc05.test`]);
    await pool.query("DELETE FROM soulbah.admin_credentials WHERE user_id = ANY($1::uuid[])", [USERS]);
    secrets[SUPER] = (await bootstrapAdmin(admin, { userId: SUPER, role: "super_admin", actor: "console:test-cc05" })).secretBase32;
    await unlocked((c) => c.query("INSERT INTO soulbah.principal_roles (principal_type, principal_id, role_id) SELECT 'user', $1, id FROM soulbah.roles WHERE name = 'admin'", [ADMIN]));
    secrets[ADMIN] = (await bootstrapAdmin(admin, { userId: ADMIN, actor: "console:test-cc05" })).secretBase32;
    for (const u of [SUPER, ADMIN]) {
      const r = await app.inject({ method: "POST", url: "/api/admin/session", headers: { "x-test-user": u }, remoteAddress: ip[u], payload: { code: nextCode(u) } });
      expect(r.statusCode, r.body).toBe(201);
      tokens[u] = r.json().token;
    }
    fs.mkdirSync(FIXTURES, { recursive: true });
    root = fs.mkdtempSync(path.join(FIXTURES, "cc05-ui-"));
    for (const [rel, content] of Object.entries(CODE)) writeFixture(rel, content);
    for (const rel of SECRETS) writeFixture(rel, `${CANARY}=1\n`);
    const add = await app.inject({ method: "POST", url: `/api/admin/projects/${SLUG}/repositories`, headers: as(SUPER), payload: { name: "fixture", location: root, reason: "tests CC LOT 5" } });
    expect(add.statusCode, add.body).toBe(201);
    // Fiche du projet (CC LOT 2) : composants relevés depuis les package.json (web, console : frontends ; api : backend).
    const scan = await app.inject({ method: "POST", url: `/api/admin/projects/${SLUG}/scan`, headers: as(ADMIN), payload: {} });
    expect(scan.statusCode, scan.body).toBe(200);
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
    for (const u of ["", "/routes", "/screen?path=/notes", "/flow?q=note"]) {
      expect((await get(u, { "x-test-user": PLAIN })).statusCode, u).toBe(401);
      expect((await get(u, { ...as(ADMIN), "x-agent-key": "sbk_x" })).statusCode, u).toBe(403);
    }
    expect((await app.inject({ method: "GET", url: "/api/admin/projects/inconnu/ui", headers: as(ADMIN) })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/admin/projects/..%2Fx/ui/flow?q=a", headers: as(ADMIN) })).statusCode).toBe(400);
    expect((await get("?x=1")).statusCode).toBe(400);
    expect((await get("/routes?x=1")).statusCode).toBe(400);
    expect((await get("/routes?q=")).statusCode).toBe(400);
    expect((await get("/screen")).statusCode).toBe(400);
    expect((await get("/screen?path=notes")).statusCode).toBe(400);
    expect((await get("/flow?q=")).statusCode).toBe(400);
    expect((await get(`/flow?q=${"a".repeat(121)}`)).statusCode).toBe(400);
    expect((await get("/flow?q=a%01b")).statusCode).toBe(400);
    // Avant toute indexation : aucune interface, aucun parcours.
    expect((await get("")).json().surfaces).toEqual([]);
    expect((await get("/flow?q=note")).json()).toEqual(expect.objectContaining({ found: false }));
  });

  it("indexation : interfaces, chemins complets, écrans, contrôles d'accès, appels reliés (préfixe de l'utilitaire compris)", async () => {
    const r = await index();
    expect(r.statusCode, r.body).toBe(200);
    expect(r.body).not.toContain(CANARY);
    const stats = r.json().intelligence.ui.stats;
    expect(stats).toEqual(expect.objectContaining({ surfaces: 2, pages: 4, redirects: 1, screens_resolved: 4, screens_unresolved: 0, api_calls_unmatched: 1 }));
    const overview = (await get("")).json();
    expect(overview.surfaces.map((s: Row) => `${s.name} ${s.kind} ${s.pages}`).sort()).toEqual(["@atelier/console admin 1", "@atelier/web web 3"]);
    expect(overview.endpoints).toEqual({ total: 5, called_from_ui: 5, not_called_from_ui: 0 });
    expect(overview.unmatched_calls).toEqual([expect.objectContaining({ path: "/v1/legacy/thing", file: "web/src/api/notes.ts", line: 4 })]);
    const routes = (await get("/routes")).json();
    expect(routes.routes.map((x: Row) => `${x.role} ${x.path} ${x.screen ?? "-"} ${x.auth_required}`).sort()).toEqual([
      "page / HomePage null",
      "page /notes NotesAdmin true",
      "page /notes NotesPage null",
      "page /notes/:id NotePage true",
      "redirect /ancien - null",
    ]);
    const lazy = routes.routes.find((x: Row) => x.screen === "NotesPage");
    expect(lazy).toEqual(expect.objectContaining({ lazy: true, screen_file: "web/src/pages/notes/NotesPage.tsx", declared_in: { file: "web/src/App.tsx", line: 12 }, endpoints: 1, navigations: 1 }));
    expect((await get("/routes?surface=@atelier/console")).json().routes).toEqual([expect.objectContaining({ path: "/notes", permissions: ["notes.manage"] })]);
    // Un écran : endpoints (méthode, chemin complet), gestionnaire, appel et chaîne, tables et leur migration.
    const screen = (await get("/screen?surface=@atelier/web&path=/notes/:id")).json();
    expect(screen.found).toBe(true);
    expect(screen.endpoints.map((e: Row) => `${e.method} ${e.path}`).sort()).toEqual(["GET /v1/notes/:id", "PATCH /v1/notes/:id"]);
    const patch = screen.endpoints.find((e: Row) => e.method === "PATCH");
    expect(patch.handler).toEqual({ file: "api/src/notes.ts", line: 4 });
    expect(patch.call).toEqual({ file: "web/src/api/notes.ts", line: 3 });
    expect(patch.via.map((v: Row) => v.name)).toEqual(["NotePage", "useSaveNote"]);
    expect(patch.tables).toEqual([expect.objectContaining({ name: "public.notes", usage: "writes", defined_in: { file: `${MIG}/20260101000000_init.sql`, line: 1 } })]);
    expect(screen.reached_from.map((x: Row) => x.path)).toEqual(["/notes"]);
    const consoleScreen = (await get("/screen?surface=@atelier/console&path=/notes")).json();
    expect(consoleScreen.endpoints.map((e: Row) => `${e.method} ${e.path} ${(e.match as string[])[0]}`).sort()).toEqual(["GET /console/v1/notes prefixed", "POST /console/v1/notes/:id/lock prefixed"]);
    // Même chemin sur deux interfaces sans précision : candidats, jamais un choix au hasard.
    const ambiguous = (await get("/screen?path=/notes")).json();
    expect(ambiguous.found).toBe(false);
    expect(ambiguous.candidates.map((x: Row) => x.surface).sort()).toEqual(["@atelier/console", "@atelier/web"]);
  }, 120_000);

  it("parcours « note » : étapes dans l'ordre de la navigation, fichiers par couche jusqu'aux migrations", async () => {
    const f = (await get("/flow?q=notes")).json();
    expect(f.found).toBe(true);
    expect(f.query.terms).toEqual(["notes"]);
    expect(f.steps.map((s: Row) => `${s.position} ${String(s.surface).split("/")[1]} ${s.path}`)).toEqual(["1 web /notes", "2 web /notes/:id", "3 console /notes"]);
    expect(f.steps[0].leads_to).toEqual([2]);
    expect(f.steps[1].entered_from).toEqual([1]);
    expect(f.around).toEqual([expect.objectContaining({ path: "/", relation: "linked_from", step: 1 })]);
    expect(f.files).toEqual({
      screens: ["console/src/NotesAdmin.tsx", "web/src/pages/notes/NotePage.tsx", "web/src/pages/notes/NotesPage.tsx"],
      ui_code: ["console/src/lib/http.ts", "web/src/api/notes.ts"],
      api_handlers: ["api/src/console.ts", "api/src/notes.ts"],
      backend: [],
      migrations: [`${MIG}/20260101000000_init.sql`],
    });
    expect(f.totals).toEqual(expect.objectContaining({ steps: 3, matched: 3, endpoints: 5, tables: 2 }));
    // Singulier, anglais, accents : même parcours ; mot absent : rien de deviné.
    expect((await get("/flow?q=Note")).json().steps.length).toBe(3);
    expect((await get("/flow?q=inexistant")).json().found).toBe(false);
  });

  it("réindexation sans changement : RIEN réécrit ; audit en compteurs ; canari absent de toutes les tables des écrans", async () => {
    const r = await index();
    expect(r.statusCode, r.body).toBe(200);
    for (const [table, w] of Object.entries(r.json().intelligence.ui.writes as Record<string, { inserted: number; updated: number; deleted: number }>)) expect(w, table).toEqual({ inserted: 0, updated: 0, deleted: 0 });
    const audits = (await pool.query("SELECT data AS d FROM soulbah.audit_logs WHERE seq > $1 AND action = 'project.code_graph_built' ORDER BY seq", [auditSeq0])).rows.map((x) => x.d as { ui?: Record<string, unknown> });
    expect(audits.length).toBe(2);
    for (const d of audits) {
      expect(d.ui).toEqual(expect.objectContaining({ surfaces: 2, pages: 4 }));
      const text = JSON.stringify(d);
      expect(text).not.toContain("/notes");
      expect(text).not.toContain("NotePage");
      expect(text).not.toContain(CANARY);
    }
    const dump = await pool.query(
      `SELECT (SELECT coalesce(string_agg(row_to_json(s)::text, ''), '') FROM soulbah.ui_surfaces s WHERE s.project_id = $1)
           || (SELECT coalesce(string_agg(row_to_json(r)::text, ''), '') FROM soulbah.ui_routes r JOIN soulbah.ui_surfaces s ON s.id = r.surface_id WHERE s.project_id = $1)
           || (SELECT coalesce(string_agg(row_to_json(c)::text, ''), '') FROM soulbah.ui_api_calls c WHERE c.project_id = $1) AS d`,
      [projectId],
    );
    expect(String(dump.rows[0].d)).not.toContain(CANARY);
  }, 120_000);

  it("dépôt archivé : ses interfaces, routes et parcours ne sont plus visibles", async () => {
    expect(await retireRepositories(pool, projectId)).toEqual({ deleted: 0, archived: 1 });
    expect((await get("")).json().surfaces).toEqual([]);
    expect((await get("/routes")).json().routes).toEqual([]);
    expect((await get("/flow?q=notes")).json().found).toBe(false);
    expect((await get("/screen?surface=@atelier/web&path=/notes/:id")).json()).toEqual({ found: false, candidates: [] });
  });
});
