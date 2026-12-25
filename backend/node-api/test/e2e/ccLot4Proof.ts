// Preuve de sortie du CC LOT 4 — « Impact d'une fonction ou d'une table vérifié sur 10 cas étiquetés » — sur la
// VRAIE pile locale (base de dev jetable, jamais Supabase) et le VRAI projet (Desktop\224), en lecture seule :
//
//   bash scripts/dev_db/dev_db.sh up
//   cd backend/node-api && npm run proof:cc04 [-- --location "C:\chemin\du\projet"]
//
// Lance node-api (port 3013, clé du Trusted Core JETABLE en variable) avec le préchargement fsTrace.cjs (accès disque
// sous le projet, processus lancés, connexions sortantes), puis :
//   1. vérifie l'EMPREINTE des étiquettes privées (test/e2e/private/cc04-impact-labels.json, hors git) : un fichier
//      modifié après le gel fait échouer la preuve ;
//   2. indexe tout le projet : graphe des bases (REJEU des migrations lues, aucune connexion à la base du projet),
//      endpoints à chemin complet, usages des tables ; trace : aucun chemin exclu, aucun programme sauf Python isolé,
//      aucune connexion hors de la machine ; bases relevées NON autorisées à la connexion (connection_ref vide) ;
//   3. réindexe sans changement : AUCUNE ligne réécrite (code ET graphe) ;
//   4. vérifie le graphe INDÉPENDAMMENT : chaque table du modèle a son CREATE dans les migrations relues ici,
//      chaque endpoint pointe une ligne qui contient sa méthode et son chemin ;
//   5. pose les cas étiquetés (10, ou les 6 du jeu indépendant avec CC04_LABELS=heldout) à la route d'impact, interrupteur Internet FERMÉ (aucun fichier, aucun programme,
//      base locale seulement) ; mesures selon le protocole figé (docs/CC_LOT4_CODE_KNOWLEDGE_GRAPH.md) ;
//   6. clé agent refusée, audit sans contenu, chaîne intègre.
// Le rôle, le second facteur et les sessions de la preuve sont retirés ; l'index et le graphe restent.
import { createHash, randomBytes } from "node:crypto";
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
const PORT = 3013;
const SLUG = "224connect";
const REPO_NAME = "224connect-local";
/**
 * Jeux d'étiquettes (privés, hors git), chacun figé par son empreinte publiée dans la doc du lot :
 *  - « main » : les 10 cas de la preuve de sortie ;
 *  - « heldout » (CC04_LABELS=heldout) : 6 cas étiquetés APRÈS les corrections du moteur, par un autre agent
 *    indépendant, posés UNE fois sans toucher au moteur (mesure sans biais d'ajustement).
 */
const LABEL_SETS = {
  main: { file: "cc04-impact-labels.json", adjudications: "cc04-adjudications.json", sha256: "6e11e32dd944a24e1c41a85cf26f9300e8b8aefe8c56260763458e9264bc74b6", cases: 10, functions: 5 },
  heldout: { file: "cc04-heldout-labels.json", adjudications: "cc04-heldout-adjudications.json", sha256: "295cbc63dec25cab14d4da2e5cef7190bfec3395c747a642ee97ca0c67cfce01", cases: 6, functions: 3 },
} as const;
const SET_NAME = process.env.CC04_LABELS === "heldout" ? "heldout" : "main";
const SET = LABEL_SETS[SET_NAME];
const LABELS = path.join(HERE, "private", SET.file);
const ADJUDICATIONS = path.join(HERE, "private", SET.adjudications);
/** Empreinte des étiquettes au moment du gel (publiée dans la doc du lot). */
const LABELS_SHA256: string = SET.sha256;
/** Seuils figés AVANT la première exécution (protocole de la doc). */
const MIN_RECALL = 0.85;
const MIN_PRECISION = 0.85;
const MIN_CASE_F1 = 0.5;

