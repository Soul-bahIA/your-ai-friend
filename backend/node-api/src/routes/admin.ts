// Trusted Core (CC LOT 1) — routes du Control Center (socle) et état du système.
//
//   GET    /api/system/state                     (JWT)                 STOP, SAFE MODE, interrupteurs, politique effective
//   GET    /api/admin/me                         (JWT, sans clé agent) rôles, second facteur inscrit, session
//   POST   /api/admin/session          {code}    (JWT + rôle admin+ + TOTP ou code de secours) → jeton (une fois)
//   POST   /api/admin/session/confirm  {code}    (session) confirmation renforcée (valable 5 min)
//   DELETE /api/admin/session                    (JWT) ferme la session d'administration
//   GET    /api/admin/system/history             (admin) ancien, nouveau, auteur, raison
//   PATCH  /api/admin/system/switches/:name      ouverture : pdg/super_admin + confirmation + raison ;
//                                                fermeture : admin + raison ; valeurs prudentes seulement
//   POST   /api/admin/stop            {reason}   (admin, SANS confirmation : immédiat)
//   POST   /api/admin/stop/lift       {reason}   (pdg/super_admin + confirmation renforcée)
//   POST   /api/admin/safe-mode       {reason}   (admin)
//   POST   /api/admin/safe-mode/lift  {reason}   (pdg/super_admin + confirmation renforcée)
//   GET    /api/admin/health                     (admin) relevé écrit dans soulbah.system_health
//   GET    /api/admin/guardrails                 (admin) garde-fous, versions, événements
//   PATCH  /api/admin/guardrails/:key            (pdg/super_admin + confirmation + justification) ;
//                                                critique ou immuable → 409 « protégé par le Trusted Core »
//   GET    /api/admin/roles                      (admin)
//   POST   /api/admin/roles   {user_id, role}    (pdg + confirmation) super_admin | admin ; jamais pdg
//   DELETE /api/admin/roles/:userId/:role        (pdg + confirmation)
//
// Une clé agent (x-agent-key) est refusée sur toutes les routes /api/admin/* : un agent, un runtime ou un
// modèle ne peut jamais modifier le Trusted Core, ses propres permissions ni l'arrêt d'urgence.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { pool, withTransaction } from "../db.js";
import { requireUser } from "../auth.js";
import { isPlainObject, isUuid, sanitizeLimit, unknownKeys } from "../lib/sanitize.js";
import { currentSettings } from "../lib/soulbahSettings.js";
import { audit, userActor } from "../v2/audit.js";
import { loadTrustedCoreKey } from "../trustedCore/keyring.js";
import {
  ADMIN_MIN_RANK,
  ROLE_RANK,
  accountEmails,
  createAdminSession,
  credentialView,
  findAdminSession,
  getCredential,
  isAdminRole,
  revokeAdminSession,
  revokeUserAdminSessions,
  sessionStatus,
  sessionView,
  topRank,
  topRole,
  userRoles,
  verifySecondFactor,
  markStepUp,
} from "../trustedCore/identity.js";
import { adminSessionToken, requireAdmin, requireHumanUser, requireStepUp } from "../trustedCore/requireAdmin.js";
import {
  SWITCH_LABELS,
  changeSwitch,
  SwitchOpeningRefused,
  cleanReason,
  getSystemState,
  isOpening,
  isSwitchName,
  listStateHistory,
  publicState,
  readSystemState,
  setEmergencyStop,
  setSafeMode,
  validateSwitchValue,
} from "../trustedCore/systemState.js";
import { changeGuardrail, listGuardrails, validateGuardrailPatch } from "../trustedCore/guardrails.js";
import { collectHealth } from "../trustedCore/health.js";

/** Limitation stricte des routes qui vérifient un code (en plus du verrouillage après 5 échecs). */
const CODE_RATE_LIMIT = { rateLimit: { max: 5, timeWindow: "1 minute" } };
const ROLE_GRANTABLE = ["super_admin", "admin"] as const;

function bad(reply: FastifyReply, error: string) {
  return reply.status(400).send({ error });
}

function body(request: FastifyRequest): Record<string, unknown> {
  return isPlainObject(request.body) ? request.body : {};
}

function actorOf(request: FastifyRequest): string {
  return userActor(request.admin!.userId);
}

