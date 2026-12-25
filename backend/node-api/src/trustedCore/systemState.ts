// Trusted Core (CC LOT 1) — état du système : STOP SOULBAH, SAFE MODE et interrupteurs maîtres.
//
// Source unique : la ligne soulbah.system_state (DB LOT 1). Son trigger system_state_track versionne chaque
// changement et l'historise (ancien état, nouvel état, auteur, raison) à partir des réglages de transaction
// soulbah.actor et soulbah.change_reason posés ici ; chaque changement est AUSSI écrit dans le journal d'audit
// chaîné, dans la même transaction. Lecture : cache de 1 s au plus (invalidé à chaque changement local).
//
// Ce lot n'accepte que des valeurs PRUDENTES (production OFF | APPROVAL_REQUIRED, auto-amélioration OFF |
// PROPOSE_ONLY, Security Autopilot OFF | MONITOR, migrations OFF | PREPARE_ONLY) : les autres valeurs, valides
// en base, sont réservées à un lot ultérieur.
import { pool, withTransaction, type Queryable } from "../db.js";
import { TOOL_BY_TYPE } from "../lib/agentSteps.js";
import { cloudModelsAllowed, currentSettings, internetAllowed, type SoulbahSettings } from "../lib/soulbahSettings.js";
import type { SecurityLevel } from "../lib/toolCatalog.js";
import { isPlainObject } from "../lib/sanitize.js";
import { logger } from "../lib/logger.js";
import { audit } from "../v2/audit.js";
import { TASK_COLS, transitionTask, type TaskRow } from "../v2/tasks/repo.js";

export const BOOLEAN_SWITCHES = ["internet_allowed", "external_ai_allowed", "computer_control", "memory_write"] as const;
export type BooleanSwitch = (typeof BOOLEAN_SWITCHES)[number];

/** Valeurs admises en base, de la plus prudente à la plus ouverte. */
export const ENUM_SWITCHES = {
  production_changes: ["OFF", "APPROVAL_REQUIRED", "LIMITED_AUTO"],
  self_improvement: ["OFF", "PROPOSE_ONLY", "LAB_AUTO", "SAFE_AUTO"],
  security_autopilot: ["OFF", "MONITOR", "FIX_IN_LAB", "FIX_AND_TEST", "SAFE_AUTO"],
  migrations: ["OFF", "PREPARE_ONLY", "AUTO_DEV", "AUTO_TEST", "AUTO_STAGING"],
} as const;
export type EnumSwitch = keyof typeof ENUM_SWITCHES;

/** CC LOT 1 : seules ces valeurs (prudentes) sont acceptées par l'API. */
export const LOT1_ALLOWED: Readonly<Record<EnumSwitch, readonly string[]>> = {
  production_changes: ["OFF", "APPROVAL_REQUIRED"],
  self_improvement: ["OFF", "PROPOSE_ONLY"],
  security_autopilot: ["OFF", "MONITOR"],
  migrations: ["OFF", "PREPARE_ONLY"],
};

export const SWITCH_NAMES: readonly SwitchName[] = [...BOOLEAN_SWITCHES, ...(Object.keys(ENUM_SWITCHES) as EnumSwitch[])];
export type SwitchName = BooleanSwitch | EnumSwitch;

export const SWITCH_LABELS: Readonly<Record<SwitchName, string>> = {
  internet_allowed: "Internet",
  external_ai_allowed: "IA externes",
  computer_control: "Contrôle de l'ordinateur",
  memory_write: "Écriture de la mémoire",
  production_changes: "Changements en production",
  self_improvement: "Auto-amélioration",
  security_autopilot: "Security Autopilot",
  migrations: "Migrations de base",
};

export interface SystemState {
  emergency_stop: boolean;
  emergency_stop_reason: string | null;
  emergency_stop_at: string | Date | null;
  safe_mode: boolean;
  safe_mode_reason: string | null;
  internet_allowed: boolean;
  external_ai_allowed: boolean;
  computer_control: boolean;
  memory_write: boolean;
  production_changes: string;
  self_improvement: string;
  security_autopilot: string;
  migrations: string;
  version: number;
  updated_by: string;
  updated_at: string | Date | null;
}

