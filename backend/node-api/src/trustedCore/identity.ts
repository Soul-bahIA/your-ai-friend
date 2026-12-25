// Trusted Core (CC LOT 1) — identité d'administration : rôles (soulbah.roles / soulbah.principal_roles, DB LOT 4),
// second facteur TOTP local (soulbah.admin_credentials) et sessions d'administration (soulbah.admin_sessions).
//
//   - Les comptes existants (Supabase Auth ou dev-local) portent les rôles ; un rôle d'administration (admin,
//     super_admin, pdg) exige le second facteur. Le premier PDG n'est jamais créé par l'API (commande locale).
//   - 5 échecs → verrouillage 15 min ; anti-rejeu par pas TOTP ; codes de secours à usage unique.
//   - Session : jeton aléatoire de 32 octets remis UNE fois, stocké haché ; inactivité 15 min, durée 60 min ;
//     une seule session active par compte (une nouvelle révoque les précédentes).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { pool, withTransaction, type Queryable } from "../db.js";
import { audit, userActor } from "../v2/audit.js";
import { decryptTotpSecret, loadTrustedCoreKey, recoveryCodeHash, type TrustedCoreKey } from "./keyring.js";
import { classifyCode, verifyTotp } from "./totp.js";

export const ADMIN_ROLES = ["admin", "super_admin", "pdg"] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];
/** Rangs (miroir de soulbah.roles ; la base fait foi pour les attributions). */
export const ROLE_RANK: Readonly<Record<string, number>> = { user: 10, admin: 50, super_admin: 90, pdg: 100 };
export const ADMIN_MIN_RANK = 50;

export const MAX_FAILED_ATTEMPTS = 5;
export const LOCK_DURATION_MS = 15 * 60_000;
/** Plafond du verrouillage progressif (15 min, 30 min, 1 h… jusqu'à 24 h). */
export const MAX_LOCK_DURATION_MS = 24 * 60 * 60_000;

/**
 * Verrouillage PROGRESSIF : le compteur d'échecs n'est remis à zéro que par un succès. Chaque série de
 * MAX_FAILED_ATTEMPTS échecs verrouille deux fois plus longtemps que la précédente (plafond 24 h) : la devinette
 * d'un code à 6 chiffres reste bornée à quelques essais par jour au lieu de 480.
 */
export function lockDurationMs(failures: number): number | null {
  if (failures <= 0 || failures % MAX_FAILED_ATTEMPTS !== 0) return null;
  const round = failures / MAX_FAILED_ATTEMPTS; // 1 → 15 min, 2 → 30 min, 3 → 1 h…
  return Math.min(MAX_LOCK_DURATION_MS, LOCK_DURATION_MS * 2 ** Math.min(round - 1, 20));
}
export const SESSION_IDLE_MS = 15 * 60_000;
export const SESSION_ABSOLUTE_MS = 60 * 60_000;
export const STEP_UP_VALID_MS = 5 * 60_000;
export const SESSION_TOKEN_PREFIX = "sbadm_";

export function isAdminRole(v: unknown): v is AdminRole {
  return typeof v === "string" && (ADMIN_ROLES as readonly string[]).includes(v);
}

// --- Rôles --------------------------------------------------------------------------------------------------------
export interface UserRole {
  name: string;
  rank: number;
}

/** Rôles globaux (sans environnement) d'un compte, du plus élevé au plus bas. */
export async function userRoles(userId: string, q: Queryable = pool): Promise<UserRole[]> {
  const { rows } = await q.query(
    `SELECT r.name, r.rank FROM soulbah.principal_roles pr JOIN soulbah.roles r ON r.id = pr.role_id
      WHERE pr.principal_type = 'user' AND pr.principal_id = $1 AND pr.environment_name IS NULL
      ORDER BY r.rank DESC, r.name`,
    [userId],
  );
  return (rows as { name: string; rank: number | string }[]).map((r) => ({ name: r.name, rank: Number(r.rank) }));
}

export function topRank(roles: readonly UserRole[]): number {
  return roles.reduce((m, r) => Math.max(m, r.rank), 0);
}

export function topRole(roles: readonly UserRole[]): string | null {
  return roles.length ? [...roles].sort((a, b) => b.rank - a.rank)[0].name : null;
}

// --- Second facteur -------------------------------------------------------------------------------------------------
export interface CredentialRow {
  user_id: string;
  totp_secret_enc: string;
  key_id: string;
  totp_last_step: string | number | null;
  failed_attempts: number;
  locked_until: string | Date | null;
  recovery_code_hashes: unknown;
  enrolled_at: string | Date;
  last_used_at: string | Date | null;
}

