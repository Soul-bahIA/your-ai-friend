// CC LOT 1 — Trusted Core sur les routes (couche de requêtes simulée) : gardes de l'administration (clé agent
// refusée, clé du Trusted Core absente = refus, session et rôle), second facteur (verrouillage après 5 échecs,
// anti-rejeu, codes de secours à usage unique), interrupteurs (valeurs prudentes, ouverture / fermeture,
// confirmation renforcée), rôles (jamais pdg), garde-fous protégés, et les 4 défauts corrigés :
// (a) plafond utilisateur lu en base, (b) auto-amélioration, (c) budgets, (d) version du rôle.
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { fakeDb } from "./helpers/fakeDb";

const MASTER = randomBytes(32);
process.env.SOULBAH_TRUSTED_CORE_KEY = MASTER.toString("base64");

vi.mock("../src/db.js", async () => (await import("./helpers/fakeDb")).dbMock);
vi.mock("../src/auth.js", async (importOriginal) => (await import("./helpers/authMock")).mockAuth(await importOriginal()));

const { buildApp } = await import("../src/app");
const { invalidateSystemState } = await import("../src/trustedCore/systemState");
const { resetTrustedCoreKeyCache, readTrustedCoreKey, encryptTotpSecret, recoveryCodeHash } = await import("../src/trustedCore/keyring");
const identity = await import("../src/trustedCore/identity");
const { hotp, timeStep, generateRecoveryCodes, normalizeRecoveryCode } = await import("../src/trustedCore/totp");
const budget = await import("../src/services/modelBudget");
const { persistModelCall } = await import("../src/services/llmUsage");
const { resolveRoleVersion } = await import("../src/v2/scheduler/scheduler");
const iaClient = await import("../src/clients/iaClient");
const { writeMemory } = await import("../src/routes/agentMemory");
const { resetSettingsCache } = await import("../src/lib/soulbahSettings");
const { stateBlock } = await import("../src/v2/routes/approvals");

const PDG = "a0000000-0000-4000-8000-0000000000d1";
const SUPER = "a0000000-0000-4000-8000-0000000000d2";
const ADMIN = "a0000000-0000-4000-8000-0000000000d3";
const PLAIN = "a0000000-0000-4000-8000-0000000000d4";
const ROLES: Record<string, { name: string; rank: number }[]> = {
  [PDG]: [{ name: "pdg", rank: 100 }],
  [SUPER]: [{ name: "super_admin", rank: 90 }],
  [ADMIN]: [{ name: "admin", rank: 50 }],
  [PLAIN]: [],
};

/** Sessions d'administration simulées : empreinte du jeton → compte, dernière confirmation. */
const sessions = new Map<string, { id: string; user: string; stepUp: Date | null }>();
function sessionFor(user: string, stepUpAgoMs = 0): Record<string, string> {
  const token = identity.newSessionToken();
  sessions.set(identity.sessionTokenHash(token), { id: `s-${sessions.size}`, user, stepUp: stepUpAgoMs < 0 ? null : new Date(Date.now() - stepUpAgoMs) });
  return { "x-test-user": user, "x-admin-session": token };
}

const STATE = { emergency_stop: false, safe_mode: false, internet_allowed: false, external_ai_allowed: false, computer_control: true, memory_write: true, production_changes: "OFF", self_improvement: "OFF", security_autopilot: "OFF", migrations: "PREPARE_ONLY", version: 7, updated_by: "test", updated_at: null, emergency_stop_reason: null, emergency_stop_at: null, safe_mode_reason: null };
function setState(over: Record<string, unknown>) {
  fakeDb.on(/FROM soulbah\.system_state/, { rows: [{ ...STATE, ...over }] });
  invalidateSystemState();
}

function baseRules() {
  fakeDb.on(/FROM soulbah\.admin_sessions WHERE token_hash/, (_sql, values) => {
    const s = sessions.get(String(values[0]));
    if (!s) return { rows: [] };
    const now = new Date();
    return { rows: [{ id: s.id, user_id: s.user, created_at: now, last_activity_at: now, expires_at: new Date(now.getTime() + 3_600_000), revoked_at: null, step_up_at: s.stepUp }] };
  });
  fakeDb.on(/FROM soulbah\.principal_roles pr JOIN soulbah\.roles r/, (_sql, values) => ({ rows: ROLES[String(values[0])] ?? [] }));
  fakeDb.on(/INSERT INTO soulbah\.audit_logs/, { rows: [{ seq: 1, row_hash: "0".repeat(64) }] });
  setState({});
}

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp({ mediaDir: path.join(os.tmpdir(), "soulbah-tc-routes-media") });
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  fakeDb.reset();
  baseRules();
});