/** Valeurs par défaut de la migration DB 01 (ligne absente : base non migrée). */
export const DEFAULT_SYSTEM_STATE: Readonly<SystemState> = Object.freeze({
  emergency_stop: false,
  emergency_stop_reason: null,
  emergency_stop_at: null,
  safe_mode: false,
  safe_mode_reason: null,
  internet_allowed: false,
  external_ai_allowed: false,
  computer_control: true,
  memory_write: true,
  production_changes: "OFF",
  self_improvement: "OFF",
  security_autopilot: "OFF",
  migrations: "PREPARE_ONLY",
  version: 0,
  updated_by: "défaut",
  updated_at: null,
});

export const STATE_COLS = `emergency_stop, emergency_stop_reason, emergency_stop_at, safe_mode, safe_mode_reason,
  internet_allowed, external_ai_allowed, computer_control, memory_write, production_changes, self_improvement,
  security_autopilot, migrations, version, updated_by, updated_at`;

export const STATE_CACHE_MS = 1_000;
export const MAX_REASON_LENGTH = 500;

// --- Règles pures ----------------------------------------------------------------------------------------------
export function isSwitchName(v: unknown): v is SwitchName {
  return typeof v === "string" && (SWITCH_NAMES as readonly string[]).includes(v);
}

function isBooleanSwitch(name: SwitchName): name is BooleanSwitch {
  return (BOOLEAN_SWITCHES as readonly string[]).includes(name);
}

export type SwitchValidation = { ok: true; value: boolean | string } | { ok: false; status: 400; error: string };

/** Valeur demandée pour un interrupteur : type, valeur connue, valeur prudente de ce lot. */
export function validateSwitchValue(name: SwitchName, value: unknown): SwitchValidation {
  if (isBooleanSwitch(name)) {
    return typeof value === "boolean" ? { ok: true, value } : { ok: false, status: 400, error: `${name} : booléen attendu (true / false)` };
  }
  const allowed = ENUM_SWITCHES[name] as readonly string[];
  if (typeof value !== "string" || !allowed.includes(value)) {
    return { ok: false, status: 400, error: `${name} : valeur inconnue (${allowed.join(" | ")})` };
  }
  if (!LOT1_ALLOWED[name].includes(value)) {
    return { ok: false, status: 400, error: `${name} = ${value} : réservé à un lot ultérieur (valeurs acceptées : ${LOT1_ALLOWED[name].join(" | ")})` };
  }
  return { ok: true, value };
}

/** Ouverture = valeur moins prudente (false → true, ou plus loin dans la liste ordonnée). */
export function isOpening(name: SwitchName, from: unknown, to: unknown): boolean {
  if (isBooleanSwitch(name)) return from !== true && to === true;
  const order = ENUM_SWITCHES[name] as readonly string[];
  return order.indexOf(String(to)) > order.indexOf(String(from));
}

/** Raison obligatoire (texte, 3 à 500 caractères) ; null si invalide. */
export function cleanReason(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const r = v.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return r.length >= 3 && r.length <= MAX_REASON_LENGTH ? r : null;
}

export interface EffectivePolicy {
  /** Réseau effectif : le mode de configuration le permet ET l'interrupteur Internet est ouvert. */
  internet: boolean;
  /** IA externes : mode HYBRID ET interrupteur IA externes ET interrupteur Internet. */
  external_ai: boolean;
}

export function effectivePolicy(settings: Pick<SoulbahSettings, "mode">, state: Pick<SystemState, "internet_allowed" | "external_ai_allowed">): EffectivePolicy {
  const internet = internetAllowed(settings) && state.internet_allowed === true;
  return { internet, external_ai: cloudModelsAllowed(settings) && state.external_ai_allowed === true && state.internet_allowed === true };
}

/** Politique fermée (état illisible) : ni Internet ni IA externes. */
export const CLOSED_POLICY: Readonly<EffectivePolicy> = Object.freeze({ internet: false, external_ai: false });

