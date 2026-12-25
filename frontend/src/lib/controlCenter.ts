// Control Center — socle (CC LOT 1, Trusted Core). Contrat node-api : backend/node-api/src/routes/admin.ts.
//  - GET /api/system/state (JWT) : bandeau STOP / SAFE MODE visible sur toutes les pages ;
//  - /api/admin/* : JWT + session d'administration (en-tête x-admin-session) ouverte par un code TOTP local ;
//    actions critiques (ouvrir un interrupteur, lever STOP / SAFE MODE, rôles, garde-fous) : code TOTP frais
//    (totp_code) ou confirmation de moins de 5 min.
// Le jeton de session d'administration est gardé dans sessionStorage (onglet courant seulement, effacé à la
// fermeture) ; le serveur l'expire après 15 min d'inactivité et 60 min au plus. Fonctions pures testées dans
// controlCenter.test.ts.
import { ApiError, apiFetch, errorMessage, type ApiInit } from "@/lib/api";
import type { Tone } from "@/lib/approvals";

// ───────────────────────── Types (miroir de admin.ts / systemState.ts / identity.ts) ─────────────────────────

export const BOOLEAN_SWITCHES = ["internet_allowed", "external_ai_allowed", "computer_control", "memory_write"] as const;
export const ENUM_SWITCHES = {
  production_changes: ["OFF", "APPROVAL_REQUIRED", "LIMITED_AUTO"],
  self_improvement: ["OFF", "PROPOSE_ONLY", "LAB_AUTO", "SAFE_AUTO"],
  security_autopilot: ["OFF", "MONITOR", "FIX_IN_LAB", "FIX_AND_TEST", "SAFE_AUTO"],
  migrations: ["OFF", "PREPARE_ONLY", "AUTO_DEV", "AUTO_TEST", "AUTO_STAGING"],
} as const;
/** CC LOT 1 : seules ces valeurs (prudentes) sont acceptées par le serveur. */
export const LOT1_ALLOWED: Record<EnumSwitch, readonly string[]> = {
  production_changes: ["OFF", "APPROVAL_REQUIRED"],
  self_improvement: ["OFF", "PROPOSE_ONLY"],
  security_autopilot: ["OFF", "MONITOR"],
  migrations: ["OFF", "PREPARE_ONLY"],
};

export type BooleanSwitch = (typeof BOOLEAN_SWITCHES)[number];
export type EnumSwitch = keyof typeof ENUM_SWITCHES;
export type SwitchName = BooleanSwitch | EnumSwitch;
export const SWITCH_NAMES: SwitchName[] = [...BOOLEAN_SWITCHES, ...(Object.keys(ENUM_SWITCHES) as EnumSwitch[])];

export const SWITCH_LABELS: Record<SwitchName, string> = {
  internet_allowed: "Internet",
  external_ai_allowed: "IA externes",
  computer_control: "Contrôle de l'ordinateur",
  memory_write: "Écriture de la mémoire",
  production_changes: "Changements en production",
  self_improvement: "Auto-amélioration",
  security_autopilot: "Security Autopilot",
  migrations: "Migrations de base",
};

export const SWITCH_HELP: Record<SwitchName, string> = {
  internet_allowed: "Recherche web, documentation, dépôts distants. Coupé : python-ia et l'API refusent toute destination d'Internet.",
  external_ai_allowed: "Fournisseurs de modèles cloud (exige aussi Internet et le mode HYBRID). Coupé : modèles locaux seulement.",
  computer_control: "Souris, clavier, fenêtres. Coupé : les tâches qui pilotent le bureau s'arrêtent et ne repartent pas.",
  memory_write: "Écritures dans la mémoire des agents. Coupé : rien n'est mémorisé ni modifié.",
  production_changes: "OFF ou APPROVAL_REQUIRED dans ce lot ; l'automatique viendra avec le Production Guard.",
  self_improvement: "OFF ou PROPOSE_ONLY dans ce lot (propositions seulement, jamais appliquées seules).",
  security_autopilot: "OFF ou MONITOR dans ce lot (observer sans corriger).",
  migrations: "OFF ou PREPARE_ONLY dans ce lot (préparées, jamais appliquées seules).",
};

export interface SystemStateView {
  emergency_stop: boolean;
  emergency_stop_reason: string | null;
  emergency_stop_at: string | null;
  safe_mode: boolean;
  safe_mode_reason: string | null;
  switches: Record<SwitchName, boolean | string>;
  effective: { mode: string; internet: boolean; external_ai: boolean };
  version: number;
  updated_at: string | null;
}

export interface SessionView {
  id: string;
  active: boolean;
  created_at: string;
  expires_at: string;
  idle_expires_at: string;
  effective_expires_at: string;
  step_up_valid_until: string | null;
}

