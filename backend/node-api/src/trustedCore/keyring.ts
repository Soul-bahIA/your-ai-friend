// Trusted Core (CC LOT 1) — clé de chiffrement locale du second facteur.
//
// Source : SOULBAH_TRUSTED_CORE_KEY (base64 de 32 octets), sinon fichier SOULBAH_TRUSTED_CORE_KEY_FILE (défaut :
// %USERPROFILE%\.soulbah\trusted_core.key sous Windows, ~/.soulbah/trusted_core.key ailleurs), créé par la
// commande LOCALE admin:bootstrap avec des droits restreints. Clé absente ou invalide → toute l'administration
// est refusée (fail closed) : jamais de clé par défaut, jamais de clé dans le dépôt. Le nom en « .key » est
// aussi dans la deny-list des outils de l'agent (v2/security/policy.ts : clé privée).
//
// Sous-clés dérivées par HKDF-SHA256 (une par usage) :
//   - chiffrement AES-256-GCM des secrets TOTP (données associées = identifiant du compte : un secret
//     recopié sur une autre ligne ne se déchiffre pas) ;
//   - HMAC-SHA256 des codes de secours (une empreinte volée ne se teste pas hors ligne sans la clé) ;
//   - identifiant public de la clé (key_id, 16 hex) : détecte un changement de clé sans la révéler.
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const TRUSTED_CORE_KEY_BYTES = 32;
const KEY_CACHE_MS = 10_000;

export interface TrustedCoreKey {
  master: Buffer;
  source: "env" | "file";
  path: string | null;
  keyId: string;
}
export type KeyLoad = { ok: true; key: TrustedCoreKey } | { ok: false; reason: string; path: string | null };

/** Fichier de clé par défaut, selon le système. */
export function defaultKeyFile(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const home = (platform === "win32" ? env.USERPROFILE : env.HOME) || os.homedir();
  return (platform === "win32" ? path.win32 : path.posix).join(home, ".soulbah", "trusted_core.key");
}

export function keyFilePath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return (env.SOULBAH_TRUSTED_CORE_KEY_FILE ?? "").trim() || defaultKeyFile(env, platform);
}

/** base64 (ou base64url) de exactement 32 octets → clé ; null sinon. */
export function parseKeyMaterial(raw: string): Buffer | null {
  const s = String(raw ?? "").trim();
  if (!s || s.length > 64 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) return null;
  const buf = Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  return buf.length === TRUSTED_CORE_KEY_BYTES ? buf : null;
}

function subkey(master: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), Buffer.from(info, "utf8"), 32));
}

export function keyIdOf(master: Buffer): string {
  return createHash("sha256").update(subkey(master, "soulbah/trusted-core/key-id/v1")).digest("hex").slice(0, 16);
}

function build(master: Buffer, source: "env" | "file", p: string | null): TrustedCoreKey {
  return { master, source, path: p, keyId: keyIdOf(master) };
}

/** Lecture sans cache (commande locale, tests). */
export function readTrustedCoreKey(
  env: NodeJS.ProcessEnv = process.env,
  readFile: (p: string) => string = (p) => fs.readFileSync(p, "utf8"),
): KeyLoad {
  const fromEnv = (env.SOULBAH_TRUSTED_CORE_KEY ?? "").trim();
  if (fromEnv) {
    const k = parseKeyMaterial(fromEnv);
    return k ? { ok: true, key: build(k, "env", null) } : { ok: false, reason: "SOULBAH_TRUSTED_CORE_KEY invalide : base64 de 32 octets attendu", path: null };
  }
  const p = keyFilePath(env);
  let content: string;
  try {
    content = readFile(p);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return {
      ok: false,
      reason: code === "ENOENT"
        ? "clé du Trusted Core absente : lancez la commande locale « npm run admin:bootstrap » sur la machine du Trusted Core"
        : `clé du Trusted Core illisible (${code ?? "erreur"})`,
      path: p,
    };
  }
  const k = parseKeyMaterial(content);
  return k ? { ok: true, key: build(k, "file", p) } : { ok: false, reason: "fichier de clé du Trusted Core invalide : base64 de 32 octets attendu", path: p };
}

let cached: { key: TrustedCoreKey; at: number } | null = null;

/**
 * Clé du processus. Un succès est gardé 10 s ; un échec ne l'est jamais (une clé créée par la commande
 * locale est vue à la requête suivante).
 */
