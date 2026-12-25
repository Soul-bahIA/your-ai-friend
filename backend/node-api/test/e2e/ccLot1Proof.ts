// Preuve de sortie du CC LOT 1 sur la VRAIE pile locale (base de dev jetable, jamais Supabase) :
//
//   bash scripts/dev_db/dev_db.sh up            (base de dev locale, migrations, compte et clé agent de dev)
//   cd backend/node-api && npm run proof:cc01
//
// Lance node-api (port 3010, clé du Trusted Core JETABLE en variable : aucun fichier créé) et le superviseur du
// runtime V2 de l'agent (1 slot, dossier d'état temporaire, sans .env), puis :
//   1. amorce le compte de dev en super_admin (fonction d'amorçage : secret TOTP gardé en mémoire, jamais affiché) ;
//   2. lance une mission de 2 tâches longues (L1) : une seule reçoit un bail, son worker démarre ;
//   3. STOP SOULBAH par l'API d'administration → mesure jusqu'à la mort RÉELLE du processus worker (< 10 s),
//      tâche BLOCKED, aucun nouveau bail pendant le STOP, puis levée (super_admin + TOTP) → reprise ;
//   4. SAFE MODE → worker de la tâche L1 arrêté, demande d'écriture refusée (« SAFE MODE : écriture refusée »),
//      aucun bail L1 ; levée ;
//   5. interrupteur memory_write fermé puis rouvert : historique et journal d'audit (ancien, nouveau, auteur, raison).
// Nettoyage complet à la fin (rôle, second facteur, sessions, mission, état du système remis aux valeurs prudentes).
// Sortie : rapport JSON (mesures, contrôles) ; code 1 si un contrôle échoue.
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { bootstrapAdmin } from "../../src/trustedCore/bootstrap.js";
import { base32Decode, hotp, timeStep } from "../../src/trustedCore/totp.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NODE_API = path.resolve(HERE, "../..");
const ROOT = path.resolve(NODE_API, "../..");
const AGENT = path.join(ROOT, "agent");
const PORT = 3010;
const API = `http://127.0.0.1:${PORT}`;
const GOAL = "Preuve CC LOT 1 (STOP, SAFE MODE, interrupteurs)";

function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}

const devEnvFile = path.join(ROOT, ".dev_db", "dev.env");
if (!fs.existsSync(devEnvFile)) {
  console.error("Base de dev absente : bash scripts/dev_db/dev_db.sh up");
  process.exit(2);
}
const dev = parseEnv(fs.readFileSync(devEnvFile, "utf8"));
if (!/127\.0\.0\.1|localhost/.test(dev.DATABASE_URL ?? "")) {
  console.error("DATABASE_URL de dev.env ne vise pas une base locale : refus (cette preuve n'agit que sur la base jetable).");
  process.exit(2);
}
const USER = dev.DEV_LOCAL_USER_ID;
const JWT = dev.DEV_LOCAL_TOKEN;
const AGENT_KEY = dev.SOULBAH_AGENT_KEY;
const TC_KEY = randomBytes(32).toString("base64");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "soulbah-cc01-proof-"));

