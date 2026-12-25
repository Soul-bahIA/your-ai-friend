// Trusted Core (CC LOT 1) — amorçage LOCAL de l'identité d'administration (jamais exposé par l'API).
//
// Appelé par la commande « npm run admin:bootstrap » (src/cli/adminBootstrap.ts) avec la connexion
// d'ADMINISTRATION de la base (DATABASE_ADMIN_URL, sinon DATABASE_URL) :
//   - crée la clé du Trusted Core si elle est absente (jamais écrasée) ;
//   - attribue le rôle demandé (pdg ou super_admin) par le chemin habilité (Trusted Core déverrouillé dans la
//     transaction) ; sans --role, le compte doit déjà avoir un rôle d'administration (inscription seule) ;
//   - refuse un second PDG (un seul PDG ; --reenroll seulement pour ce même compte) ;
//   - inscrit le second facteur : secret TOTP chiffré, 10 codes de secours hachés ; une réinscription invalide
//     l'ancien secret, les anciens codes et toutes les sessions d'administration du compte ;
//   - audit (acteur console:<hôte>) : jamais le secret ni les codes.
// Le secret et les codes ne sont RENDUS qu'une fois, à l'appelant (affichage unique par la commande).
import type pg from "pg";
import { audit } from "../v2/audit.js";
import { ensureTrustedCoreKey, encryptTotpSecret, recoveryCodeHash, type EnsureKeyResult } from "./keyring.js";
import { ADMIN_MIN_RANK } from "./identity.js";
import { base32Encode, generateRecoveryCodes, generateTotpSecret, normalizeRecoveryCode, otpauthUri } from "./totp.js";
import { isUuid } from "../lib/sanitize.js";

export const BOOTSTRAP_ROLES = ["pdg", "super_admin"] as const;
export type BootstrapRole = (typeof BOOTSTRAP_ROLES)[number];