describe("gardes de l'administration", () => {
  it("CORS : le pré-vol du navigateur autorise PATCH et DELETE (interrupteurs, rôles, fermeture de session)", async () => {
    for (const method of ["PATCH", "DELETE"]) {
      const r = await app.inject({
        method: "OPTIONS",
        url: "/api/admin/system/switches/memory_write",
        headers: { origin: "http://localhost:8080", "access-control-request-method": method, "access-control-request-headers": "authorization,content-type,x-admin-session" },
      });
      expect(r.statusCode).toBe(204);
      expect(String(r.headers["access-control-allow-methods"])).toContain(method);
      expect(String(r.headers["access-control-allow-headers"]).toLowerCase()).toContain("x-admin-session");
    }
  });

  it("une clé agent est refusée sur /api/admin/*, même avec un JWT et une session (403 explicite)", async () => {
    const h = { ...sessionFor(PDG), "x-agent-key": "sbk_" + "0".repeat(64) };
    for (const [method, url] of [["GET", "/api/admin/me"], ["POST", "/api/admin/stop"], ["POST", "/api/admin/session"], ["GET", "/api/admin/inconnue"]] as const) {
      const r = await app.inject({ method, url, headers: h, payload: method === "POST" ? { reason: "essai", code: "123456" } : undefined });
      expect(r.statusCode, url).toBe(403);
      expect(r.json().error).toContain("clés agent");
    }
  });

  it("clé du Trusted Core absente → toute l'administration refusée (503), jamais de clé par défaut", async () => {
    const prev = process.env.SOULBAH_TRUSTED_CORE_KEY;
    delete process.env.SOULBAH_TRUSTED_CORE_KEY;
    process.env.SOULBAH_TRUSTED_CORE_KEY_FILE = path.join(os.tmpdir(), `absente-${randomBytes(4).toString("hex")}.key`);
    resetTrustedCoreKeyCache();
    try {
      const r = await app.inject({ method: "GET", url: "/api/admin/health", headers: sessionFor(PDG) });
      expect(r.statusCode).toBe(503);
      expect(r.json()).toMatchObject({ trusted_core_ready: false });
      const s = await app.inject({ method: "POST", url: "/api/admin/session", headers: { "x-test-user": PDG }, payload: { code: "123456" } });
      expect(s.statusCode).toBe(503);
      const me = await app.inject({ method: "GET", url: "/api/admin/me", headers: { "x-test-user": PDG } });
      expect(me.json()).toMatchObject({ trusted_core_ready: false, roles: ["pdg"] });
    } finally {
      process.env.SOULBAH_TRUSTED_CORE_KEY = prev;
      delete process.env.SOULBAH_TRUSTED_CORE_KEY_FILE;
      resetTrustedCoreKeyCache();
    }
  });

  it("session : absente → 401 ; d'un autre compte → 401 ; compte sans rôle → 403 et session révoquée", async () => {
    expect((await app.inject({ method: "GET", url: "/api/admin/health", headers: { "x-test-user": PDG } })).json()).toMatchObject({ admin_session_required: true });
    const other = sessionFor(SUPER);
    const r = await app.inject({ method: "GET", url: "/api/admin/system/history", headers: { ...other, "x-test-user": PDG } });
    expect(r.statusCode).toBe(401);
    const plain = await app.inject({ method: "GET", url: "/api/admin/system/history", headers: sessionFor(PLAIN) });
    expect(plain.statusCode).toBe(403);
    // L'interface doit traiter ce refus comme une session perdue (jeton oublié, retour à la connexion).
    expect(plain.json()).toMatchObject({ admin_session_required: true });
    expect(fakeDb.find(/UPDATE soulbah\.admin_sessions SET revoked_at/).length).toBe(1);
  });

  it("ouverture de session : compte sans rôle d'administration → 403 ; rôle sans second facteur → 403 (inscription locale)", async () => {
    const r = await app.inject({ method: "POST", url: "/api/admin/session", headers: { "x-test-user": PLAIN }, payload: { code: "123456" } });
    expect(r.statusCode).toBe(403);
    const n = await app.inject({ method: "POST", url: "/api/admin/session", headers: { "x-test-user": ADMIN }, payload: { code: "123456" } });
    expect(n.statusCode).toBe(403);
    expect(n.json().error).toContain("admin:bootstrap");
    expect((await app.inject({ method: "POST", url: "/api/admin/session", headers: { "x-test-user": ADMIN }, payload: {} })).statusCode).toBe(400);
  });
});

