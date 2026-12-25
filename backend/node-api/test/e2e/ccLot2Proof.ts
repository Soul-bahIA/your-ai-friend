// Preuve de sortie du CC LOT 2 sur la VRAIE pile locale (base de dev jetable, jamais Supabase) et le VRAI
// projet 224Connect (Desktop\224), en lecture seule :
//
//   bash scripts/dev_db/dev_db.sh up
//   cd backend/node-api && npm run proof:cc02 [-- --location "C:\chemin\du\projet"]
//
// Lance node-api (port 3011, clé du Trusted Core JETABLE en variable) avec un préchargement qui TRACE chaque accès
// disque par chemin du processus (fsTrace.cjs : ouverture, lecture, listage, métadonnées, liens) sous le dossier
// du projet, puis :
//   1. amorce le compte de dev en super_admin (secret TOTP en mémoire), ouvre une session d'administration ;
//   2. enregistre le dossier comme dépôt du projet 224connect (lecture seule forcée), environnement LOCAL ;
//   3. lance l'analyse (baseline : version, composants, dépendances, migrations, routes) ;
//   4. vérifie sur la TRACE du processus qu'AUCUN chemin exclu (secrets : .env*, clés, identifiants, dossiers
//      d'outils .claude/.copilot/.local/.vscode…) n'a été ouvert, lu, listé ni même interrogé ; que les éléments
//      de secrets présents (repérés par leur NOM, par ce script, sans ouverture) ont bien été écartés ;
//   5. fiche projet lue comme le Control Center la lit ; STOP → analyse refusée (423) ; clé agent refusée ;
//      audit (enregistrement, environnement, analyse) sans contenu.
// Le dépôt, l'environnement LOCAL et la baseline RESTENT dans la base de dev (fiche visible dans le Control
// Center) ; le rôle, le second facteur et les sessions de la preuve sont retirés. Code 1 si un contrôle échoue.
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { bootstrapAdmin } from "../../src/trustedCore/bootstrap.js";
import { base32Decode, hotp, timeStep } from "../../src/trustedCore/totp.js";
import { ExclusionList } from "../../src/projects/exclusions.js";
import { retireRepositories } from "../helpers/retireRepositories.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NODE_API = path.resolve(HERE, "../..");
const ROOT = path.resolve(NODE_API, "../..");
const PORT = 3011;
const API = `http://127.0.0.1:${PORT}`;
const SLUG = "224connect";
const REPO_NAME = "224connect-local";

function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}

const argLoc = process.argv.indexOf("--location");
const LOCATION = path.resolve(argLoc > 0 ? process.argv[argLoc + 1] : path.join(os.homedir(), "Desktop", "224"));
if (!fs.existsSync(LOCATION) || !fs.statSync(LOCATION).isDirectory()) {
  console.error(`Dossier du projet introuvable : ${LOCATION} (--location pour en indiquer un autre)`);
  process.exit(2);
}
const REAL_LOCATION = fs.realpathSync.native(LOCATION);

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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "soulbah-cc02-proof-"));
const TRACE = path.join(tmp, "fs-trace.jsonl");

const checks: { ok: boolean; what: string; detail?: unknown }[] = [];
const measures: Record<string, number> = {};
function check(ok: boolean, what: string, detail?: unknown) {
  checks.push({ ok, what, ...(ok ? {} : { detail }) });
  console.log(`${ok ? "✔" : "✖"} ${what}${ok || detail === undefined ? "" : ` — ${JSON.stringify(detail).slice(0, 600)}`}`);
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
function start(name: string, cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  const log = fs.createWriteStream(path.join(tmp, `${name}.log`));
  const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  child.stdout!.on("data", (b: Buffer) => log.write(b));
  child.stderr!.on("data", (b: Buffer) => log.write(b));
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
  return { status: r.status, json, text };
}

let secret: Buffer | null = null;
let lastStep = -1;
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
    await q("SELECT set_config('soulbah.trusted_core', 'unlocked', true), set_config('soulbah.actor', 'console:preuve-cc02', true), set_config('soulbah.change_reason', 'preuve CC LOT 2', true)");
    await fn();
    await q("COMMIT");
  } catch (e) {
    await q("ROLLBACK");
    throw e;
  }
}
async function resetStop() {
  await asTrustedCore(() => q("UPDATE soulbah.system_state SET emergency_stop = false, emergency_stop_reason = NULL, emergency_stop_at = NULL WHERE id = 1"));
}
async function cleanupAdmin() {
  await resetStop().catch(() => {});
  await asTrustedCore(() =>
    q("DELETE FROM soulbah.principal_roles pr USING soulbah.roles r WHERE r.id = pr.role_id AND r.rank >= 50 AND pr.principal_type = 'user' AND pr.principal_id = $1", [USER]),
  ).catch(() => {});
  await q("DELETE FROM soulbah.admin_sessions WHERE user_id = $1", [USER]).catch(() => {});
  await q("DELETE FROM soulbah.admin_credentials WHERE user_id = $1", [USER]).catch(() => {});
}