export async function adminRoutes(app: FastifyInstance): Promise<void> {
  // --- État du système (bandeau de l'interface : tout utilisateur authentifié) -------------------------------
  app.get("/api/system/state", { preHandler: requireUser }, async () => publicState(await getSystemState(), currentSettings()));

  // --- Identité --------------------------------------------------------------------------------------------
  app.get("/api/admin/me", { preHandler: requireHumanUser }, async (request) => {
    const userId = request.user!.id;
    const roles = await userRoles(userId);
    const cred = await getCredential(userId);
    const key = loadTrustedCoreKey();
    const token = adminSessionToken(request);
    let session: ReturnType<typeof sessionView> | null = null;
    if (token) {
      const row = await findAdminSession(token);
      if (row && row.user_id === userId && sessionStatus(row).active) session = sessionView(row);
    }
    return {
      user_id: userId,
      email: request.user!.email ?? null,
      roles: roles.map((r) => r.name),
      top_role: topRole(roles),
      is_admin: topRank(roles) >= ADMIN_MIN_RANK,
      trusted_core_ready: key.ok,
      trusted_core_reason: key.ok ? null : key.reason,
      second_factor: credentialView(cred),
      session,
    };
  });

  app.post("/api/admin/session", { preHandler: requireHumanUser, config: CODE_RATE_LIMIT }, async (request, reply) => {
    const userId = request.user!.id;
    const b = body(request);
    const extra = unknownKeys(b, ["code"]);
    if (extra.length) return bad(reply, `champ(s) inconnu(s) : ${extra.join(", ")}`);
    if (typeof b.code !== "string" || !b.code.trim()) return bad(reply, "code (TOTP à 6 chiffres ou code de secours) requis");
    const key = loadTrustedCoreKey();
    if (!key.ok) return reply.status(503).send({ error: `Trusted Core non initialisé : ${key.reason}`, trusted_core_ready: false });
    const roles = await userRoles(userId);
    if (topRank(roles) < ADMIN_MIN_RANK) {
      await audit({ userId, actor: userActor(userId), action: "admin.session_refused", entity: "admin_session", data: { reason: "aucun rôle d'administration" } }).catch(() => {});
      return reply.status(403).send({ error: "Aucun rôle d'administration pour ce compte" });
    }
    const factor = await verifySecondFactor(userId, b.code, { key: key.key, purpose: "session" });
    if (!factor.ok) {
      return reply.status(factor.status).send({ error: factor.error, reason: factor.reason, locked_until: factor.lockedUntil ?? null, attempts_left: factor.attemptsLeft ?? null });
    }
    const ua = request.headers["user-agent"];
    const created = await withTransaction(async (q) => {
      const s = await createAdminSession(userId, { ip: request.ip, userAgent: typeof ua === "string" ? ua : null }, q);
      await audit(
        { userId, actor: userActor(userId), action: "admin.session_opened", entity: "admin_session", entityId: s.row.id, data: { method: factor.method, roles: roles.map((r) => r.name), recovery_remaining: factor.recoveryRemaining } },
        q,
      );
      return s;
    });
    return reply.status(201).send({
      token: created.token,
      session: sessionView(created.row),
      roles: roles.map((r) => r.name),
      top_role: topRole(roles),
      method: factor.method,
      recovery_codes_remaining: factor.recoveryRemaining,
    });
  });

  app.post("/api/admin/session/confirm", { preHandler: requireAdmin("admin"), config: CODE_RATE_LIMIT }, async (request, reply) => {
    const b = body(request);
    if (typeof b.code !== "string" || !b.code.trim()) return bad(reply, "code (TOTP à 6 chiffres ou code de secours) requis");
    const admin = request.admin!;
    const r = await verifySecondFactor(admin.userId, b.code, { purpose: "confirmation" });
    if (!r.ok) return reply.status(r.status).send({ error: r.error, reason: r.reason, locked_until: r.lockedUntil ?? null, attempts_left: r.attemptsLeft ?? null });
    await markStepUp(admin.sessionId);
    await audit({ userId: admin.userId, actor: userActor(admin.userId), action: "admin.step_up", entity: "admin_session", entityId: admin.sessionId, data: { purpose: "confirmation", method: r.method } }).catch(() => {});
    const row = await findAdminSession(adminSessionToken(request));
    return { confirmed: true, session: row ? sessionView(row) : null };
  });

  app.delete("/api/admin/session", { preHandler: requireHumanUser }, async (request, reply) => {
    const userId = request.user!.id;
    const row = await findAdminSession(adminSessionToken(request));
    if (row && row.user_id === userId && (await revokeAdminSession(row.id, "fermée par l'utilisateur"))) {
      await audit({ userId, actor: userActor(userId), action: "admin.session_closed", entity: "admin_session", entityId: row.id, data: {} }).catch(() => {});
    }
    return reply.status(204).send();
  });

  // --- État du système : historique, interrupteurs, STOP, SAFE MODE -------------------------------------------
  app.get("/api/admin/system/history", { preHandler: requireAdmin("admin") }, async (request) => {
    const q = request.query as { limit?: string };
    return { entries: await listStateHistory(sanitizeLimit(q.limit, 100, 500)) };
  });

  app.patch("/api/admin/system/switches/:name", { preHandler: requireAdmin("admin") }, async (request, reply) => {
    const { name } = request.params as { name: string };
    if (!isSwitchName(name)) return reply.status(404).send({ error: "Interrupteur inconnu" });
    const b = body(request);
    const extra = unknownKeys(b, ["value", "reason", "totp_code"]);
    if (extra.length) return bad(reply, `champ(s) inconnu(s) : ${extra.join(", ")}`);
    const valid = validateSwitchValue(name, b.value);
    if (!valid.ok) return reply.status(valid.status).send({ error: valid.error });
    const reason = cleanReason(b.reason);
    if (!reason) return bad(reply, "reason : raison obligatoire (3 à 500 caractères)");
    const current = await readSystemState();
    const opening = isOpening(name, current[name], valid.value);
    if (opening) {
      // Ouverture (valeur moins prudente) : pdg ou super_admin + confirmation renforcée.
      if (request.admin!.rank < ROLE_RANK.super_admin) {
        return reply.status(403).send({ error: `Ouvrir « ${SWITCH_LABELS[name]} » exige le rôle super_admin ou pdg`, required_role: "super_admin" });
      }
      if (!(await requireStepUp(request, reply, b.totp_code, `switch:${name}`))) return;
    }
    let out: Awaited<ReturnType<typeof changeSwitch>>;
    try {
      // allowOpening : seulement si l'ouverture a été vérifiée ci-dessus (rôle + confirmation). La transaction
      // re-décide sur la ligne verrouillée : un état changé entre-temps ne laisse jamais passer une ouverture.
      out = await changeSwitch(name, valid.value, { actor: actorOf(request), userId: request.admin!.userId, reason }, { allowOpening: opening });
    } catch (e) {
      if (e instanceof SwitchOpeningRefused) {
        return reply.status(409).send({
          error: `L'état a changé pendant votre demande : ce changement ouvre désormais « ${SWITCH_LABELS[name]} ». Rechargez puis recommencez.`,
          state_changed: true,
        });
      }
      throw e;
    }
    return {
      switch: name,
      changed: out.changed,
      from: out.from,
      to: out.to,
      opening: out.changed && opening,
      paused_tasks: out.paused ?? 0,
      resumed_tasks: out.resumed ?? 0,
      state: publicState(out.state, currentSettings()),
    };
  });

  app.post("/api/admin/stop", { preHandler: requireAdmin("admin") }, async (request, reply) => {
    const reason = cleanReason(body(request).reason);
    if (!reason) return bad(reply, "reason : raison obligatoire (3 à 500 caractères)");
    const out = await setEmergencyStop(true, { actor: actorOf(request), userId: request.admin!.userId, reason });
    return { emergency_stop: true, changed: out.changed, stopped_tasks: out.paused, state: publicState(out.state, currentSettings()) };
  });

  app.post("/api/admin/stop/lift", { preHandler: requireAdmin("super_admin") }, async (request, reply) => {
    const b = body(request);
    const reason = cleanReason(b.reason);
    if (!reason) return bad(reply, "reason : raison obligatoire (3 à 500 caractères)");
    if (!(await requireStepUp(request, reply, b.totp_code, "stop:lift"))) return;
    const out = await setEmergencyStop(false, { actor: actorOf(request), userId: request.admin!.userId, reason });
    return { emergency_stop: false, changed: out.changed, resumed_tasks: out.resumed, state: publicState(out.state, currentSettings()) };
  });

  app.post("/api/admin/safe-mode", { preHandler: requireAdmin("admin") }, async (request, reply) => {
    const reason = cleanReason(body(request).reason);
    if (!reason) return bad(reply, "reason : raison obligatoire (3 à 500 caractères)");
    const out = await setSafeMode(true, { actor: actorOf(request), userId: request.admin!.userId, reason });
    return { safe_mode: true, changed: out.changed, stopped_tasks: out.paused, state: publicState(out.state, currentSettings()) };
  });

  app.post("/api/admin/safe-mode/lift", { preHandler: requireAdmin("super_admin") }, async (request, reply) => {
    const b = body(request);
    const reason = cleanReason(b.reason);
    if (!reason) return bad(reply, "reason : raison obligatoire (3 à 500 caractères)");
    if (!(await requireStepUp(request, reply, b.totp_code, "safe_mode:lift"))) return;
    const out = await setSafeMode(false, { actor: actorOf(request), userId: request.admin!.userId, reason });
    return { safe_mode: false, changed: out.changed, resumed_tasks: out.resumed, state: publicState(out.state, currentSettings()) };
  });

  // --- Santé -----------------------------------------------------------------------------------------------
  app.get("/api/admin/health", { preHandler: requireAdmin("admin") }, async () => collectHealth());

  // --- Garde-fous ---------------------------------------------------------------------------------------------
  app.get("/api/admin/guardrails", { preHandler: requireAdmin("admin") }, async () => listGuardrails());

  app.patch("/api/admin/guardrails/:key", { preHandler: requireAdmin("super_admin") }, async (request, reply) => {
    const { key } = request.params as { key: string };
    if (!/^[a-z][a-z0-9_.]{0,99}$/.test(key)) return bad(reply, "clé de garde-fou invalide");
    const b = body(request);
    const extra = unknownKeys(b, ["level", "value", "justification", "totp_code"]);
    if (extra.length) return bad(reply, `champ(s) inconnu(s) : ${extra.join(", ")}`);
    const patch = validateGuardrailPatch(b);
    if (!patch.ok) return bad(reply, patch.error);
    const justification = cleanReason(b.justification);
    if (!justification) return bad(reply, "justification obligatoire (3 à 500 caractères)");
    if (!(await requireStepUp(request, reply, b.totp_code, `guardrail:${key}`))) return;
    const out = await changeGuardrail(key, patch.patch, { actor: actorOf(request), userId: request.admin!.userId, justification });
    if (!out.ok) return reply.status(out.status).send({ error: out.error });
    return { changed: out.changed, guardrail: out.guardrail };
  });

  // --- Rôles d'administration ------------------------------------------------------------------------------------
  app.get("/api/admin/roles", { preHandler: requireAdmin("admin") }, async () => {
    const { rows } = await pool.query(
      `SELECT pr.principal_id AS user_id, r.name AS role, r.rank, pr.granted_by, pr.created_at,
              EXISTS (SELECT 1 FROM soulbah.admin_credentials c WHERE c.user_id = pr.principal_id) AS second_factor_enrolled
         FROM soulbah.principal_roles pr JOIN soulbah.roles r ON r.id = pr.role_id
        WHERE pr.principal_type = 'user' AND pr.environment_name IS NULL AND r.rank >= $1
        ORDER BY r.rank DESC, pr.created_at`,
      [ADMIN_MIN_RANK],
    );
    const emails = await accountEmails([...new Set((rows as { user_id: string }[]).map((r) => r.user_id))]);
    return { assignments: (rows as Record<string, unknown>[]).map((r) => ({ ...r, email: emails.get(String(r.user_id)) ?? null })) };
  });

  app.post("/api/admin/roles", { preHandler: requireAdmin("pdg") }, async (request, reply) => {
    const b = body(request);
    const extra = unknownKeys(b, ["user_id", "role", "reason", "totp_code"]);
    if (extra.length) return bad(reply, `champ(s) inconnu(s) : ${extra.join(", ")}`);
    if (b.role === "pdg") {
      return reply.status(403).send({ error: "Le rôle PDG ne s'attribue jamais par l'API : commande locale admin:bootstrap sur la machine du Trusted Core" });
    }
    if (!(ROLE_GRANTABLE as readonly unknown[]).includes(b.role)) return bad(reply, "role : super_admin ou admin");
    if (!isUuid(b.user_id)) return bad(reply, "user_id : uuid attendu");
    const reason = cleanReason(b.reason);
    if (!reason) return bad(reply, "reason : raison obligatoire (3 à 500 caractères)");
    const admin = request.admin!;
    // uuid comparé en minuscules : la base ignore la casse, la règle « jamais sur soi-même » aussi.
    const target = b.user_id.toLowerCase();
    if (target === admin.userId.toLowerCase()) return reply.status(403).send({ error: "Vous ne pouvez pas modifier vos propres rôles" });
    // Compte vérifié AVANT la confirmation renforcée : un identifiant inconnu ne consomme jamais de code.
    if (!(await accountEmails([target])).has(target)) return reply.status(404).send({ error: "Compte introuvable" });
    if (!(await requireStepUp(request, reply, b.totp_code, `role:grant:${String(b.role)}`))) return;
    const role = b.role as string;
    const inserted = await withTransaction(async (q) => {
      // Chemin habilité : la garde de soulbah.principal_roles exige le Trusted Core déverrouillé.
      await q.query(
        "SELECT set_config('soulbah.trusted_core', 'unlocked', true), set_config('soulbah.actor', $1, true), set_config('soulbah.change_reason', $2, true)",
        [actorOf(request), reason],
      );
      const ins = await q.query(
        `INSERT INTO soulbah.principal_roles (principal_type, principal_id, role_id, granted_by)
         SELECT 'user', $1, id, $2 FROM soulbah.roles WHERE name = $3
         ON CONFLICT DO NOTHING RETURNING id`,
        [target, actorOf(request), role],
      );
      if (ins.rows.length !== 1) return false;
      await audit({ userId: admin.userId, actor: actorOf(request), action: "role.granted", entity: "principal_role", entityId: ins.rows[0].id as string, data: { target_user: target, role, reason } }, q);
      return true;
    });
    if (!inserted) return reply.status(409).send({ error: `Rôle ${role} déjà attribué à ce compte` });
    return reply.status(201).send({ user_id: target, role, granted: true, second_factor_enrolled: (await getCredential(target)) !== null });
  });

  app.delete("/api/admin/roles/:userId/:role", { preHandler: requireAdmin("pdg") }, async (request, reply) => {
    const params = request.params as { userId: string; role: string };
    const role = params.role;
    const target = String(params.userId).toLowerCase();
    if (role === "pdg") return reply.status(403).send({ error: "Le rôle PDG ne se retire jamais par l'API : commande locale sur la machine du Trusted Core" });
    if (!(ROLE_GRANTABLE as readonly string[]).includes(role) || !isAdminRole(role)) return bad(reply, "role : super_admin ou admin");
    if (!isUuid(target)) return bad(reply, "user_id : uuid attendu");
    const b = body(request);
    const reason = cleanReason(b.reason);
    if (!reason) return bad(reply, "reason : raison obligatoire (3 à 500 caractères)");
    const admin = request.admin!;
    if (target === admin.userId.toLowerCase()) return reply.status(403).send({ error: "Vous ne pouvez pas modifier vos propres rôles" });
    if (!(await requireStepUp(request, reply, b.totp_code, `role:revoke:${role}`))) return;
    const out = await withTransaction(async (q) => {
      await q.query(
        "SELECT set_config('soulbah.trusted_core', 'unlocked', true), set_config('soulbah.actor', $1, true), set_config('soulbah.change_reason', $2, true)",
        [actorOf(request), reason],
      );
      const del = await q.query(
        `DELETE FROM soulbah.principal_roles pr USING soulbah.roles r
          WHERE r.id = pr.role_id AND r.name = $2 AND pr.principal_type = 'user' AND pr.principal_id = $1 AND pr.environment_name IS NULL
          RETURNING pr.id`,
        [target, role],
      );
      if (del.rows.length === 0) return null;
      // Plus aucun rôle d'administration : ses sessions d'administration tombent immédiatement.
      const left = await userRoles(target, q);
      const revoked = topRank(left) < ADMIN_MIN_RANK ? await revokeUserAdminSessions(target, `rôle ${role} retiré`, q) : 0;
      await audit({ userId: admin.userId, actor: actorOf(request), action: "role.revoked", entity: "principal_role", entityId: del.rows[0].id as string, data: { target_user: target, role, reason, revoked_sessions: revoked } }, q);
      return { revoked };
    });
    if (!out) return reply.status(404).send({ error: `Rôle ${role} non attribué à ce compte` });
    return { user_id: target, role, revoked: true, revoked_sessions: out.revoked };
  });

}