/** En-tête transmis à python-ia sur CHAQUE appel (contrat documenté pour la partie runtime). */
export const POLICY_HEADER = "x-soulbah-policy";
export function policyHeaderValue(p: EffectivePolicy): string {
  return JSON.stringify({ internet: p.internet === true, external_ai: p.external_ai === true });
}

// --- Lecture -----------------------------------------------------------------------------------------------
function normalize(row: Record<string, unknown> | undefined): SystemState {
  if (!row) return { ...DEFAULT_SYSTEM_STATE };
  return { ...DEFAULT_SYSTEM_STATE, ...(row as Partial<SystemState>), version: Number(row.version ?? 0) };
}

/** Lecture sans cache ; `lock` : FOR SHARE (bail) ou FOR UPDATE (changement), dans la transaction de l'appelant. */
export async function readSystemState(q: Queryable = pool, opts: { lock?: "share" | "update" } = {}): Promise<SystemState> {
  const lock = opts.lock === "share" ? " FOR SHARE" : opts.lock === "update" ? " FOR UPDATE" : "";
  const { rows } = await q.query(`SELECT ${STATE_COLS} FROM soulbah.system_state WHERE id = 1${lock}`);
  return normalize(rows[0] as Record<string, unknown> | undefined);
}

let cache: { state: SystemState; at: number } | null = null;
let inflight: Promise<SystemState> | null = null;
/** Génération du cache : une lecture partie AVANT un changement ne remet jamais l'ancien état en cache. */
let generation = 0;

/** État courant, mis en cache 1 s au plus. Lève une erreur si la base ne répond pas (à l'appelant de fermer). */
export async function getSystemState(): Promise<SystemState> {
  if (cache && Date.now() - cache.at < STATE_CACHE_MS) return cache.state;
  if (!inflight) {
    const gen = generation;
    const p: Promise<SystemState> = readSystemState()
      .then((state) => {
        if (gen === generation) cache = { state, at: Date.now() };
        return state;
      })
      .finally(() => {
        if (inflight === p) inflight = null;
      });
    inflight = p;
  }
  return inflight;
}

/** Après un changement (STOP, SAFE MODE, interrupteur) : cache vidé et lecture en cours abandonnée. */
export function invalidateSystemState(): void {
  generation += 1;
  cache = null;
  inflight = null;
}

/** Politique effective (Internet, IA externes) ; état illisible → fermée. */
export async function currentEffectivePolicy(settings: Pick<SoulbahSettings, "mode"> = currentSettings()): Promise<EffectivePolicy> {
  try {
    return effectivePolicy(settings, await getSystemState());
  } catch (e) {
    logger.warn({ err: (e as Error).message }, "état du système illisible : Internet et IA externes refusés");
    return { ...CLOSED_POLICY };
  }
}

/** Vue publique (bandeau de l'interface) : sans auteur interne. */
export function publicState(s: SystemState, settings: Pick<SoulbahSettings, "mode"> = currentSettings()) {
  return {
    emergency_stop: s.emergency_stop,
    emergency_stop_reason: s.emergency_stop ? s.emergency_stop_reason : null,
    emergency_stop_at: s.emergency_stop ? s.emergency_stop_at : null,
    safe_mode: s.safe_mode,
    safe_mode_reason: s.safe_mode ? s.safe_mode_reason : null,
    switches: Object.fromEntries(SWITCH_NAMES.map((n) => [n, s[n]])) as Record<SwitchName, boolean | string>,
    effective: { mode: settings.mode, ...effectivePolicy(settings, s) },
    version: s.version,
    updated_at: s.updated_at,
  };
}

// --- Outils et étapes : profil de sécurité (V1, actions, baux) --------------------------------------------------
const LEVELS: readonly SecurityLevel[] = ["L0", "L1", "L2", "L3"];

/** Types d'étapes (noms et alias) qui prennent la main sur souris / clavier / fenêtres. */
export const DESKTOP_INPUT_TYPES: readonly string[] = [...TOOL_BY_TYPE].filter(([, m]) => m.requires_desktop_input).map(([t]) => t);