const CRED_COLS = "user_id, totp_secret_enc, key_id, totp_last_step, failed_attempts, locked_until, recovery_code_hashes, enrolled_at, last_used_at";

export async function getCredential(userId: string, q: Queryable = pool, forUpdate = false): Promise<CredentialRow | null> {
  const { rows } = await q.query(`SELECT ${CRED_COLS} FROM soulbah.admin_credentials WHERE user_id = $1${forUpdate ? " FOR UPDATE" : ""}`, [userId]);
  return (rows[0] as CredentialRow | undefined) ?? null;
}

export function recoveryHashes(row: Pick<CredentialRow, "recovery_code_hashes">): string[] {
  return Array.isArray(row.recovery_code_hashes) ? row.recovery_code_hashes.filter((h): h is string => typeof h === "string") : [];
}

function hexEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

export type FactorRefusal = "key_unavailable" | "key_mismatch" | "not_enrolled" | "locked" | "invalid" | "replay";
export type FactorResult =
  | { ok: true; method: "totp" | "recovery"; recoveryRemaining: number }
  | { ok: false; status: number; error: string; reason: FactorRefusal; lockedUntil?: string | null; attemptsLeft?: number };

/**
 * Vérifie un code (TOTP de 6 chiffres ou code de secours) pour un compte, dans une transaction qui verrouille la
 * ligne : anti-rejeu, compteur d'échecs et verrouillage sont donc exacts même sous requêtes concurrentes. Un
 * échec est enregistré (et audité) même si la vérification échoue. Le code n'est jamais journalisé.
 */
export async function verifySecondFactor(userId: string, rawCode: unknown, opts: { now?: Date; key?: TrustedCoreKey; purpose?: string } = {}): Promise<FactorResult> {
  const keyLoad = opts.key ? { ok: true as const, key: opts.key } : loadTrustedCoreKey();
  if (!keyLoad.ok) return { ok: false, status: 503, reason: "key_unavailable", error: `Trusted Core non initialisé : ${keyLoad.reason}` };
  const key = keyLoad.key;
  const now = opts.now ?? new Date();
  return withTransaction(async (q) => {
    const cred = await getCredential(userId, q, true);
    if (!cred) {
      return { ok: false, status: 403, reason: "not_enrolled", error: "Second facteur non inscrit : inscription par la commande locale « npm run admin:bootstrap » sur la machine du Trusted Core" } as FactorResult;
    }
    if (cred.locked_until && new Date(cred.locked_until).getTime() > now.getTime()) {
      // Tentative pendant le verrouillage : tracée (signal d'une devinette en cours), jamais vérifiée.
      await audit(
        { userId, actor: userActor(userId), action: "admin.locked_attempt", entity: "admin_credentials", entityId: userId, data: { locked_until: new Date(cred.locked_until).toISOString(), purpose: opts.purpose ?? null } },
        q,
      );
      return { ok: false, status: 423, reason: "locked", error: "Compte d'administration verrouillé après des échecs répétés : réessayez plus tard", lockedUntil: new Date(cred.locked_until).toISOString() } as FactorResult;
    }
    if (cred.key_id !== key.keyId) {
      return { ok: false, status: 503, reason: "key_mismatch", error: "Clé du Trusted Core différente de celle de l'inscription : réinscription locale nécessaire (admin:bootstrap --reenroll)" } as FactorResult;
    }
    const code = classifyCode(rawCode);
    let accepted: { method: "totp" | "recovery"; step?: number; remaining?: string[] } | null = null;
    let replay = false;
    if (code?.kind === "totp") {
      const secret = decryptTotpSecret(key.master, cred.totp_secret_enc, userId);
      if (!secret) {
        return { ok: false, status: 503, reason: "key_mismatch", error: "Secret TOTP indéchiffrable avec la clé actuelle : réinscription locale nécessaire" } as FactorResult;
      }
      const lastStep = cred.totp_last_step === null || cred.totp_last_step === undefined ? null : Number(cred.totp_last_step);
      const check = verifyTotp(secret, code.code, { nowMs: now.getTime(), lastStep });
      if (check.ok) accepted = { method: "totp", step: check.step };
      else replay = check.reason === "replay";
    } else if (code?.kind === "recovery") {
      const h = recoveryCodeHash(key.master, userId, code.code);
      const hashes = recoveryHashes(cred);
      let idx = -1;
      for (let i = 0; i < hashes.length; i++) if (hexEqual(hashes[i], h) && idx < 0) idx = i;
      if (idx >= 0) accepted = { method: "recovery", remaining: hashes.filter((_, i) => i !== idx) };
    }

    if (accepted) {
      if (accepted.method === "totp") {
        await q.query(
          "UPDATE soulbah.admin_credentials SET totp_last_step = $2, failed_attempts = 0, locked_until = NULL, last_used_at = $3 WHERE user_id = $1",
          [userId, accepted.step, now],
        );
      } else {
        await q.query(
          "UPDATE soulbah.admin_credentials SET recovery_code_hashes = $2::jsonb, failed_attempts = 0, locked_until = NULL, last_used_at = $3 WHERE user_id = $1",
          [userId, JSON.stringify(accepted.remaining ?? []), now],
        );
        await audit({ userId, actor: userActor(userId), action: "admin.recovery_code_used", entity: "admin_credentials", entityId: userId, data: { remaining: accepted.remaining?.length ?? 0, purpose: opts.purpose ?? null } }, q);
      }
      return { ok: true, method: accepted.method, recoveryRemaining: accepted.method === "recovery" ? (accepted.remaining?.length ?? 0) : recoveryHashes(cred).length } as FactorResult;
    }

    const failures = Math.min(1000, cred.failed_attempts + 1);
    const lockMs = lockDurationMs(failures);
    const lock = lockMs !== null;
    const lockedUntil = lock ? new Date(now.getTime() + lockMs) : null;
    await q.query("UPDATE soulbah.admin_credentials SET failed_attempts = $2, locked_until = coalesce($3, locked_until) WHERE user_id = $1", [userId, failures, lockedUntil]);
    await audit(
      {
        userId,
        actor: userActor(userId),
        action: lock ? "admin.locked" : "admin.second_factor_failed",
        entity: "admin_credentials",
        entityId: userId,
        data: { reason: replay ? "replay" : code ? "invalid" : "format", failures, locked_until: lockedUntil?.toISOString() ?? null, purpose: opts.purpose ?? null },
      },
      q,
    );
    if (lock) {
      const minutes = Math.round(lockMs / 60_000);
      const span = minutes >= 60 ? `${Math.round(minutes / 60)} h` : `${minutes} minutes`;
      return { ok: false, status: 423, reason: "locked", error: `${MAX_FAILED_ATTEMPTS} échecs : compte d'administration verrouillé ${span}`, lockedUntil: lockedUntil!.toISOString() } as FactorResult;
    }
    return {
      ok: false,
      status: 401,
      reason: replay ? "replay" : "invalid",
      error: replay ? "Code déjà utilisé : attendez le code suivant" : "Code invalide",
      attemptsLeft: MAX_FAILED_ATTEMPTS - (failures % MAX_FAILED_ATTEMPTS),
    } as FactorResult;
  });
}