describe("second facteur : verrouillage, anti-rejeu, codes de secours", () => {
  const key = readTrustedCoreKey({ SOULBAH_TRUSTED_CORE_KEY: MASTER.toString("base64") });
  if (!key.ok) throw new Error("clé de test");
  const secret = randomBytes(20);
  const codes = generateRecoveryCodes();
  let cred: Record<string, unknown>;

  beforeEach(() => {
    cred = {
      user_id: ADMIN,
      totp_secret_enc: encryptTotpSecret(MASTER, secret, ADMIN),
      key_id: key.key.keyId,
      totp_last_step: null,
      failed_attempts: 0,
      locked_until: null,
      recovery_code_hashes: codes.map((c) => recoveryCodeHash(MASTER, ADMIN, normalizeRecoveryCode(c)!)),
      enrolled_at: new Date(),
      last_used_at: null,
    };
    fakeDb.on(/FROM soulbah\.admin_credentials WHERE user_id/, () => ({ rows: [{ ...cred }] }));
    fakeDb.on(/UPDATE soulbah\.admin_credentials SET totp_last_step/, (_s, v) => {
      Object.assign(cred, { totp_last_step: v[1], failed_attempts: 0, locked_until: null });
      return { rowCount: 1 };
    });
    fakeDb.on(/UPDATE soulbah\.admin_credentials SET recovery_code_hashes/, (_s, v) => {
      Object.assign(cred, { recovery_code_hashes: JSON.parse(String(v[1])), failed_attempts: 0, locked_until: null });
      return { rowCount: 1 };
    });
    fakeDb.on(/UPDATE soulbah\.admin_credentials SET failed_attempts/, (_s, v) => {
      Object.assign(cred, { failed_attempts: v[1], locked_until: v[2] ?? cred.locked_until });
      return { rowCount: 1 };
    });
  });

  it("code TOTP valide accepté, puis le MÊME code refusé (rejeu) ; le pas suivant accepté", async () => {
    const now = new Date();
    const step = timeStep(now.getTime() / 1000);
    expect(await identity.verifySecondFactor(ADMIN, hotp(secret, step), { now, key: key.key })).toMatchObject({ ok: true, method: "totp" });
    expect(cred.totp_last_step).toBe(step);
    expect(await identity.verifySecondFactor(ADMIN, hotp(secret, step), { now, key: key.key })).toMatchObject({ ok: false, status: 401, reason: "replay" });
    expect(await identity.verifySecondFactor(ADMIN, hotp(secret, step + 1), { now, key: key.key })).toMatchObject({ ok: true });
  });

  it("5 échecs → verrouillage 15 min (423), même avec un code juste ensuite ; audit admin.locked", async () => {
    const now = new Date();
    for (let i = 1; i <= 4; i++) {
      expect(await identity.verifySecondFactor(ADMIN, "000000", { now, key: key.key })).toMatchObject({ ok: false, status: 401, attemptsLeft: 5 - i });
    }
    const fifth = await identity.verifySecondFactor(ADMIN, "000000", { now, key: key.key });
    expect(fifth).toMatchObject({ ok: false, status: 423, reason: "locked" });
    const until = new Date((fifth as { lockedUntil: string }).lockedUntil).getTime();
    expect(until - now.getTime()).toBe(15 * 60_000);
    const good = hotp(secret, timeStep(now.getTime() / 1000));
    expect(await identity.verifySecondFactor(ADMIN, good, { now, key: key.key })).toMatchObject({ ok: false, status: 423 });
    const later = new Date(until + 1000);
    expect(await identity.verifySecondFactor(ADMIN, hotp(secret, timeStep(later.getTime() / 1000)), { now: later, key: key.key })).toMatchObject({ ok: true });
    const audits = fakeDb.find(/INSERT INTO soulbah\.audit_logs/).map((c) => c.values[4]);
    expect(audits).toContain("admin.locked");
    expect(JSON.stringify(fakeDb.calls)).not.toContain(good); // le code n'est jamais écrit
    expect(audits).toContain("admin.locked_attempt"); // tentative pendant le verrou : tracée
  });

  it("verrouillage progressif : 2e série d'échecs → 30 min, 3e → 1 h ; plafond 24 h ; seul un succès remet à zéro", async () => {
    let now = new Date();
    const fail = () => identity.verifySecondFactor(ADMIN, "000000", { now, key: key.key });
    const durations: number[] = [];
    for (let round = 1; round <= 3; round++) {
      for (let i = 1; i < 5; i++) expect(await fail()).toMatchObject({ status: 401 });
      const locked = await fail();
      expect(locked).toMatchObject({ status: 423, reason: "locked" });
      const until = new Date((locked as { lockedUntil: string }).lockedUntil).getTime();
      durations.push(until - now.getTime());
      now = new Date(until + 1000);
    }
    expect(durations).toEqual([15 * 60_000, 30 * 60_000, 60 * 60_000]);
    expect(identity.lockDurationMs(5 * 12)).toBe(24 * 60 * 60_000);
    expect(identity.lockDurationMs(7)).toBeNull();
    expect(await identity.verifySecondFactor(ADMIN, hotp(secret, timeStep(now.getTime() / 1000)), { now, key: key.key })).toMatchObject({ ok: true });
    expect(cred.failed_attempts).toBe(0);
  });

  it("code de secours : accepté une fois, retiré, puis refusé ; secret indéchiffrable avec une autre clé → 503", async () => {
    const now = new Date();
    expect(await identity.verifySecondFactor(ADMIN, codes[3], { now, key: key.key })).toMatchObject({ ok: true, method: "recovery", recoveryRemaining: 9 });
    expect((cred.recovery_code_hashes as string[]).length).toBe(9);
    expect(await identity.verifySecondFactor(ADMIN, codes[3].toLowerCase(), { now, key: key.key })).toMatchObject({ ok: false, status: 401 });
    const otherKey = readTrustedCoreKey({ SOULBAH_TRUSTED_CORE_KEY: randomBytes(32).toString("base64") });
    if (!otherKey.ok) throw new Error("clé");
    expect(await identity.verifySecondFactor(ADMIN, "123456", { now, key: otherKey.key })).toMatchObject({ ok: false, status: 503, reason: "key_mismatch" });
  });
});