const argLoc = process.argv.indexOf("--location");
const LOCATION = path.resolve(argLoc > 0 ? process.argv[argLoc + 1] : path.join(os.homedir(), "Desktop", "224"));
if (!fs.existsSync(LOCATION) || !fs.statSync(LOCATION).isDirectory()) {
  console.error(`Dossier du projet introuvable : ${LOCATION} (--location pour en indiquer un autre)`);
  process.exit(2);
}
if (!fs.existsSync(LABELS)) {
  console.error(`Étiquettes privées absentes : ${LABELS}`);
  process.exit(2);
}
const REAL_LOCATION = fs.realpathSync.native(LOCATION);
const dev = loadDevEnv(ROOT);
const USER = dev.DEV_LOCAL_USER_ID;
const TC_KEY = randomBytes(32).toString("base64");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "soulbah-cc04-proof-"));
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
    await q("SELECT set_config('soulbah.trusted_core', 'unlocked', true), set_config('soulbah.actor', 'console:preuve-cc04', true), set_config('soulbah.change_reason', 'preuve CC LOT 4', true)");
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

function window(from: number, to?: number) {
  const all = trace().slice(from, to);
  return { all, fsAccess: projectAccesses(all, LOCATION, REAL_LOCATION), spawns: all.filter((e) => e.op === "spawn"), connects: all.filter((e) => e.op === "connect") };
}

const fileCache = new Map<string, string[]>();
function fileLines(rel: string): string[] {
  let l = fileCache.get(rel);
  if (!l) fileCache.set(rel, (l = fs.readFileSync(path.join(REAL_LOCATION, ...rel.split("/")), "utf8").split("\n")));
  return l;
}

// --- évaluation (protocole figé) ----------------------------------------------------------------------------

interface LabelCase {
  id: string;
  kind: "function" | "table";
  language?: string;
  database?: string;
  target: { file: string; name: string; line: number };
  endpoints: string[];
  direct_callers?: { file?: string; symbol?: string; line?: number; sql_function?: string; database?: string }[];
  sql_functions?: unknown[];
  views?: unknown[];
  code_direct?: unknown[];
  policies?: unknown[];
  triggers?: unknown[];
  referencing_tables?: unknown[];
}
interface Adjudication {
  case: string;
  endpoint: string;
  side: "fp" | "fn";
  verdict: "engine_right" | "label_right";
  reason: string;
  evidence: string;
}

/** « get /v1/x/{id}/ » → « GET /v1/x/:p » (protocole : méthode, paramètres, barre finale). */
export function normEndpoint(s: string): string {
  const m = /^\s*([A-Za-z]+)\s+(\S+)\s*$/.exec(s);
  if (!m) return s.trim();
  let p = m[2].replace(/:[A-Za-z_][\w]*/g, ":p").replace(/\{[^}/]+\}/g, ":p");
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return `${m[1].toUpperCase()} ${p}`;
}

/** Noms comparables d'une liste d'étiquettes secondaires (chaîne, ou objet {name|symbol|table|file}). */
function namesOf(list: unknown[] | undefined, key: "name" | "file" = "name"): Set<string> {
  const out = new Set<string>();
  for (const x of list ?? []) {
    if (typeof x === "string") out.add(x.toLowerCase().split(".").pop()!);
    else if (x && typeof x === "object") {
      const o = x as Record<string, unknown>;
      const v = key === "file" ? o.file : o.name ?? o.symbol ?? o.table ?? o.function;
      if (typeof v === "string") out.add(key === "file" ? v.toLowerCase() : v.toLowerCase().split(".").pop()!);
    }
  }
  return out;
}
/** Nom comparable d'un élément rendu (« function public.f » → f, « Classe.m » → m, « policy t:p » → p). */
const symName = (label: string) => label.toLowerCase().replace(/^(function|policy|trigger|view|table|index) /, "").split(/[.:]/).pop()!;
/** Dernier segment d'un symbole de code ; un nom de route (« POST /x/:id ») reste entier. */
const codeSym = (s: string) => {
  const l = s.toLowerCase().trim();
  const route = /(^|\.)((get|post|put|patch|delete|head|options|any|subscribe) \/.*)$/.exec(l);
  return route ? route[2] : l.split(".").pop()!;
};
/** Clé d'un appelant direct étiqueté : « sql|fonction » pour une fonction SQL, sinon « fichier|symbole ». */
function labelDirectKey(d: { file?: string; symbol?: string; sql_function?: string }): string | null {
  if (typeof d.sql_function === "string") return `sql|${d.sql_function.toLowerCase().split(".").pop()}`;
  if (typeof d.file === "string" && typeof d.symbol === "string") return `${d.file.toLowerCase()}|${codeSym(d.symbol)}`;
  return null;
}
/** Même clé pour un appelant direct rendu par le moteur. */
const engineDirectKey = (d: { file: string; label: string; kind?: string }) => (d.file.toLowerCase().endsWith(".sql") ? `sql|${symName(d.label)}` : `${d.file.toLowerCase()}|${codeSym(d.label)}`);
const overlap = (want: Set<string>, got: Set<string>) => ({ expected: want.size, found: [...want].filter((x) => got.has(x)).length, extra: [...got].filter((x) => !want.has(x)).length });