export interface AdminMe {
  user_id: string;
  email: string | null;
  roles: string[];
  top_role: string | null;
  is_admin: boolean;
  trusted_core_ready: boolean;
  trusted_core_reason: string | null;
  second_factor: {
    enrolled: boolean;
    recovery_codes_remaining: number;
    locked_until: string | null;
    enrolled_at: string | null;
    last_used_at: string | null;
  };
  session: SessionView | null;
}

export type HealthStatus = "healthy" | "degraded" | "down" | "unknown";
export interface ComponentHealth {
  component: string;
  status: HealthStatus;
  detail: Record<string, unknown>;
}
export interface HealthReport {
  status: HealthStatus;
  checked_at: string;
  components: ComponentHealth[];
}

export interface GuardrailVersion {
  version: number;
  old_level: string | null;
  new_level: string | null;
  old_value: unknown;
  new_value: unknown;
  changed_by: string;
  justification: string | null;
  changed_at: string;
}
export interface Guardrail {
  id: string;
  key: string;
  category: string;
  name: string;
  description: string;
  level: string;
  value: Record<string, unknown>;
  critical: boolean;
  immutable: boolean;
  protected: boolean;
  version: number;
  updated_by: string;
  updated_at: string;
  versions: GuardrailVersion[];
}
export interface GuardrailEvent {
  id: number | string;
  guardrail_id: string;
  kind: string;
  principal_type: string | null;
  principal_id: string | null;
  task_id: string | null;
  detail: Record<string, unknown>;
  created_at: string;
}

export interface HistoryEntry {
  changed_at: string;
  version: number;
  switch: string;
  old: unknown;
  new: unknown;
  changed_by: string;
  reason: string | null;
}

export interface RoleAssignment {
  user_id: string;
  role: string;
  rank: number;
  granted_by: string | null;
  created_at: string;
  second_factor_enrolled: boolean;
  email: string | null;
}

export const ROLE_RANK: Record<string, number> = { user: 10, admin: 50, super_admin: 90, pdg: 100 };
export const ROLE_LABELS: Record<string, string> = { pdg: "PDG", super_admin: "Super Admin", admin: "Admin", user: "Utilisateur" };
export const GUARDRAIL_LEVELS = ["SAFE", "STANDARD", "ADVANCED", "CUSTOM"] as const;
export const REASON_MIN = 3;
export const REASON_MAX = 500;
export const BOOTSTRAP_COMMAND = "cd backend/node-api && npm run admin:bootstrap -- --user <votre-uuid> --role pdg";

// ───────────────────────── Règles pures ─────────────────────────

export function isBooleanSwitch(name: SwitchName): name is BooleanSwitch {
  return (BOOLEAN_SWITCHES as readonly string[]).includes(name);
}

/** Ouverture = valeur moins prudente (false → true, ou plus loin dans la liste) : PDG / Super Admin + code. */
export function isOpening(name: SwitchName, from: unknown, to: unknown): boolean {
  if (isBooleanSwitch(name)) return from !== true && to === true;
  const order = ENUM_SWITCHES[name] as readonly string[];
  return order.indexOf(String(to)) > order.indexOf(String(from));
}

/** Raison nettoyée (3 à 500 caractères) ou null — même règle que le serveur. */
export function cleanReason(v: string): string | null {
  // eslint-disable-next-line no-control-regex -- caractères de contrôle neutralisés, comme côté serveur
  const r = v.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return r.length >= REASON_MIN && r.length <= REASON_MAX ? r : null;
}

export function roleRank(role: string | null | undefined): number {
  return role ? (ROLE_RANK[role] ?? 0) : 0;
}

/** Ce que le rôle permet (le serveur reste seul juge : ces drapeaux ne servent qu'à l'affichage). */
export function permissionsFor(topRole: string | null | undefined) {
  const rank = roleRank(topRole);
  return {
    stop: rank >= ROLE_RANK.admin,
    safeMode: rank >= ROLE_RANK.admin,
    closeSwitch: rank >= ROLE_RANK.admin,
    openSwitch: rank >= ROLE_RANK.super_admin,
    lift: rank >= ROLE_RANK.super_admin,
    guardrails: rank >= ROLE_RANK.super_admin,
    roles: rank >= ROLE_RANK.pdg,
  };
}

export const HEALTH_TONE: Record<HealthStatus, Tone> = { healthy: "success", degraded: "warning", down: "destructive", unknown: "muted" };
export const HEALTH_LABELS: Record<HealthStatus, string> = { healthy: "Sain", degraded: "Dégradé", down: "En panne", unknown: "Inconnu" };
export const COMPONENT_LABELS: Record<string, string> = {
  db: "Base de données",
  model_router: "Service IA (python-ia)",
  model_servers: "Serveurs de modèles",
  workers: "PC exécutants (workers)",
  orchestrator: "Orchestrateur (scheduler)",
  core: "Trusted Core",
};