/** Niveau le plus élevé et prise en main du bureau d'une liste d'étapes ; type inconnu = L3 (prudence). */
export function stepsProfile(steps: unknown): { maxLevel: SecurityLevel; desktopInput: boolean } {
  let rank = 0;
  let desktopInput = false;
  for (const s of Array.isArray(steps) ? steps : []) {
    if (!isPlainObject(s)) continue;
    const m = TOOL_BY_TYPE.get(String(s.type ?? ""));
    if (!m) {
      rank = 3;
      continue;
    }
    rank = Math.max(rank, LEVELS.indexOf(m.security_level));
    if (m.requires_desktop_input) desktopInput = true;
  }
  return { maxLevel: LEVELS[rank], desktopInput };
}

/** Refus (texte) d'une liste d'étapes par l'état du système, ou null. */
export function stepsRefusal(state: Pick<SystemState, "emergency_stop" | "safe_mode" | "computer_control">, steps: unknown): string | null {
  if (state.emergency_stop) return "STOP SOULBAH actif : aucune action d'agent";
  const p = stepsProfile(steps);
  if (state.safe_mode && p.maxLevel !== "L0") return "SAFE MODE : écriture refusée";
  if (!state.computer_control && p.desktopInput) return "Contrôle de l'ordinateur coupé : souris, clavier et fenêtres refusés";
  return null;
}

// --- Pause et reprise des tâches V2 -----------------------------------------------------------------------------
export type PauseKind = "emergency_stop" | "safe_mode" | "computer_control";

/** Préfixe de blocked_reason : la reprise ne touche QUE les tâches bloquées par ce motif. */
export const PAUSE_PREFIX: Readonly<Record<PauseKind, string>> = {
  emergency_stop: "STOP SOULBAH",
  safe_mode: "SAFE MODE",
  computer_control: "CONTRÔLE ORDINATEUR COUPÉ",
};

const DESKTOP_SQL = (typesParam: string, prefix = "") => `(
  EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${prefix}resources) = 'array' THEN ${prefix}resources ELSE '[]'::jsonb END) r
           WHERE r ->> 'key' LIKE 'desktop.input:%')
  OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${prefix}spec -> 'steps') = 'array' THEN ${prefix}spec -> 'steps' ELSE '[]'::jsonb END) s
           WHERE s ->> 'type' = ANY(${typesParam}::text[])))`;

/** Condition SQL (colonnes de soulbah.tasks sans alias) : la tâche relève de ce motif de pause. */
function pauseCondition(kind: PauseKind, values: unknown[]): string {
  if (kind === "emergency_stop") return "TRUE";
  if (kind === "safe_mode") return "security_level <> 'L0'";
  values.push(DESKTOP_INPUT_TYPES);
  return DESKTOP_SQL(`$${values.length}`);
}

/** Condition SQL réutilisable par le scheduler (alias de table `t.`) : tâche qui pilote le bureau. */
export function desktopTaskSql(alias: string, typesParam: string): string {
  return DESKTOP_SQL(typesParam, `${alias}.`);
}

/** Tâche (ligne) concernée par un motif de pause actif — même règle que pauseCondition, en mémoire. */
export function taskPausedBy(state: Pick<SystemState, "emergency_stop" | "safe_mode" | "computer_control">, task: Pick<TaskRow, "security_level" | "resources" | "spec">): PauseKind | null {
  if (state.emergency_stop) return "emergency_stop";
  if (state.safe_mode && task.security_level !== "L0") return "safe_mode";
  if (!state.computer_control) {
    const desktopResource = (Array.isArray(task.resources) ? task.resources : []).some((r) => typeof r?.key === "string" && r.key.startsWith("desktop.input:"));
    const steps = isPlainObject(task.spec) ? task.spec.steps : undefined;
    if (desktopResource || stepsProfile(steps).desktopInput) return "computer_control";
  }
  return null;
}

