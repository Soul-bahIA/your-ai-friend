// Trusted Core (CC LOT 1) — tableau de santé : base (latence), python-ia (/health), serveurs de modèles (via
// python-ia : /v2/models et /v2/resources), runtimes (en ligne, dernier contact), scheduler (dernier passage),
// état du système. Chaque relevé est écrit dans soulbah.system_health (une ligne par composant, DB LOT 1).
import { pool, type Queryable } from "../db.js";
import { config } from "../config.js";
import { iaHeadersWithPolicy, modelsStatus, resourcesStatus } from "../clients/iaClient.js";
import { currentSettings } from "../lib/soulbahSettings.js";
import { schedulerHeartbeat } from "../v2/scheduler/scheduler.js";
import { getSystemState, publicState } from "./systemState.js";
import { logger } from "../lib/logger.js";

export type HealthStatus = "healthy" | "degraded" | "down" | "unknown";
export interface ComponentHealth {
  component: string;
  status: HealthStatus;
  detail: Record<string, unknown>;
}

/** Un runtime est « en ligne » s'il s'est manifesté depuis moins de 2 baux (au moins 60 s). */
export function runtimeOnlineWindowMs(): number {
  return Math.max(60_000, 2 * config.v2LeaseSeconds * 1000);
}

/** Le scheduler est sain s'il est passé depuis moins de 3 intervalles (au moins 30 s). */
export function schedulerStaleAfterMs(): number {
  return Math.max(30_000, 3 * config.schedulerIntervalSeconds * 1000);
}

async function probeDb(q: Queryable): Promise<ComponentHealth> {
  const t0 = performance.now();
  try {
    await q.query("SELECT 1");
    const ms = Math.round((performance.now() - t0) * 10) / 10;
    return { component: "db", status: ms > 1000 ? "degraded" : "healthy", detail: { latency_ms: ms } };
  } catch (e) {
    return { component: "db", status: "down", detail: { error: (e as Error).message.slice(0, 200) } };
  }
}

/** GET court (3 s) ; jamais d'exception. */
async function probe(url: string, headers: Record<string, string>, timeoutMs: number): Promise<{ ok: true; status: number } | { ok: false; error: string }> {
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    await r.body?.cancel().catch(() => {});
    return { ok: true, status: r.status };
  } catch (e) {
    return { ok: false, error: (e as Error).name === "TimeoutError" ? "délai dépassé" : "injoignable" };
  }
}

async function probePythonIa(): Promise<ComponentHealth> {
  const t0 = performance.now();
  const r = await probe(`${config.iaServiceUrl}/health`, await iaHeadersWithPolicy(), 3_000);
  const ms = Math.round((performance.now() - t0) * 10) / 10;
  if (!r.ok) return { component: "model_router", status: "down", detail: { url_reachable: false, error: r.error, latency_ms: ms } };
  return { component: "model_router", status: r.status < 300 ? "healthy" : "degraded", detail: { http_status: r.status, latency_ms: ms } };
}

async function probeModelServers(): Promise<ComponentHealth> {
  const [models, resources] = await Promise.all([modelsStatus(3_000), resourcesStatus(3_000)]);
  if (!models && !resources) return { component: "model_servers", status: "unknown", detail: { reason: "python-ia injoignable" } };
  const inference = Array.isArray(resources?.inference) ? (resources!.inference as Record<string, unknown>[]) : [];
  const servers = inference.map((g) => ({ key: g.key ?? null, url: g.url ?? null, capacity: g.capacity ?? null, active: g.active ?? null, waiting: g.waiting ?? null, rejected_busy: g.rejected_busy ?? null }));
  const reasoning = models?.reasoning_available === true;
  return {
    component: "model_servers",
    status: reasoning ? "healthy" : models ? "degraded" : "unknown",
    detail: {
      mode: models?.mode ?? null,
      reasoning_available: models?.reasoning_available ?? null,
      vision_available: models?.vision_available ?? null,
      local_configured: models?.local_configured ?? null,
      blocked_by_mode: models?.blocked_by_mode ?? {},
      servers,
      memory: resources?.memory ?? null,
    },
  };
}

async function probeRuntimes(q: Queryable, now: Date): Promise<ComponentHealth> {
  const { rows } = await q.query(
    `SELECT id, user_id, hostname, version, status, max_slots, last_seen_at FROM soulbah.runtimes ORDER BY last_seen_at DESC NULLS LAST LIMIT 50`,
  );
  const window = runtimeOnlineWindowMs();
  const list = (rows as { id: string; hostname: string | null; version: string | null; status: string; max_slots: number; last_seen_at: string | Date | null }[]).map((r) => {
    const seen = r.last_seen_at ? new Date(r.last_seen_at).getTime() : null;
    return { id: r.id, hostname: r.hostname, version: r.version, declared_status: r.status, max_slots: r.max_slots, last_seen_at: r.last_seen_at, online: seen !== null && now.getTime() - seen < window };
  });
  const online = list.filter((r) => r.online).length;
  return { component: "workers", status: list.length === 0 ? "unknown" : online > 0 ? "healthy" : "down", detail: { online, total: list.length, online_window_s: window / 1000, runtimes: list } };
}

function schedulerHealth(now: Date): ComponentHealth {
  const hb = schedulerHeartbeat();
  if (!hb) return { component: "orchestrator", status: "unknown", detail: { last_tick_at: null, reason: "aucun passage du scheduler depuis le démarrage de ce processus" } };
  const age = now.getTime() - hb.at.getTime();
  return {
    component: "orchestrator",
    status: age <= schedulerStaleAfterMs() ? "healthy" : "degraded",
    detail: { last_tick_at: hb.at.toISOString(), age_s: Math.round(age / 1000), stopped: hb.report.stopped === true, last_report: hb.report },
  };
}

async function coreHealth(): Promise<ComponentHealth> {
  try {
    const s = await getSystemState();
    const view = publicState(s, currentSettings());
    return { component: "core", status: s.emergency_stop ? "down" : s.safe_mode ? "degraded" : "healthy", detail: view as unknown as Record<string, unknown> };
  } catch (e) {
    return { component: "core", status: "unknown", detail: { error: (e as Error).message.slice(0, 200) } };
  }
}

/** Relevé complet ; chaque composant est écrit dans soulbah.system_health (échec d'écriture : journalisé). */
export async function collectHealth(q: Queryable = pool, now = new Date()) {
  const db = await probeDb(q);
  const [ia, servers, core] = await Promise.all([probePythonIa(), probeModelServers(), coreHealth()]);
  const workers = db.status === "down" ? { component: "workers", status: "unknown" as HealthStatus, detail: { reason: "base injoignable" } } : await probeRuntimes(q, now);
  const components: ComponentHealth[] = [db, ia, servers, workers, schedulerHealth(now), core];
  if (db.status !== "down") {
    for (const c of components) {
      try {
        await q.query(
          `INSERT INTO soulbah.system_health (component, status, detail, checked_at) VALUES ($1, $2, $3::jsonb, $4)
           ON CONFLICT (component) DO UPDATE SET status = EXCLUDED.status, detail = EXCLUDED.detail, checked_at = EXCLUDED.checked_at`,
          [c.component, c.status, JSON.stringify(c.detail), now],
        );
      } catch (e) {
        logger.warn({ component: c.component, err: (e as Error).message }, "santé : relevé non enregistré");
      }
    }
  }
  const worst: HealthStatus = components.some((c) => c.status === "down") ? "down" : components.some((c) => c.status === "degraded" || c.status === "unknown") ? "degraded" : "healthy";
  return { status: worst, checked_at: now.toISOString(), components };
}
