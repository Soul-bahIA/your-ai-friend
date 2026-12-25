// CC LOT 1 — Trusted Core, fonctions pures : TOTP (vecteurs officiels RFC 4226 / RFC 6238), anti-rejeu, codes
// de secours, clé et chiffrement du second facteur, interrupteurs maîtres (valeurs prudentes, ouverture /
// fermeture), politique effective, decide() avec STOP / SAFE MODE / contrôle de l'ordinateur.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  base32Decode,
  base32Encode,
  classifyCode,
  codesEqual,
  generateRecoveryCodes,
  hotp,
  normalizeRecoveryCode,
  otpauthUri,
  timeStep,
  totp,
  verifyTotp,
} from "../src/trustedCore/totp";
import {
  decryptTotpSecret,
  defaultKeyFile,
  encryptTotpSecret,
  ensureTrustedCoreKey,
  keyIdOf,
  parseKeyMaterial,
  readTrustedCoreKey,
  recoveryCodeHash,
} from "../src/trustedCore/keyring";
import {
  DEFAULT_SYSTEM_STATE,
  DESKTOP_INPUT_TYPES,
  LOT1_ALLOWED,
  SWITCH_NAMES,
  cleanReason,
  diffHistoryRow,
  effectivePolicy,
  isOpening,
  pauseReason,
  policyHeaderValue,
  stepsProfile,
  stepsRefusal,
  taskPausedBy,
  validateSwitchValue,
} from "../src/trustedCore/systemState";
import { SESSION_ABSOLUTE_MS, SESSION_IDLE_MS, STEP_UP_VALID_MS, isSessionTokenShape, newSessionToken, sessionStatus, sessionTokenHash, sessionView } from "../src/trustedCore/identity";
import { COMPUTER_CONTROL_REFUSAL, EMERGENCY_STOP_REFUSAL, SAFE_MODE_REFUSAL, decide } from "../src/v2/security/policy";
import { TOOL_CATALOG } from "../src/lib/toolCatalog";
import { parseArgs } from "../src/cli/adminBootstrap";
import { checkStartupEnv } from "../src/lib/envChecks";

const ascii = (s: string) => Buffer.from(s, "ascii");
const SEED_SHA1 = ascii("12345678901234567890");
const SEED_SHA256 = ascii("12345678901234567890123456789012");
const SEED_SHA512 = ascii("1234567890123456789012345678901234567890123456789012345678901234");

describe("HOTP — RFC 4226 annexe D", () => {
  it("10 valeurs officielles (secret « 12345678901234567890 », compteurs 0 à 9)", () => {
    const expected = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
    expect(expected.map((_, c) => hotp(SEED_SHA1, c))).toEqual(expected);
  });
});

describe("TOTP — RFC 6238 annexe B (8 chiffres, pas de 30 s)", () => {
  const vectors: [number, string, string, string][] = [
    [59, "94287082", "46119246", "90693936"],
    [1111111109, "07081804", "68084774", "25091201"],
    [1111111111, "14050471", "67062674", "99943326"],
    [1234567890, "89005924", "91819424", "93441116"],
    [2000000000, "69279037", "90698825", "38618901"],
    [20000000000, "65353130", "77737706", "47863826"],
  ];
  it.each(vectors)("T = %i : SHA1 %s, SHA256 %s, SHA512 %s", (t, sha1, sha256, sha512) => {
    expect(totp(SEED_SHA1, t, { digits: 8, algorithm: "sha1" })).toBe(sha1);
    expect(totp(SEED_SHA256, t, { digits: 8, algorithm: "sha256" })).toBe(sha256);
    expect(totp(SEED_SHA512, t, { digits: 8, algorithm: "sha512" })).toBe(sha512);
  });
  it("production : 6 chiffres = les 6 derniers du code SHA-1 (troncature modulo 10^6)", () => {
    expect(totp(SEED_SHA1, 59)).toBe("287082");
    expect(timeStep(59)).toBe(1);
    expect(timeStep(1111111109)).toBe(37037036);
  });
});

