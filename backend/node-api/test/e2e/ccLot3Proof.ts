// Preuve de sortie du CC LOT 3 — « Où est défini X, qui l'appelle » HORS LIGNE sur 224Connect — sur la VRAIE pile
// locale (base de dev jetable, jamais Supabase) et le VRAI projet (Desktop\224), en lecture seule :
//
//   bash scripts/dev_db/dev_db.sh up
//   cd backend/node-api && npm run proof:cc03 [-- --location "C:\chemin\du\projet"]
//
// Lance node-api (port 3012, clé du Trusted Core JETABLE en variable) avec le préchargement fsTrace.cjs qui trace,
// dans le processus, chaque accès disque sous le projet, chaque processus lancé (avec ses arguments) et chaque
// connexion réseau sortante, puis :
//   1. amorce le compte de dev en super_admin (secret TOTP en mémoire), ouvre une session d'administration ;
//      enregistre 224Connect en lecture seule s'il ne l'est pas déjà (le dépôt et son index restent en base de dev) ;
//   2. INDEXE tout le code (TypeScript/JavaScript, Python, SQL) : la trace doit montrer AUCUN chemin exclu touché,
//      autant de lectures que de fichiers déclarés lus, l'interpréteur Python SEUL lancé (isolé : -I -S -B,
//      dossier temporaire, aucun chemin du projet), AUCUNE connexion hors de la machine ;
//   3. réindexe sans changement : rien n'est réécrit (écriture par différence) ;
//   4. « où est défini X, qui l'appelle » pour des noms choisis dans l'index (fonction TypeScript, fonction
//      Python, fonction SQL), avec l'interrupteur Internet FERMÉ : la consultation ne touche AUCUN fichier, ne lance
//      rien, ne se connecte qu'à la base locale ; chaque définition et des appelants sont VÉRIFIÉS indépendamment en
//      relisant la ligne indiquée dans le fichier ; le rappel est mesuré contre une recherche textuelle (grep) ;
//   5. STOP → indexation refusée (423) sans accès disque ; clé agent refusée ; audit sans contenu, chaîne intègre.
// Le rôle, le second facteur et les sessions de la preuve sont retirés ; l'index reste. Code 1 si un contrôle échoue.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { bootstrapAdmin } from "../../src/trustedCore/bootstrap.js";
import { base32Decode } from "../../src/trustedCore/totp.js";
import { ExclusionList } from "../../src/projects/exclusions.js";
import { Checks, isLoopback, loadDevEnv, makeApi, Processes, projectAccesses, readTraceFile, totpSource, waitFor, type TraceEntry } from "./proofKit.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NODE_API = path.resolve(HERE, "../..");
const ROOT = path.resolve(NODE_API, "../..");
const PORT = 3012;
const SLUG = "224connect";
const REPO_NAME = "224connect-local";

const argLoc = process.argv.indexOf("--location");
const LOCATION = path.resolve(argLoc > 0 ? process.argv[argLoc + 1] : path.join(os.homedir(), "Desktop", "224"));
if (!fs.existsSync(LOCATION) || !fs.statSync(LOCATION).isDirectory()) {
  console.error(`Dossier du projet introuvable : ${LOCATION} (--location pour en indiquer un autre)`);
  process.exit(2);
}
const REAL_LOCATION = fs.realpathSync.native(LOCATION);
const dev = loadDevEnv(ROOT);
const USER = dev.DEV_LOCAL_USER_ID;
const TC_KEY = randomBytes(32).toString("base64");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "soulbah-cc03-proof-"));
const TRACE = path.join(tmp, "fs-trace.jsonl");

const c = new Checks();
const procs = new Processes(tmp);
const api = makeApi(`http://127.0.0.1:${PORT}`, dev.DEV_LOCAL_TOKEN);
const totp = totpSource();
const db = new pg.Client({ connectionString: dev.DATABASE_URL });
const q = (sql: string, values: unknown[] = []) => db.query(sql, values);
const trace = () => readTraceFile(TRACE);