export function pauseReason(kind: PauseKind, reason: string | null): string {
  const base = kind === "safe_mode" ? `${PAUSE_PREFIX.safe_mode} : écriture refusée` : `${PAUSE_PREFIX[kind]} :`;
  const why = (reason ?? "").trim();
  return kind === "safe_mode" ? (why ? `${base} (${why})` : base).slice(0, 1000) : `${base} ${why || "sans raison"}`.slice(0, 1000);
}

/**
 * Arrête proprement les tâches détenues par un bail (RUNNING / WAITING) que ce motif concerne : passage
 * BLOCKED avec une raison explicite et sans échéance d'escalade (jamais d'échec automatique), bail et
 * ressources libérés, agents rendus disponibles, audit par transition. VALIDATING n'est pas touché (évaluation
 * interne, sans effet). `filter` : limiter à des tâches d'un runtime (keepalive).
 */
export async function pauseLeasedTasks(
  q: Queryable,
  kind: PauseKind,
  reason: string | null,
  actor: string,
  filter: { taskIds?: string[]; leaseOwner?: string } = {},
): Promise<number> {
  const values: unknown[] = [];
  const where = ["status IN ('RUNNING', 'WAITING')", pauseCondition(kind, values)];
  if (filter.taskIds) {
    values.push(filter.taskIds);
    where.push(`id = ANY($${values.length}::uuid[])`);
  }
  if (filter.leaseOwner) {
    values.push(filter.leaseOwner);
    where.push(`lease_owner = $${values.length}`);
  }
  const { rows } = await q.query(`SELECT ${TASK_COLS} FROM soulbah.tasks WHERE ${where.join(" AND ")} ORDER BY created_at FOR UPDATE`, values);
  let n = 0;
  for (const task of rows as TaskRow[]) {
    const r = await transitionTask(q, {
      task,
      to: "BLOCKED",
      set: { blocked_reason: pauseReason(kind, reason), escalate_at: null, waiting_reason: null, lease_owner: null },
      actor,
      data: { reason: `paused:${kind}`, pause: kind, lease_owner: task.lease_owner },
    });
    if (r) n++;
  }
  return n;
}

/**
 * Motif de blocage écrit par un AGENT : s'il imite un motif réservé du Trusted Core (« STOP SOULBAH… »), il est
 * préfixé, pour qu'une levée ne relance jamais sans revue une tâche bloquée par l'agent lui-même.
 */
export function neutralizeReservedReason(reason: string): string {
  const head = reason.trimStart().toLocaleUpperCase("fr-FR");
  return Object.values(PAUSE_PREFIX).some((p) => head.startsWith(p.toLocaleUpperCase("fr-FR"))) ? `Blocage signalé par l'agent — ${reason}` : reason;
}

/**
 * Reprise après la levée : BLOCKED (par ce motif seulement) → READY ; le scheduler les relance. Seules les pauses
 * posées par le Trusted Core sont reprises : elles n'ont pas d'échéance d'escalade (escalate_at NULL), alors que
 * tout autre blocage (agent, approbation refusée, dépendance) en a une.
 */
export async function resumePausedTasks(q: Queryable, kind: PauseKind, actor: string): Promise<number> {
  const prefix = PAUSE_PREFIX[kind];
  const { rows } = await q.query(
    `SELECT ${TASK_COLS} FROM soulbah.tasks WHERE status = 'BLOCKED' AND escalate_at IS NULL AND left(coalesce(blocked_reason, ''), $1) = $2 ORDER BY created_at FOR UPDATE`,
    [prefix.length, prefix],
  );
  let n = 0;
  for (const task of rows as TaskRow[]) {
    const r = await transitionTask(q, { task, to: "READY", set: { blocked_reason: null, escalate_at: null }, actor, data: { reason: `resumed:${kind}`, pause: kind } });
    if (r) n++;
  }
  return n;
}

// --- Changements (chemin habilité : routes d'administration seulement) -------------------------------------------
export interface StateChangeContext {
  /** user:<uuid> (personne habilitée) ou console:<hôte> (commande locale). */
  actor: string;
  userId?: string | null;
  reason: string;
}

