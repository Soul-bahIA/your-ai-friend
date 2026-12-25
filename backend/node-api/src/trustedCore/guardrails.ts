// Trusted Core (CC LOT 1) — garde-fous (soulbah.guardrails, guardrail_versions, guardrail_events : DB LOT 4).
//
// Lecture : garde-fous, dernières versions, derniers événements. Modification (pdg / super_admin, confirmation
// renforcée, justification) : seulement les garde-fous ni critiques ni immuables. Un garde-fou critique ou
// immuable n'est JAMAIS modifié par l'API dans ce lot (409 « protégé par le Trusted Core ») — la base le refuse
// aussi (trigger protect_immutable) puisque l'API ne déverrouille jamais le Trusted Core pour eux.
// Chaque modification : version historisée par le trigger guardrails_track (ancienne et nouvelle valeur,
// auteur, justification), événement « changed » et entrée du journal d'audit, dans une seule transaction.
import { pool, withTransaction, type Queryable } from "../db.js";
import { isPlainObject } from "../lib/sanitize.js";
import { audit } from "../v2/audit.js";

export const GUARDRAIL_LEVELS = ["SAFE", "STANDARD", "ADVANCED", "CUSTOM"] as const;
export type GuardrailLevel = (typeof GUARDRAIL_LEVELS)[number];
const MAX_VALUE_BYTES = 8 * 1024;

export interface GuardrailRow {
  id: string;
  key: string;
  category: string;
  name: string;
  description: string;
  level: string;
  value: Record<string, unknown>;
  critical: boolean;
  immutable: boolean;
  version: number;
  updated_by: string;
  updated_at: string | Date;
}

const COLS = "id, key, category, name, description, level, value, critical, immutable, version, updated_by, updated_at";

export async function listGuardrails(opts: { versions?: number; events?: number } = {}, q: Queryable = pool) {
  const { rows } = await q.query(`SELECT ${COLS} FROM soulbah.guardrails ORDER BY category, key`);
  const versions = await q.query(
    `SELECT guardrail_id, version, old_level, new_level, old_value, new_value, changed_by, justification, changed_at
       FROM soulbah.guardrail_versions ORDER BY id DESC LIMIT ${Math.max(1, Math.min(500, opts.versions ?? 200))}`,
  );
  const events = await q.query(
    `SELECT id, guardrail_id, kind, principal_type, principal_id, task_id, detail, created_at
       FROM soulbah.guardrail_events ORDER BY id DESC LIMIT ${Math.max(1, Math.min(500, opts.events ?? 100))}`,
  );
  const byId = new Map<string, Record<string, unknown>[]>();
  for (const v of versions.rows as Record<string, unknown>[]) {
    const id = String(v.guardrail_id);
    byId.set(id, [...(byId.get(id) ?? []), v]);
  }
  return {
    guardrails: (rows as GuardrailRow[]).map((g) => ({ ...g, protected: g.critical || g.immutable, versions: byId.get(g.id) ?? [] })),
    events: events.rows,
  };
}

export type GuardrailPatch = { level?: GuardrailLevel; value?: Record<string, unknown> };

/** Corps de PATCH : level et/ou value (objet JSON ≤ 8 Ko) ; rien d'autre. */
export function validateGuardrailPatch(body: Record<string, unknown>): { ok: true; patch: GuardrailPatch } | { ok: false; error: string } {
  const patch: GuardrailPatch = {};
  if (body.level !== undefined) {
    if (typeof body.level !== "string" || !(GUARDRAIL_LEVELS as readonly string[]).includes(body.level)) return { ok: false, error: `level : ${GUARDRAIL_LEVELS.join(" | ")} attendu` };
    patch.level = body.level as GuardrailLevel;
  }
  if (body.value !== undefined) {
    if (!isPlainObject(body.value)) return { ok: false, error: "value : objet JSON attendu" };
    if (Buffer.byteLength(JSON.stringify(body.value), "utf8") > MAX_VALUE_BYTES) return { ok: false, error: "value : 8 Ko au plus" };
    patch.value = body.value;
  }
  if (patch.level === undefined && patch.value === undefined) return { ok: false, error: "level ou value requis" };
  return { ok: true, patch };
}

export type GuardrailChange =
  | { ok: true; changed: boolean; guardrail: GuardrailRow }
  | { ok: false; status: 404 | 409; error: string };

export async function changeGuardrail(key: string, patch: GuardrailPatch, ctx: { actor: string; userId: string; justification: string }): Promise<GuardrailChange> {
  return withTransaction(async (q) => {
    const { rows } = await q.query(`SELECT ${COLS} FROM soulbah.guardrails WHERE key = $1 FOR UPDATE`, [key]);
    const g = rows[0] as GuardrailRow | undefined;
    if (!g) return { ok: false, status: 404, error: "Garde-fou introuvable" } as GuardrailChange;
    if (g.critical || g.immutable) {
      // Tentative tracée : un garde-fou critique ne s'affaiblit jamais par l'API.
      await q.query(
        `INSERT INTO soulbah.guardrail_events (guardrail_id, kind, principal_type, principal_id, detail) VALUES ($1, 'denied', 'user', $2, $3::jsonb)`,
        [g.id, ctx.userId, JSON.stringify({ reason: "protégé par le Trusted Core", requested: patch })],
      );
      await audit({ userId: ctx.userId, actor: ctx.actor, action: "guardrail.change_refused", entity: "guardrail", entityId: g.id, data: { key, reason: "protégé par le Trusted Core", justification: ctx.justification } }, q);
      return { ok: false, status: 409, error: "Garde-fou protégé par le Trusted Core : jamais modifié par l'API (critique ou immuable)" } as GuardrailChange;
    }
    const nextLevel = patch.level ?? g.level;
    const nextValue = patch.value ?? g.value;
    if (nextLevel === g.level && JSON.stringify(nextValue) === JSON.stringify(g.value)) return { ok: true, changed: false, guardrail: g } as GuardrailChange;
    await q.query("SELECT set_config('soulbah.actor', $1, true), set_config('soulbah.change_reason', $2, true)", [ctx.actor.slice(0, 200), ctx.justification]);
    const upd = await q.query(`UPDATE soulbah.guardrails SET level = $2, value = $3::jsonb WHERE id = $1 RETURNING ${COLS}`, [g.id, nextLevel, JSON.stringify(nextValue)]);
    const next = upd.rows[0] as GuardrailRow;
    await q.query(
      `INSERT INTO soulbah.guardrail_events (guardrail_id, kind, principal_type, principal_id, detail) VALUES ($1, 'changed', 'user', $2, $3::jsonb)`,
      [g.id, ctx.userId, JSON.stringify({ from: { level: g.level, value: g.value }, to: { level: next.level, value: next.value }, justification: ctx.justification, version: next.version })],
    );
    await audit(
      {
        userId: ctx.userId,
        actor: ctx.actor,
        action: "guardrail.changed",
        entity: "guardrail",
        entityId: g.id,
        data: { key, from: { level: g.level, value: g.value }, to: { level: next.level, value: next.value }, reason: ctx.justification, version: next.version },
      },
      q,
    );
    return { ok: true, changed: true, guardrail: next } as GuardrailChange;
  });
}