// --- Sessions d'administration ----------------------------------------------------------------------------------------
export interface AdminSessionRow {
  id: string;
  user_id: string;
  created_at: string | Date;
  last_activity_at: string | Date;
  expires_at: string | Date;
  revoked_at: string | Date | null;
  step_up_at: string | Date | null;
}
const SESSION_COLS = "id, user_id, created_at, last_activity_at, expires_at, revoked_at, step_up_at";

export function newSessionToken(): string {
  return SESSION_TOKEN_PREFIX + randomBytes(32).toString("base64url");
}

export function sessionTokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function isSessionTokenShape(token: unknown): token is string {
  return typeof token === "string" && token.length <= 100 && /^sbadm_[A-Za-z0-9_-]{43}$/.test(token);
}

export type SessionStatus = { active: true } | { active: false; reason: "revoked" | "expired" | "idle" };

export function sessionStatus(row: Pick<AdminSessionRow, "revoked_at" | "expires_at" | "last_activity_at">, now = new Date()): SessionStatus {
  if (row.revoked_at) return { active: false, reason: "revoked" };
  if (new Date(row.expires_at).getTime() <= now.getTime()) return { active: false, reason: "expired" };
  if (new Date(row.last_activity_at).getTime() + SESSION_IDLE_MS <= now.getTime()) return { active: false, reason: "idle" };
  return { active: true };
}