async function main(): Promise<number> {
  const labelsText = fs.readFileSync(LABELS);
  const labelsHash = createHash("sha256").update(labelsText).digest("hex");
  c.measures.labels_sha256 = labelsHash;
  c.check(labelsHash === LABELS_SHA256, `étiquettes privées INCHANGÉES depuis le gel (SHA-256 ${labelsHash.slice(0, 16)}…)`, { expected: LABELS_SHA256, got: labelsHash });
  const labels = JSON.parse(labelsText.toString("utf8")) as { cases: LabelCase[] };
  c.measures.label_set = SET_NAME;
  c.check(labels.cases.length === SET.cases && labels.cases.filter((x) => x.kind === "function").length === SET.functions, `${SET.cases} cas étiquetés (jeu « ${SET_NAME} ») : ${labels.cases.map((x) => x.id).join(", ")}`);
  const adjudications: Adjudication[] = fs.existsSync(ADJUDICATIONS) ? (JSON.parse(fs.readFileSync(ADJUDICATIONS, "utf8")) as Adjudication[]) : [];
  if (fs.existsSync(ADJUDICATIONS)) c.measures.adjudications_sha256 = createHash("sha256").update(fs.readFileSync(ADJUDICATIONS)).digest("hex");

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
    const boot = await bootstrapAdmin(db, { userId: USER, role: "super_admin", actor: "console:preuve-cc04", env: { ...process.env, SOULBAH_TRUSTED_CORE_KEY: TC_KEY } });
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
    const opened = await api("POST", "/api/admin/session", { code: await totp.next() });
    c.check(opened.status === 201, "session d'administration ouverte par code TOTP", opened.json);
    api.setToken(String(opened.json.token ?? ""));
    for (const route of [`/api/admin/projects/${SLUG}/graph`, `/api/admin/projects/${SLUG}/graph/impact?name=x`]) {
      const viaAgent = await api("GET", route, undefined, { "x-agent-key": dev.SOULBAH_AGENT_KEY });
      c.check(viaAgent.status === 403, `clé agent refusée : GET ${route.split("?")[0].replace(SLUG, ":slug")} (403)`, viaAgent.json);
    }
    const repo = (await q("SELECT id, location, access FROM soulbah.project_repositories WHERE project_id = $1 AND name = $2 AND authorized", [projectId, REPO_NAME])).rows[0];
    c.check(repo?.access === "read_only" && fs.realpathSync.native(String(repo.location)).toLowerCase() === REAL_LOCATION.toLowerCase(), `dépôt ${REPO_NAME} en LECTURE SEULE sur ${REAL_LOCATION}`, repo);
    const internet = (await q("SELECT internet_allowed, external_ai_allowed FROM soulbah.system_state WHERE id = 1")).rows[0];
    c.check(internet.internet_allowed === false && internet.external_ai_allowed === false, "interrupteurs Internet et IA externe FERMÉS pendant toute la preuve");

    // 2. Indexation complète (code + graphe).
    const before = trace().length;
    const idx = await api("POST", `/api/admin/projects/${SLUG}/code/index`, {});
    const w = window(before);
    c.measures.index_ms = idx.ms;
    c.check(idx.status === 200, `indexation (code + graphe) terminée en ${(idx.ms / 1000).toFixed(1)} s`, idx.status === 200 ? undefined : idx.json);
    const intel = idx.json.intelligence as {
      model_ms: number;
      graph_write_ms: number;
      databases: { name: string; migrations: number; statements: number; tables: number; views: number; functions: number; exposed: number; risky_functions: number; review_functions: number; policies: number; risky_policies: number; triggers: number; indexes: number; relations: number; unmodelled: Record<string, number> }[];
      api: Record<string, number>;
      endpoints: number;
      table_usages: number;
      api_dependencies: number;
      sql_states: Record<string, number>;
    };
    Object.assign(c.measures, { model_ms: intel.model_ms, graph_write_ms: intel.graph_write_ms, endpoints: intel.endpoints, table_usages: intel.table_usages, api_dependencies: intel.api_dependencies, ...Object.fromEntries(Object.entries(intel.api).map(([k, v]) => [`api_${k}`, v])), ...Object.fromEntries(Object.entries(intel.sql_states).map(([k, v]) => [`sql_${k}`, v])) });
    for (const d of intel.databases) {
      c.measures[`db_${d.name}`] = `${d.migrations} migrations, ${d.statements} instructions, ${d.tables} tables, ${d.views} vues, ${d.functions} fonctions (${d.exposed} exposées par l'API, ${d.risky_functions} à risque, ${d.review_functions} à revoir), ${d.policies} politiques (${d.risky_policies} à risque), ${d.triggers} déclencheurs, ${d.indexes} index, ${d.relations} clés étrangères ; non modélisé : ${JSON.stringify(d.unmodelled)}`;
    }
    c.check(intel.databases.length >= 2 && intel.databases.every((d) => d.tables > 0 && d.functions > 0), `bases relevées par REJEU des migrations : ${intel.databases.map((d) => `${d.name} (${d.tables} tables, ${d.functions} fonctions)`).join(", ")} en ${intel.model_ms} ms`);
    c.check(intel.endpoints > 0 && intel.api.mounts_resolved > 0, `API : ${intel.endpoints} endpoints à chemin complet (${intel.api.mounts_resolved}/${intel.api.mounts} montages résolus, ${intel.api.unmounted_roots} routes hors montage), ${intel.table_usages} usages de tables, ${intel.api_dependencies} dépendances d'endpoints`);
    const patterns = ((await q("SELECT excluded_patterns FROM soulbah.project_repositories WHERE id = $1", [repo.id])).rows[0]?.excluded_patterns ?? []) as string[];
    const exclusions = new ExclusionList(patterns);
    const touchedExcluded = w.fsAccess.filter((t) => t.rel && !t.rel.startsWith("..") && exclusions.match(t.rel));
    c.check(touchedExcluded.length === 0, `AUCUN chemin exclu ouvert, lu, listé ni interrogé pendant l'indexation (${w.fsAccess.length} accès tracés)`, touchedExcluded.slice(0, 20));
    const r0 = (idx.json.repositories as { repository: string; files_opened: number }[]).find((r) => r.repository === REPO_NAME)!;
    const reads = w.fsAccess.filter((t) => /readFile|open|createReadStream/i.test(t.op));
    c.check(reads.length === r0.files_opened, `trace : ${reads.length} lecture(s) = ${r0.files_opened} fichier(s) déclarés lus par le lecteur (le graphe ne relit rien)`);
    const py = w.spawns.filter((s) => /python/i.test(path.basename(String(s.cmd))));
    const others = w.spawns.filter((s) => !py.includes(s));
    const projectN = REAL_LOCATION.toLowerCase();
    const badPy = py.filter((s) => (s.args ?? []).slice(0, 4).join(" ") !== "-I -S -B -c" || !s.cwd || path.resolve(s.cwd).toLowerCase().startsWith(projectN) || (s.args ?? []).some((a) => a.toLowerCase().includes(projectN)));
    c.check(others.length === 0, "aucun autre programme lancé (ni psql, ni supabase, ni git, ni outil du projet) : les migrations ne sont JAMAIS exécutées", others);
    c.check(badPy.length === 0, `interpréteur Python ISOLÉ seulement (-I -S -B, dossier temporaire) : ${py.length} lancement(s)`, badPy.slice(0, 3));
    const external = w.connects.filter((e) => !isLoopback(e));
    c.check(external.length === 0, `aucune connexion hors de la machine pendant l'indexation (${w.connects.length} connexion(s) locales : base de dev)`, external);
    const sources = (await q("SELECT name, authorized, read_only, connection_ref, environment_name, migrations_path FROM soulbah.db_sources WHERE project_id = $1 AND repository_id = $2", [projectId, repo.id])).rows;
    c.check(sources.length === intel.databases.length && sources.every((s) => s.authorized === false && s.read_only === true && s.connection_ref === null && s.environment_name === "LOCAL"), "bases relevées depuis les FICHIERS : aucune connexion autorisée (authorized = false, connection_ref vide, environnement LOCAL)", sources);

    // 3. Réindexation sans changement.
    const again = await api("POST", `/api/admin/projects/${SLUG}/code/index`, {});
    const sum = (o: Record<string, Record<string, number>>) => Object.values(o ?? {}).reduce((n, x) => n + (x.inserted ?? 0) + (x.updated ?? 0) + (x.deleted ?? 0), 0);
    const codeRewritten = sum(again.json.writes as Record<string, Record<string, number>>);
    const graphRewritten = sum((again.json.intelligence as { writes: Record<string, Record<string, number>> }).writes);
    c.measures.reindex_ms = again.ms;
    c.measures.reindex_rows_written = codeRewritten + graphRewritten;
    c.check(again.status === 200 && graphRewritten === 0, `réindexation en ${(again.ms / 1000).toFixed(1)} s : ${codeRewritten} ligne(s) du code et ${graphRewritten} du graphe réécrites (écriture par écarts ; 0 si le projet n'a pas bougé)`, (again.json.intelligence as { writes: unknown })?.writes);

    // 4. Vérifications indépendantes du graphe (fichiers relus ICI, hors de node-api).
    const tables = (
      await q(
        `SELECT t.name, sc.name AS schema, t.kind, so.migrations_path FROM soulbah.db_tables t JOIN soulbah.db_schemas sc ON sc.id = t.schema_id
         JOIN soulbah.db_sources so ON so.id = sc.source_id WHERE so.project_id = $1 AND so.repository_id = $2`,
        [projectId, repo.id],
      )
    ).rows as { name: string; schema: string; kind: string; migrations_path: string }[];
    const migrationText = new Map<string, string>();
    for (const dir of new Set(tables.map((t) => t.migrations_path))) {
      const abs = path.join(REAL_LOCATION, ...dir.split("/"));
      migrationText.set(dir, fs.readdirSync(abs).filter((f) => f.endsWith(".sql")).map((f) => fs.readFileSync(path.join(abs, f), "utf8")).join("\n").toLowerCase());
    }
    const noCreate = tables.filter((t) => {
      const text = migrationText.get(t.migrations_path) ?? "";
      const n = t.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return !new RegExp(`create\\s+(or\\s+replace\\s+)?(unlogged\\s+|materialized\\s+)?(table|view)\\s+(if\\s+not\\s+exists\\s+)?("?${t.schema.toLowerCase()}"?\\s*\\.\\s*)?"?${n}"?[\\s(]`).test(text) && !new RegExp(`rename\\s+to\\s+"?${n}"?`).test(text);
    });
    c.check(noCreate.length === 0, `tables du modèle relues dans les migrations : ${tables.length - noCreate.length}/${tables.length} ont leur CREATE (ou RENAME) dans leur base`, noCreate.slice(0, 10));
    const endpoints = (
      await q(
        `SELECT e.method, e.path, f.path AS file, s.line_start AS line, s.name AS route FROM soulbah.api_endpoints e JOIN soulbah.api_services sv ON sv.id = e.service_id
         JOIN soulbah.code_symbols s ON s.id = e.handler_symbol_id JOIN soulbah.code_files f ON f.id = s.file_id WHERE sv.project_id = $1`,
        [projectId],
      )
    ).rows as { method: string; path: string; file: string; line: number; route: string }[];
    const badEndpoints = endpoints.filter((e) => {
      // La route écrite (« POST /posts ») doit apparaître à la ligne indiquée ou dans les 4 lignes au-dessus (gestionnaire
      // écrit à la ligne suivante), et le chemin complet doit FINIR par le chemin écrit.
      const written = e.route.replace(/^\S+\s+/, "");
      const lines = fileLines(e.file).slice(Math.max(0, e.line - 5), e.line).join("\n");
      const tail = written.replace(/\/$/, "") || "/";
      const pyRoute = /\.py$/.test(e.file);
      return !lines.includes(pyRoute ? `"${written}"` : written) && !lines.includes(`'${written}'`) || !(e.path === tail || e.path.endsWith(tail) || tail === "/");
    });
    c.measures.endpoints_checked = endpoints.length;
    fs.writeFileSync(path.join(tmp, "endpoints-unmatched.json"), JSON.stringify(badEndpoints, null, 2)); // PRIVÉ (dossier temporaire)
    c.check(endpoints.length > 0 && badEndpoints.length / endpoints.length <= 0.01, `endpoints relus dans les fichiers : ${endpoints.length - badEndpoints.length}/${endpoints.length} pointent la ligne de leur route et finissent par son chemin`, badEndpoints.slice(0, 10));

    // 5. Les 10 cas étiquetés, hors ligne.
    const evalStart = trace().length;
    const fixed = new Map<string, Adjudication[]>();
    for (const a of adjudications) fixed.set(a.case, [...(fixed.get(a.case) ?? []), a]);
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let atp = 0;
    let afp = 0;
    let afn = 0;
    let ctp = 0;
    let cfp = 0;
    let cfn = 0;
    let weakCases = 0;
    const latencies: number[] = [];
    const perCase: Record<string, unknown>[] = [];
    for (const k of labels.cases) {
      const params = new URLSearchParams({ kind: k.kind, name: k.target.name });
      if (k.kind === "table" || k.language === "sql") params.set("source", String(k.database ?? ""));
      else {
        params.set("file", k.target.file);
        params.set("line", String(k.target.line));
      }
      const res = await api("GET", `/api/admin/projects/${SLUG}/graph/impact?${params}`);
      latencies.push(res.ms);
      const body = res.json as { found: boolean; candidates?: unknown[]; target?: { label: string; file: string | null; line: number | null }; endpoints?: { method: string; path: string; certain: boolean }[]; direct?: { label: string; file: string; kind: string }[]; sql_functions?: { label: string }[]; views?: { label: string }[]; code?: { label: string; file: string; depth: number }[]; policies?: { name: string }[]; triggers?: { name: string }[]; referencing_tables?: { name: string }[]; stats?: Record<string, unknown> };
      if (res.status !== 200 || !body.found) {
        c.check(false, `${k.id} : cible « ${k.target.name} » trouvée`, { status: res.status, candidates: body.candidates });
        fn += k.endpoints.length;
        afn += k.endpoints.length;
        cfn += k.endpoints.length;
        weakCases += 1;
        continue;
      }
      const want = new Set(k.endpoints.map(normEndpoint));
      const got = new Set((body.endpoints ?? []).map((e) => normEndpoint(`${e.method} ${e.path}`)));
      const gotCertain = new Set((body.endpoints ?? []).filter((e) => e.certain).map((e) => normEndpoint(`${e.method} ${e.path}`)));
      const caseTp = [...got].filter((x) => want.has(x));
      const caseFp = [...got].filter((x) => !want.has(x));
      const caseFn = [...want].filter((x) => !got.has(x));
      tp += caseTp.length;
      fp += caseFp.length;
      fn += caseFn.length;
      ctp += [...gotCertain].filter((x) => want.has(x)).length;
      cfp += [...gotCertain].filter((x) => !want.has(x)).length;
      cfn += [...want].filter((x) => !gotCertain.has(x)).length;
      // Arbitrage : un faux positif où le moteur a raison devient un vrai positif ; un faux négatif où l'étiquette se
      // trompe sort des attendus. Un arbitrage sans désaccord correspondant est signalé (jamais appliqué en silence).
      const adj = fixed.get(k.id) ?? [];
      const engineRightFp = new Set(adj.filter((a) => a.side === "fp" && a.verdict === "engine_right").map((a) => normEndpoint(a.endpoint)));
      const engineRightFn = new Set(adj.filter((a) => a.side === "fn" && a.verdict === "engine_right").map((a) => normEndpoint(a.endpoint)));
      const stale = adj.filter((a) => a.verdict === "engine_right" && !(a.side === "fp" ? caseFp : caseFn).includes(normEndpoint(a.endpoint)));
      if (stale.length) c.check(false, `${k.id} : arbitrage sans désaccord correspondant`, stale);
      const aTp = caseTp.length + caseFp.filter((x) => engineRightFp.has(x)).length;
      const aFp = caseFp.filter((x) => !engineRightFp.has(x)).length;
      const aFn = caseFn.filter((x) => !engineRightFn.has(x)).length;
      atp += aTp;
      afp += aFp;
      afn += aFn;
      const p = aTp + aFp ? aTp / (aTp + aFp) : want.size - engineRightFn.size === 0 ? 1 : 0;
      const r = aTp + aFn ? aTp / (aTp + aFn) : 1;
      const f1 = p + r ? (2 * p * r) / (p + r) : 0;
      if (f1 < MIN_CASE_F1) weakCases += 1;
      // Secondaires.
      const sec: Record<string, unknown> = {};
      if (k.kind === "function") {
        const wantDirect = new Set((k.direct_callers ?? []).map(labelDirectKey).filter((x): x is string => !!x));
        const gotDirect = new Set((body.direct ?? []).map(engineDirectKey));
        sec.direct_callers = overlap(wantDirect, gotDirect);
      } else {
        sec.sql_functions = overlap(namesOf(k.sql_functions), new Set((body.sql_functions ?? []).map((x) => x.label.toLowerCase().split(".").pop()!)));
        sec.views = overlap(namesOf(k.views), new Set((body.views ?? []).map((x) => x.label.toLowerCase().split(".").pop()!)));
        sec.code_direct = overlap(namesOf(k.code_direct, "file"), new Set((body.direct ?? []).filter((x) => !x.file.toLowerCase().endsWith(".sql")).map((x) => x.file.toLowerCase())));
        sec.policies = overlap(namesOf(k.policies), new Set((body.policies ?? []).map((x) => x.name.toLowerCase())));
        sec.triggers = overlap(namesOf(k.triggers), new Set((body.triggers ?? []).map((x) => x.name.toLowerCase())));
        sec.referencing_tables = overlap(namesOf(k.referencing_tables), new Set((body.referencing_tables ?? []).map((x) => x.name.toLowerCase().split(".").pop()!)));
      }
      perCase.push({ id: k.id, target: body.target?.label, expected: want.size, found: got.size, tp: caseTp.length, fp: caseFp, fn: caseFn, adjudicated: { tp: aTp, fp: aFp, fn: aFn, f1: Number(f1.toFixed(3)) }, secondary: sec, ms: res.ms });
      c.check(f1 >= MIN_CASE_F1, `${k.id} (${k.kind}${k.language ? ` ${k.language}` : ""}) « ${k.target.name} » : ${caseTp.length}/${want.size} endpoints trouvés, ${caseFp.length} en trop (arbitré : F1 ${f1.toFixed(2)}) — ${res.ms} ms`, { fp: caseFp, fn: caseFn, secondary: sec });
    }
    const prec = (a: number, b: number) => (a + b ? a / (a + b) : 1);
    Object.assign(c.measures, {
      endpoints_raw_precision: Number(prec(tp, fp).toFixed(3)),
      endpoints_raw_recall: Number(prec(tp, fn).toFixed(3)),
      endpoints_certain_precision: Number(prec(ctp, cfp).toFixed(3)),
      endpoints_certain_recall: Number(prec(ctp, cfn).toFixed(3)),
      endpoints_adjudicated_precision: Number(prec(atp, afp).toFixed(3)),
      endpoints_adjudicated_recall: Number(prec(atp, afn).toFixed(3)),
      adjudications: adjudications.length,
      impact_ms_max: Math.max(...latencies),
      impact_ms_avg: Math.round(latencies.reduce((a, b) => a + b, 0) / Math.max(1, latencies.length)),
    });
    c.check(prec(atp, afn) >= MIN_RECALL, `rappel des endpoints (arbitré) ${prec(atp, afn).toFixed(3)} ≥ ${MIN_RECALL} (brut ${prec(tp, fn).toFixed(3)}, liens certains seuls ${prec(ctp, cfn).toFixed(3)})`);
    c.check(prec(atp, afp) >= MIN_PRECISION, `précision des endpoints (arbitrée) ${prec(atp, afp).toFixed(3)} ≥ ${MIN_PRECISION} (brute ${prec(tp, fp).toFixed(3)}, liens certains seuls ${prec(ctp, cfp).toFixed(3)})`);
    c.check(weakCases === 0, `aucun cas sous F1 ${MIN_CASE_F1} (${weakCases})`);
    const ew = window(evalStart);
    c.check(ew.fsAccess.length === 0, "HORS LIGNE : l'analyse d'impact n'a touché AUCUN fichier du projet (base locale seulement)", ew.fsAccess.slice(0, 5));
    c.check(ew.spawns.length === 0, "HORS LIGNE : aucun programme lancé pendant l'analyse d'impact", ew.spawns);
    c.check(ew.connects.every(isLoopback), `HORS LIGNE : aucune connexion hors de la machine pendant l'analyse (${ew.connects.length} connexion(s) locales)`, ew.connects.filter((e: TraceEntry) => !isLoopback(e)));
    fs.writeFileSync(path.join(tmp, "cases.json"), JSON.stringify(perCase, null, 2));

    // 6. Vue d'ensemble, audit.
    const overview = await api("GET", `/api/admin/projects/${SLUG}/graph`);
    c.check(overview.status === 200 && Array.isArray(overview.json.databases) && overview.json.databases.length >= 2, `vue d'ensemble : ${(overview.json.databases as unknown[]).length} bases, ${(overview.json.services as unknown[] | undefined)?.length ?? 0} services`);
    const audits = await q("SELECT action, actor, data FROM soulbah.audit_logs WHERE seq > $1 AND action = 'project.code_graph_built' ORDER BY seq", [seq0]);
    c.check(audits.rows.length === 2 && audits.rows.every((a) => a.actor === `user:${USER}`), `audit : ${audits.rows.length} construction(s) du graphe, compteurs seulement`, audits.rows.map((a) => a.data));
    c.check(!/CREATE\s|SELECT\s|FROM\s/i.test(JSON.stringify(audits.rows)), "audit sans SQL ni contenu de fichier");
    const chain = await api("GET", "/api/v2/audit/verify");
    c.check(chain.status === 200 && chain.json.ok === true, "chaîne d'audit intègre", chain.json);
    const outside = window(0).connects.filter((e) => !isLoopback(e));
    c.check(outside.length === 0, "toute la vie du processus node-api : aucune connexion hors de la machine", outside);
    await api("DELETE", "/api/admin/session");
    console.log("\nCas (détail, PRIVÉ : décrit l'intérieur du projet) :", path.join(tmp, "cases.json"));
  } catch (e) {
    c.check(false, "exécution de la preuve", (e as Error).stack ?? (e as Error).message);
  } finally {
    procs.killAll();
    await cleanupAdmin().catch((e) => console.error("nettoyage :", (e as Error).message));
    await db.end().catch(() => {});
  }
  const report = { lot: "CC LOT 4", at: new Date().toISOString(), project: REAL_LOCATION, measures: c.measures, checks: c.list.length, failed: c.failed.length, logs: tmp };
  fs.writeFileSync(path.join(tmp, "report.json"), JSON.stringify({ ...report, details: c.list }, null, 2));
  console.log(`\n${JSON.stringify(report, null, 2)}`);
  return c.failed.length ? 1 : 0;
}

main().then((code) => process.exit(code));
