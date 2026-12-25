// CC LOT 1 — Trusted Core sur un VRAI Postgres (base de test soulbah_test) : amorçage local (premier PDG, second
// PDG refusé), sessions d'administration par TOTP (anti-rejeu, verrouillage, expiration), rôles (jamais pdg par
// l'API, audités), et les PREUVES DE SORTIE du lot :
//   (1) STOP pendant une mission : ordre « stop » au runtime en moins de 10 s, aucun nouveau bail, tick gelé,
//       V1 sans distribution ni création ; levée (super_admin + TOTP frais) → reprise ;
//   (2) SAFE MODE : écriture refusée (approbation, bail, création V1), lecture permise ;
//   (3) changement d'interrupteur audité : ancien, nouveau, auteur, raison (historique + journal d'audit).
// Plus : budgets (aucun bail au-delà du budget, coût imputé à la mission), version du rôle au bail, santé,
// garde-fous protégés. L'authentification JWT est simulée (x-test-user : plusieurs comptes ; dev-local n'en
// a qu'un) ; la clé agent, la base, le scheduler et les routes sont réels. Sauté sans TEST_DATABASE_URL.
import { createHash, randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";

const DB_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const RUN = DB_URL !== "";
const OWNER = "a0000000-0000-4000-8000-0000000000f0";
const PDG = "a0000000-0000-4000-8000-0000000000f1";
const SUPER = "a0000000-0000-4000-8000-0000000000f2";
const ADMIN = "a0000000-0000-4000-8000-0000000000f3";
const LOCKU = "a0000000-0000-4000-8000-0000000000f4";
const PLAIN = "a0000000-0000-4000-8000-0000000000f5";
const USERS = [OWNER, PDG, SUPER, ADMIN, LOCKU, PLAIN];
if (RUN) {
  process.env.DATABASE_URL = DB_URL;
  process.env.DATABASE_SSL = "false";
  process.env.PG_SSL_CA = "";
  process.env.SOULBAH_ENV = "test";
  process.env.HOST = "127.0.0.1";
  process.env.AUTH_MODE = "dev-local";
  process.env.DEV_LOCAL_TOKEN = randomBytes(32).toString("hex");
  process.env.DEV_LOCAL_USER_ID = OWNER;
  process.env.SOULBAH_APPROVAL_SECRET = randomBytes(32).toString("hex");
  process.env.SOULBAH_MAX_PARALLEL_AGENTS = "6";
  process.env.IA_SERVICE_URL = "http://127.0.0.1:9";
  process.env.SOULBAH_TRUSTED_CORE_KEY = randomBytes(32).toString("base64");
}

// JWT simulé (plusieurs comptes) ; tout le reste (clé agent, base, routes) est réel.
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
      request.user = { id: u, email: `${u.slice(-2)}@cc01.test` };
    },
  };
});

type Row = Record<string, unknown>;
type Pool = { query: (sql: string, values?: unknown[]) => Promise<{ rows: Row[]; rowCount: number | null }>; end: () => Promise<void>; connect: () => Promise<{ query: Pool["query"]; release: () => void }> };