describe("interrupteurs, STOP, SAFE MODE : rôles et confirmation renforcée", () => {
  beforeEach(() => {
    fakeDb.on(/UPDATE soulbah\.system_state SET/, (sql, values) => ({ rows: [{ ...STATE, version: 8, [String(sql.match(/SET (\w+) =/)?.[1])]: values[0] }] }));
  });

  it("valeur réservée → 400 « réservé à un lot ultérieur » ; interrupteur inconnu → 404 ; raison obligatoire", async () => {
    const h = sessionFor(PDG);
    const reserved = await app.inject({ method: "PATCH", url: "/api/admin/system/switches/production_changes", headers: h, payload: { value: "LIMITED_AUTO", reason: "essai" } });
    expect(reserved.statusCode).toBe(400);
    expect(reserved.json().error).toContain("réservé à un lot ultérieur");
    expect((await app.inject({ method: "PATCH", url: "/api/admin/system/switches/emergency_stop", headers: h, payload: { value: true, reason: "essai" } })).statusCode).toBe(404);
    expect((await app.inject({ method: "PATCH", url: "/api/admin/system/switches/internet_allowed", headers: h, payload: { value: false } })).statusCode).toBe(400);
  });

  it("ouverture par un admin → 403 ; super_admin sans confirmation récente → 403 step_up_required ; fermeture par un admin → 200, auditée", async () => {
    const byAdmin = await app.inject({ method: "PATCH", url: "/api/admin/system/switches/internet_allowed", headers: sessionFor(ADMIN), payload: { value: true, reason: "documentation" } });
    expect(byAdmin.statusCode).toBe(403);
    const stale = await app.inject({ method: "PATCH", url: "/api/admin/system/switches/internet_allowed", headers: sessionFor(SUPER, 10 * 60_000), payload: { value: true, reason: "documentation" } });
    expect(stale.statusCode).toBe(403);
    expect(stale.json()).toMatchObject({ step_up_required: true });
    setState({ internet_allowed: true });
    const close = await app.inject({ method: "PATCH", url: "/api/admin/system/switches/internet_allowed", headers: sessionFor(ADMIN, -1), payload: { value: false, reason: "fuite suspectée" } });
    expect(close.statusCode).toBe(200);
    expect(close.json()).toMatchObject({ switch: "internet_allowed", changed: true, from: true, to: false, opening: false });
    const gucs = fakeDb.find(/set_config\('soulbah\.actor'/)[0];
    expect(gucs.values).toEqual([`user:${ADMIN}`, "fuite suspectée"]);
    const auditRow = fakeDb.find(/INSERT INTO soulbah\.audit_logs/).find((c) => c.values[4] === "system.switch_changed")!;
    expect(JSON.parse(String(auditRow.values[7]))).toMatchObject({ switch: "internet_allowed", from: true, to: false, reason: "fuite suspectée" });
  });

  it("STOP : activation par un admin SANS confirmation ; levée : admin → 403, super_admin sans confirmation récente → 403", async () => {
    const stop = await app.inject({ method: "POST", url: "/api/admin/stop", headers: sessionFor(ADMIN, -1), payload: { reason: "comportement anormal" } });
    expect(stop.statusCode).toBe(200);
    expect(stop.json()).toMatchObject({ emergency_stop: true, changed: true });
    setState({ emergency_stop: true, emergency_stop_reason: "comportement anormal" });
    expect((await app.inject({ method: "POST", url: "/api/admin/stop/lift", headers: sessionFor(ADMIN), payload: { reason: "fin" } })).statusCode).toBe(403);
    const lift = await app.inject({ method: "POST", url: "/api/admin/stop/lift", headers: sessionFor(SUPER, 6 * 60_000), payload: { reason: "fin de l'incident" } });
    expect(lift.statusCode).toBe(403);
    expect(lift.json()).toMatchObject({ step_up_required: true });
    const safe = await app.inject({ method: "POST", url: "/api/admin/safe-mode/lift", headers: sessionFor(ADMIN), payload: { reason: "fin" } });
    expect(safe.statusCode).toBe(403);
  });

  it("état public (bandeau) : STOP, SAFE MODE, interrupteurs et politique effective, sans auteur interne", async () => {
    setState({ emergency_stop: true, emergency_stop_reason: "incident", internet_allowed: true });
    const r = await app.inject({ method: "GET", url: "/api/system/state", headers: { "x-test-user": PLAIN } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ emergency_stop: true, emergency_stop_reason: "incident", safe_mode: false, switches: { internet_allowed: true, external_ai_allowed: false }, effective: { mode: "HYBRID", internet: true, external_ai: false }, version: 7 });
    expect(JSON.stringify(r.json())).not.toContain("updated_by");
  });
});

describe("rôles et garde-fous", () => {
  it("jamais pdg par l'API ; seul le PDG gère les rôles ; jamais ses propres rôles", async () => {
    const pdg = sessionFor(PDG);
    const asPdg = await app.inject({ method: "POST", url: "/api/admin/roles", headers: pdg, payload: { user_id: SUPER, role: "pdg", reason: "promotion" } });
    expect(asPdg.statusCode).toBe(403);
    expect(asPdg.json().error).toContain("commande locale");
    const selfPromote = await app.inject({ method: "POST", url: "/api/admin/roles", headers: sessionFor(SUPER), payload: { user_id: SUPER, role: "pdg", reason: "auto-promotion" } });
    expect(selfPromote.statusCode).toBe(403);
    expect(selfPromote.json()).toMatchObject({ required_role: "pdg" });
    expect((await app.inject({ method: "POST", url: "/api/admin/roles", headers: pdg, payload: { user_id: PDG, role: "admin", reason: "moi" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "DELETE", url: `/api/admin/roles/${SUPER}/pdg`, headers: pdg, payload: { reason: "retrait" } })).statusCode).toBe(403);
    expect(fakeDb.find(/INSERT INTO soulbah\.principal_roles/)).toHaveLength(0);
  });

  it("garde-fou critique ou immuable → 409 « protégé par le Trusted Core », tentative tracée", async () => {
    fakeDb.on(/FROM soulbah\.guardrails WHERE key = \$1 FOR UPDATE/, { rows: [{ id: "g1", key: "network.access", level: "SAFE", value: { internet: false }, critical: true, immutable: true, version: 1 }] });
    const r = await app.inject({ method: "PATCH", url: "/api/admin/guardrails/network.access", headers: sessionFor(PDG), payload: { value: { internet: true }, justification: "ouvrir" } });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toContain("protégé par le Trusted Core");
    expect(fakeDb.find(/INSERT INTO soulbah\.guardrail_events/)[0].sql).toContain("'denied'");
    expect(fakeDb.find(/UPDATE soulbah\.guardrails/)).toHaveLength(0);
  });
});

describe("défaut (a) : plafond de l'utilisateur lu en base (plus de « L3 » en dur)", () => {
  const agent = { "x-test-agent-user": PLAIN, "x-test-agent-key": "k1" };
  const req = (tool: string, level: string, payload: Record<string, unknown>) =>
    app.inject({ method: "POST", url: "/api/v2/approvals/request", headers: agent, payload: { tool, level, payload } });

  it("sans réglage : plafond L2 → git_push (L3) refusé ; avec max_security_level = L3 → demande ouverte", async () => {
    const denied = await req("git_push", "L3", { type: "git_push", repo: "C:\\w\\depot" });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().reason).toContain("plafond L2");
    fakeDb.on(/SELECT max_security_level FROM soulbah\.user_settings/, { rows: [{ max_security_level: "L3" }] });
    fakeDb.on(/INSERT INTO soulbah\.permissions/, { rows: [{ id: "11111111-1111-4111-8111-111111111111", status: "pending", expires_at: new Date(Date.now() + 60_000) }] });
    const ok = await req("git_push", "L3", { type: "git_push", repo: "C:\\w\\depot" });
    expect(ok.statusCode).toBe(201);
  });

  it("plafond L1 : une action L2 est refusée ; SAFE MODE : refus « écriture refusée » ; STOP : refus", async () => {
    fakeDb.on(/SELECT max_security_level FROM soulbah\.user_settings/, { rows: [{ max_security_level: "L1" }] });
    expect((await req("run_command", "L2", { type: "run_command", command: "npm", args: ["test"] })).json().reason).toContain("plafond L1");
    fakeDb.on(/SELECT max_security_level FROM soulbah\.user_settings/, { rows: [{ max_security_level: "L3" }] });
    setState({ safe_mode: true });
    const safe = await req("run_command", "L2", { type: "run_command", command: "npm", args: ["test"] });
    expect(safe.statusCode).toBe(403);
    expect(safe.json().reason).toBe("SAFE MODE : écriture refusée");
    setState({ emergency_stop: true });
    expect((await req("run_command", "L2", { type: "run_command", command: "npm", args: ["test"] })).json().reason).toContain("STOP SOULBAH");
    setState({ computer_control: false });
    expect((await req("type_text", "L2", { type: "type_text", text: "x" })).json().reason).toContain("contrôle de l'ordinateur coupé");
  });

  it("jeton déjà approuvé : bloqué tant que STOP / SAFE MODE / contrôle coupé (bureau)", () => {
    const st = { emergency_stop: false, safe_mode: false, computer_control: true };
    expect(stateBlock(st, "type_text")).toBeNull();
    expect(stateBlock({ ...st, emergency_stop: true }, "read_file")).toMatchObject({ code: "emergency_stop" });
    expect(stateBlock({ ...st, safe_mode: true }, "run_command")).toMatchObject({ code: "safe_mode" });
    expect(stateBlock({ ...st, computer_control: false }, "type_text")).toMatchObject({ code: "computer_control" });
    expect(stateBlock({ ...st, computer_control: false }, "run_command")).toBeNull();
  });
});

describe("défaut (b) : auto-amélioration = configuration ET interrupteur du Control Center", () => {
  const call = () => app.inject({ method: "POST", url: "/api/agent/self-improve", headers: { "x-test-user": PLAIN } });
  afterAll(() => {
    delete process.env.SOULBAH_SELF_IMPROVEMENT;
    resetSettingsCache();
  });

  it("configuration à false → 403 explicite ; true mais interrupteur OFF → 403 ; PROPOSE_ONLY → la route s'exécute", async () => {
    const off = await call();
    expect(off.statusCode).toBe(403);
    expect(off.json().error).toContain("SOULBAH_SELF_IMPROVEMENT");
    process.env.SOULBAH_SELF_IMPROVEMENT = "true";
    resetSettingsCache();
    const switchOff = await call();
    expect(switchOff.statusCode).toBe(403);
    expect(switchOff.json().error).toContain("Control Center");
    setState({ self_improvement: "PROPOSE_ONLY" });
    const on = await call();
    expect(on.statusCode).toBe(422); // passe les deux contrôles ; aucun historique dans la base simulée
    setState({ self_improvement: "PROPOSE_ONLY", memory_write: false });
    expect((await call()).statusCode).toBe(403);
  });
});

describe("interrupteur memory_write : écritures de mémoire refusées", () => {
  it("routes : 403 explicite ; écriture interne (évaluateur) ignorée, rien inséré", async () => {
    setState({ memory_write: false });
    const post = await app.inject({ method: "POST", url: "/api/agent/memory", headers: { "x-test-user": PLAIN }, payload: { content: "leçon" } });
    expect(post.statusCode).toBe(403);
    expect(post.json().error).toContain("memory_write");
    expect((await app.inject({ method: "PATCH", url: "/api/agent/memory/66666666-6666-4666-8666-666666666666", headers: { "x-test-user": PLAIN }, payload: { status: "validated" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "DELETE", url: "/api/agent/memory/66666666-6666-4666-8666-666666666666", headers: { "x-test-user": PLAIN } })).statusCode).toBe(403);
    expect(await writeMemory(PLAIN, "error", "but", "contenu")).toBe(false);
    expect(fakeDb.find(/INSERT INTO agent_memory/)).toHaveLength(0);
    setState({ memory_write: true });
    expect(await writeMemory(PLAIN, "error", "but", "contenu")).toBe(true);
  });
});

describe("défaut (c) : budgets des appels de modèle", () => {
  it("mission à court de budget → refus avant l'appel (402), aucune requête vers python-ia", async () => {
    fakeDb.on(/SELECT budget_usd, spent_usd FROM soulbah\.sessions/, { rows: [{ budget_usd: "0.0100", spent_usd: "0.0100" }] });
    expect(await budget.checkModelBudget({ userId: PLAIN, sessionId: "s1" })).toMatchObject({ ok: false, scope: "session", reason: budget.SESSION_BUDGET_REASON });
    await expect(budget.withModelContext({ userId: PLAIN, sessionId: "s1" }, () => iaClient.planGoal("objectif"))).rejects.toMatchObject({ status: 402 });
  });

  it("budget quotidien atteint → refus ; sous le budget → permis", async () => {
    fakeDb.on(/FROM soulbah\.user_settings us WHERE us\.user_id/, { rows: [{ daily_budget_usd: "1.0000", spent: "1.2" }] });
    expect(await budget.checkModelBudget({ userId: PLAIN })).toMatchObject({ ok: false, scope: "daily", reason: budget.DAILY_BUDGET_REASON });
    fakeDb.on(/FROM soulbah\.user_settings us WHERE us\.user_id/, { rows: [{ daily_budget_usd: "1.0000", spent: "0.2" }] });
    expect(await budget.modelBudgetRefusal({ userId: PLAIN })).toBeNull();
    fakeDb.on(/FROM soulbah\.user_settings us WHERE us\.user_id/, { rows: [{ daily_budget_usd: null, spent: "99" }] });
    expect(await budget.modelBudgetRefusal({ userId: PLAIN })).toBeNull();
  });

  it("le coût d'un appel attribué à une mission est ajouté à sessions.spent_usd (même transaction que tool_calls)", async () => {
    const usage = { calls: 1, input_tokens: 10, output_tokens: 5, cost_usd: 0.25, models: ["fake:m"] };
    expect(await persistModelCall("/agent/plan", usage, { userId: PLAIN, sessionId: "s1", taskId: "t1" })).toBe(true);
    const upd = fakeDb.find(/UPDATE soulbah\.sessions SET spent_usd = spent_usd \+ \$2/);
    expect(upd).toHaveLength(1);
    expect(upd[0].values).toEqual(["s1", 0.25]);
    expect(await persistModelCall("/agent/plan", { ...usage, cost_usd: null }, { userId: PLAIN, sessionId: "s1" })).toBe(true);
    expect(fakeDb.find(/UPDATE soulbah\.sessions SET spent_usd/)).toHaveLength(1);
  });

  it("contexte : explicite (mission) sinon requête courante", async () => {
    expect(budget.currentModelContext()).toBeUndefined();
    await budget.withModelContext({ userId: PLAIN, sessionId: "s9" }, async () => {
      expect(budget.currentModelContext()).toEqual({ userId: PLAIN, sessionId: "s9" });
    });
  });
});

describe("défaut (d) : version réelle du rôle au bail", () => {
  it("registre (agent_definitions + version courante) d'abord, sinon shared/roles/roles.json", async () => {
    fakeDb.on(/FROM soulbah\.agent_definitions d LEFT JOIN/, { rows: [{ definition_id: "d1", version_id: "v1", version: "1.4.0" }] });
    expect(await resolveRoleVersion(fakeDb as never, "coder")).toEqual({ role_version: "1.4.0", definition_id: "d1", version_id: "v1" });
    fakeDb.reset();
    expect(await resolveRoleVersion(fakeDb as never, "coder")).toEqual({ role_version: "1.1.0", definition_id: null, version_id: null });
    expect(await resolveRoleVersion(fakeDb as never, "desktop_operator")).toMatchObject({ role_version: "1.2.0" });
    expect(await resolveRoleVersion(fakeDb as never, "inconnu")).toMatchObject({ role_version: "1.0.0" });
  });
});

describe("V1 pendant STOP SOULBAH et SAFE MODE", () => {
  const agent = { "x-test-agent-user": PLAIN, "x-test-agent-key": "k1" };
  const T = "55555555-5555-4555-8555-555555555555";

  it("STOP : poll vide, claim refusé, control « stop », création et approbation refusées (423)", async () => {
    setState({ emergency_stop: true, emergency_stop_reason: "incident" });
    fakeDb.on(/FROM agent_tasks/, { rows: [{ id: T, payload: { steps: [{ type: "read_file", path: "C:\\w\\a.txt" }] }, control: null, status: "in_progress" }] });
    const poll = await app.inject({ method: "GET", url: "/api/agent-tasks/poll", headers: agent });
    expect(poll.json()).toMatchObject({ tasks: [], emergency_stop: true });
    const claim = await app.inject({ method: "POST", url: "/api/agent-tasks/update", headers: agent, payload: { task_id: T, status: "in_progress", attempt: 0 } });
    expect(claim.statusCode).toBe(409);
    expect(claim.json()).toMatchObject({ emergency_stop: true });
    const control = await app.inject({ method: "GET", url: `/api/agent-tasks/${T}/control`, headers: agent });
    expect(control.json()).toMatchObject({ control: "stop" });
    const create = await app.inject({ method: "POST", url: "/api/agent-tasks", headers: { "x-test-user": PLAIN }, payload: { task_type: "goal", payload: { steps: [{ type: "read_file", path: "C:\\w\\a.txt" }] } } });
    expect(create.statusCode).toBe(423);
    expect(create.json().error).toContain("STOP SOULBAH");
    expect((await app.inject({ method: "POST", url: `/api/agent-tasks/${T}/approve`, headers: { "x-test-user": PLAIN } })).statusCode).toBe(423);
    const goal = await app.inject({ method: "POST", url: "/api/agent/goal", headers: { "x-test-user": PLAIN }, payload: { goal: "ouvrir le bloc-notes" } });
    expect(goal.statusCode).toBe(423);
    expect(fakeDb.find(/INSERT INTO agent_tasks/)).toHaveLength(0);
  });

  it("SAFE MODE : seules les tâches L0 sont distribuées ; une tâche d'écriture en cours reçoit « stop »", async () => {
    setState({ safe_mode: true });
    const read = { id: "r", payload: { steps: [{ type: "read_file", path: "C:\\w\\a.txt" }] } };
    const write = { id: "w", payload: { steps: [{ type: "write_file", path: "C:\\w\\b.txt", content: "x" }] } };
    fakeDb.on(/FROM agent_tasks\s+WHERE user_id = \$1 AND status = 'pending'/, { rows: [read, write] });
    const poll = await app.inject({ method: "GET", url: "/api/agent-tasks/poll", headers: agent });
    expect(poll.json()).toMatchObject({ tasks: [read], withheld: 1, safe_mode: true });
    fakeDb.on(/SELECT control, payload FROM agent_tasks/, { rows: [{ control: null, payload: write.payload }] });
    expect((await app.inject({ method: "GET", url: `/api/agent-tasks/${T}/control`, headers: agent })).json()).toMatchObject({ control: "stop", reason: "SAFE MODE : écriture refusée" });
  });
});

describe("runtime : ordres du Trusted Core", () => {
  it("GET /api/v2/runtime/control : {emergency_stop, safe_mode, computer_control, state_version}", async () => {
    setState({ emergency_stop: true, emergency_stop_reason: "incident", computer_control: false });
    const r = await app.inject({ method: "GET", url: "/api/v2/runtime/control", headers: { "x-test-agent-user": PLAIN, "x-test-agent-key": "k1" } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ emergency_stop: true, emergency_stop_reason: "incident", safe_mode: false, safe_mode_reason: null, computer_control: false, state_version: 7 });
    expect((await app.inject({ method: "GET", url: "/api/v2/runtime/control" })).statusCode).toBe(401);
  });
});
