// Trusted Core (CC LOT 1) — garde des routes /api/admin/* :
//   1. une requête portant une clé agent (x-agent-key) est REFUSÉE : un agent, un runtime ou un modèle n'obtient
//      ni n'utilise jamais une session d'administration ;
//   2. JWT utilisateur (requireUser : Supabase Auth ou dev-local) ;
//   3. clé du Trusted Core présente (sinon toute l'administration est refusée : fail closed) ;
//   4. session d'administration valide (en-tête x-admin-session) appartenant à CE compte, ni révoquée, ni
//      expirée (60 min), ni inactive (15 min) ;
//   5. rôle suffisant (rang lu en base à chaque requête : un rôle retiré prend effet immédiatement).
// La confirmation renforcée (actions critiques) = code TOTP frais dans la requête, ou confirmation de moins de
// 5 min sur la session.
import type { FastifyReply, FastifyRequest } from "fastify";
import { requireUser } from "../auth.js";
import { loadTrustedCoreKey } from "./keyring.js";
import { audit, userActor } from "../v2/audit.js";
import {
  ADMIN_MIN_RANK,
  ROLE_RANK,
  STEP_UP_VALID_MS,
  findAdminSession,
  markStepUp,
  revokeAdminSession,
  sessionStatus,
  touchAdminSession,
  topRank,
  topRole,
  userRoles,
  verifySecondFactor,
  type AdminRole,
} from "./identity.js";

export const ADMIN_SESSION_HEADER = "x-admin-session";

export interface AdminContext {
  userId: string;
  sessionId: string;
  roles: string[];
  topRole: string;
  rank: number;
  stepUpAt: Date | null;
}

declare module "fastify" {
  interface FastifyRequest {
    admin?: AdminContext;
  }
}

/** Une clé agent ne s'approche jamais de l'administration (refus explicite, même avec un JWT valide). */
export async function refuseAgentCredentials(request: FastifyRequest, reply: FastifyReply): Promise<boolean> {
  if (request.headers["x-agent-key"] !== undefined) {
    await reply.status(403).send({ error: AGENT_REFUSAL });
    return true;
  }
  return false;
}

export const AGENT_REFUSAL = "Administration interdite aux clés agent et aux runtimes : identité humaine requise";

/** Chemin de l'administration (/api/admin et tout ce qui est dessous, route connue ou non). */
export function isAdminPath(url: string): boolean {
  const p = url.split("?")[0].toLowerCase();
  return p === "/api/admin" || p.startsWith("/api/admin/");
}

/**
 * Crochet onRequest de l'application (défense en profondeur) : toute requête vers /api/admin/* portant une clé
 * agent est refusée dès sa réception, avant l'authentification — y compris vers une route inconnue (403, pas 404).
 */
export async function refuseAgentOnAdminPaths(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (request.headers["x-agent-key"] !== undefined && isAdminPath(request.url)) {
    await reply.status(403).send({ error: AGENT_REFUSAL });
  }
}

/** Garde « personne authentifiée, sans clé agent » (routes /api/admin/me, /api/admin/session). */
export async function requireHumanUser(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (await refuseAgentCredentials(request, reply)) return;
  await requireUser(request, reply);
}

export function adminSessionToken(request: FastifyRequest): string {
  const h = request.headers[ADMIN_SESSION_HEADER];
  return typeof h === "string" ? h.trim() : "";
}

/** preHandler : session d'administration valide et rôle au moins `minRole`. */
export function requireAdmin(minRole: AdminRole) {
  const minRank = ROLE_RANK[minRole];
  return async function adminGuard(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    await requireHumanUser(request, reply);
    if (reply.sent) return;
    const userId = request.user!.id;
    const key = loadTrustedCoreKey();
    if (!key.ok) {
      await reply.status(503).send({ error: `Trusted Core non initialisé : ${key.reason}`, trusted_core_ready: false });
      return;
    }
    const token = adminSessionToken(request);
    if (!token) {
      await reply.status(401).send({ error: "Session d'administration requise (en-tête x-admin-session)", admin_session_required: true });
      return;
    }
    const session = await findAdminSession(token);
    if (!session || session.user_id !== userId) {
      await reply.status(401).send({ error: "Session d'administration invalide", admin_session_required: true });
      return;
    }
    const now = new Date();
    const status = sessionStatus(session, now);
    if (!status.active) {
      const label = status.reason === "idle" ? "expirée par inactivité (15 min)" : status.reason === "expired" ? "expirée (60 min)" : "révoquée";
      await reply.status(401).send({ error: `Session d'administration ${label}`, admin_session_required: true, reason: status.reason });
      return;
    }
    const roles = await userRoles(userId);
    const rank = topRank(roles);
    if (rank < ADMIN_MIN_RANK) {
      await revokeAdminSession(session.id, "rôle d'administration retiré");
      await audit({ userId, actor: "system:trusted_core", action: "admin.session_revoked", entity: "admin_session", entityId: session.id, data: { reason: "rôle d'administration retiré" } }).catch(() => {});
      // admin_session_required : l'interface oublie le jeton et revient à l'écran de connexion.
      await reply.status(403).send({ error: "Aucun rôle d'administration : session révoquée", admin_session_required: true });
      return;
    }
    if (rank < minRank) {
      await reply.status(403).send({ error: `Rôle insuffisant : ${minRole} requis (vous : ${topRole(roles)})`, required_role: minRole });
      return;
    }
    await touchAdminSession(session.id, now);
    request.admin = {
      userId,
      sessionId: session.id,
      roles: roles.map((r) => r.name),
      topRole: topRole(roles) ?? "user",
      rank,
      stepUpAt: session.step_up_at ? new Date(session.step_up_at) : null,
    };
  };
}

/**
 * Confirmation renforcée pour une action critique : code TOTP (ou de secours) frais dans `code`, sinon
 * confirmation de moins de 5 min sur la session. Répond elle-même en cas de refus (false).
 */
export async function requireStepUp(request: FastifyRequest, reply: FastifyReply, code: unknown, purpose: string): Promise<boolean> {
  const admin = request.admin;
  if (!admin) {
    await reply.status(401).send({ error: "Session d'administration requise", admin_session_required: true });
    return false;
  }
  if (typeof code === "string" && code.trim()) {
    const r = await verifySecondFactor(admin.userId, code, { purpose });
    if (!r.ok) {
      await reply.status(r.status).send({ error: r.error, step_up_required: true, reason: r.reason, locked_until: r.lockedUntil ?? null, attempts_left: r.attemptsLeft ?? null });
      return false;
    }
    const now = new Date();
    await markStepUp(admin.sessionId, now);
    admin.stepUpAt = now;
    await audit({ userId: admin.userId, actor: userActor(admin.userId), action: "admin.step_up", entity: "admin_session", entityId: admin.sessionId, data: { purpose, method: r.method } }).catch(() => {});
    return true;
  }
  if (admin.stepUpAt && Date.now() - admin.stepUpAt.getTime() < STEP_UP_VALID_MS) return true;
  await reply.status(403).send({ error: "Confirmation renforcée requise : saisissez un code TOTP frais (totp_code)", step_up_required: true });
  return false;
}