describe("base32 (RFC 4648 §10)", () => {
  it.each([
    ["", ""],
    ["f", "MY"],
    ["fo", "MZXQ"],
    ["foo", "MZXW6"],
    ["foob", "MZXW6YQ"],
    ["fooba", "MZXW6YTB"],
    ["foobar", "MZXW6YTBOI"],
  ])("« %s » ↔ %s", (plain, encoded) => {
    expect(base32Encode(Buffer.from(plain))).toBe(encoded);
    if (encoded) expect(base32Decode(encoded)!.toString()).toBe(plain);
  });
  it("décodage tolérant (casse, espaces, =) et refus des caractères hors alphabet", () => {
    expect(base32Decode("mzxw 6ytb oi==")!.toString()).toBe("foobar");
    expect(base32Decode("MZXW1")).toBeNull();
    expect(base32Decode("")).toBeNull();
    const secret = randomBytes(20);
    expect(base32Decode(base32Encode(secret))!.equals(secret)).toBe(true);
  });
});

describe("vérification TOTP : fenêtre ±1, anti-rejeu, format, temps constant", () => {
  const secret = randomBytes(20);
  const now = 1_790_000_000_000; // ms
  const step = timeStep(now / 1000);
  const codeAt = (s: number) => hotp(secret, s);

  it("pas courant, précédent et suivant acceptés ; ±2 refusé", () => {
    expect(verifyTotp(secret, codeAt(step), { nowMs: now })).toEqual({ ok: true, step });
    expect(verifyTotp(secret, codeAt(step - 1), { nowMs: now })).toEqual({ ok: true, step: step - 1 });
    expect(verifyTotp(secret, codeAt(step + 1), { nowMs: now })).toEqual({ ok: true, step: step + 1 });
    expect(verifyTotp(secret, codeAt(step - 2), { nowMs: now })).toMatchObject({ ok: false, reason: "mismatch" });
    expect(verifyTotp(secret, codeAt(step + 2), { nowMs: now })).toMatchObject({ ok: false, reason: "mismatch" });
  });

  it("anti-rejeu : un pas inférieur ou égal au dernier accepté est un rejeu", () => {
    expect(verifyTotp(secret, codeAt(step), { nowMs: now, lastStep: step })).toEqual({ ok: false, reason: "replay" });
    expect(verifyTotp(secret, codeAt(step - 1), { nowMs: now, lastStep: step })).toEqual({ ok: false, reason: "replay" });
    expect(verifyTotp(secret, codeAt(step + 1), { nowMs: now, lastStep: step })).toEqual({ ok: true, step: step + 1 });
  });

  it("format : 6 chiffres exactement (espaces tolérés) ; autre secret → refus", () => {
    expect(verifyTotp(secret, "12345", { nowMs: now })).toEqual({ ok: false, reason: "format" });
    expect(verifyTotp(secret, "abcdef", { nowMs: now })).toEqual({ ok: false, reason: "format" });
    const spaced = `${codeAt(step).slice(0, 3)} ${codeAt(step).slice(3)}`;
    expect(verifyTotp(secret, spaced, { nowMs: now })).toEqual({ ok: true, step });
    expect(verifyTotp(randomBytes(20), codeAt(step), { nowMs: now }).ok).toBe(false);
  });

  it("comparaison en temps constant : longueurs différentes refusées sans exception", () => {
    expect(codesEqual("123456", "123456")).toBe(true);
    expect(codesEqual("123456", "123457")).toBe(false);
    expect(codesEqual("123456", "1234567")).toBe(false);
  });
});