/** Résumé d'une ligne pour un composant de santé (sans exposer de détail sensible). */
export function healthSummary(c: ComponentHealth): string {
  const d = c.detail ?? {};
  switch (c.component) {
    case "db":
      return typeof d.latency_ms === "number" ? `${d.latency_ms} ms` : String(d.error ?? "");
    case "model_router":
      return typeof d.latency_ms === "number" ? `${d.http_status ?? "injoignable"} · ${d.latency_ms} ms` : "";
    case "model_servers": {
      const servers = Array.isArray(d.servers) ? d.servers.length : 0;
      return `${d.reasoning_available ? "raisonnement disponible" : "aucun modèle de raisonnement"} · ${servers} serveur(s) local(aux)`;
    }
    case "workers":
      return typeof d.online === "number" ? `${d.online} en ligne / ${d.total}` : String(d.reason ?? "");
    case "orchestrator":
      return typeof d.age_s === "number" ? `dernier passage il y a ${d.age_s} s${d.stopped ? " (gelé par STOP)" : ""}` : String(d.reason ?? "");
    case "core":
      return d.emergency_stop ? "STOP SOULBAH actif" : d.safe_mode ? "SAFE MODE actif" : "normal";
    default:
      return "";
  }
}

export function formatSwitchValue(v: unknown): string {
  if (v === true) return "activé";
  if (v === false) return "coupé";
  if (v === null || v === undefined) return "—";
  return String(v);
}

/** Acteur lisible (user:<uuid> → compte abrégé ; console:<hôte> → commande locale). */
export function actorLabel(actor: string | null | undefined): string {
  if (!actor) return "—";
  if (actor.startsWith("user:")) return `compte ${actor.slice(5, 13)}…`;
  if (actor.startsWith("console:")) return `console locale (${actor.slice(8)})`;
  if (actor.startsWith("system:")) return `système (${actor.slice(7)})`;
  return actor;
}

export const fmtDate = (v: string | null | undefined) => (v ? new Date(v).toLocaleString("fr-FR") : "—");

/** Valeur de garde-fou saisie : objet JSON, ou message d'erreur. */
export function parseGuardrailValue(text: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, error: "Objet JSON attendu ({ … })" };
    return { ok: true, value: v as Record<string, unknown> };
  } catch {
    return { ok: false, error: "JSON invalide" };
  }
}

/** Classes d'un <select> natif (accessible et testable) aux couleurs du thème. */
export const SELECT_CLASS =
  "h-9 rounded-md border border-input bg-background px-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50";

// ───────────────────────── Erreurs ─────────────────────────

const bodyOf = (err: unknown): Record<string, unknown> =>
  err instanceof ApiError && err.body && typeof err.body === "object" ? (err.body as Record<string, unknown>) : {};

/** Session d'administration absente, expirée ou révoquée (réouvrir avec un code TOTP). */
export function isAdminSessionRequired(err: unknown): boolean {
  return bodyOf(err).admin_session_required === true;
}

/** Code TOTP frais demandé pour cette action critique. */
export function isStepUpRequired(err: unknown): boolean {
  return bodyOf(err).step_up_required === true;
}

/**
 * Message de l'administration : le serveur explique toujours précisément (rôle requis, compte verrouillé,
 * Trusted Core non initialisé…) — on l'affiche plutôt que le message générique du statut HTTP.
 */
export function adminErrorMessage(err: unknown): string {
  const b = bodyOf(err);
  if (typeof b.error === "string" && b.error.trim()) {
    const left = typeof b.attempts_left === "number" ? ` (${b.attempts_left} essai(s) restant(s))` : "";
    return `${b.error}${left}`;
  }
  return errorMessage(err);
}

// ───────────────────────── Jeton de session d'administration ─────────────────────────

export const ADMIN_SESSION_HEADER = "x-admin-session";
const STORAGE_KEY = "soulbah.admin_session";
let memoryToken: string | null = null;

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function getAdminToken(): string | null {
  return memoryToken ?? storage()?.getItem(STORAGE_KEY) ?? null;
}

export function setAdminToken(token: string | null): void {
  memoryToken = token;
  const s = storage();
  if (!s) return;
  if (token) s.setItem(STORAGE_KEY, token);
  else s.removeItem(STORAGE_KEY);
}

/** Requête d'administration : JWT (apiFetch) + jeton de session ; jeton refusé → oublié localement. */
export async function adminFetch<T = unknown>(path: string, init: ApiInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const token = getAdminToken();
  if (token) headers.set(ADMIN_SESSION_HEADER, token);
  try {
    return await apiFetch<T>(path, { ...init, headers });
  } catch (err) {
    if (isAdminSessionRequired(err)) setAdminToken(null);
    throw err;
  }
}

// ───────────────────────── API ─────────────────────────

