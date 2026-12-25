// Plafond de sécurité de l'utilisateur (CC LOT 1, défaut a) : soulbah.user_settings.max_security_level,
// L2 par défaut (ligne absente). Lu partout où un plafond utilisateur s'applique : demandes d'approbation
// (passerelle des runtimes et de l'agent V1), création de mission, baux (plafond remis au runtime).
import { pool, type Queryable } from "../../db.js";
import type { SecurityLevel } from "../../lib/toolCatalog.js";
import { isSecurityLevel, minLevel } from "./policy.js";

export const DEFAULT_USER_MAX_LEVEL: SecurityLevel = "L2";

export async function userMaxSecurityLevel(userId: string, q: Queryable = pool): Promise<SecurityLevel> {
  const { rows } = await q.query("SELECT max_security_level FROM soulbah.user_settings WHERE user_id = $1", [userId]);
  const v = rows[0]?.max_security_level;
  return isSecurityLevel(v) ? v : DEFAULT_USER_MAX_LEVEL;
}

/** Plafond effectif d'une mission : min(mission, utilisateur). */
export function effectiveCeiling(sessionLevel: SecurityLevel | null | undefined, userLevel: SecurityLevel): SecurityLevel {
  return minLevel(userLevel, sessionLevel ?? null);
}