export function loadTrustedCoreKey(env: NodeJS.ProcessEnv = process.env): KeyLoad {
  if (cached && Date.now() - cached.at < KEY_CACHE_MS) return { ok: true, key: cached.key };
  const r = readTrustedCoreKey(env);
  cached = r.ok ? { key: r.key, at: Date.now() } : null;
  return r;
}

export function resetTrustedCoreKeyCache(): void {
  cached = null;
}

// --- Chiffrement des secrets TOTP ---------------------------------------------------------------------------
const ENC_PREFIX = "v1";

function aadFor(userId: string): Buffer {
  return Buffer.from(`soulbah:admin_credentials:${userId}`, "utf8");
}

export function encryptTotpSecret(master: Buffer, secret: Buffer, userId: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", subkey(master, "soulbah/trusted-core/totp-secret/v1"), iv);
  cipher.setAAD(aadFor(userId));
  const ct = Buffer.concat([cipher.update(secret), cipher.final()]);
  return [ENC_PREFIX, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

/** Déchiffre ; null si la clé, le compte ou le contenu ne correspondent pas (étiquette GCM). */
export function decryptTotpSecret(master: Buffer, blob: string, userId: string): Buffer | null {
  const parts = String(blob ?? "").split(".");
  if (parts.length !== 4 || parts[0] !== ENC_PREFIX) return null;
  try {
    const iv = Buffer.from(parts[1], "base64url");
    const tag = Buffer.from(parts[2], "base64url");
    const ct = Buffer.from(parts[3], "base64url");
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = createDecipheriv("aes-256-gcm", subkey(master, "soulbah/trusted-core/totp-secret/v1"), iv);
    decipher.setAAD(aadFor(userId));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    return null;
  }
}

/** Empreinte d'un code de secours (forme canonique) : HMAC-SHA256 lié au compte. */
export function recoveryCodeHash(master: Buffer, userId: string, normalizedCode: string): string {
  return createHmac("sha256", subkey(master, "soulbah/trusted-core/recovery/v1")).update(`${userId}:${normalizedCode}`, "utf8").digest("hex");
}

// --- Création du fichier de clé (commande locale uniquement) ---------------------------------------------------
export interface EnsureKeyResult {
  key: TrustedCoreKey;
  created: boolean;
  /** Restriction des droits du fichier : appliquée, ou raison de l'échec (à corriger à la main). */
  permissions: { restricted: boolean; detail: string };
}

/** Restreint le fichier au seul compte courant : chmod 600 (POSIX) ; icacls (Windows, outil du système). */
export function restrictKeyFile(file: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): { restricted: boolean; detail: string } {
  try {
    if (platform !== "win32") {
      fs.chmodSync(file, 0o600);
      return { restricted: true, detail: "droits 600 (propriétaire seul)" };
    }
    const user = os.userInfo().username;
    const account = env.USERDOMAIN ? `${env.USERDOMAIN}\\${user}` : user;
    execFileSync("icacls", [file, "/inheritance:r", "/grant:r", `${account}:(R,W)`], { stdio: "ignore", windowsHide: true });
    return { restricted: true, detail: `ACL : héritage retiré, lecture/écriture pour ${account} seulement` };
  } catch (e) {
    return { restricted: false, detail: `restriction impossible (${(e as Error).message.slice(0, 120)}) — restreignez le fichier à votre seul compte` };
  }
}

/** Crée la clé si elle est absente (jamais écrasée), puis la relit ; échec explicite si elle est invalide. */
export function ensureTrustedCoreKey(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): EnsureKeyResult {
  const existing = readTrustedCoreKey(env);
  if (existing.ok) return { key: existing.key, created: false, permissions: { restricted: true, detail: "clé existante conservée" } };
  if ((env.SOULBAH_TRUSTED_CORE_KEY ?? "").trim()) throw new Error(existing.reason);
  const file = keyFilePath(env, platform);
  if (fs.existsSync(file)) throw new Error(`${existing.reason} (${file}) — corrigez ou déplacez ce fichier ; il n'est jamais écrasé`);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // « wx » : échec si un autre processus l'a créé entre-temps (jamais d'écrasement).
  fs.writeFileSync(file, `${randomBytes(TRUSTED_CORE_KEY_BYTES).toString("base64")}\n`, { flag: "wx", mode: 0o600 });
  const permissions = restrictKeyFile(file, platform, env);
  const reread = readTrustedCoreKey(env);
  if (!reread.ok) throw new Error(`clé créée mais illisible : ${reread.reason}`);
  resetTrustedCoreKeyCache();
  return { key: reread.key, created: true, permissions };
}