describe("inscription : URI otpauth, codes de secours", () => {
  it("URI otpauth://totp avec émetteur, secret base32, SHA1, 6 chiffres, 30 s", () => {
    const secret = randomBytes(20);
    const uri = otpauthUri(secret, "pdg@soulbah.local");
    expect(uri.startsWith("otpauth://totp/Soulbah%20Trusted%20Core:pdg%40soulbah.local?")).toBe(true);
    const params = new URL(uri.replace("otpauth://", "https://")).searchParams;
    expect(params.get("secret")).toBe(base32Encode(secret));
    expect(params.get("issuer")).toBe("Soulbah Trusted Core");
    expect([params.get("algorithm"), params.get("digits"), params.get("period")]).toEqual(["SHA1", "6", "30"]);
  });

  it("10 codes distincts, alphabet sans ambiguïté, forme canonique, classification", () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) {
      expect(c).toMatch(/^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);
      expect(normalizeRecoveryCode(c.toLowerCase().replace("-", " "))).toBe(c.replace("-", ""));
    }
    expect(normalizeRecoveryCode("ABCDE-FGHI0")).toBeNull(); // « 0 » exclu
    expect(classifyCode("123 456")).toEqual({ kind: "totp", code: "123456" });
    expect(classifyCode(codes[0])).toEqual({ kind: "recovery", code: codes[0].replace("-", "") });
    expect(classifyCode("12345")).toBeNull();
    expect(classifyCode(123456)).toBeNull();
  });
});