async function withStateChange<T>(ctx: StateChangeContext, fn: (q: Queryable) => Promise<T>): Promise<T> {
  try {
    return await withTransaction(async (client) => {
      // Lus par soulbah.change_actor() / soulbah.change_reason() (historique du trigger system_state_track).
      await client.query("SELECT set_config('soulbah.actor', $1, true), set_config('soulbah.change_reason', $2, true)", [ctx.actor.slice(0, 200), ctx.reason]);
      return fn(client);
    });
  } finally {
    invalidateSystemState();
  }
}

async function updateState(q: Queryable, sets: Record<string, unknown>): Promise<SystemState> {
  const cols = Object.keys(sets);
  const { rows } = await q.query(
    `UPDATE soulbah.system_state SET ${cols.map((c, i) => `${c} = $${i + 1}`).join(", ")} WHERE id = 1 RETURNING ${STATE_COLS}`,
    cols.map((c) => sets[c]),
  );
  if (rows.length !== 1) throw new Error("soulbah.system_state absente : appliquez la migration DB LOT 1");
  return normalize(rows[0] as Record<string, unknown>);
}

export interface SwitchChange {
  changed: boolean;
  from: boolean | string;
  to: boolean | string;
  state: SystemState;
  paused?: number;
  resumed?: number;
}

/** Le changement OUVRE l'interrupteur d'après l'état verrouillé, alors que l'appelant n'y était pas habilité. */
export class SwitchOpeningRefused extends Error {
  constructor(readonly name: SwitchName) {
    super(`l'état a changé : ce changement ouvre désormais « ${name} »`);
  }
}

/**
 * Interrupteur maître : valeur déjà validée (validateSwitchValue). « Ouvrir » se décide sur la ligne VERROUILLÉE
 * (FOR UPDATE), jamais sur une lecture antérieure : sans `allowOpening` (rôle super_admin + confirmation
 * renforcée vérifiés par l'appelant), une ouverture est refusée (SwitchOpeningRefused), même si l'état a changé
 * entre la vérification de la route et la transaction (course avec un autre administrateur).
 */
export async function changeSwitch(
  name: SwitchName,
  value: boolean | string,
  ctx: StateChangeContext,
  opts: { allowOpening?: boolean } = {},
): Promise<SwitchChange> {
  if (!isSwitchName(name)) throw new Error("interrupteur inconnu");
  return withStateChange(ctx, async (q) => {
    const cur = await readSystemState(q, { lock: "update" });
    const from = cur[name];
    if (from === value) return { changed: false, from, to: value, state: cur };
    if (isOpening(name, from, value) && opts.allowOpening !== true) throw new SwitchOpeningRefused(name);
    const next = await updateState(q, { [name]: value });
    const out: SwitchChange = { changed: true, from, to: value, state: next };
    // Effet réel immédiat de Computer Control : les tâches qui pilotent le bureau s'arrêtent, puis reprennent.
    if (name === "computer_control" && value === false) out.paused = await pauseLeasedTasks(q, "computer_control", ctx.reason, ctx.actor);
    if (name === "computer_control" && value === true) out.resumed = await resumePausedTasks(q, "computer_control", ctx.actor);
    await audit(
      {
        userId: ctx.userId ?? null,
        actor: ctx.actor,
        action: "system.switch_changed",
        entity: "system_state",
        data: { switch: name, from, to: value, reason: ctx.reason, opening: isOpening(name, from, value), version: next.version, paused_tasks: out.paused ?? 0, resumed_tasks: out.resumed ?? 0 },
      },
      q,
    );
    return out;
  });
}

export interface ModeChange {
  changed: boolean;
  state: SystemState;
  paused: number;
  resumed: number;
}