describe.skipIf(!RUN)("Trusted Core (CC LOT 1) sur Postgres réel", () => {
  let app: FastifyInstance;
  let pool: Pool;
  let admin: import("pg").Client;
  let sched: typeof import("../../src/v2/scheduler/scheduler");
  let totpLib: typeof import("../../src/trustedCore/totp");
  let st: typeof import("../../src/trustedCore/systemState");
  let bootstrapAdmin: typeof import("../../src/trustedCore/bootstrap").bootstrapAdmin;
  const rawKey = "sbk_" + randomBytes(32).toString("hex");
  const agent = { "x-agent-key": rawKey };
  const owner = { "x-test-user": OWNER };
  const secrets: Record<string, string> = {};
  const lastStep = new Map<string, number>();
  const tokens: Record<string, string> = {};
  const ip: Record<string, string> = { [PDG]: "127.0.0.11", [SUPER]: "127.0.0.12", [ADMIN]: "127.0.0.13", [LOCKU]: "127.0.0.14", [PLAIN]: "127.0.0.15" };
  let runtimeId = "";
  let sessionId = "";
  let leasedAfterLift: { id: string; attempt: number; security_level: string }[] = [];
  const measures: Record<string, number> = {};
  // Journal d'audit en ajout seul (jamais vidé) : les lectures se limitent aux lignes de CE passage (rejouable).
  let auditSeq0 = 0;

  /** Code TOTP frais (jamais un pas déjà utilisé par ce compte : anti-rejeu). */
  function nextCode(user: string): string {
    const secret = totpLib.base32Decode(secrets[user])!;
    const cur = totpLib.timeStep(Date.now() / 1000);
    const step = Math.max(cur, (lastStep.get(user) ?? -1) + 1);
    if (step > cur + 1) throw new Error("test : plus de deux codes TOTP dans le même pas de 30 s");
    lastStep.set(user, step);
    return totpLib.hotp(secret, step);
  }
  const as = (user: string) => ({ "x-test-user": user, "x-admin-session": tokens[user] ?? "" });

  async function openSession(user: string) {
    const r = await app.inject({ method: "POST", url: "/api/admin/session", headers: { "x-test-user": user }, remoteAddress: ip[user], payload: { code: nextCode(user) } });
    expect(r.statusCode, r.body).toBe(201);
    tokens[user] = r.json().token;
    return r;
  }

  async function resetState() {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('soulbah.actor', 'test:cc01', true), set_config('soulbah.change_reason', 'remise à zéro des tests CC LOT 1', true)");
      await c.query(
        `UPDATE soulbah.system_state SET emergency_stop = false, emergency_stop_reason = NULL, emergency_stop_at = NULL, safe_mode = false, safe_mode_reason = NULL,
           internet_allowed = false, external_ai_allowed = false, computer_control = true, memory_write = true,
           production_changes = 'OFF', self_improvement = 'OFF', security_autopilot = 'OFF', migrations = 'PREPARE_ONLY' WHERE id = 1`,
      );
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    st.invalidateSystemState();
  }

  async function cleanupRoles() {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('soulbah.trusted_core', 'unlocked', true)");
      await c.query("DELETE FROM soulbah.principal_roles WHERE principal_type = 'user' AND principal_id = ANY($1::uuid[])", [USERS]);
      await c.query("COMMIT");
    } finally {
      c.release();
    }
  }

  beforeAll(async () => {
    ({ pool } = (await import("../../src/db")) as unknown as { pool: Pool });
    const db = (await import("../../src/db")) as unknown as { initDb: () => Promise<void> };
    await db.initDb();
    const { hashKey } = await import("../../src/services/agentKeys");
    sched = await import("../../src/v2/scheduler/scheduler");
    totpLib = await import("../../src/trustedCore/totp");
    st = await import("../../src/trustedCore/systemState");
    ({ bootstrapAdmin } = await import("../../src/trustedCore/bootstrap"));
    const { buildApp } = await import("../../src/app");
    app = await buildApp({ mediaDir: path.join(os.tmpdir(), "soulbah-pg-cc01-media") });
    const pg = (await import("pg")).default;
    admin = new pg.Client({ connectionString: DB_URL });
    await admin.connect();
    await cleanupRoles();
    auditSeq0 = Number((await pool.query("SELECT coalesce(max(seq), 0) AS s FROM soulbah.audit_logs")).rows[0].s);
    for (const u of USERS) await pool.query("INSERT INTO auth.users (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [u, `${u.slice(-2)}@cc01.test`]);
    await pool.query("DELETE FROM soulbah.admin_credentials WHERE user_id = ANY($1::uuid[])", [USERS]);
    await pool.query("INSERT INTO agent_keys (user_id, key_hash, label, allowed_dirs) VALUES ($1, $2, 'PC cc01', '[\"C:\\\\w\"]'::jsonb)", [OWNER, hashKey(rawKey)]);
    const reg = await app.inject({ method: "POST", url: "/api/v2/runtime/register", headers: agent, payload: { hostname: "pc-cc01", version: "2.0.0", protocol: 1, max_slots: 6 } });
    expect(reg.statusCode, reg.body).toBe(200);
    runtimeId = reg.json().runtime_id;
    await resetState();
  });

  afterAll(async () => {
    try {
      await resetState();
      await cleanupRoles();
      await pool.query("DELETE FROM soulbah.sessions WHERE user_id = $1", [OWNER]);
      await pool.query("DELETE FROM soulbah.runtimes WHERE user_id = $1", [OWNER]);
      await pool.query("DELETE FROM soulbah.permissions WHERE user_id = $1", [OWNER]);
      await pool.query("DELETE FROM soulbah.tool_calls WHERE user_id = $1", [OWNER]);
      await pool.query("DELETE FROM soulbah.user_settings WHERE user_id = $1", [OWNER]);
      await pool.query("DELETE FROM agent_tasks WHERE user_id = $1", [OWNER]);
      await pool.query("DELETE FROM agent_keys WHERE user_id = $1", [OWNER]);
      await pool.query("DELETE FROM user_roles WHERE user_id = ANY($1::uuid[])", [USERS]);
      await pool.query("DELETE FROM profiles WHERE user_id = ANY($1::uuid[])", [USERS]);
      await pool.query("DELETE FROM auth.users WHERE id = ANY($1::uuid[])", [USERS]); // cascade : admin_credentials, admin_sessions
    } finally {
      await admin.end().catch(() => {});
      await app.close();
      await pool.end();
    }
    if (Object.keys(measures).length) console.log(`[CC LOT 1] mesures : ${JSON.stringify(measures)}`);
  });

  it("amorçage local : premier PDG (secret et codes rendus une fois, jamais en base en clair), second PDG refusé", async () => {
    const pdg = await bootstrapAdmin(admin, { userId: PDG, role: "pdg", actor: "console:test-cc01" });
    expect(pdg).toMatchObject({ role: "pdg", roleGranted: true, reenrolled: false });
    expect(pdg.recoveryCodes).toHaveLength(10);
    expect(pdg.otpauthUri).toContain(`secret=${pdg.secretBase32}`);
    secrets[PDG] = pdg.secretBase32;
    const cred = await pool.query("SELECT totp_secret_enc, recovery_code_hashes FROM soulbah.admin_credentials WHERE user_id = $1", [PDG]);
    expect(String(cred.rows[0].totp_secret_enc)).not.toContain(pdg.secretBase32);
    expect((cred.rows[0].recovery_code_hashes as string[]).some((h) => pdg.recoveryCodes.some((c) => h.includes(c.replace("-", ""))))).toBe(false);
    await expect(bootstrapAdmin(admin, { userId: SUPER, role: "pdg", actor: "console:test-cc01" })).rejects.toThrow(/un PDG existe déjà/);
    await expect(bootstrapAdmin(admin, { userId: PDG, role: "pdg", actor: "console:test-cc01" })).rejects.toThrow(/déjà PDG/);
    await expect(bootstrapAdmin(admin, { userId: PLAIN, actor: "console:test-cc01" })).rejects.toThrow(/aucun rôle d'administration/);
    const sup = await bootstrapAdmin(admin, { userId: SUPER, role: "super_admin", actor: "console:test-cc01" });
    secrets[SUPER] = sup.secretBase32;
    const audit = await pool.query("SELECT actor, data FROM soulbah.audit_logs WHERE action = 'admin.bootstrap' AND user_id = ANY($1::uuid[]) AND seq > $2 ORDER BY seq", [[PDG, SUPER], auditSeq0]);
    expect(audit.rows.map((a) => a.actor)).toEqual(["console:test-cc01", "console:test-cc01"]);
    expect(JSON.stringify(audit.rows)).not.toContain(pdg.secretBase32);
    // Garde en base : un rôle d'administration hors du chemin habilité est refusé, même en postgres.
    await expect(pool.query("INSERT INTO soulbah.principal_roles (principal_type, principal_id, role_id) SELECT 'user', $1, id FROM soulbah.roles WHERE name = 'pdg'", [PLAIN])).rejects.toThrow(/hors du chemin habilité/);
  });

  it("session d'administration : TOTP → jeton remis une fois (haché en base), rejeu refusé, clé agent refusée", async () => {
    const code = nextCode(PDG);
    const r = await app.inject({ method: "POST", url: "/api/admin/session", headers: { "x-test-user": PDG }, remoteAddress: ip[PDG], payload: { code } });
    expect(r.statusCode, r.body).toBe(201);
    tokens[PDG] = r.json().token;
    expect(tokens[PDG]).toMatch(/^sbadm_[A-Za-z0-9_-]{43}$/);
    const stored = await pool.query("SELECT token_hash, expires_at - created_at AS ttl FROM soulbah.admin_sessions WHERE user_id = $1 AND revoked_at IS NULL", [PDG]);
    expect(stored.rows[0].token_hash).toBe(createHash("sha256").update(tokens[PDG]).digest("hex"));
    const replay = await app.inject({ method: "POST", url: "/api/admin/session", headers: { "x-test-user": PDG }, remoteAddress: ip[PDG], payload: { code } });
    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toMatchObject({ reason: "replay" });
    const me = await app.inject({ method: "GET", url: "/api/admin/me", headers: as(PDG) });
    expect(me.json()).toMatchObject({ roles: ["pdg"], is_admin: true, trusted_core_ready: true, second_factor: { enrolled: true, recovery_codes_remaining: 10 }, session: { active: true } });
    for (const url of ["/api/admin/me", "/api/admin/health", "/api/admin/roles"]) {
      const viaAgent = await app.inject({ method: "GET", url, headers: { ...as(PDG), ...agent } });
      expect(viaAgent.statusCode, url).toBe(403);
    }
    const stopViaAgent = await app.inject({ method: "POST", url: "/api/admin/stop", headers: { ...as(PDG), ...agent }, payload: { reason: "tentative d'un agent" } });
    expect(stopViaAgent.statusCode).toBe(403);
    expect((await pool.query("SELECT emergency_stop FROM soulbah.system_state WHERE id = 1")).rows[0].emergency_stop).toBe(false);
    const plain = await app.inject({ method: "POST", url: "/api/admin/session", headers: { "x-test-user": PLAIN }, remoteAddress: ip[PLAIN], payload: { code: "123456" } });
    expect(plain.statusCode).toBe(403);
  });

  it("rôles : le PDG attribue admin (audité, confirmation de session < 5 min) ; jamais pdg ; super_admin ne s'attribue pas pdg", async () => {
    const grant = (user: string, role: string, h = as(PDG)) => app.inject({ method: "POST", url: "/api/admin/roles", headers: h, payload: { user_id: user, role, reason: "équipe d'exploitation" } });
    expect((await grant(ADMIN, "admin")).statusCode).toBe(201);
    expect((await grant(ADMIN, "admin")).statusCode).toBe(409);
    expect((await grant(LOCKU, "admin")).statusCode).toBe(201);
    const pdgViaApi = await grant(SUPER, "pdg");
    expect(pdgViaApi.statusCode).toBe(403);
    const audit = await pool.query("SELECT data FROM soulbah.audit_logs WHERE action = 'role.granted' AND user_id = $1 AND seq > $2 ORDER BY seq", [PDG, auditSeq0]);
    expect(audit.rows.map((a) => (a.data as Row).target_user)).toEqual([ADMIN, LOCKU]);
    secrets[ADMIN] = (await bootstrapAdmin(admin, { userId: ADMIN, actor: "console:test-cc01" })).secretBase32;
    secrets[LOCKU] = (await bootstrapAdmin(admin, { userId: LOCKU, actor: "console:test-cc01" })).secretBase32;
    await openSession(SUPER);
    await openSession(ADMIN);
    const self = await grant(SUPER, "pdg", as(SUPER));
    expect(self.statusCode).toBe(403);
    expect(self.json()).toMatchObject({ required_role: "pdg" });
    const pdgs = await pool.query("SELECT pr.principal_id FROM soulbah.principal_roles pr JOIN soulbah.roles r ON r.id = pr.role_id WHERE r.name = 'pdg' AND pr.principal_id = ANY($1::uuid[])", [USERS]);
    expect(pdgs.rows.map((r) => r.principal_id)).toEqual([PDG]);
    const list = await app.inject({ method: "GET", url: "/api/admin/roles", headers: as(ADMIN) });
    const mine = (list.json().assignments as Row[]).filter((a) => USERS.includes(String(a.user_id)));
    expect(mine.map((a) => `${a.role}:${a.second_factor_enrolled}`).sort()).toEqual(["admin:true", "admin:true", "pdg:true", "super_admin:true"]);
  });

  it("verrouillage : 5 codes faux → compte verrouillé 15 min (423), même avec le bon code", async () => {
    const tryCode = (code: string) => app.inject({ method: "POST", url: "/api/admin/session", headers: { "x-test-user": LOCKU }, remoteAddress: ip[LOCKU], payload: { code } });
    for (let i = 0; i < 4; i++) expect((await tryCode("000000")).statusCode).toBe(401);
    const fifth = await tryCode("000000");
    expect(fifth.statusCode).toBe(423);
    const locked = await pool.query("SELECT locked_until - now() AS left FROM soulbah.admin_credentials WHERE user_id = $1", [LOCKU]);
    expect(locked.rows[0].left).toBeTruthy();
    const good = await app.inject({ method: "POST", url: "/api/admin/session", headers: { "x-test-user": LOCKU }, remoteAddress: "127.0.0.24", payload: { code: nextCode(LOCKU) } });
    expect(good.statusCode).toBe(423);
    expect((await pool.query("SELECT count(*)::int AS n FROM soulbah.audit_logs WHERE action = 'admin.locked' AND user_id = $1 AND seq > $2", [LOCKU, auditSeq0])).rows[0].n).toBe(1);
  });

  it("PREUVE 1 — STOP pendant une mission : « stop » au runtime < 10 s, aucun nouveau bail, tick gelé, V1 arrêté ; levée par super_admin + TOTP → reprise", async () => {
    // Mission en cours : 2 tâches d'écriture (L1) + 1 lecture (L0) ; une tâche reçoit un bail (RUNNING).
    const plan = {
      nodes: [
        { key: "ecrire_a", title: "Écrire A", role: "coder", security_level: "L1" },
        { key: "ecrire_b", title: "Écrire B", role: "coder", security_level: "L1" },
        { key: "lire", title: "Lire", role: "researcher", security_level: "L0" },
      ],
      edges: [],
    };
    const created = await app.inject({ method: "POST", url: "/api/v2/sessions", headers: owner, payload: { goal: "mission CC LOT 1", plan } });
    expect(created.statusCode, created.body).toBe(201);
    sessionId = created.json().session.id;
    expect((await app.inject({ method: "POST", url: `/api/v2/sessions/${sessionId}/approve`, headers: owner })).statusCode).toBe(200);
    await sched.tick();
    const first = await app.inject({ method: "POST", url: "/api/v2/runtime/lease", headers: agent, payload: { runtime_id: runtimeId, slots: 1 } });
    expect(first.json().emergency_stop).toBe(false);
    const leased = first.json().tasks as { id: string; attempt: number; role: string; max_security_level: string }[];
    expect(leased).toHaveLength(1);
    const running = leased[0];
    // Défaut (d) : l'agent créé au bail porte la version réelle du rôle et sa définition du registre.
    const agentRow = await pool.query(
      "SELECT a.role_version, a.definition_id, a.version_id, v.version FROM soulbah.agents a LEFT JOIN soulbah.agent_definition_versions v ON v.id = a.version_id WHERE a.current_task_id = $1",
      [running.id],
    );
    expect(agentRow.rows[0].definition_id).toBeTruthy();
    expect(agentRow.rows[0].role_version).toBe(agentRow.rows[0].version);
    expect(agentRow.rows[0].role_version).toBe("1.1.0"); // coder et researcher : 1.1.0 (registre = shared/roles/roles.json)
    // Défaut (a) : plafond remis au runtime = min(mission L2, utilisateur L2 par défaut).
    expect(running.max_security_level).toBe("L2");

    const t0 = performance.now();
    const stop = await app.inject({ method: "POST", url: "/api/admin/stop", headers: as(ADMIN), payload: { reason: "comportement anormal observé" } });
    expect(stop.statusCode, stop.body).toBe(200);
    expect(stop.json()).toMatchObject({ emergency_stop: true, changed: true, stopped_tasks: 1 });
    const control = await app.inject({ method: "GET", url: "/api/v2/runtime/control", headers: agent });
    expect(control.json()).toMatchObject({ emergency_stop: true, safe_mode: false, computer_control: true });
    const ka = await app.inject({ method: "POST", url: "/api/v2/runtime/keepalive", headers: agent, payload: { runtime_id: runtimeId, tasks: [{ task_id: running.id, attempt: running.attempt }] } });
    const kaTask = ka.json().tasks[0];
    measures.stop_to_runtime_stop_ms = Math.round(performance.now() - t0);
    expect(kaTask).toMatchObject({ control: "stop", status: "BLOCKED" });
    expect(kaTask.stop_reason).toBe("STOP SOULBAH : comportement anormal observé");
    expect(measures.stop_to_runtime_stop_ms).toBeLessThan(10_000);
    const task = await pool.query("SELECT status, blocked_reason, escalate_at, lease_expires_at FROM soulbah.tasks WHERE id = $1", [running.id]);
    expect(task.rows[0]).toMatchObject({ status: "BLOCKED", blocked_reason: "STOP SOULBAH : comportement anormal observé", escalate_at: null, lease_expires_at: null });

    // Aucun nouveau bail ; tick gelé (aucune promotion) ; P1 n'exécute rien.
    const lease = await app.inject({ method: "POST", url: "/api/v2/runtime/lease", headers: agent, payload: { runtime_id: runtimeId, slots: 6 } });
    expect(lease.json()).toMatchObject({ tasks: [], emergency_stop: true });
    expect((await sched.tick()).stopped).toBe(true);
    const ready = await pool.query("SELECT count(*)::int AS n FROM soulbah.tasks WHERE session_id = $1 AND status = 'READY'", [sessionId]);
    expect(ready.rows[0].n).toBe(2);
    const auditStop = await pool.query("SELECT actor, data FROM soulbah.audit_logs WHERE action = 'system.emergency_stop' ORDER BY seq DESC LIMIT 1");
    expect(auditStop.rows[0]).toMatchObject({ actor: `user:${ADMIN}`, data: { from: false, to: true, reason: "comportement anormal observé", paused_tasks: 1 } });

    // V1 : ni création, ni distribution, ni démarrage ; la tâche en cours reçoit « stop ».
    const v1 = await app.inject({ method: "POST", url: "/api/agent-tasks", headers: owner, payload: { task_type: "goal", payload: { steps: [{ type: "list_dir", path: "C:\\w" }] } } });
    expect(v1.statusCode).toBe(423);
    const pending = await pool.query("INSERT INTO agent_tasks (user_id, task_type, status, payload) VALUES ($1, 'goal', 'pending', '{\"steps\":[{\"type\":\"list_dir\",\"path\":\"C:\\\\w\"}]}'::jsonb) RETURNING id", [OWNER]);
    const inProgress = await pool.query("INSERT INTO agent_tasks (user_id, task_type, status, payload) VALUES ($1, 'goal', 'in_progress', '{\"steps\":[]}'::jsonb) RETURNING id", [OWNER]);
    expect((await app.inject({ method: "GET", url: "/api/agent-tasks/poll", headers: agent })).json()).toMatchObject({ tasks: [], emergency_stop: true });
    expect((await app.inject({ method: "GET", url: `/api/agent-tasks/${inProgress.rows[0].id}/control`, headers: agent })).json()).toMatchObject({ control: "stop" });
    const claim = await app.inject({ method: "POST", url: "/api/agent-tasks/update", headers: agent, payload: { task_id: pending.rows[0].id, status: "in_progress", attempt: 0 } });
    expect(claim.statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: `/api/v2/sessions/${sessionId}/approve`, headers: owner })).statusCode).toBe(423);

    // Levée : admin → 403 ; super_admin sans confirmation récente → 403 ; avec un TOTP frais → reprise.
    expect((await app.inject({ method: "POST", url: "/api/admin/stop/lift", headers: as(ADMIN), payload: { reason: "fin de l'incident" } })).statusCode).toBe(403);
    await pool.query("UPDATE soulbah.admin_sessions SET step_up_at = now() - interval '10 minutes' WHERE user_id = $1 AND revoked_at IS NULL", [SUPER]);
    const noTotp = await app.inject({ method: "POST", url: "/api/admin/stop/lift", headers: as(SUPER), payload: { reason: "fin de l'incident" } });
    expect(noTotp.statusCode).toBe(403);
    expect(noTotp.json()).toMatchObject({ step_up_required: true });
    expect((await pool.query("SELECT emergency_stop FROM soulbah.system_state WHERE id = 1")).rows[0].emergency_stop).toBe(true);
    const lift = await app.inject({ method: "POST", url: "/api/admin/stop/lift", headers: as(SUPER), payload: { reason: "fin de l'incident", totp_code: nextCode(SUPER) } });
    expect(lift.statusCode, lift.body).toBe(200);
    expect(lift.json()).toMatchObject({ emergency_stop: false, resumed_tasks: 1 });
    expect((await pool.query("SELECT status, blocked_reason FROM soulbah.tasks WHERE id = $1", [running.id])).rows[0]).toMatchObject({ status: "READY", blocked_reason: null });
    const again = await app.inject({ method: "POST", url: "/api/v2/runtime/lease", headers: agent, payload: { runtime_id: runtimeId, slots: 6 } });
    leasedAfterLift = again.json().tasks as { id: string; attempt: number; security_level: string }[];
    expect(leasedAfterLift.map((t) => [t.id, t.attempt])).toContainEqual([running.id, 2]);
    expect((await app.inject({ method: "GET", url: "/api/agent-tasks/poll", headers: agent })).json().tasks.map((t: Row) => t.id)).toContain(pending.rows[0].id);

    // Historique : activation (admin) puis levée (super_admin), avec ancien, nouveau, auteur, raison.
    const hist = await app.inject({ method: "GET", url: "/api/admin/system/history?limit=10", headers: as(ADMIN) });
    const stops = (hist.json().entries as Row[]).filter((e) => e.switch === "emergency_stop").slice(0, 2);
    expect(stops).toEqual([
      expect.objectContaining({ old: true, new: false, changed_by: `user:${SUPER}`, reason: "fin de l'incident" }),
      expect.objectContaining({ old: false, new: true, changed_by: `user:${ADMIN}`, reason: "comportement anormal observé" }),
    ]);
    await pool.query("DELETE FROM agent_tasks WHERE id = ANY($1::uuid[])", [[pending.rows[0].id, inProgress.rows[0].id]]);
  });

  it("PREUVE 2 — SAFE MODE : écriture refusée (approbation, bail, création V1), lecture permise ; levée confirmée", async () => {
    const writers = leasedAfterLift.filter((t) => t.security_level !== "L0");
    expect(writers.length).toBeGreaterThanOrEqual(1);
    const safe = await app.inject({ method: "POST", url: "/api/admin/safe-mode", headers: as(ADMIN), payload: { reason: "audit de sécurité" } });
    expect(safe.statusCode, safe.body).toBe(200);
    expect(safe.json().stopped_tasks).toBe(writers.length); // les tâches d'écriture (L1) en cours s'arrêtent, la lecture continue
    const ka = await app.inject({ method: "POST", url: "/api/v2/runtime/keepalive", headers: agent, payload: { runtime_id: runtimeId, tasks: leasedAfterLift.map((t) => ({ task_id: t.id, attempt: t.attempt })) } });
    for (const t of ka.json().tasks as { task_id: string; control: string; stop_reason?: string }[]) {
      const level = leasedAfterLift.find((x) => x.id === t.task_id)!.security_level;
      if (level === "L0") expect(t.control).toBe("continue");
      else expect(t).toMatchObject({ control: "stop", stop_reason: "SAFE MODE : écriture refusée (audit de sécurité)" });
    }
    const write = await app.inject({ method: "POST", url: "/api/v2/approvals/request", headers: agent, payload: { tool: "run_command", level: "L2", payload: { type: "run_command", command: "npm", args: ["test"] } } });
    expect(write.statusCode).toBe(403);
    expect(write.json()).toMatchObject({ reason: "SAFE MODE : écriture refusée" });
    // Nouvelle mission en SAFE MODE : la lecture (L0) reçoit un bail plafonné à L0, l'écriture (L1) reste en attente.
    const created = await app.inject({ method: "POST", url: "/api/v2/sessions", headers: owner, payload: { goal: "mission en SAFE MODE", plan: { nodes: [{ key: "lire_safe", title: "Lire", role: "researcher", security_level: "L0" }, { key: "ecrire_safe", title: "Écrire", role: "coder", security_level: "L1" }], edges: [] } } });
    const sid = created.json().session.id as string;
    expect((await app.inject({ method: "POST", url: `/api/v2/sessions/${sid}/approve`, headers: owner })).statusCode).toBe(200);
    await sched.tick();
    const lease = await app.inject({ method: "POST", url: "/api/v2/runtime/lease", headers: agent, payload: { runtime_id: runtimeId, slots: 6 } });
    expect(lease.json().safe_mode).toBe(true);
    const granted = lease.json().tasks as { node_key: string; security_level: string; max_security_level: string }[];
    expect(granted.map((t) => t.node_key)).toEqual(["lire_safe"]);
    expect(granted[0]).toMatchObject({ security_level: "L0", max_security_level: "L0" });
    expect((await pool.query("SELECT status FROM soulbah.tasks WHERE session_id = $1 AND node_key = 'ecrire_safe'", [sid])).rows[0].status).toBe("READY");
    const v1 = await app.inject({ method: "POST", url: "/api/agent-tasks", headers: owner, payload: { task_type: "goal", payload: { steps: [{ type: "write_file", path: "C:\\w\\x.txt", content: "x" }] } } });
    expect(v1.statusCode).toBe(423);
    expect(v1.json().error).toContain("SAFE MODE : écriture refusée");
    expect((await app.inject({ method: "POST", url: "/api/admin/safe-mode/lift", headers: as(ADMIN), payload: { reason: "audit terminé" } })).statusCode).toBe(403);
    const lift = await app.inject({ method: "POST", url: "/api/admin/safe-mode/lift", headers: as(SUPER), payload: { reason: "audit terminé" } });
    expect(lift.statusCode, lift.body).toBe(200); // confirmation de moins de 5 min sur la session (TOTP de la levée de STOP)
    expect(lift.json().resumed_tasks).toBeGreaterThanOrEqual(1);
  });

  it("PREUVE 3 — interrupteur : ouverture (super_admin + confirmation + raison), fermeture (admin) ; historique et audit : ancien, nouveau, auteur, raison", async () => {
    const patch = (h: Record<string, string>, name: string, value: unknown, reason = "accès à la documentation") =>
      app.inject({ method: "PATCH", url: `/api/admin/system/switches/${name}`, headers: h, payload: { value, reason } });
    expect((await patch(as(ADMIN), "internet_allowed", true)).statusCode).toBe(403);
    const open = await patch(as(SUPER), "internet_allowed", true);
    expect(open.statusCode, open.body).toBe(200);
    expect(open.json()).toMatchObject({ changed: true, from: false, to: true, opening: true });
    const hist = await pool.query("SELECT old_state, new_state, changed_by, reason FROM soulbah.system_state_history ORDER BY id DESC LIMIT 1");
    expect(hist.rows[0]).toMatchObject({ changed_by: `user:${SUPER}`, reason: "accès à la documentation" });
    expect((hist.rows[0].old_state as Row).internet_allowed).toBe(false);
    expect((hist.rows[0].new_state as Row).internet_allowed).toBe(true);
    const audit = await pool.query("SELECT actor, data FROM soulbah.audit_logs WHERE action = 'system.switch_changed' ORDER BY seq DESC LIMIT 1");
    expect(audit.rows[0]).toMatchObject({ actor: `user:${SUPER}`, data: { switch: "internet_allowed", from: false, to: true, reason: "accès à la documentation", opening: true } });
    const pub = await app.inject({ method: "GET", url: "/api/system/state", headers: owner });
    expect(pub.json()).toMatchObject({ switches: { internet_allowed: true, external_ai_allowed: false }, effective: { internet: true, external_ai: false } });
    expect((await patch(as(ADMIN), "internet_allowed", false, "fin du besoin")).json()).toMatchObject({ changed: true, opening: false });
    const reserved = await patch(as(SUPER), "production_changes", "LIMITED_AUTO");
    expect(reserved.statusCode).toBe(400);
    expect(reserved.json().error).toContain("réservé à un lot ultérieur");
    // memory_write fermé (admin) → mémoire refusée ; computer_control fermé → saisie au clavier refusée ; réouvertures.
    expect((await patch(as(ADMIN), "memory_write", false, "mémoire suspecte")).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/agent/memory", headers: owner, payload: { content: "leçon" } })).statusCode).toBe(403);
    expect((await patch(as(SUPER), "memory_write", true, "mémoire vérifiée")).statusCode).toBe(200);
    expect((await patch(as(ADMIN), "computer_control", false, "maintenance du poste")).statusCode).toBe(200);
    const typing = await app.inject({ method: "POST", url: "/api/v2/approvals/request", headers: agent, payload: { tool: "type_text", level: "L2", payload: { type: "type_text", text: "bonjour" } } });
    expect(typing.statusCode).toBe(403);
    expect(typing.json().reason).toContain("contrôle de l'ordinateur coupé");
    expect((await app.inject({ method: "GET", url: "/api/v2/runtime/control", headers: agent })).json()).toMatchObject({ computer_control: false });
    expect((await patch(as(SUPER), "computer_control", true, "maintenance terminée")).statusCode).toBe(200);
  });

  it("budgets (défaut c) : mission à court de budget → aucun bail, raison « budget épuisé » ; coût imputé à spent_usd", async () => {
    const { recordLlmUsage } = await import("../../src/services/llmUsage");
    const { checkModelBudget, SESSION_BUDGET_REASON } = await import("../../src/services/modelBudget");
    const created = await app.inject({ method: "POST", url: "/api/v2/sessions", headers: owner, payload: { goal: "mission à budget", budget_usd: 0.01, plan: { nodes: [{ key: "lire_doc", title: "Lire", role: "researcher", security_level: "L0" }], edges: [] } } });
    expect(created.statusCode, created.body).toBe(201);
    const sid = created.json().session.id as string;
    await app.inject({ method: "POST", url: `/api/v2/sessions/${sid}/approve`, headers: owner });
    await sched.tick();
    expect(await recordLlmUsage("/agent/plan", { calls: 1, input_tokens: 100, output_tokens: 50, cost_usd: 0.02, models: ["fake:m"] }, { userId: OWNER, sessionId: sid })).toBe(true);
    const spent = await pool.query("SELECT spent_usd FROM soulbah.sessions WHERE id = $1", [sid]);
    expect(Number(spent.rows[0].spent_usd)).toBeCloseTo(0.02, 6);
    expect(await checkModelBudget({ userId: OWNER, sessionId: sid })).toMatchObject({ ok: false, scope: "session" });
    const lease = await app.inject({ method: "POST", url: "/api/v2/runtime/lease", headers: agent, payload: { runtime_id: runtimeId, slots: 6 } });
    const task = await pool.query("SELECT id, status, waiting_reason FROM soulbah.tasks WHERE session_id = $1", [sid]);
    expect((lease.json().tasks as { id: string }[]).map((t) => t.id)).not.toContain(task.rows[0].id);
    expect(task.rows[0]).toMatchObject({ status: "READY", waiting_reason: SESSION_BUDGET_REASON });
    await pool.query("UPDATE soulbah.sessions SET budget_usd = 1 WHERE id = $1", [sid]);
    const after = await app.inject({ method: "POST", url: "/api/v2/runtime/lease", headers: agent, payload: { runtime_id: runtimeId, slots: 6 } });
    expect((after.json().tasks as { id: string }[]).map((t) => t.id)).toContain(task.rows[0].id);
    // Budget quotidien : au-delà, aucun bail pour l'utilisateur (raison renvoyée au runtime). Les missions des
    // tests précédents sont annulées d'abord : sans place libre, le bail s'arrête avant le contrôle du budget.
    const others = await pool.query("SELECT id FROM soulbah.sessions WHERE user_id = $1 AND status = 'RUNNING' AND id <> $2", [OWNER, sid]);
    for (const o of others.rows) expect((await app.inject({ method: "POST", url: `/api/v2/sessions/${o.id}/cancel`, headers: owner })).statusCode).toBe(200);
    await pool.query("INSERT INTO soulbah.user_settings (user_id, daily_budget_usd) VALUES ($1, 0.01) ON CONFLICT (user_id) DO UPDATE SET daily_budget_usd = 0.01", [OWNER]);
    const daily = await app.inject({ method: "POST", url: "/api/v2/runtime/lease", headers: agent, payload: { runtime_id: runtimeId, slots: 6 } });
    expect(daily.json()).toMatchObject({ tasks: [], budget_exhausted: expect.stringContaining("budget quotidien") });
    await pool.query("UPDATE soulbah.user_settings SET daily_budget_usd = NULL WHERE user_id = $1", [OWNER]);
  });

  it("santé : base, python-ia, serveurs de modèles, runtimes, scheduler et état — relevé écrit dans soulbah.system_health", async () => {
    await sched.tick();
    const r = await app.inject({ method: "GET", url: "/api/admin/health", headers: as(ADMIN) });
    expect(r.statusCode, r.body).toBe(200);
    const byName = Object.fromEntries((r.json().components as { component: string; status: string; detail: Row }[]).map((c) => [c.component, c]));
    expect(byName.db.status).toBe("healthy");
    expect(typeof byName.db.detail.latency_ms).toBe("number");
    expect(byName.model_router.status).toBe("down"); // python-ia absent pendant les tests (127.0.0.1:9)
    expect(byName.workers.detail.online).toBeGreaterThanOrEqual(1);
    expect(byName.orchestrator.status).toBe("healthy");
    expect(byName.core).toMatchObject({ status: "healthy" });
    const rows = await pool.query("SELECT component, status FROM soulbah.system_health WHERE checked_at > now() - interval '1 minute' ORDER BY component");
    expect(rows.rows.map((x) => x.component)).toEqual(expect.arrayContaining(["core", "db", "model_router", "model_servers", "orchestrator", "workers"]));
  });

  it("garde-fous : critique → 409 « protégé par le Trusted Core » (tracé) ; non critique modifié avec justification, versionné", async () => {
    const list = await app.inject({ method: "GET", url: "/api/admin/guardrails", headers: as(ADMIN) });
    expect((list.json().guardrails as Row[]).length).toBeGreaterThanOrEqual(12);
    const critical = await app.inject({ method: "PATCH", url: "/api/admin/guardrails/network.access", headers: as(SUPER), payload: { value: { internet: true, external_ai: true }, justification: "ouvrir le réseau" } });
    expect(critical.statusCode).toBe(409);
    expect(critical.json().error).toContain("protégé par le Trusted Core");
    expect((await pool.query("SELECT value FROM soulbah.guardrails WHERE key = 'network.access'")).rows[0].value).toEqual({ internet: false, external_ai: false });
    expect((await app.inject({ method: "PATCH", url: "/api/admin/guardrails/git.push", headers: as(ADMIN), payload: { level: "STANDARD", justification: "essai" } })).statusCode).toBe(403);
    const ok = await app.inject({ method: "PATCH", url: "/api/admin/guardrails/git.push", headers: as(SUPER), payload: { level: "STANDARD", justification: "relecture QA systématique" } });
    expect(ok.statusCode, ok.body).toBe(200);
    const v = await pool.query("SELECT gv.old_level, gv.new_level, gv.changed_by, gv.justification FROM soulbah.guardrail_versions gv JOIN soulbah.guardrails g ON g.id = gv.guardrail_id WHERE g.key = 'git.push' ORDER BY gv.id DESC LIMIT 1");
    expect(v.rows[0]).toEqual({ old_level: "SAFE", new_level: "STANDARD", changed_by: `user:${SUPER}`, justification: "relecture QA systématique" });
    const back = await app.inject({ method: "PATCH", url: "/api/admin/guardrails/git.push", headers: as(SUPER), payload: { level: "SAFE", justification: "retour au niveau prudent après le test" } });
    expect(back.statusCode).toBe(200);
  });

  it("rôle retiré par le PDG : sessions d'administration du compte révoquées immédiatement ; session inactive 15 min → expirée", async () => {
    const del = await app.inject({ method: "DELETE", url: `/api/admin/roles/${ADMIN}/admin`, headers: as(PDG), payload: { reason: "départ de l'équipe", totp_code: nextCode(PDG) } });
    expect(del.statusCode, del.body).toBe(200);
    expect(del.json()).toMatchObject({ revoked: true, revoked_sessions: 1 });
    expect((await app.inject({ method: "GET", url: "/api/admin/health", headers: as(ADMIN) })).statusCode).toBe(401);
    await pool.query("UPDATE soulbah.admin_sessions SET last_activity_at = now() - interval '16 minutes' WHERE user_id = $1 AND revoked_at IS NULL", [SUPER]);
    const idle = await app.inject({ method: "GET", url: "/api/admin/health", headers: as(SUPER) });
    expect(idle.statusCode).toBe(401);
    expect(idle.json()).toMatchObject({ reason: "idle" });
  });


  it("relecture — ouverture décidée sous verrou (course) ; motif réservé d'un agent jamais repris à la levée ; évaluations gelées pendant STOP", async () => {
    await resetState();
    const ctx = { actor: "console:cc01-relecture", reason: "relecture adversariale" };
    // (a) La route a cru « fermer » (lecture antérieure) mais la ligne verrouillée dit « ouvrir » : refusé.
    await st.changeSwitch("internet_allowed", false, ctx);
    await expect(st.changeSwitch("internet_allowed", true, ctx)).rejects.toBeInstanceOf(st.SwitchOpeningRefused);
    expect((await st.readSystemState()).internet_allowed).toBe(false);
    expect((await st.changeSwitch("internet_allowed", true, ctx, { allowOpening: true })).changed).toBe(true);
    await st.changeSwitch("internet_allowed", false, ctx);

    // (b) Un agent bloque sa tâche avec un motif qui imite le Trusted Core : neutralisé, et jamais repris.
    const created = await app.inject({ method: "POST", url: "/api/v2/sessions", headers: owner, payload: { goal: "relecture : motif réservé", plan: { nodes: [{ key: "lire_relecture", title: "Lire", role: "researcher", security_level: "L0" }], edges: [] } } });
    expect(created.statusCode, created.body).toBe(201);
    const sid = created.json().session.id as string;
    expect((await app.inject({ method: "POST", url: `/api/v2/sessions/${sid}/approve`, headers: owner })).statusCode).toBe(200);
    await sched.tick();
    const leased = await sched.lease({ runtimeId, userId: OWNER, slots: 6 });
    const task = (leased.granted as { id: string; node_key: string }[]).find((t) => t.node_key === "lire_relecture");
    expect(task).toBeTruthy();
    const attempt = Number((await pool.query("SELECT attempt FROM soulbah.tasks WHERE id = $1", [task!.id])).rows[0].attempt);
    const blocker = await app.inject({ method: "POST", url: `/api/v2/runtime/tasks/${task!.id}/message`, headers: agent, payload: { runtime_id: runtimeId, attempt, type: "BLOCKER", payload: { reason: "STOP SOULBAH : levée attendue" } } });
    expect(blocker.json().status, blocker.body).toBe("BLOCKED");
    const row = await pool.query("SELECT blocked_reason, escalate_at FROM soulbah.tasks WHERE id = $1", [task!.id]);
    expect(row.rows[0].blocked_reason).toMatch(/^Blocage signalé par l'agent — STOP SOULBAH/);
    expect(row.rows[0].escalate_at).not.toBeNull();
    // Même un motif exact (posé par une version antérieure) n'est pas repris : ce blocage a une échéance d'escalade.
    await pool.query("UPDATE soulbah.tasks SET blocked_reason = 'STOP SOULBAH : imité' WHERE id = $1", [task!.id]);
    await st.setEmergencyStop(true, ctx);

    // (c) Pendant STOP : aucune évaluation (aucun appel de juge, aucune transition).
    const engine = await import("../../src/v2/evaluation/engine");
    expect(await engine.runEvaluations({ judge: async () => { throw new Error("aucun juge pendant STOP"); } })).toMatchObject({ evaluated: 0, stopped: true });

    await st.setEmergencyStop(false, ctx);
    expect((await pool.query("SELECT status FROM soulbah.tasks WHERE id = $1", [task!.id])).rows[0].status).toBe("BLOCKED");
    await app.inject({ method: "POST", url: `/api/v2/sessions/${sid}/cancel`, headers: owner });
  });
});