describe("clé du Trusted Core et chiffrement du secret", () => {
  const master = randomBytes(32);
  const U = "a0000000-0000-4000-8000-0000000000e1";

  it("clé : base64 de 32 octets exactement (base64url accepté)", () => {
    expect(parseKeyMaterial(master.toString("base64"))!.equals(master)).toBe(true);
    expect(parseKeyMaterial(master.toString("base64url"))!.equals(master)).toBe(true);
    expect(parseKeyMaterial(randomBytes(16).toString("base64"))).toBeNull();
    expect(parseKeyMaterial("pas une clé !")).toBeNull();
    expect(parseKeyMaterial("")).toBeNull();
  });

  it("source : variable, sinon fichier ; absente ou invalide → refus explicite (jamais de clé par défaut)", () => {
    const env = { SOULBAH_TRUSTED_CORE_KEY: master.toString("base64") };
    expect(readTrustedCoreKey(env).ok).toBe(true);
    expect(readTrustedCoreKey({ SOULBAH_TRUSTED_CORE_KEY: "court" })).toMatchObject({ ok: false });
    const missing = readTrustedCoreKey({ SOULBAH_TRUSTED_CORE_KEY_FILE: path.join(os.tmpdir(), `absente-${randomBytes(4).toString("hex")}.key`) });
    expect(missing).toMatchObject({ ok: false });
    expect(missing.ok ? "" : missing.reason).toContain("admin:bootstrap");
    expect(readTrustedCoreKey({ SOULBAH_TRUSTED_CORE_KEY_FILE: "x.key" }, () => "illisible")).toMatchObject({ ok: false });
  });

  it("fichier par défaut : %USERPROFILE%\\.soulbah\\trusted_core.key (Windows), ~/.soulbah/trusted_core.key ailleurs", () => {
    expect(defaultKeyFile({ USERPROFILE: "C:\\Users\\pdg" }, "win32")).toBe("C:\\Users\\pdg\\.soulbah\\trusted_core.key");
    expect(defaultKeyFile({ HOME: "/home/pdg" }, "linux")).toBe("/home/pdg/.soulbah/trusted_core.key");
  });

  it("AES-256-GCM lié au compte : aller-retour ; autre compte, autre clé ou altération → indéchiffrable", () => {
    const secret = randomBytes(20);
    const blob = encryptTotpSecret(master, secret, U);
    expect(blob).toMatch(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{20,}$/);
    expect(blob).not.toContain(base32Encode(secret));
    expect(decryptTotpSecret(master, blob, U)!.equals(secret)).toBe(true);
    expect(decryptTotpSecret(master, blob, "a0000000-0000-4000-8000-0000000000e2")).toBeNull();
    expect(decryptTotpSecret(randomBytes(32), blob, U)).toBeNull();
    const parts = blob.split(".");
    parts[3] = (parts[3][0] === "A" ? "B" : "A") + parts[3].slice(1);
    expect(decryptTotpSecret(master, parts.join("."), U)).toBeNull();
    expect(encryptTotpSecret(master, secret, U)).not.toBe(blob); // IV aléatoire
  });

  it("empreintes : identifiant de clé stable et non réversible ; codes de secours liés au compte et à la clé", () => {
    expect(keyIdOf(master)).toMatch(/^[0-9a-f]{16}$/);
    expect(keyIdOf(master)).toBe(keyIdOf(Buffer.from(master)));
    expect(keyIdOf(randomBytes(32))).not.toBe(keyIdOf(master));
    const h = recoveryCodeHash(master, U, "ABCDEFGHJK");
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(recoveryCodeHash(master, "a0000000-0000-4000-8000-0000000000e2", "ABCDEFGHJK")).not.toBe(h);
    expect(recoveryCodeHash(randomBytes(32), U, "ABCDEFGHJK")).not.toBe(h);
  });

  it("création locale : fichier créé une fois (droits restreints), jamais écrasé, relu identique", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "soulbah-tc-"));
    const file = path.join(dir, "sous", "trusted_core.key");
    try {
      const env = { SOULBAH_TRUSTED_CORE_KEY_FILE: file, USERPROFILE: dir, HOME: dir };
      const first = ensureTrustedCoreKey(env);
      expect(first.created).toBe(true);
      expect(fs.existsSync(file)).toBe(true);
      const again = ensureTrustedCoreKey(env);
      expect(again.created).toBe(false);
      expect(again.key.keyId).toBe(first.key.keyId);
      fs.writeFileSync(file, "abîmée");
      expect(() => ensureTrustedCoreKey(env)).toThrow(/jamais écrasé/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("démarrage : SOULBAH_TRUSTED_CORE_KEY fournie mais invalide → refus de démarrer", () => {
    const base = { SOULBAH_ENV: "dev", SOULBAH_CONFIG: process.env.SOULBAH_CONFIG };
    expect(checkStartupEnv({ ...base, SOULBAH_TRUSTED_CORE_KEY: "trop-courte" }).errors.join(" ")).toContain("SOULBAH_TRUSTED_CORE_KEY invalide");
    expect(checkStartupEnv({ ...base, SOULBAH_TRUSTED_CORE_KEY: master.toString("base64") }).errors.join(" ")).not.toContain("SOULBAH_TRUSTED_CORE_KEY");
  });
});

describe("sessions d'administration : jeton, inactivité 15 min, durée 60 min, confirmation 5 min", () => {
  const t0 = new Date("2026-10-03T08:00:00Z");
  const row = (over: Record<string, unknown> = {}) => ({
    id: "s1",
    user_id: "u",
    created_at: t0,
    last_activity_at: t0,
    expires_at: new Date(t0.getTime() + SESSION_ABSOLUTE_MS),
    revoked_at: null,
    step_up_at: t0,
    ...over,
  });

  it("jeton : 32 octets aléatoires, préfixe sbadm_, empreinte SHA-256 (jamais le jeton)", () => {
    const tok = newSessionToken();
    expect(isSessionTokenShape(tok)).toBe(true);
    expect(newSessionToken()).not.toBe(tok);
    expect(sessionTokenHash(tok)).toMatch(/^[0-9a-f]{64}$/);
    expect(isSessionTokenShape("sbadm_court")).toBe(false);
    expect(isSessionTokenShape(`sbk_${"a".repeat(64)}`)).toBe(false);
  });

  it("active ; inactive après 15 min sans activité ; expirée après 60 min même active ; révoquée", () => {
    expect(sessionStatus(row(), new Date(t0.getTime() + 60_000))).toEqual({ active: true });
    expect(sessionStatus(row(), new Date(t0.getTime() + SESSION_IDLE_MS))).toEqual({ active: false, reason: "idle" });
    const busy = row({ last_activity_at: new Date(t0.getTime() + 59 * 60_000) });
    expect(sessionStatus(busy, new Date(t0.getTime() + 59.5 * 60_000))).toEqual({ active: true });
    expect(sessionStatus(busy, new Date(t0.getTime() + SESSION_ABSOLUTE_MS))).toEqual({ active: false, reason: "expired" });
    expect(sessionStatus(row({ revoked_at: t0 }), t0)).toEqual({ active: false, reason: "revoked" });
  });

  it("vue : échéance effective = la plus proche (inactivité ou absolue) ; confirmation valable 5 min", () => {
    const v = sessionView(row(), new Date(t0.getTime() + 60_000));
    expect(v.effective_expires_at).toBe(new Date(t0.getTime() + SESSION_IDLE_MS).toISOString());
    expect(v.step_up_valid_until).toBe(new Date(t0.getTime() + STEP_UP_VALID_MS).toISOString());
    expect(sessionView(row(), new Date(t0.getTime() + STEP_UP_VALID_MS + 1)).step_up_valid_until).toBeNull();
  });
});

describe("interrupteurs maîtres : valeurs prudentes seulement, ouverture / fermeture", () => {
  it("booléens : true / false seulement", () => {
    for (const n of ["internet_allowed", "external_ai_allowed", "computer_control", "memory_write"] as const) {
      expect(validateSwitchValue(n, true)).toEqual({ ok: true, value: true });
      expect(validateSwitchValue(n, false)).toEqual({ ok: true, value: false });
      expect(validateSwitchValue(n, "true")).toMatchObject({ ok: false, status: 400 });
    }
  });

  it("énumérations : valeurs prudentes acceptées ; autres valeurs valides en base → « réservé à un lot ultérieur » ; inconnues → 400", () => {
    expect(LOT1_ALLOWED).toEqual({ production_changes: ["OFF", "APPROVAL_REQUIRED"], self_improvement: ["OFF", "PROPOSE_ONLY"], security_autopilot: ["OFF", "MONITOR"], migrations: ["OFF", "PREPARE_ONLY"] });
    for (const [name, allowed] of Object.entries(LOT1_ALLOWED)) for (const v of allowed) expect(validateSwitchValue(name as never, v).ok).toBe(true);
    for (const [name, v] of [["production_changes", "LIMITED_AUTO"], ["self_improvement", "LAB_AUTO"], ["self_improvement", "SAFE_AUTO"], ["security_autopilot", "FIX_IN_LAB"], ["security_autopilot", "SAFE_AUTO"], ["migrations", "AUTO_DEV"], ["migrations", "AUTO_STAGING"]]) {
      const r = validateSwitchValue(name as never, v);
      expect(r.ok).toBe(false);
      expect(r.ok ? "" : r.error).toContain("réservé à un lot ultérieur");
    }
    expect(validateSwitchValue("production_changes", "FULL_AUTO")).toMatchObject({ ok: false, status: 400 });
    expect(validateSwitchValue("migrations", 1)).toMatchObject({ ok: false, status: 400 });
  });

  it("ouverture = moins prudent (false → true, ou plus loin dans la liste) ; fermeture sinon", () => {
    expect(isOpening("internet_allowed", false, true)).toBe(true);
    expect(isOpening("internet_allowed", true, false)).toBe(false);
    expect(isOpening("computer_control", false, true)).toBe(true);
    expect(isOpening("production_changes", "OFF", "APPROVAL_REQUIRED")).toBe(true);
    expect(isOpening("production_changes", "APPROVAL_REQUIRED", "OFF")).toBe(false);
    expect(isOpening("migrations", "PREPARE_ONLY", "OFF")).toBe(false);
    expect(isOpening("migrations", "OFF", "PREPARE_ONLY")).toBe(true);
    expect(SWITCH_NAMES).toHaveLength(8);
  });

  it("raison obligatoire : 3 à 500 caractères, caractères de contrôle neutralisés", () => {
    expect(cleanReason("ok")).toBeNull();
    expect(cleanReason(undefined)).toBeNull();
    expect(cleanReason("  incident en cours  ")).toBe("incident en cours");
    expect(cleanReason("x".repeat(501))).toBeNull();
    expect(cleanReason("a\u0000b\nc")).toBe("a b c");
  });

  it("valeurs par défaut prudentes (identiques à la migration DB 01)", () => {
    expect(DEFAULT_SYSTEM_STATE).toMatchObject({ emergency_stop: false, safe_mode: false, internet_allowed: false, external_ai_allowed: false, production_changes: "OFF", self_improvement: "OFF", security_autopilot: "OFF", migrations: "PREPARE_ONLY" });
  });

  it("historique : une entrée par interrupteur modifié (ancien, nouveau, auteur, raison)", () => {
    const entries = diffHistoryRow({
      changed_at: "2026-10-03T08:00:00Z",
      version: 4,
      old_state: { ...DEFAULT_SYSTEM_STATE, internet_allowed: false },
      new_state: { ...DEFAULT_SYSTEM_STATE, internet_allowed: true, version: 4 },
      changed_by: "user:pdg",
      reason: "documentation en ligne",
    });
    expect(entries).toEqual([{ changed_at: "2026-10-03T08:00:00Z", version: 4, switch: "internet_allowed", old: false, new: true, changed_by: "user:pdg", reason: "documentation en ligne" }]);
  });
});

describe("politique effective transmise à python-ia (x-soulbah-policy)", () => {
  const st = (internet: boolean, external: boolean) => ({ internet_allowed: internet, external_ai_allowed: external });
  it("Internet = mode le permet ET interrupteur ; IA externes = HYBRID ET IA externes ET Internet", () => {
    expect(effectivePolicy({ mode: "HYBRID" }, st(true, true))).toEqual({ internet: true, external_ai: true });
    expect(effectivePolicy({ mode: "HYBRID" }, st(false, true))).toEqual({ internet: false, external_ai: false });
    expect(effectivePolicy({ mode: "HYBRID" }, st(true, false))).toEqual({ internet: true, external_ai: false });
    expect(effectivePolicy({ mode: "LOCAL_INTERNET" }, st(true, true))).toEqual({ internet: true, external_ai: false });
    expect(effectivePolicy({ mode: "OFFLINE" }, st(true, true))).toEqual({ internet: false, external_ai: false });
    expect(effectivePolicy({ mode: "HYBRID" }, DEFAULT_SYSTEM_STATE)).toEqual({ internet: false, external_ai: false });
  });
  it("en-tête JSON {internet, external_ai}", () => {
    expect(JSON.parse(policyHeaderValue({ internet: true, external_ai: false }))).toEqual({ internet: true, external_ai: false });
  });
});

describe("profil des étapes et refus par l'état du système (V1, actions, baux)", () => {
  const running = { emergency_stop: false, safe_mode: false, computer_control: true };
  it("niveau maximal et prise en main du bureau ; type inconnu = L3 par prudence", () => {
    expect(stepsProfile([{ type: "read_file" }, { type: "list_dir" }])).toEqual({ maxLevel: "L0", desktopInput: false });
    expect(stepsProfile([{ type: "write_file" }])).toEqual({ maxLevel: "L1", desktopInput: false });
    expect(stepsProfile([{ type: "click" }])).toEqual({ maxLevel: "L2", desktopInput: true });
    expect(stepsProfile([{ type: "inconnu" }]).maxLevel).toBe("L3");
    expect(DESKTOP_INPUT_TYPES).toContain("type_text");
    expect(DESKTOP_INPUT_TYPES).not.toContain("read_file");
  });
  it("STOP : tout refusé ; SAFE MODE : au-dessus de L0 ; contrôle coupé : bureau seulement", () => {
    expect(stepsRefusal(running, [{ type: "click" }])).toBeNull();
    expect(stepsRefusal({ ...running, emergency_stop: true }, [{ type: "read_file" }])).toContain("STOP SOULBAH");
    expect(stepsRefusal({ ...running, safe_mode: true }, [{ type: "read_file" }])).toBeNull();
    expect(stepsRefusal({ ...running, safe_mode: true }, [{ type: "write_file" }])).toBe("SAFE MODE : écriture refusée");
    expect(stepsRefusal({ ...running, computer_control: false }, [{ type: "write_file" }])).toBeNull();
    expect(stepsRefusal({ ...running, computer_control: false }, [{ type: "type_text" }])).toContain("Contrôle de l'ordinateur coupé");
  });
  it("tâche V2 concernée par une pause ; raison explicite (préfixe de reprise)", () => {
    const t = (level: string, extra: Record<string, unknown> = {}) => ({ security_level: level, resources: [], spec: {}, ...extra }) as never;
    expect(taskPausedBy({ ...running, emergency_stop: true }, t("L0"))).toBe("emergency_stop");
    expect(taskPausedBy({ ...running, safe_mode: true }, t("L0"))).toBeNull();
    expect(taskPausedBy({ ...running, safe_mode: true }, t("L1"))).toBe("safe_mode");
    expect(taskPausedBy({ ...running, computer_control: false }, t("L2", { resources: [{ key: "desktop.input:u", mode: "exclusive" }] }))).toBe("computer_control");
    expect(taskPausedBy({ ...running, computer_control: false }, t("L2", { spec: { steps: [{ type: "hotkey" }] } }))).toBe("computer_control");
    expect(taskPausedBy({ ...running, computer_control: false }, t("L1", { spec: { steps: [{ type: "write_file" }] } }))).toBeNull();
    expect(pauseReason("emergency_stop", "incident")).toBe("STOP SOULBAH : incident");
    expect(pauseReason("safe_mode", "audit")).toBe("SAFE MODE : écriture refusée (audit)");
  });
});

describe("decide() avec l'état du système (CC LOT 1) — chaque outil du catalogue", () => {
  const base = { userMaxLevel: "L3" as const, sessionApproved: true, grants: [{ level: "L3" as const, tools: ["*"] }] };
  for (const tool of TOOL_CATALOG.tools) {
    it(`${tool.name} (${tool.security_level}${tool.requires_desktop_input ? ", bureau" : ""})`, () => {
      const stop = decide({ ...base, tool: tool.name, emergencyStop: true });
      expect(stop).toMatchObject({ decision: "deny", reason: EMERGENCY_STOP_REFUSAL });
      const safe = decide({ ...base, tool: tool.name, safeMode: true });
      if (tool.security_level === "L0") expect(safe.decision).not.toBe("deny");
      else expect(safe).toMatchObject({ decision: "deny", reason: SAFE_MODE_REFUSAL });
      const cc = decide({ ...base, tool: tool.name, computerControl: false });
      if (tool.requires_desktop_input) expect(cc).toMatchObject({ decision: "deny", reason: COMPUTER_CONTROL_REFUSAL });
      else expect(cc.reason).not.toBe(COMPUTER_CONTROL_REFUSAL);
      // Ni un grant, ni le plafond L3, ni l'approbation de session ne lèvent ces refus ; sans état : inchangé.
      expect(decide({ ...base, tool: tool.name, computerControl: true, safeMode: false, emergencyStop: false })).toEqual(decide({ ...base, tool: tool.name }));
    });
  }
  it("la deny-list de chemins garde la priorité sur tout", () => {
    expect(decide({ tool: "read_file", step: { type: "read_file", path: "C:\\w\\.env" }, safeMode: true }).reason).toContain("chemin interdit");
  });
});

describe("commande locale admin:bootstrap : arguments", () => {
  it("--user, --role pdg|super_admin, --reenroll, --env-file ; refus explicites", () => {
    expect(parseArgs(["--user", "u", "--role", "pdg", "--reenroll", "--env-file", "a.env"])).toEqual({ user: "u", role: "pdg", reenroll: true, envFiles: ["a.env"], help: false });
    expect(parseArgs(["--role", "admin"])).toBe("--role : pdg ou super_admin");
    expect(parseArgs(["--inconnu"])).toBe("option inconnue : --inconnu");
    expect(parseArgs(["--env-file"])).toBe("--env-file : chemin attendu");
  });
});