export const fetchSystemState = (signal?: AbortSignal) => apiFetch<SystemStateView>("/api/system/state", { signal });

export const fetchAdminMe = (signal?: AbortSignal) => adminFetch<AdminMe>("/api/admin/me", { signal });

export async function openAdminSession(code: string) {
  const out = await apiFetch<{ token: string; session: SessionView; roles: string[]; top_role: string | null; method: string; recovery_codes_remaining: number }>(
    "/api/admin/session",
    { method: "POST", json: { code: code.trim() } },
  );
  setAdminToken(out.token);
  return out;
}

export const confirmStepUp = (code: string) =>
  adminFetch<{ confirmed: boolean; session: SessionView | null }>("/api/admin/session/confirm", { method: "POST", json: { code: code.trim() } });

export async function closeAdminSession(): Promise<void> {
  try {
    await adminFetch("/api/admin/session", { method: "DELETE" });
  } finally {
    setAdminToken(null);
  }
}

/**
 * Déconnexion de l'application : ferme aussi la session d'administration (côté serveur si possible) et oublie le
 * jeton localement dans tous les cas, pour qu'une reconnexion dans le même onglet n'ouvre jamais la console sans
 * nouveau code.
 */
export async function endAdminSessionOnSignOut(): Promise<void> {
  if (!getAdminToken()) return;
  try {
    await closeAdminSession();
  } catch {
    // serveur injoignable : le jeton est déjà oublié (finally de closeAdminSession) ; la session expirera seule
  }
}

export const fetchHealth = (signal?: AbortSignal) => adminFetch<HealthReport>("/api/admin/health", { signal });
export const fetchHistory = (limit = 100, signal?: AbortSignal) =>
  adminFetch<{ entries: HistoryEntry[] }>(`/api/admin/system/history?limit=${limit}`, { signal }).then((r) => r.entries ?? []);
export const fetchGuardrails = (signal?: AbortSignal) => adminFetch<{ guardrails: Guardrail[]; events: GuardrailEvent[] }>("/api/admin/guardrails", { signal });
export const fetchRoles = (signal?: AbortSignal) =>
  adminFetch<{ assignments: RoleAssignment[] }>("/api/admin/roles", { signal }).then((r) => r.assignments ?? []);

export const withCode = (body: Record<string, unknown>, totp?: string) => (totp && totp.trim() ? { ...body, totp_code: totp.trim() } : body);

export const setSwitch = (name: SwitchName, value: boolean | string, reason: string, totp?: string) =>
  adminFetch<{ switch: string; changed: boolean; from: unknown; to: unknown; opening: boolean; paused_tasks: number; resumed_tasks: number; state: SystemStateView }>(
    `/api/admin/system/switches/${encodeURIComponent(name)}`,
    { method: "PATCH", json: withCode({ value, reason }, totp) },
  );

export const emergencyStop = (reason: string) =>
  adminFetch<{ emergency_stop: true; changed: boolean; stopped_tasks: number; state: SystemStateView }>("/api/admin/stop", { method: "POST", json: { reason } });
export const liftEmergencyStop = (reason: string, totp?: string) =>
  adminFetch<{ emergency_stop: false; changed: boolean; resumed_tasks: number; state: SystemStateView }>("/api/admin/stop/lift", { method: "POST", json: withCode({ reason }, totp) });
export const enableSafeMode = (reason: string) =>
  adminFetch<{ safe_mode: true; changed: boolean; stopped_tasks: number; state: SystemStateView }>("/api/admin/safe-mode", { method: "POST", json: { reason } });
export const liftSafeMode = (reason: string, totp?: string) =>
  adminFetch<{ safe_mode: false; changed: boolean; resumed_tasks: number; state: SystemStateView }>("/api/admin/safe-mode/lift", { method: "POST", json: withCode({ reason }, totp) });

export const patchGuardrail = (key: string, patch: { level?: string; value?: Record<string, unknown> }, justification: string, totp?: string) =>
  adminFetch<{ changed: boolean; guardrail: Guardrail }>(`/api/admin/guardrails/${encodeURIComponent(key)}`, {
    method: "PATCH",
    json: withCode({ ...patch, justification }, totp),
  });

export const grantRole = (userId: string, role: "super_admin" | "admin", reason: string, totp?: string) =>
  adminFetch<{ user_id: string; role: string; granted: boolean; second_factor_enrolled: boolean }>("/api/admin/roles", {
    method: "POST",
    json: withCode({ user_id: userId.trim(), role, reason }, totp),
  });
export const revokeRole = (userId: string, role: string, reason: string, totp?: string) =>
  adminFetch<{ revoked: boolean; revoked_sessions: number }>(`/api/admin/roles/${encodeURIComponent(userId)}/${encodeURIComponent(role)}`, {
    method: "DELETE",
    json: withCode({ reason }, totp),
  });
