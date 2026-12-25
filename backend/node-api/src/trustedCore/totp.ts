// Trusted Core (CC LOT 1) — second facteur local : HOTP (RFC 4226) et TOTP (RFC 6238) avec node:crypto
// uniquement (aucune dépendance, fonctionne hors ligne). Fonctions PURES, testées avec les vecteurs officiels.
//
//   TOTP de production : SHA-1, pas de 30 s, 6 chiffres, fenêtre ±1 pas, anti-rejeu par pas (un code d'un pas
//   inférieur ou égal au dernier pas accepté est refusé), comparaison en temps constant.
//   Codes de secours : 10 codes à usage unique (50 bits chacun), stockés seulement sous forme d'empreinte HMAC.
import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

export const TOTP_PERIOD_S = 30;
export const TOTP_DIGITS = 6;
export const TOTP_WINDOW = 1;
export const TOTP_SECRET_BYTES = 20;
export const RECOVERY_CODE_COUNT = 10;
export const TOTP_ISSUER = "Soulbah Trusted Core";
export type TotpAlgorithm = "sha1" | "sha256" | "sha512";

const B32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Base32 (RFC 4648), sans remplissage. */
export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Base32 → octets (espaces, tirets et « = » ignorés, insensible à la casse) ; null si invalide. */
export function base32Decode(text: string): Buffer | null {
  const clean = text.replace(/[\s=-]/g, "").toUpperCase();
  if (!clean || !/^[A-Z2-7]+$/.test(clean)) return null;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    value = (value << 5) | B32_ALPHABET.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** HOTP (RFC 4226 §5.3) : troncature dynamique d'un HMAC du compteur sur 8 octets. */
export function hotp(secret: Buffer, counter: number | bigint, digits = TOTP_DIGITS, algorithm: TotpAlgorithm = "sha1"): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac(algorithm, secret).update(msg).digest();
  const offset = h[h.length - 1] & 0x0f;
  const bin = ((h[offset] & 0x7f) << 24) | (h[offset + 1] << 16) | (h[offset + 2] << 8) | h[offset + 3];
  return String(bin % 10 ** digits).padStart(digits, "0");
}

/** Pas TOTP (RFC 6238 §4.2) : T = floor((temps Unix − T0) / X), T0 = 0. */
export function timeStep(unixSeconds: number, period = TOTP_PERIOD_S): number {
  return Math.floor(unixSeconds / period);
}

export function totp(secret: Buffer, unixSeconds: number, opts: { period?: number; digits?: number; algorithm?: TotpAlgorithm } = {}): string {
  return hotp(secret, timeStep(unixSeconds, opts.period ?? TOTP_PERIOD_S), opts.digits ?? TOTP_DIGITS, opts.algorithm ?? "sha1");
}

/** Égalité de deux codes en temps constant (longueurs différentes : faux, sans court-circuit sur le contenu). */
export function codesEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  if (x.length !== y.length) {
    timingSafeEqual(x, x);
    return false;
  }
  return timingSafeEqual(x, y);
}

export type TotpRefusal = "format" | "mismatch" | "replay";
export type TotpCheck = { ok: true; step: number } | { ok: false; reason: TotpRefusal };

/**
 * Vérifie un code TOTP de 6 chiffres dans la fenêtre ±`window` pas. Tous les pas de la fenêtre sont calculés
 * et comparés (durée indépendante de la position du bon pas). Anti-rejeu : le pas retenu (le plus récent qui
 * correspond) doit être STRICTEMENT supérieur à `lastStep`.
 */
export function verifyTotp(
  secret: Buffer,
  code: string,
  opts: { nowMs?: number; lastStep?: number | null; window?: number; period?: number; digits?: number } = {},
): TotpCheck {
  const digits = opts.digits ?? TOTP_DIGITS;
  const candidate = String(code ?? "").replace(/\s/g, "");
  if (!new RegExp(`^\\d{${digits}}$`).test(candidate)) return { ok: false, reason: "format" };
  const window = Math.max(0, Math.min(3, Math.trunc(opts.window ?? TOTP_WINDOW)));
  const current = timeStep((opts.nowMs ?? Date.now()) / 1000, opts.period ?? TOTP_PERIOD_S);
  let matched = -1;
  for (let d = -window; d <= window; d++) {
    const step = current + d;
    if (step < 0) continue;
    if (codesEqual(hotp(secret, step, digits), candidate) && step > matched) matched = step;
  }
  if (matched < 0) return { ok: false, reason: "mismatch" };
  if (opts.lastStep !== null && opts.lastStep !== undefined && matched <= opts.lastStep) return { ok: false, reason: "replay" };
  return { ok: true, step: matched };
}

export function generateTotpSecret(): Buffer {
  return randomBytes(TOTP_SECRET_BYTES);
}

/** URI d'inscription (application d'authentification) : otpauth://totp/<émetteur>:<compte>?secret=… */
export function otpauthUri(secret: Buffer, account: string, issuer = TOTP_ISSUER): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const params = new URLSearchParams({ secret: base32Encode(secret), issuer, algorithm: "SHA1", digits: String(TOTP_DIGITS), period: String(TOTP_PERIOD_S) });
  return `otpauth://totp/${label}?${params.toString().replace(/\+/g, "%20")}`;
}

// Codes de secours : alphabet sans caractères ambigus (ni I, O, 0, 1), 10 caractères = 50 bits.
const RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const RECOVERY_CODE_RE = /^[A-HJ-NP-Z2-9]{10}$/;

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const out = new Set<string>();
  while (out.size < count) {
    let code = "";
    for (let i = 0; i < 10; i++) code += RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)];
    out.add(`${code.slice(0, 5)}-${code.slice(5)}`);
  }
  return [...out];
}

/** Forme canonique d'un code de secours saisi (majuscules, sans espace ni tiret) ; null si invalide. */
export function normalizeRecoveryCode(input: string): string | null {
  const c = String(input ?? "").replace(/[\s-]/g, "").toUpperCase();
  return RECOVERY_CODE_RE.test(c) ? c : null;
}

/** Code saisi : TOTP (6 chiffres) ou code de secours (10 caractères) ; null si aucun des deux. */
export function classifyCode(input: unknown): { kind: "totp"; code: string } | { kind: "recovery"; code: string } | null {
  if (typeof input !== "string" || input.length > 40) return null;
  const t = input.replace(/\s/g, "");
  if (/^\d{6}$/.test(t)) return { kind: "totp", code: t };
  const r = normalizeRecoveryCode(input);
  return r ? { kind: "recovery", code: r } : null;
}