async function asTrustedCore(fn: () => Promise<unknown>) {
  await q("BEGIN");
  try {
    await q("SELECT set_config('soulbah.trusted_core', 'unlocked', true), set_config('soulbah.actor', 'console:preuve-cc03', true), set_config('soulbah.change_reason', 'preuve CC LOT 3', true)");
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

/** Ligne `n` (1-indexée) d'un fichier du projet et les `extra` suivantes — relue ICI, hors de node-api. */
function linesAt(rel: string, n: number, extra = 0): string {
  const text = fs.readFileSync(path.join(REAL_LOCATION, ...rel.split("/")), "utf8");
  return text.split("\n").slice(n - 1, n + extra).join("\n");
}

/** Fenêtre de trace entre deux positions : accès sous le projet, processus, connexions. */
function window(from: number, to?: number) {
  const all = trace().slice(from, to);
  return {
    all,
    fsAccess: projectAccesses(all, LOCATION, REAL_LOCATION),
    spawns: all.filter((e) => e.op === "spawn"),
    connects: all.filter((e) => e.op === "connect"),
  };
}

interface Sample {
  language: string;
  id: string;
  name: string;
  path: string;
  line: number;
  callers: number;
}

async function pickSamples(projectId: string): Promise<Sample[]> {
  // Pour chaque langage : le symbole le plus appelé depuis d'AUTRES fichiers (appels résolus), hors fichiers de test.
  const r = await q(
    `SELECT DISTINCT ON (f.language) f.language, s.id, s.name, f.path, s.line_start AS line, count(*)::int AS callers
     FROM soulbah.code_references r
     JOIN soulbah.code_symbols s ON s.id = r.to_symbol_id
     JOIN soulbah.code_files f ON f.id = s.file_id
     JOIN soulbah.code_symbols fs ON fs.id = r.from_symbol_id
     JOIN soulbah.code_files ff ON ff.id = fs.file_id
     WHERE s.project_id = $1 AND f.language IN ('typescript', 'python', 'sql') AND s.kind IN ('function', 'method', 'sql_function')
       AND ff.id <> f.id AND f.path !~* '(^|/)(tests?|__tests__)/|\\.(test|spec)\\.' AND length(s.name) >= 6
     GROUP BY f.language, s.id, s.name, f.path, s.line_start
     ORDER BY f.language, count(*) DESC`,
    [projectId],
  );
  return r.rows as Sample[];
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
    console.error(`Projet ${SLUG} absent de la base de dev : bash scripts/dev_db/dev_db.sh up`);
    return 2;
  }
  const projectId = String(project.rows[0].id);
  const seq0 = Number((await q("SELECT coalesce(max(seq), 0) AS s FROM soulbah.audit_logs")).rows[0].s);
  try {
    await resetStop();
    const boot = await bootstrapAdmin(db, { userId: USER, role: "super_admin", actor: "console:preuve-cc03", env: { ...process.env, SOULBAH_TRUSTED_CORE_KEY: TC_KEY } });
    totp.set(base32Decode(boot.secretBase32)!);
    c.check(boot.roleGranted && !boot.key.created, "amorçage local : rôle super_admin, clé jetable en variable (aucun fichier créé)");

    procs.start("node-api", process.execPath, ["--require", path.join(HERE, "fsTrace.cjs"), "--import", "tsx", "src/server.ts"], NODE_API, {
      ...process.env,
      ...dev,
      PORT: String(PORT),
      HOST: "127.0.0.1",
      SOULBAH_TRUSTED_CORE_KEY: TC_KEY,
      SOULBAH_FS_TRACE: TRACE,
      SOULBAH_FS_TRACE_ROOT: REAL_LOCATION,
      LOG_LEVEL: "warn",
    });
    await waitFor("node-api", async () => (await fetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.ok).catch(() => false)), 90_000, 500);
    c.check(fs.existsSync(TRACE), "trace des accès disque, processus et connexions active dans le processus node-api");

    const opened = await api("POST", "/api/admin/session", { code: await totp.next() });
    c.check(opened.status === 201, "session d'administration ouverte par code TOTP", opened.json);
    api.setToken(String(opened.json.token ?? ""));
    const viaAgent = await api("POST", `/api/admin/projects/${SLUG}/code/index`, {}, { "x-agent-key": dev.SOULBAH_AGENT_KEY });
    c.check(viaAgent.status === 403, "clé agent refusée sur l'index du code (403)", viaAgent.json);

    // 1. Dépôt en lecture seule (enregistré par la preuve du LOT 2, sinon ici).
    let repo = (await q("SELECT id, location, access FROM soulbah.project_repositories WHERE project_id = $1 AND name = $2 AND authorized", [projectId, REPO_NAME])).rows[0];
    if (!repo) {
      const add = await api("POST", `/api/admin/projects/${SLUG}/repositories`, { name: REPO_NAME, location: LOCATION, reason: "preuve CC LOT 3 : 224Connect en lecture seule" });
      c.check(add.status === 201, "dépôt 224Connect enregistré en lecture seule", add.json);
      repo = (await q("SELECT id, location, access FROM soulbah.project_repositories WHERE project_id = $1 AND name = $2 AND authorized", [projectId, REPO_NAME])).rows[0];
    }
    c.check(repo?.access === "read_only" && fs.realpathSync.native(String(repo.location)).toLowerCase() === REAL_LOCATION.toLowerCase(), `dépôt ${REPO_NAME} en LECTURE SEULE sur ${REAL_LOCATION}`, repo);
    const internet = (await q("SELECT internet_allowed, external_ai_allowed FROM soulbah.system_state WHERE id = 1")).rows[0];
    c.check(internet.internet_allowed === false && internet.external_ai_allowed === false, "interrupteurs Internet et IA externe FERMÉS pendant toute la preuve");

    // 2. Indexation complète.
    const before = trace().length;
    const idx = await api("POST", `/api/admin/projects/${SLUG}/code/index`, {});
    const w = window(before);
    c.measures.index_ms = idx.ms;
    c.check(idx.status === 200, `indexation terminée en ${(idx.ms / 1000).toFixed(1)} s`, idx.json);
    const out = idx.json as {
      python: string;
      timings: Record<string, number>;
      writes: Record<string, Record<string, number>>;
      repositories: { repository: string; files: Record<string, number>; by_language: Record<string, Record<string, number>>; symbols: number; symbols_by_kind: Record<string, number>; references: { total: number; resolved: number }; dependencies: Record<string, number>; excluded_reasons: Record<string, number>; reader: { opened: number; excluded: Record<string, number> }; files_opened: number; opened: string[] }[];
    };
    const r0 = out.repositories?.find((r) => r.repository === REPO_NAME);
    if (!r0) throw new Error("rapport d'indexation sans le dépôt 224connect-local");
    Object.assign(c.measures, {
      read_extract_ms: out.timings.read_extract_ms,
      resolve_ms: out.timings.resolve_ms,
      write_ms: out.timings.write_ms,
      files_candidates: r0.files.candidates,
      files_indexed: r0.files.indexed,
      files_failed: r0.files.failed,
      files_excluded: r0.files.excluded,
      files_opened: r0.files_opened,
      symbols: r0.symbols,
      references: r0.references.total,
      references_resolved: r0.references.resolved,
      dependencies_internal: r0.dependencies.internal,
      dependencies_external: r0.dependencies.external,
      secret_excluded: r0.reader.excluded.secret,
    });
    for (const [lang, n] of Object.entries(r0.by_language)) c.measures[`indexed_${lang}`] = n.indexed;
    c.check(r0.files.indexed > 0 && r0.symbols > 0 && r0.references.resolved > 0, `index : ${r0.files.indexed}/${r0.files.candidates} fichiers (${Object.entries(r0.by_language).map(([l, n]) => `${l} ${n.indexed}`).join(", ")}), ${r0.symbols} symboles, ${r0.references.total} références dont ${r0.references.resolved} résolues (${Math.round((100 * r0.references.resolved) / Math.max(1, r0.references.total))} %)`);
    // Trace : aucun chemin exclu, lectures = fichiers déclarés.
    const patterns = ((await q("SELECT excluded_patterns FROM soulbah.project_repositories WHERE id = $1", [repo.id])).rows[0]?.excluded_patterns ?? []) as string[];
    const exclusions = new ExclusionList(patterns);
    const touchedExcluded = w.fsAccess.filter((t) => t.rel && !t.rel.startsWith("..") && exclusions.match(t.rel));
    c.check(touchedExcluded.length === 0, `AUCUN chemin exclu ouvert, lu, listé ni interrogé pendant l'indexation (${w.fsAccess.length} accès tracés)`, touchedExcluded.slice(0, 20));
    const reads = w.fsAccess.filter((t) => /readFile|open|createReadStream/i.test(t.op));
    c.measures.trace_reads = reads.length;
    c.check(reads.length === r0.files_opened, `trace : ${reads.length} lecture(s) = ${r0.files_opened} fichier(s) déclarés lus par le lecteur`, { reads: reads.length, declared: r0.files_opened });
    const openedExcluded = (r0.opened ?? []).filter((o) => exclusions.match(o));
    c.check(openedExcluded.length === 0, "journal du lecteur : aucun fichier exclu parmi les fichiers lus", openedExcluded.slice(0, 20));
    // Seul l'interpréteur Python a été lancé, isolé.
    const py = w.spawns.filter((s) => /python/i.test(path.basename(String(s.cmd))));
    const others = w.spawns.filter((s) => !py.includes(s));
    const projectN = REAL_LOCATION.toLowerCase();
    const badPy = py.filter((s) => (s.args ?? []).slice(0, 4).join(" ") !== "-I -S -B -c" || !s.cwd || path.resolve(s.cwd).toLowerCase().startsWith(projectN) || (s.args ?? []).some((a) => a.toLowerCase().includes(projectN)));
    c.measures.python_processes = py.length;
    c.check(others.length === 0, "aucun autre processus lancé pendant l'indexation (ni git, ni outil du projet)", others);
    c.check(out.python === "available" ? py.length > 0 && badPy.length === 0 : py.length === 0, `interpréteur Python ISOLÉ (-I -S -B, dossier temporaire, aucun chemin du projet en argument, texte sur l'entrée standard) : ${py.length} lancement(s)`, badPy.slice(0, 3));
    const external = w.connects.filter((e) => !isLoopback(e));
    c.check(external.length === 0, `aucune connexion hors de la machine pendant l'indexation (${w.connects.length} connexion(s) locales : base de dev)`, external);
    c.check(!/BEGIN [A-Z ]*PRIVATE KEY|sk-[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/.test(idx.text), "réponse d'indexation sans motif de secret (clé privée, clé d'API, JWT)");

    // 3. Réindexation sans changement : rien réécrit.
    const again = await api("POST", `/api/admin/projects/${SLUG}/code/index`, {});
    const aw = (again.json.writes ?? {}) as Record<string, Record<string, number>>;
    const rewritten = Object.values(aw).reduce((n, x) => n + (x.inserted ?? 0) + (x.updated ?? 0) + (x.deleted ?? 0), 0);
    c.measures.reindex_ms = again.ms;
    c.measures.reindex_rows_written = rewritten;
    c.check(again.status === 200, `réindexation en ${(again.ms / 1000).toFixed(1)} s : ${rewritten} ligne(s) réécrite(s) (écriture par différence ; 0 si le projet n'a pas bougé entre-temps)`, again.json);

    // 4. Où est défini X, qui l'appelle — hors ligne.
    const samples = await pickSamples(projectId);
    c.check(samples.length >= 2, `noms choisis dans l'index : ${samples.map((s) => `${s.name} (${s.language}, ${s.callers} appel(s))`).join(", ")}`, samples);
    const lookStart = trace().length;
    const latencies: number[] = [];
    for (const s of samples) {
      const res = await api("GET", `/api/admin/projects/${SLUG}/code/lookup?name=${encodeURIComponent(s.name)}`);
      latencies.push(res.ms);
      const body = res.json as { definitions: { id: string; path: string; line_start: number; qualified_name: string }[]; callers: { resolved: { path: string; line: number; called_as: string; definition_id?: string }[]; total_resolved: number } };
      const def = body.definitions?.find((d) => d.id === s.id);
      const dbCallers = Number((await q("SELECT count(*)::int AS n FROM soulbah.code_references WHERE to_symbol_id = ANY($1::uuid[])", [body.definitions.map((d) => d.id)])).rows[0].n);
      c.check(res.status === 200 && !!def && body.callers.total_resolved === dbCallers, `« ${s.name} » (${s.language}) : défini dans ${def?.path}:${def?.line_start} ; ${body.callers.total_resolved} appelant(s) résolu(s) (= base) — ${res.ms} ms`, { status: res.status, def, dbCallers });
      if (!def) continue;
      // Vérification INDÉPENDANTE : la ligne indiquée contient bien la définition et l'appel.
      const defText = linesAt(def.path, def.line_start, 2);
      c.check(!exclusions.match(def.path) && defText.includes(s.name), `définition relue dans le fichier : ${def.path}:${def.line_start} contient « ${s.name} »`, defText.slice(0, 200));
      const step = Math.max(1, Math.floor(body.callers.resolved.length / 15));
      const sampleCallers = body.callers.resolved.filter((_, i) => i % step === 0).slice(0, 15);
      const wrong = sampleCallers.filter((cl) => exclusions.match(cl.path) || !linesAt(cl.path, cl.line).includes(cl.called_as.split(".").pop()!));
      c.check(sampleCallers.length > 0 && wrong.length === 0, `appelants relus dans les fichiers : ${sampleCallers.length - wrong.length}/${sampleCallers.length} lignes contiennent l'appel`, wrong.slice(0, 5));
    }
    // Rappel contre une recherche textuelle, pour la fonction TypeScript : fichiers qui l'appellent par son nom.
    const ts = samples.find((s) => s.language === "typescript");
    if (ts) {
      const files = (await q("SELECT path FROM soulbah.code_files WHERE project_id = $1 AND index_state = 'indexed' AND language IN ('typescript', 'tsx', 'javascript')", [projectId])).rows.map((r) => String(r.path));
      const callRe = new RegExp(`(^|[^\\w$.])${ts.name}\\s*(<[^>\\n]{0,200}>)?\\s*\\(`);
      const declRe = new RegExp(`function\\s+${ts.name}\\b`);
      const grepFiles = new Set<string>();
      for (const f of files) {
        const text = fs.readFileSync(path.join(REAL_LOCATION, ...f.split("/")), "utf8");
        const lines = text.split("\n").filter((l) => callRe.test(l) && !declRe.test(l) && !/^\s*(\/\/|\*|\/\*)/.test(l));
        if (lines.length) grepFiles.add(f);
      }
      const indexFiles = new Set(
        (
          await q(
            `SELECT DISTINCT f.path FROM soulbah.code_references r JOIN soulbah.code_symbols s ON s.id = r.from_symbol_id JOIN soulbah.code_files f ON f.id = s.file_id
             WHERE r.project_id = $1 AND (r.to_symbol_id = $2 OR (r.to_symbol_id IS NULL AND (r.to_name = $3 OR r.to_name LIKE '%.' || $3)))`,
            [projectId, ts.id, ts.name],
          )
        ).rows.map((r) => String(r.path)),
      );
      const found = [...grepFiles].filter((f) => indexFiles.has(f));
      const recall = grepFiles.size ? found.length / grepFiles.size : 1;
      c.measures.recall_vs_grep = Number(recall.toFixed(3));
      c.measures.recall_grep_files = grepFiles.size;
      c.check(recall >= 0.95, `rappel contre grep pour « ${ts.name} » : ${found.length}/${grepFiles.size} fichier(s) appelants trouvés par l'index (${(recall * 100).toFixed(1)} %)`, [...grepFiles].filter((f) => !indexFiles.has(f)).slice(0, 10));
    }
    // Exactitude des lignes sur TOUT l'index : la ligne indiquée de chaque référence (appel, instanciation,
    // héritage, décorateur) contient le nom visé — relue ici, fichier par fichier.
    const allRefs = (
      await q(
        `SELECT f.path, r.line, r.to_name FROM soulbah.code_references r JOIN soulbah.code_symbols s ON s.id = r.from_symbol_id JOIN soulbah.code_files f ON f.id = s.file_id
         JOIN soulbah.project_repositories rp ON rp.id = f.repository_id AND rp.authorized
         WHERE r.project_id = $1 AND r.kind IN ('call', 'instantiate', 'extend', 'implement', 'decorate')`,
        [projectId],
      )
    ).rows as { path: string; line: number; to_name: string }[];
    const fileLines = new Map<string, string[]>();
    const wrongLines: string[] = [];
    // Nom masqué (« … » : clé qui ressemblait à une valeur) : par nature absent de toute ligne, compté à part.
    let masked = 0;
    for (const r of allRefs) {
      if (exclusions.match(r.path)) {
        wrongLines.push(`exclu ! ${r.path}`);
        continue;
      }
      const last = r.to_name.split(".").pop()!;
      if (last === "…") {
        masked += 1;
        continue;
      }
      let lines = fileLines.get(r.path);
      if (!lines) fileLines.set(r.path, (lines = fs.readFileSync(path.join(REAL_LOCATION, ...r.path.split("/")), "utf8").split("\n")));
      if (!(lines[r.line - 1] ?? "").toLowerCase().includes(last.toLowerCase())) wrongLines.push(`${r.path}:${r.line} ${r.to_name}`);
    }
    const checked = allRefs.length - masked;
    const accuracy = checked ? 1 - wrongLines.length / checked : 0;
    c.measures.line_accuracy = Number(accuracy.toFixed(4));
    c.measures.line_checked_refs = checked;
    c.measures.line_masked_refs = masked;
    c.check(accuracy >= 0.995, `exactitude des lignes sur tout l'index : ${checked - wrongLines.length}/${checked} références pointent une ligne qui contient le nom visé (${(accuracy * 100).toFixed(2)} %) ; ${masked} nom(s) masqué(s) non vérifiables`, wrongLines.slice(0, 10));
    const miss = await api("GET", `/api/admin/projects/${SLUG}/code/lookup?name=${encodeURIComponent(samples[0]?.name.slice(0, -1) + "x")}`);
    c.check(miss.status === 200 && Array.isArray(miss.json.suggestions), `nom inconnu : aucune définition, suggestions ${JSON.stringify(miss.json.suggestions)}`);
    const lw = window(lookStart);
    c.measures.lookup_ms_max = Math.max(...latencies);
    c.measures.lookup_ms_avg = Math.round(latencies.reduce((a, b) => a + b, 0) / Math.max(1, latencies.length));
    c.check(lw.fsAccess.length === 0, "HORS LIGNE : la consultation n'a touché AUCUN fichier du projet (tout vient de la base locale)", lw.fsAccess.slice(0, 5));
    c.check(lw.spawns.length === 0, "HORS LIGNE : aucun processus lancé pendant la consultation", lw.spawns);
    c.check(lw.connects.every(isLoopback), `HORS LIGNE : aucune connexion hors de la machine pendant la consultation (${lw.connects.length} connexion(s) locales)`, lw.connects.filter((e: TraceEntry) => !isLoopback(e)));

    // 5. STOP, audit.
    const stop = await api("POST", "/api/admin/stop", { reason: "preuve CC LOT 3 : indexation pendant un STOP" });
    c.check(stop.status === 200, "STOP SOULBAH déclenché", stop.json);
    const beforeStop = trace().length;
    const refused = await api("POST", `/api/admin/projects/${SLUG}/code/index`, {});
    c.check(refused.status === 423, "STOP : indexation refusée (423)", refused.json);
    c.check(window(beforeStop).fsAccess.length === 0 && window(beforeStop).spawns.length === 0, "STOP : aucun accès disque au projet ni processus pendant le refus");
    const lift = await api("POST", "/api/admin/stop/lift", { reason: "preuve CC LOT 3 : reprise", totp_code: await totp.next() });
    c.check(lift.status === 200, "STOP levé (super_admin + code TOTP frais)", lift.json);

    const audits = await q("SELECT action, actor, data FROM soulbah.audit_logs WHERE seq > $1 AND action = 'project.code_indexed' ORDER BY seq", [seq0]);
    const a0 = audits.rows[0]?.data as Record<string, unknown> | undefined;
    c.check(audits.rows.length === 2 && audits.rows.every((a) => a.actor === `user:${USER}`) && a0?.files_opened === r0.files_opened, `audit : ${audits.rows.length} indexation(s) (auteur user:${USER.slice(0, 8)}…), compteurs seulement`, audits.rows.map((a) => a.data));
    c.check(!JSON.stringify(audits.rows).includes("PRIVATE KEY"), "audit sans contenu de fichier");
    const chain = await api("GET", "/api/v2/audit/verify");
    c.check(chain.status === 200 && chain.json.ok === true, "chaîne d'audit intègre", chain.json);
    const lifetime = window(0).connects;
    const outside = lifetime.filter((e) => !isLoopback(e));
    c.check(outside.length === 0, `toute la vie du processus node-api : aucune connexion hors de la machine (${lifetime.length} connexion(s) locales)`, outside);
    await api("DELETE", "/api/admin/session");
  } catch (e) {
    c.check(false, "exécution de la preuve", (e as Error).message);
  } finally {
    procs.killAll();
    await cleanupAdmin().catch((e) => console.error("nettoyage :", (e as Error).message));
    await db.end().catch(() => {});
  }
  const report = { lot: "CC LOT 3", at: new Date().toISOString(), project: REAL_LOCATION, measures: c.measures, checks: c.list.length, failed: c.failed.length, logs: tmp };
  fs.writeFileSync(path.join(tmp, "report.json"), JSON.stringify({ ...report, details: c.list }, null, 2));
  console.log(`\n${JSON.stringify(report, null, 2)}`);
  return c.failed.length ? 1 : 0;
}

main().then((code) => process.exit(code));