export interface BootstrapOptions {
  userId: string;
  role?: BootstrapRole;
  reenroll?: boolean;
  /** console:<hôte> */
  actor: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface BootstrapResult {
  userId: string;
  email: string | null;
  role: string | null;
  roleGranted: boolean;
  reenrolled: boolean;
  key: { created: boolean; path: string | null; source: string; permissions: EnsureKeyResult["permissions"] };
  secretBase32: string;
  otpauthUri: string;
  recoveryCodes: string[];
  revokedSessions: number;
}

export class BootstrapError extends Error {}

type Client = Pick<pg.ClientBase, "query">;

export async function lookupAccount(client: Client, userId: string): Promise<{ id: string; email: string | null } | null> {
  if (!isUuid(userId)) return null;
  const { rows } = await client.query("SELECT id, email::text AS email FROM auth.users WHERE id = $1", [userId]);
  return (rows[0] as { id: string; email: string | null } | undefined) ?? null;
}

/** Amorçage complet dans UNE transaction (la clé, fichier local, est créée avant). */
export async function bootstrapAdmin(client: Client, opts: BootstrapOptions): Promise<BootstrapResult> {
  if (!isUuid(opts.userId)) throw new BootstrapError("--user : identifiant de compte (uuid) attendu");
  if (opts.role !== undefined && !(BOOTSTRAP_ROLES as readonly string[]).includes(opts.role)) {
    throw new BootstrapError("--role : pdg ou super_admin (le rôle admin s'attribue par le PDG dans le Control Center)");
  }
  const account = await lookupAccount(client, opts.userId);
  if (!account) throw new BootstrapError(`compte inconnu : ${opts.userId} (il doit exister dans auth.users)`);

  const keyResult = ensureTrustedCoreKey(opts.env ?? process.env, opts.platform ?? process.platform);
  const key = keyResult.key;

  await client.query("BEGIN");
  try {
    await client.query(
      "SELECT set_config('soulbah.trusted_core', 'unlocked', true), set_config('soulbah.actor', $1, true), set_config('soulbah.change_reason', $2, true)",
      [opts.actor.slice(0, 200), `amorçage local du Trusted Core${opts.role ? ` (rôle ${opts.role})` : ""}${opts.reenroll ? ", réinscription" : ""}`],
    );
    // Rôles actuels du compte et PDG existant (verrou : deux amorçages simultanés ne créent pas deux PDG).
    await client.query("SELECT pg_advisory_xact_lock(hashtext('soulbah.trusted_core.bootstrap'))");
    const roles = await client.query(
      `SELECT r.name, r.rank FROM soulbah.principal_roles pr JOIN soulbah.roles r ON r.id = pr.role_id
        WHERE pr.principal_type = 'user' AND pr.principal_id = $1 AND pr.environment_name IS NULL`,
      [opts.userId],
    );
    const has = new Set((roles.rows as { name: string }[]).map((r) => r.name));
    const rank = Math.max(0, ...(roles.rows as { rank: number | string }[]).map((r) => Number(r.rank)));
    const cred = await client.query("SELECT user_id FROM soulbah.admin_credentials WHERE user_id = $1 FOR UPDATE", [opts.userId]);
    const enrolled = cred.rows.length === 1;

    if (opts.role === "pdg") {
      const pdg = await client.query(
        `SELECT pr.principal_id FROM soulbah.principal_roles pr JOIN soulbah.roles r ON r.id = pr.role_id
          WHERE r.name = 'pdg' AND pr.principal_type = 'user' AND pr.environment_name IS NULL`,
      );
      const others = (pdg.rows as { principal_id: string }[]).filter((r) => r.principal_id !== opts.userId);
      if (others.length) throw new BootstrapError(`un PDG existe déjà (${others[0].principal_id}) : un seul PDG ; --reenroll seulement pour ce même compte`);
      if (has.has("pdg") && !opts.reenroll) throw new BootstrapError("ce compte est déjà PDG : --reenroll pour réinscrire son second facteur");
    }
    if (!opts.role && rank < ADMIN_MIN_RANK) throw new BootstrapError("ce compte n'a aucun rôle d'administration : précisez --role (pdg ou super_admin)");
    if (enrolled && !opts.reenroll) throw new BootstrapError("second facteur déjà inscrit : --reenroll pour le remplacer (secret, codes et sessions actuels invalidés)");

    let roleGranted = false;
    if (opts.role && !has.has(opts.role)) {
      const ins = await client.query(
        `INSERT INTO soulbah.principal_roles (principal_type, principal_id, role_id, granted_by)
         SELECT 'user', $1, id, $2 FROM soulbah.roles WHERE name = $3
         ON CONFLICT DO NOTHING RETURNING id`,
        [opts.userId, opts.actor.slice(0, 200), opts.role],
      );
      roleGranted = ins.rows.length === 1;
    }

    const secret = generateTotpSecret();
    const codes = generateRecoveryCodes();
    const hashes = codes.map((c) => recoveryCodeHash(key.master, opts.userId, normalizeRecoveryCode(c)!));
    await client.query(
      `INSERT INTO soulbah.admin_credentials (user_id, totp_secret_enc, key_id, recovery_code_hashes, enrolled_by)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       ON CONFLICT (user_id) DO UPDATE SET totp_secret_enc = EXCLUDED.totp_secret_enc, key_id = EXCLUDED.key_id,
         recovery_code_hashes = EXCLUDED.recovery_code_hashes, enrolled_by = EXCLUDED.enrolled_by, enrolled_at = now(),
         totp_last_step = NULL, failed_attempts = 0, locked_until = NULL, last_used_at = NULL`,
      [opts.userId, encryptTotpSecret(key.master, secret, opts.userId), key.keyId, JSON.stringify(hashes), opts.actor.slice(0, 200)],
    );
    const revoked = await client.query(
      "UPDATE soulbah.admin_sessions SET revoked_at = now(), revoked_reason = 'réinscription locale du second facteur' WHERE user_id = $1 AND revoked_at IS NULL",
      [opts.userId],
    );
    await audit(
      {
        userId: opts.userId,
        actor: opts.actor,
        action: "admin.bootstrap",
        entity: "admin_credentials",
        entityId: opts.userId,
        data: { role: opts.role ?? null, role_granted: roleGranted, reenroll: opts.reenroll === true, key_created: keyResult.created, key_id: key.keyId, revoked_sessions: revoked.rowCount ?? 0 },
      },
      client,
    );
    await client.query("COMMIT");
    return {
      userId: opts.userId,
      email: account.email,
      role: opts.role ?? null,
      roleGranted,
      reenrolled: enrolled,
      key: { created: keyResult.created, path: key.path, source: key.source, permissions: keyResult.permissions },
      secretBase32: base32Encode(secret),
      otpauthUri: otpauthUri(secret, account.email ?? opts.userId),
      recoveryCodes: codes,
      revokedSessions: revoked.rowCount ?? 0,
    };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  }
}