/** Lancements de processus tracés (toute la vie du processus node-api). */
function readSpawns(): { fn: string; cmd: string }[] {
  if (!fs.existsSync(TRACE)) return [];
  return fs
    .readFileSync(TRACE, "utf8")
    .split("\n")
    .filter((l) => l.includes('"op":"spawn"'))
    .map((l) => JSON.parse(l) as { fn: string; cmd: string });
}

/**
 * Noms qui ressemblent à des secrets, repérés par une liste INDÉPENDANTE de celle du lecteur (sinon un trou des
 * motifs passerait inaperçu) : ce que l'œil humain jugerait sensible.
 */
const INDEPENDENT_SECRET_NAME = /^\.env|\.env$|\.(pem|key|p12|pfx|jks|keystore|ppk|kdbx|sqlite3?|db|tfstate|tfvars|rtf|docx?)$|^id_(rsa|dsa|ecdsa|ed25519)|credential|secret|passw|apikey|api[-_]key|token|^\.(claude|copilot|local|cursor|vscode|vscode-shared|idea|ssh|gnupg|aws|azure|gcloud|kube|docker|config|supabase|vercel|netlify|firebase|data|soulbah|git|npmrc|pypirc|netrc|git-credentials|pgpass)$|service-?account|google-services/i;

/** Trace du processus node-api : accès sous le dossier du projet, en chemins relatifs POSIX. */
function readTrace(): { op: string; rel: string }[] {
  if (!fs.existsSync(TRACE)) return [];
  const rootN = REAL_LOCATION.toLowerCase();
  const out: { op: string; rel: string }[] = [];
  for (const line of fs.readFileSync(TRACE, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const e = JSON.parse(line) as { op: string; path?: string };
    if (!e.path) continue;
    const abs = path.resolve(e.path);
    // Chemin saisi (LOCATION) ou chemin réel : les deux désignent le projet.
    const base = abs.toLowerCase().startsWith(rootN) ? REAL_LOCATION : LOCATION;
    out.push({ op: e.op, rel: path.relative(base, abs).split(path.sep).join("/") });
  }
  return out;
}

async function main(): Promise<number> {
  await db.connect();
  const prior = await q("SELECT count(*)::int AS n FROM soulbah.admin_credentials WHERE user_id = $1", [USER]);
  if (prior.rows[0].n > 0) {
    console.error("Le compte de dev a déjà un second facteur inscrit : preuve refusée (elle le remplacerait).");
    return 2;
  }
  const project = await q("SELECT id FROM soulbah.projects WHERE slug = $1", [SLUG]);
  if (!project.rows.length) {
    console.error(`Projet ${SLUG} absent de la base de dev (graine DB LOT 2) : bash scripts/dev_db/dev_db.sh up`);
    return 2;
  }
  const projectId = String(project.rows[0].id);
  // Éléments de secrets présents à la racine et un niveau plus bas, repérés par leur NOM (listage seul, aucune
  // ouverture) : ils serviront à vérifier qu'ils ont été écartés.
  const probe = new ExclusionList();
  const secretNames: string[] = [];
  const independentMisses: string[] = [];
  const consider = (rel: string, name: string, isDir: boolean) => {
    const hit = probe.match(rel, { isDirectory: isDir })?.kind === "secret";
    if (hit) secretNames.push(rel);
    // Un nom jugé sensible par la liste indépendante mais NON exclu (et pas du code source) serait un trou.
    else if (INDEPENDENT_SECRET_NAME.test(name) && !probe.match(rel, { isDirectory: isDir }) && !/\.(ts|tsx|js|jsx|mjs|cjs|py|sql|md|css|html|vue|svelte)$/i.test(name)) independentMisses.push(rel);
    return hit;
  };
  for (const e of fs.readdirSync(REAL_LOCATION, { withFileTypes: true })) {
    if (consider(e.name, e.name, e.isDirectory())) continue;
    if (e.isDirectory() && !probe.match(e.name, { isDirectory: true })) {
      for (const c of fs.readdirSync(path.join(REAL_LOCATION, e.name), { withFileTypes: true })) consider(`${e.name}/${c.name}`, c.name, c.isDirectory());
    }
  }
  console.log(`Projet : ${REAL_LOCATION}\nÉléments de secrets repérés par leur nom (jamais ouverts) : ${secretNames.join(", ") || "aucun"}`);
  check(independentMisses.length === 0, "liste indépendante : aucun nom sensible (racine et 1er niveau) laissé hors des exclusions", independentMisses);

  const seq0 = Number((await q("SELECT coalesce(max(seq), 0) AS s FROM soulbah.audit_logs")).rows[0].s);
  try {
    await resetStop();
    // Rejouable : l'enregistrement précédent de la preuve est retiré (base de dev) ; un dépôt qui a un historique
    // d'indexation (journal en ajout seul, LOT 3) est archivé au lieu d'être supprimé.
    for (const t of ["project_dependencies", "project_components", "project_versions", "project_environments"]) {
      await q(`DELETE FROM soulbah.${t} WHERE project_id = $1`, [projectId]);
    }
    await retireRepositories({ query: q }, projectId);
    const boot = await bootstrapAdmin(db, { userId: USER, role: "super_admin", actor: "console:preuve-cc02", env: { ...process.env, SOULBAH_TRUSTED_CORE_KEY: TC_KEY } });
    secret = base32Decode(boot.secretBase32);
    check(boot.roleGranted && !boot.key.created, "amorçage local : rôle super_admin, clé jetable en variable (aucun fichier créé)");

    start("node-api", process.execPath, ["--require", path.join(HERE, "fsTrace.cjs"), "--import", "tsx", "src/server.ts"], NODE_API, {
      ...process.env,
      ...dev,
      PORT: String(PORT),
      HOST: "127.0.0.1",
      SOULBAH_TRUSTED_CORE_KEY: TC_KEY,
      SOULBAH_FS_TRACE: TRACE,
      SOULBAH_FS_TRACE_ROOT: REAL_LOCATION,
      LOG_LEVEL: "warn",
    });
    await waitFor("node-api", async () => (await fetch(`${API}/health`).then((r) => r.ok).catch(() => false)), 60_000, 500);
    const traceAtBoot = readTrace().length;
    check(fs.existsSync(TRACE), "trace des accès disque active dans le processus node-api");

    const opened = await api("POST", "/api/admin/session", { code: await freshCode() });
    check(opened.status === 201, "session d'administration ouverte par code TOTP", opened.json);
    adminToken = String(opened.json.token ?? "");

    const viaAgent = await api("GET", "/api/admin/projects", undefined, { "x-agent-key": AGENT_KEY });
    check(viaAgent.status === 403, "clé agent refusée sur le registre des projets (403)", viaAgent.json);

    // 2. Enregistrement en lecture seule + environnement LOCAL.
    const add = await api("POST", `/api/admin/projects/${SLUG}/repositories`, { name: REPO_NAME, location: LOCATION, reason: "preuve CC LOT 2 : 224Connect en lecture seule" });
    const repo = add.json.repository as { access?: string; location?: string; vcs?: string } | undefined;
    check(add.status === 201 && repo?.access === "read_only", `dépôt enregistré en LECTURE SEULE (vcs : ${repo?.vcs ?? "?"})`, add.json);
    const tryWrite = await api("POST", `/api/admin/projects/${SLUG}/repositories`, { name: "ecriture", location: LOCATION, access: "read_write", reason: "tentative d'accès en écriture" });
    check(tryWrite.status === 400, "accès en écriture impossible à demander (champ refusé)", tryWrite.json);
    const tooBroad = await api("POST", `/api/admin/projects/${SLUG}/repositories`, { name: "bureau", location: path.dirname(REAL_LOCATION), reason: "tentative trop large" });
    check(tooBroad.status === 400, `emplacement trop large refusé (${path.basename(path.dirname(REAL_LOCATION))})`, tooBroad.json);
    const env = await api("PUT", `/api/admin/projects/${SLUG}/environments/LOCAL`, { base_url: null, is_active: true, reason: "preuve CC LOT 2 : poste de développement" });
    check(env.status === 200, "environnement LOCAL enregistré (audité)", env.json);

    // 3. Analyse.
    const spawnsBefore = readSpawns().length;
    const t0 = Date.now();
    const scan = await api("POST", `/api/admin/projects/${SLUG}/scan`, {});
    measures.scan_ms = Date.now() - t0;
    check(scan.status === 200, `analyse terminée en ${measures.scan_ms} ms`, scan.json);
    const spawned = readSpawns().slice(spawnsBefore);
    check(spawned.length === 0, "aucun processus lancé pendant l'analyse (ni git ni autre : la configuration du projet n'est jamais exécutée)", spawned);
    const r0 = ((scan.json.repositories ?? []) as { baseline: Record<string, unknown>; opened: string[]; files_opened: number }[])[0];
    const b = (r0?.baseline ?? {}) as {
      version: string | null;
      components: { key: string; kind: string; frameworks: string[] }[];
      dependencies: { total: number };
      migrations: { dir: string; count: number }[];
      routes: unknown[];
      files: { total: number };
      reader: { opened: number; excluded: { secret: number; noise: number; repository: number }; secret_samples: string[]; hardlink_samples?: string[]; skipped?: { hardlinks: number }; truncated: boolean };
    };
    measures.files_in_scope = b.files?.total ?? 0;
    measures.files_opened = r0?.files_opened ?? 0;
    measures.secret_excluded = b.reader?.excluded.secret ?? 0;
    measures.noise_excluded = b.reader?.excluded.noise ?? 0;
    measures.components = b.components?.length ?? 0;
    measures.dependencies = b.dependencies?.total ?? 0;
    measures.migration_files = (b.migrations ?? []).reduce((n, m) => n + m.count, 0);
    measures.routes = b.routes?.length ?? 0;
    measures.skipped_hardlinks = b.reader?.skipped?.hardlinks ?? 0;
    check(measures.components > 0 && measures.dependencies > 0, `baseline : ${measures.components} composant(s) (${(b.components ?? []).map((c) => `${c.key}:${c.kind}`).join(", ")}), ${measures.dependencies} dépendance(s)`);
    check(measures.routes > 0, `baseline : ${measures.routes} route(s) relevée(s), ${measures.migration_files} fichier(s) de migration dans ${(b.migrations ?? []).length} dossier(s)`);

    // 4. AUCUN chemin exclu touché : trace du processus + journal du lecteur.
    const trace = readTrace();
    measures.trace_events = trace.length - traceAtBoot;
    const repoPatterns = ((await q("SELECT excluded_patterns FROM soulbah.project_repositories WHERE project_id = $1 AND name = $2", [projectId, REPO_NAME])).rows[0]?.excluded_patterns ?? []) as string[];
    const exclusions = new ExclusionList(repoPatterns);
    const touchedExcluded = trace.filter((t) => t.rel && !t.rel.startsWith("..") && exclusions.match(t.rel));
    const reads = trace.filter((t) => /readFile|open|createReadStream/i.test(t.op));
    measures.trace_reads = reads.length;
    check(trace.length > 0 && reads.length === (r0?.files_opened ?? -1), `trace : ${trace.length} accès sous le projet, dont ${reads.length} lecture(s) = ${r0?.files_opened} fichier(s) déclarés lus par le lecteur`, { reads: reads.length, declared: r0?.files_opened });
    check(touchedExcluded.length === 0, "AUCUN chemin exclu ouvert, lu, listé ni interrogé par le processus (trace fs)", touchedExcluded.slice(0, 20));
    const opened2 = (r0?.opened ?? []).filter((o) => exclusions.match(o));
    check(opened2.length === 0, "journal du lecteur : aucun fichier exclu dans la liste des fichiers lus", opened2.slice(0, 20));
    const secretTouched = secretNames.filter((s) => trace.some((t) => t.rel.toLowerCase() === s.toLowerCase() || t.rel.toLowerCase().startsWith(`${s.toLowerCase()}/`)));
    check(secretTouched.length === 0, `éléments de secrets présents (${secretNames.length}) jamais touchés : ${secretNames.join(", ")}`, secretTouched);
    const samples = (b.reader?.secret_samples ?? []).map((s) => s.toLowerCase());
    const notReported = secretNames.filter((s) => !samples.includes(s.toLowerCase()));
    check(notReported.length === 0 || (b.reader?.secret_samples.length ?? 0) >= 25, "chaque élément de secret repéré figure parmi les écartés du rapport (noms seulement)", notReported);
    // Fichiers à liens physiques multiples : comptés et nommés dans la fiche, JAMAIS ouverts (l'autre nom du
    // même fichier, hors du projet ou exclu, pourrait être un secret).
    const hardlinked = (b.reader?.hardlink_samples ?? []).map((s) => s.toLowerCase());
    const hardlinkOpened = reads.filter((t) => hardlinked.includes(t.rel.toLowerCase()));
    check(
      hardlinkOpened.length === 0 && hardlinked.length === Math.min(measures.skipped_hardlinks, 25),
      `liens physiques multiples : ${measures.skipped_hardlinks} fichier(s) non lu(s), nommés dans la fiche, aucun ouvert (trace)`,
      hardlinkOpened,
    );
    const content = JSON.stringify(scan.json);
    check(!/BEGIN [A-Z ]*PRIVATE KEY|sk-[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/.test(content), "réponse d'analyse sans motif de secret (clé privée, clé d'API, JWT)");

    // 5. Fiche projet (comme le Control Center), STOP, audit.
    const sheet = await api("GET", `/api/admin/projects/${SLUG}`);
    const sh = sheet.json as { environments?: { environment_name: string; configured: boolean }[]; repositories?: { access: string; baseline: unknown }[]; components?: unknown[]; dependencies?: unknown[] };
    check(
      sheet.status === 200 && sh.repositories?.[0]?.access === "read_only" && !!sh.repositories?.[0]?.baseline && (sh.components?.length ?? 0) === measures.components,
      `fiche projet : ${sh.environments?.length} environnements (LOCAL configuré), dépôt en lecture seule avec baseline, ${sh.components?.length} composant(s), ${sh.dependencies?.length} dépendance(s)`,
      sheet.json,
    );
    check(sh.environments?.map((e) => e.environment_name).join(",") === "LOCAL,DEV,TEST,STAGING,PRODUCTION" && sh.environments?.[0]?.configured === true, "environnements LOCAL → PRODUCTION dans la fiche");
    const list = await api("GET", "/api/admin/projects");
    const item = ((list.json.projects ?? []) as { slug: string; last_scan: { components: number } | null }[]).find((p) => p.slug === SLUG);
    check(item?.last_scan?.components === measures.components, "liste des projets : dernière analyse visible");

    const stop = await api("POST", "/api/admin/stop", { reason: "preuve CC LOT 2 : analyse pendant un STOP" });
    check(stop.status === 200, "STOP SOULBAH déclenché", stop.json);
    const beforeStopScan = readTrace().length;
    const refused = await api("POST", `/api/admin/projects/${SLUG}/scan`, {});
    check(refused.status === 423, "STOP : analyse refusée (423)", refused.json);
    check(readTrace().length === beforeStopScan, "STOP : aucun accès disque au projet pendant le refus");
    const lift = await api("POST", "/api/admin/stop/lift", { reason: "preuve CC LOT 2 : reprise", totp_code: await freshCode() });
    check(lift.status === 200, "STOP levé (super_admin + code TOTP frais)", lift.json);

    const audits = await q("SELECT action, actor, data FROM soulbah.audit_logs WHERE seq > $1 AND action LIKE 'project.%' ORDER BY seq", [seq0]);
    const actions = audits.rows.map((a) => a.action as string);
    check(
      actions.includes("project.repository_added") && actions.includes("project.environment_set") && actions.includes("project.scanned") && audits.rows.every((a) => a.actor === `user:${USER}`),
      `audit : ${actions.join(", ")} (auteur user:${USER.slice(0, 8)}…)`,
      audits.rows,
    );
    const scanned = audits.rows.find((a) => a.action === "project.scanned")?.data as Record<string, unknown> | undefined;
    check(!!scanned && scanned.files_opened === r0?.files_opened && !JSON.stringify(audits.rows).includes("PRIVATE KEY"), "audit de l'analyse : compteurs seulement (fichiers lus, exclus), aucun contenu", scanned);
    const chain = await api("GET", "/api/v2/audit/verify");
    check(chain.status === 200 && chain.json.ok === true, "chaîne d'audit intègre", chain.json);
    await api("DELETE", "/api/admin/session");
  } catch (e) {
    check(false, "exécution de la preuve", (e as Error).message);
  } finally {
    for (const c of children.reverse()) killTree(c);
    await cleanupAdmin().catch((e) => console.error("nettoyage :", (e as Error).message));
    await db.end().catch(() => {});
  }
  const failed = checks.filter((c) => !c.ok);
  const report = { lot: "CC LOT 2", at: new Date().toISOString(), project: REAL_LOCATION, measures, checks: checks.length, failed: failed.length, logs: tmp };
  fs.writeFileSync(path.join(tmp, "report.json"), JSON.stringify({ ...report, details: checks }, null, 2));
  console.log(`\n${JSON.stringify(report, null, 2)}`);
  return failed.length ? 1 : 0;
}

main().then((code) => process.exit(code));