const checks: { ok: boolean; what: string; detail?: unknown }[] = [];
const measures: Record<string, number> = {};
function check(ok: boolean, what: string, detail?: unknown) {
  checks.push({ ok, what, ...(ok ? {} : { detail }) });
  console.log(`${ok ? "✔" : "✖"} ${what}${ok || detail === undefined ? "" : ` — ${JSON.stringify(detail).slice(0, 400)}`}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 60_000, everyMs = 200): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`délai dépassé : ${what}`);
    await sleep(everyMs);
  }
}

// --- processus ---------------------------------------------------------------------------------------------
const children: ChildProcess[] = [];
let runtimeLog = "";
function start(name: string, cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  const log = fs.createWriteStream(path.join(tmp, `${name}.log`));
  const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  child.stdout!.on("data", (b: Buffer) => {
    log.write(b);
    if (name === "runtime") runtimeLog += b.toString("utf8");
  });
  child.stderr!.on("data", (b: Buffer) => {
    log.write(b);
    if (name === "runtime") runtimeLog += b.toString("utf8");
  });
  children.push(child);
  return child;
}
function killTree(child: ChildProcess) {
  if (child.pid === undefined || child.exitCode !== null) return;
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" });
    else child.kill("SIGKILL");
  } catch {
    // déjà terminé
  }
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
/** PID du dernier worker lancé pour cette tâche (journal du superviseur). */
function workerPid(taskId: string, after = 0): number | null {
  const re = new RegExp(`Worker ${taskId.slice(0, 8)} lancé \\(PID (\\d+)`, "g");
  let m: RegExpExecArray | null;
  let pid: number | null = null;
  while ((m = re.exec(runtimeLog))) if (m.index >= after) pid = Number(m[1]);
  return pid;
}

// --- API -------------------------------------------------------------------------------------------------------
let adminToken = "";
async function api(method: string, url: string, body?: unknown, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { Authorization: `Bearer ${JWT}`, ...extra };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (adminToken && url.startsWith("/api/admin")) headers["x-admin-session"] = adminToken;
  const r = await fetch(`${API}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  return { status: r.status, json };
}
const agentApi = (method: string, url: string, body?: unknown) => api(method, url, body, { "x-agent-key": AGENT_KEY });

let secret: Buffer | null = null;
let lastStep = -1;
/** Code TOTP d'un pas jamais utilisé (anti-rejeu) : attend le pas suivant si besoin. */
async function freshCode(): Promise<string> {
  for (;;) {
    const step = timeStep(Date.now() / 1000);
    if (step > lastStep) {
      lastStep = step;
      return hotp(secret!, step);
    }
    await sleep(500);
  }
}

// --- base ---------------------------------------------------------------------------------------------------
const db = new pg.Client({ connectionString: dev.DATABASE_URL });
const q = (sql: string, values: unknown[] = []) => db.query(sql, values);
async function asTrustedCore(fn: () => Promise<unknown>) {
  await q("BEGIN");
  try {
    await q("SELECT set_config('soulbah.trusted_core', 'unlocked', true), set_config('soulbah.actor', 'console:preuve-cc01', true), set_config('soulbah.change_reason', 'nettoyage de la preuve CC LOT 1', true)");
    await fn();
    await q("COMMIT");
  } catch (e) {
    await q("ROLLBACK");
    throw e;
  }
}
async function resetState() {
  await asTrustedCore(() =>
    q(`UPDATE soulbah.system_state SET emergency_stop = false, emergency_stop_reason = NULL, emergency_stop_at = NULL, safe_mode = false,
         safe_mode_reason = NULL, memory_write = true, computer_control = true WHERE id = 1`),
  );
}
async function cleanup(sessionIds: string[]) {
  await resetState().catch(() => {});
  await asTrustedCore(async () => {
    await q("DELETE FROM soulbah.principal_roles pr USING soulbah.roles r WHERE r.id = pr.role_id AND r.rank >= 50 AND pr.principal_type = 'user' AND pr.principal_id = $1", [USER]);
  }).catch(() => {});
  await q("DELETE FROM soulbah.admin_sessions WHERE user_id = $1", [USER]).catch(() => {});
  await q("DELETE FROM soulbah.admin_credentials WHERE user_id = $1", [USER]).catch(() => {});
  if (sessionIds.length) await q("DELETE FROM soulbah.sessions WHERE id = ANY($1::uuid[])", [sessionIds]).catch(() => {});
}

async function main(): Promise<number> {
  await db.connect();
  const prior = await q("SELECT count(*)::int AS n FROM soulbah.admin_credentials WHERE user_id = $1", [USER]);
  if (prior.rows[0].n > 0) {
    console.error("Le compte de dev a déjà un second facteur inscrit : preuve refusée (elle le remplacerait).");
    return 2;
  }
  const sessionIds: string[] = [];
  try {
    await resetState();
    // 1. Amorçage (super_admin) : secret gardé en mémoire.
    const boot = await bootstrapAdmin(db, { userId: USER, role: "super_admin", actor: "console:preuve-cc01", env: { ...process.env, SOULBAH_TRUSTED_CORE_KEY: TC_KEY } });
    secret = base32Decode(boot.secretBase32);
    check(boot.roleGranted && !boot.key.created, "amorçage local : rôle super_admin attribué, clé jetable en variable (aucun fichier créé)");

    // node-api + superviseur.
    const baseEnv = { ...process.env, ...dev };
    start("node-api", process.execPath, ["--import", "tsx", "src/server.ts"], NODE_API, {
      ...baseEnv,
      PORT: String(PORT),
      HOST: "127.0.0.1",
      SOULBAH_TRUSTED_CORE_KEY: TC_KEY,
      SOULBAH_SCHEDULER_INTERVAL_SECONDS: "1",
      LOG_LEVEL: "warn",
    });
    await waitFor("node-api", async () => (await fetch(`${API}/health`).then((r) => r.ok).catch(() => false)), 60_000, 500);
    const ws = fs.mkdtempSync(path.join(tmp, "ws-"));
    const py = path.join(AGENT, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
    const supervisor = start("runtime", py, ["-m", "runtime.supervisor", "--max-slots", "1"], AGENT, {
      PYTHONUNBUFFERED: "1",
      ...process.env,
      SOULBAH_API_URL: API,
      SOULBAH_AGENT_KEY: AGENT_KEY,
      SOULBAH_ALLOWED_DIRS: ws,
      SOULBAH_PERMISSION_MODE: "auto",
      SOULBAH_APPROVAL_MODE: "console",
      SOULBAH_RUNTIME_DIR: path.join(tmp, "runtime"),
      SOULBAH_POLL_INTERVAL: "1",
      SOULBAH_NO_DOTENV: "1",
      PYTHONUTF8: "1",
    });
    await waitFor("runtime enregistré", async () => /enregistré/.test(runtimeLog), 60_000, 300);

    // 2. Mission : deux tâches longues L1, un seul slot.
    const longStep = { type: "wait", seconds: 300 };
    const plan = {
      nodes: [
        { key: "longue_a", title: "Tâche longue A", role: "coder", security_level: "L1", spec: { steps: [longStep] } },
        { key: "longue_b", title: "Tâche longue B", role: "coder", security_level: "L1", spec: { steps: [longStep] } },
      ],
      edges: [],
    };
    const created = await api("POST", "/api/v2/sessions", { goal: GOAL, plan });
    check(created.status === 201, "mission créée (plan de 2 tâches L1)", created);
    const sid = (created.json.session as { id: string }).id;
    sessionIds.push(sid);
    const approved = await api("POST", `/api/v2/sessions/${sid}/approve`);
    check(approved.status === 200, "mission approuvée (RUNNING)", approved);
    const running = await waitFor("une tâche RUNNING avec son worker", async () => {
      const r = await q("SELECT id, attempt FROM soulbah.tasks WHERE session_id = $1 AND status = 'RUNNING'", [sid]);
      const t = r.rows[0] as { id: string; attempt: number } | undefined;
      return t && workerPid(t.id) && alive(workerPid(t.id)!) ? t : null;
    });
    const pid1 = workerPid(running.id)!;
    check(alive(pid1), `worker réel en cours d'exécution (PID ${pid1})`);

    // Session d'administration.
    const opened = await api("POST", "/api/admin/session", { code: await freshCode() });
    check(opened.status === 201, "session d'administration ouverte par code TOTP", opened);
    adminToken = String(opened.json.token ?? "");

    // 3. STOP SOULBAH.
    const t0 = Date.now();
    const stop = await api("POST", "/api/admin/stop", { reason: "preuve CC LOT 1 : arrêt d'urgence pendant une mission" });
    measures.stop_api_ms = Date.now() - t0;
    check(stop.status === 200 && stop.json.stopped_tasks === 1, "STOP accepté sans code (immédiat), 1 tâche arrêtée", stop);
    await waitFor("worker mort", async () => !alive(pid1), 15_000, 100).catch(() => null);
    measures.stop_to_worker_dead_ms = Date.now() - t0;
    check(!alive(pid1) && measures.stop_to_worker_dead_ms < 10_000, `worker RÉELLEMENT arrêté en ${(measures.stop_to_worker_dead_ms / 1000).toFixed(2)} s (< 10 s)`);
    const blocked = await q("SELECT status, blocked_reason, lease_owner FROM soulbah.tasks WHERE id = $1", [running.id]);
    check(blocked.rows[0].status === "BLOCKED" && String(blocked.rows[0].blocked_reason).startsWith("STOP SOULBAH") && blocked.rows[0].lease_owner === null,
      "tâche BLOCKED « STOP SOULBAH : … », bail libéré", blocked.rows[0]);
    await sleep(6_000);
    const leasedDuringStop = await q("SELECT count(*)::int AS n FROM soulbah.tasks WHERE session_id = $1 AND status IN ('RUNNING', 'WAITING')", [sid]);
    const otherReady = await q("SELECT status FROM soulbah.tasks WHERE session_id = $1 AND id <> $2", [sid, running.id]);
    check(leasedDuringStop.rows[0].n === 0 && otherReady.rows[0].status === "READY", "6 s de STOP : aucun nouveau bail (l'autre tâche reste READY)", { leased: leasedDuringStop.rows[0].n, other: otherReady.rows[0].status });
    check(supervisor.exitCode === null && /STOP SOULBAH/.test(runtimeLog), "le superviseur reste vivant pendant le STOP (il a lu l'état et journalisé l'arrêt)");
    // La session ouverte par code vaut 5 min de confirmation renforcée : on la fait expirer (temps simulé en base)
    // pour prouver qu'une levée sans code frais est refusée.
    await q("UPDATE soulbah.admin_sessions SET step_up_at = now() - interval '10 minutes' WHERE user_id = $1 AND revoked_at IS NULL", [USER]);
    const liftNoCode = await api("POST", "/api/admin/stop/lift", { reason: "levée sans code" });
    check(liftNoCode.status === 403 && liftNoCode.json.step_up_required === true, "levée sans code TOTP refusée (confirmation renforcée)", liftNoCode);
    const lift = await api("POST", "/api/admin/stop/lift", { reason: "preuve : incident clos", totp_code: await freshCode() });
    check(lift.status === 200 && Number(lift.json.resumed_tasks) >= 1, "STOP levé (super_admin + TOTP), tâches reprises", lift);
    const resumed = await waitFor("reprise : un worker relancé", async () => {
      const r = await q("SELECT id FROM soulbah.tasks WHERE session_id = $1 AND status = 'RUNNING'", [sid]);
      const t = r.rows[0] as { id: string } | undefined;
      const p = t ? workerPid(t.id) : null;
      return t && p && p !== pid1 && alive(p) ? { id: t.id, pid: p } : null;
    }, 30_000, 300);
    check(alive(resumed.pid), `après la levée : nouveau bail et nouveau worker (PID ${resumed.pid})`);

    // 4. SAFE MODE.
    const t1 = Date.now();
    const safe = await api("POST", "/api/admin/safe-mode", { reason: "preuve CC LOT 1 : lecture seule" });
    check(safe.status === 200, "SAFE MODE activé (sans code)", safe);
    await waitFor("worker L1 arrêté", async () => !alive(resumed.pid), 15_000, 100).catch(() => null);
    measures.safe_mode_to_worker_dead_ms = Date.now() - t1;
    check(!alive(resumed.pid) && measures.safe_mode_to_worker_dead_ms < 10_000, `SAFE MODE : worker de la tâche L1 arrêté en ${(measures.safe_mode_to_worker_dead_ms / 1000).toFixed(2)} s`);
    const write = await agentApi("POST", "/api/v2/approvals/request", { tool: "write_file", level: "L2", payload: { type: "write_file", path: path.join(ws, "x.txt"), content: "x" }, summary: "écriture pendant SAFE MODE" });
    check(write.status === 403 && String(write.json.reason).includes("SAFE MODE : écriture refusée"), "demande d'écriture refusée : « SAFE MODE : écriture refusée »", write);
    await sleep(4_000);
    const l1Leased = await q("SELECT count(*)::int AS n FROM soulbah.tasks WHERE session_id = $1 AND status IN ('RUNNING', 'WAITING')", [sid]);
    check(l1Leased.rows[0].n === 0, "SAFE MODE : aucune tâche L1 ne reçoit de bail");
    const read = await api("GET", "/api/system/state");
    check(read.status === 200 && read.json.safe_mode === true, "lecture permise pendant SAFE MODE (état du système)");
    const liftSafe = await api("POST", "/api/admin/safe-mode/lift", { reason: "preuve : fin de la lecture seule" });
    check(liftSafe.status === 200, "SAFE MODE levé (confirmation renforcée encore valable < 5 min)", liftSafe);

    // 5. Interrupteur audité.
    const seq0 = Number((await q("SELECT coalesce(max(seq), 0) AS s FROM soulbah.audit_logs")).rows[0].s);
    const close = await api("PATCH", "/api/admin/system/switches/memory_write", { value: false, reason: "preuve : gel de la mémoire" });
    check(close.status === 200 && close.json.changed === true && close.json.opening === false, "memory_write fermé par l'API (raison, sans code : plus prudent)", close);
    const reopen = await api("PATCH", "/api/admin/system/switches/memory_write", { value: true, reason: "preuve : mémoire rouverte" });
    check(reopen.status === 200 && reopen.json.opening === true, "memory_write rouvert (ouverture : super_admin + confirmation)", reopen);
    const hist = await api("GET", "/api/admin/system/history?limit=10");
    const entries = (hist.json.entries ?? []) as { switch: string; old: unknown; new: unknown; changed_by: string; reason: string }[];
    const closed = entries.find((e) => e.switch === "memory_write" && e.old === true && e.new === false);
    check(!!closed && closed.changed_by === `user:${USER}` && closed.reason === "preuve : gel de la mémoire", "historique : ancien true, nouveau false, auteur, raison", closed ?? entries.slice(0, 3));
    const audits = await q("SELECT action, actor, data FROM soulbah.audit_logs WHERE seq > $1 AND action = 'system.switch_changed' ORDER BY seq", [seq0]);
    const a0 = audits.rows[0] as { actor: string; data: Record<string, unknown> } | undefined;
    check(audits.rows.length === 2 && a0?.actor === `user:${USER}` && a0.data.from === true && a0.data.to === false && a0.data.reason === "preuve : gel de la mémoire",
      "journal d'audit chaîné : 2 entrées system.switch_changed (ancien, nouveau, auteur, raison)", audits.rows);
    const chain = await api("GET", "/api/v2/audit/verify");
    check(chain.status === 200 && chain.json.ok === true, "chaîne d'audit intègre", chain.json);

    await api("POST", `/api/v2/sessions/${sid}/cancel`);
    await api("DELETE", "/api/admin/session");
  } catch (e) {
    check(false, "exécution de la preuve", (e as Error).message);
  } finally {
    for (const c of children.reverse()) killTree(c);
    await cleanup(sessionIds).catch((e) => console.error("nettoyage :", (e as Error).message));
    await db.end().catch(() => {});
  }
  const failed = checks.filter((c) => !c.ok);
  const report = { lot: "CC LOT 1", at: new Date().toISOString(), measures, checks: checks.length, failed: failed.length, logs: tmp };
  fs.writeFileSync(path.join(tmp, "report.json"), JSON.stringify({ ...report, details: checks }, null, 2));
  console.log(`\n${JSON.stringify(report, null, 2)}`);
  return failed.length ? 1 : 0;
}

main().then((code) => process.exit(code));