export function sessionView(row: AdminSessionRow, now = new Date()) {
  const idleUntil = new Date(new Date(row.last_activity_at).getTime() + SESSION_IDLE_MS);
  const absolute = new Date(row.expires_at);
  const stepUpUntil = row.step_up_at ? new Date(new Date(row.step_up_at).getTime() + STEP_UP_VALID_MS) : null;
  return {
    id: row.id,
    active: sessionStatus(row, now).active,
    created_at: row.created_at,
    expires_at: absolute.toISOString(),
    idle_expires_at: idleUntil.toISOString(),
    effective_expires_at: (idleUntil < absolute ? idleUntil : absolute).toISOString(),
    step_up_valid_until: stepUpUntil && stepUpUntil.getTime() > now.getTime() ? stepUpUntil.toISOString() : null,
  };
}

/** Ouvre une session (second facteur déjà vérifié) ; les autres sessions actives du compte sont révoquées. */
export async function createAdminSession(
  userId: string,
  info: { ip?: string | null; userAgent?: string | null; now?: Date },
  q: Queryable = pool,
): Promise<{ token: string; row: AdminSessionRow }> {
  const now = info.now ?? new Date();
  const token = newSessionToken();
  await q.query(
    "UPDATE soulbah.admin_sessions SET revoked_at = $2, revoked_reason = 'remplacée par une nouvelle session' WHERE user_id = $1 AND revoked_at IS NULL",
    [userId, now],
  );
  const { rows } = await q.query(
    `INSERT INTO soulbah.admin_sessions (token_hash, user_id, created_at, last_activity_at, expires_at, ip, user_agent, step_up_at)
     VALUES ($1, $2, $3, $3, $4, $5, $6, $3) RETURNING ${SESSION_COLS}`,
    [sessionTokenHash(token), userId, now, new Date(now.getTime() + SESSION_ABSOLUTE_MS), (info.ip ?? "").slice(0, 100) || null, (info.userAgent ?? "").slice(0, 500) || null],
  );
  return { token, row: rows[0] as AdminSessionRow };
}

export async function findAdminSession(token: string, q: Queryable = pool): Promise<AdminSessionRow | null> {
  if (!isSessionTokenShape(token)) return null;
  const { rows } = await q.query(`SELECT ${SESSION_COLS} FROM soulbah.admin_sessions WHERE token_hash = $1`, [sessionTokenHash(token)]);
  return (rows[0] as AdminSessionRow | undefined) ?? null;
}

export async function touchAdminSession(id: string, now = new Date(), q: Queryable = pool): Promise<void> {
  await q.query("UPDATE soulbah.admin_sessions SET last_activity_at = $2 WHERE id = $1 AND revoked_at IS NULL", [id, now]);
}

export async function markStepUp(id: string, now = new Date(), q: Queryable = pool): Promise<void> {
  await q.query("UPDATE soulbah.admin_sessions SET step_up_at = $2, last_activity_at = $2 WHERE id = $1 AND revoked_at IS NULL", [id, now]);
}

export async function revokeAdminSession(id: string, reason: string, q: Queryable = pool): Promise<boolean> {
  const { rowCount } = await q.query("UPDATE soulbah.admin_sessions SET revoked_at = now(), revoked_reason = $2 WHERE id = $1 AND revoked_at IS NULL", [id, reason.slice(0, 200)]);
  return (rowCount ?? 0) > 0;
}

export async function revokeUserAdminSessions(userId: string, reason: string, q: Queryable = pool): Promise<number> {
  const { rowCount } = await q.query("UPDATE soulbah.admin_sessions SET revoked_at = now(), revoked_reason = $2 WHERE user_id = $1 AND revoked_at IS NULL", [userId, reason.slice(0, 200)]);
  return rowCount ?? 0;
}

// --- Comptes (sans droit sur le schéma auth : fonction soulbah.auth_user_emails) ----------------------------------------
export async function accountEmails(ids: string[], q: Queryable = pool): Promise<Map<string, string | null>> {
  if (!ids.length) return new Map();
  const { rows } = await q.query("SELECT id, email FROM soulbah.auth_user_emails($1::uuid[])", [ids]);
  return new Map((rows as { id: string; email: string | null }[]).map((r) => [r.id, r.email]));
}

/** Vue « moi » : rôles, inscription, verrouillage (jamais le secret ni les empreintes). */
export function credentialView(c: CredentialRow | null, now = new Date()) {
  if (!c) return { enrolled: false, recovery_codes_remaining: 0, locked_until: null, enrolled_at: null, last_used_at: null };
  const locked = c.locked_until && new Date(c.locked_until).getTime() > now.getTime() ? new Date(c.locked_until).toISOString() : null;
  return { enrolled: true, recovery_codes_remaining: recoveryHashes(c).length, locked_until: locked, enrolled_at: c.enrolled_at, last_used_at: c.last_used_at };
}

