import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getSession = vi.fn();
vi.mock("@/integrations/supabase/client", () => ({
  supabase: { auth: { getSession: () => getSession() } },
}));

import { ApiError } from "@/lib/api";
import {
  ADMIN_SESSION_HEADER,
  LOT1_ALLOWED,
  SWITCH_NAMES,
  actorLabel,
  adminErrorMessage,
  adminFetch,
  cleanReason,
  emergencyStop,
  endAdminSessionOnSignOut,
  getAdminToken,
  healthSummary,
  isAdminSessionRequired,
  isOpening,
  isStepUpRequired,
  liftEmergencyStop,
  openAdminSession,
  parseGuardrailValue,
  permissionsFor,
  setAdminToken,
  setSwitch,
} from "@/lib/controlCenter";

describe("règles pures (miroir du serveur)", () => {
  it("8 interrupteurs ; valeurs proposées = valeurs prudentes du lot", () => {
    expect(SWITCH_NAMES).toHaveLength(8);
    expect(LOT1_ALLOWED.production_changes).toEqual(["OFF", "APPROVAL_REQUIRED"]);
    expect(LOT1_ALLOWED.self_improvement).not.toContain("SAFE_AUTO");
  });

  it("ouverture = moins prudent ; fermeture sinon", () => {
    expect(isOpening("internet_allowed", false, true)).toBe(true);
    expect(isOpening("internet_allowed", true, false)).toBe(false);
    expect(isOpening("self_improvement", "OFF", "PROPOSE_ONLY")).toBe(true);
    expect(isOpening("migrations", "PREPARE_ONLY", "OFF")).toBe(false);
  });

  it("raison : 3 à 500 caractères, contrôles neutralisés", () => {
    expect(cleanReason("  ok ")).toBeNull();
    expect(cleanReason("raison\u0000valide")).toBe("raison valide");
    expect(cleanReason("x".repeat(501))).toBeNull();
  });

  it("droits affichés par rôle (le serveur reste seul juge)", () => {
    expect(permissionsFor("admin")).toMatchObject({ stop: true, safeMode: true, closeSwitch: true, openSwitch: false, lift: false, roles: false });
    expect(permissionsFor("super_admin")).toMatchObject({ openSwitch: true, lift: true, guardrails: true, roles: false });
    expect(permissionsFor("pdg").roles).toBe(true);
    expect(permissionsFor(null).stop).toBe(false);
  });

  it("résumés de santé et acteurs lisibles", () => {
    expect(healthSummary({ component: "workers", status: "healthy", detail: { online: 1, total: 2 } })).toBe("1 en ligne / 2");
    expect(healthSummary({ component: "orchestrator", status: "healthy", detail: { age_s: 4, stopped: true } })).toContain("gelé par STOP");
    expect(healthSummary({ component: "core", status: "down", detail: { emergency_stop: true } })).toBe("STOP SOULBAH actif");
    expect(actorLabel("user:a0000000-0000-4000-8000-000000000001")).toBe("compte a0000000…");
    expect(actorLabel("console:PC-SOULBAH")).toBe("console locale (PC-SOULBAH)");
  });

  it("valeur de garde-fou : objet JSON seulement", () => {
    expect(parseGuardrailValue('{"max": 3}')).toEqual({ ok: true, value: { max: 3 } });
    expect(parseGuardrailValue("[1]").ok).toBe(false);
    expect(parseGuardrailValue("{").ok).toBe(false);
  });
});