/** STOP SOULBAH (activation immédiate) ou levée ; tâches arrêtées / reprises dans la même transaction. */
export async function setEmergencyStop(on: boolean, ctx: StateChangeContext): Promise<ModeChange> {
  return withStateChange(ctx, async (q) => {
    const cur = await readSystemState(q, { lock: "update" });
    if (cur.emergency_stop === on) return { changed: false, state: cur, paused: 0, resumed: 0 };
    const next = await updateState(q, on ? { emergency_stop: true, emergency_stop_reason: ctx.reason } : { emergency_stop: false, emergency_stop_reason: null, emergency_stop_at: null });
    const paused = on ? await pauseLeasedTasks(q, "emergency_stop", ctx.reason, ctx.actor) : 0;
    const resumed = on ? 0 : await resumePausedTasks(q, "emergency_stop", ctx.actor);
    await audit(
      {
        userId: ctx.userId ?? null,
        actor: ctx.actor,
        action: on ? "system.emergency_stop" : "system.emergency_stop_lifted",
        entity: "system_state",
        data: { switch: "emergency_stop", from: !on, to: on, reason: ctx.reason, version: next.version, paused_tasks: paused, resumed_tasks: resumed },
      },
      q,
    );
    return { changed: true, state: next, paused, resumed };
  });
}

/** SAFE MODE (activation par tout admin) ou levée ; tâches d'écriture arrêtées / reprises. */
export async function setSafeMode(on: boolean, ctx: StateChangeContext): Promise<ModeChange> {
  return withStateChange(ctx, async (q) => {
    const cur = await readSystemState(q, { lock: "update" });
    if (cur.safe_mode === on) return { changed: false, state: cur, paused: 0, resumed: 0 };
    const next = await updateState(q, on ? { safe_mode: true, safe_mode_reason: ctx.reason } : { safe_mode: false, safe_mode_reason: null });
    const paused = on ? await pauseLeasedTasks(q, "safe_mode", ctx.reason, ctx.actor) : 0;
    const resumed = on ? 0 : await resumePausedTasks(q, "safe_mode", ctx.actor);
    await audit(
      {
        userId: ctx.userId ?? null,
        actor: ctx.actor,
        action: on ? "system.safe_mode" : "system.safe_mode_lifted",
        entity: "system_state",
        data: { switch: "safe_mode", from: !on, to: on, reason: ctx.reason, version: next.version, paused_tasks: paused, resumed_tasks: resumed },
      },
      q,
    );
    return { changed: true, state: next, paused, resumed };
  });
}

// --- Historique -----------------------------------------------------------------------------------------------
export const TRACKED_FIELDS = ["emergency_stop", "safe_mode", ...SWITCH_NAMES] as const;

export interface HistoryEntry {
  changed_at: string | Date;
  version: number;
  switch: string;
  old: unknown;
  new: unknown;
  changed_by: string;
  reason: string | null;
}

/** Une entrée par interrupteur réellement modifié dans chaque ligne d'historique (la plus récente d'abord). */
export function diffHistoryRow(row: { changed_at: string | Date; version: number | string; old_state: unknown; new_state: unknown; changed_by: string; reason: string | null }): HistoryEntry[] {
  const before = isPlainObject(row.old_state) ? row.old_state : {};
  const after = isPlainObject(row.new_state) ? row.new_state : {};
  const out: HistoryEntry[] = [];
  for (const f of TRACKED_FIELDS) {
    const o = row.old_state === null ? null : before[f];
    const n = after[f];
    if (JSON.stringify(o) === JSON.stringify(n)) continue;
    out.push({ changed_at: row.changed_at, version: Number(row.version), switch: f, old: o ?? null, new: n ?? null, changed_by: row.changed_by, reason: row.reason });
  }
  return out;
}

export async function listStateHistory(limit = 100, q: Queryable = pool): Promise<HistoryEntry[]> {
  const n = Math.max(1, Math.min(500, Math.trunc(limit)));
  const { rows } = await q.query(
    `SELECT changed_at, version, old_state, new_state, changed_by, reason FROM soulbah.system_state_history ORDER BY id DESC LIMIT ${n}`,
  );
  return (rows as Parameters<typeof diffHistoryRow>[0][]).flatMap(diffHistoryRow);
}