describe("erreurs de l'administration", () => {
  it("message du serveur affiché tel quel (pas « Session expirée » ni « Service IA indisponible »)", () => {
    const locked = new ApiError("Session expirée. Veuillez vous reconnecter.", 401, { error: "Code TOTP invalide", attempts_left: 2 });
    expect(adminErrorMessage(locked)).toBe("Code TOTP invalide (2 essai(s) restant(s))");
    const notReady = new ApiError("Service IA indisponible pour le moment. Réessayez plus tard.", 503, { error: "Trusted Core non initialisé : clé absente" });
    expect(adminErrorMessage(notReady)).toBe("Trusted Core non initialisé : clé absente");
    expect(adminErrorMessage(new Error("réseau"))).toBe("réseau");
  });

  it("session requise / confirmation renforcée reconnues", () => {
    expect(isAdminSessionRequired(new ApiError("x", 401, { admin_session_required: true }))).toBe(true);
    expect(isStepUpRequired(new ApiError("x", 403, { step_up_required: true }))).toBe(true);
    expect(isStepUpRequired(new ApiError("x", 403, {}))).toBe(false);
  });
});

describe("appels : JWT + x-admin-session", () => {
  const fetchMock = vi.fn();
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    getSession.mockResolvedValue({ data: { session: { access_token: "jwt-1" } } });
    setAdminToken(null);
    window.sessionStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
    getSession.mockReset();
    setAdminToken(null);
  });

  it("ouverture de session : jeton gardé pour l'onglet, puis envoyé dans x-admin-session", async () => {
    fetchMock.mockResolvedValueOnce(json(201, { token: "sbadm_abc", session: {}, roles: ["pdg"], top_role: "pdg", method: "totp", recovery_codes_remaining: 10 }));
    await openAdminSession(" 123456 ");
    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({ code: "123456" });
    expect(getAdminToken()).toBe("sbadm_abc");
    expect(window.sessionStorage.getItem("soulbah.admin_session")).toBe("sbadm_abc");

    fetchMock.mockResolvedValueOnce(json(200, { emergency_stop: true, changed: true, stopped_tasks: 2, state: {} }));
    await emergencyStop("raison de test");
    const [url, init2] = fetchMock.mock.calls[1];
    expect(url).toMatch(/\/api\/admin\/stop$/);
    const h = new Headers(init2.headers);
    expect(h.get(ADMIN_SESSION_HEADER)).toBe("sbadm_abc");
    expect(h.get("Authorization")).toBe("Bearer jwt-1");
    expect(JSON.parse(init2.body)).toEqual({ reason: "raison de test" });
  });

  it("code TOTP joint seulement s'il est saisi ; session refusée → jeton oublié", async () => {
    setAdminToken("sbadm_x");
    fetchMock.mockResolvedValueOnce(json(200, { changed: true, state: {} }));
    await setSwitch("internet_allowed", false, "fermeture prudente");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ value: false, reason: "fermeture prudente" });

    fetchMock.mockResolvedValueOnce(json(200, { emergency_stop: false, changed: true, resumed_tasks: 1, state: {} }));
    await liftEmergencyStop("incident clos", " 654321 ");
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ reason: "incident clos", totp_code: "654321" });

    fetchMock.mockResolvedValueOnce(json(401, { error: "Session d'administration expirée par inactivité (15 min)", admin_session_required: true }));
    await expect(adminFetch("/api/admin/health")).rejects.toBeInstanceOf(ApiError);
    expect(getAdminToken()).toBeNull();
  });

  it("déconnexion de l'application : session d'administration fermée côté serveur, jeton oublié même si le serveur échoue", async () => {
    setAdminToken("sbadm_signout");
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await endAdminSessionOnSignOut();
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain("/api/admin/session");
    expect(init.method).toBe("DELETE");
    expect(new Headers(init.headers).get("x-admin-session")).toBe("sbadm_signout");
    expect(getAdminToken()).toBeNull();

    setAdminToken("sbadm_unreachable");
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(endAdminSessionOnSignOut()).resolves.toBeUndefined();
    expect(getAdminToken()).toBeNull();
    expect(window.sessionStorage.getItem("soulbah.admin_session")).toBeNull();

    // Sans jeton : aucun appel.
    fetchMock.mockClear();
    await endAdminSessionOnSignOut();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
