// Preuve de sortie du CC LOT 5 — « Parcours « live » ou « canal » de 224Connect reconstitué avec ses fichiers » — sur
// la VRAIE pile locale (base de dev jetable, jamais Supabase) et le VRAI projet (Desktop\224), en lecture seule :
//
//   bash scripts/dev_db/dev_db.sh up
//   cd backend/node-api && npm run proof:cc05 [-- --location "C:\chemin\du\projet"]
//   CC05_LABELS=heldout npm run proof:cc05      (jeu « live », posé UNE fois, moteur figé)
//
// Lance node-api (port 3014, clé du Trusted Core JETABLE en variable) avec le préchargement fsTrace.cjs (accès disque
// sous le projet, processus lancés, connexions sortantes), puis :
//   1. vérifie l'EMPREINTE des étiquettes privées (test/e2e/private/, hors git) : un fichier modifié après le gel fait
//      échouer la preuve ;
//   2. indexe tout le projet (code, graphe, écrans) ; trace : aucun chemin exclu, aucun programme sauf Python isolé,
//      aucune connexion hors de la machine ;
//   3. réindexe sans changement : AUCUNE ligne des écrans ni du graphe réécrite ;
//   4. vérifie les écrans INDÉPENDAMMENT (fichiers relus ICI, hors de node-api) : chaque route pointe une ligne qui
//      porte son chemin, chaque écran pointe une ligne qui porte son nom, chaque appel relié pointe une ligne qui porte
//      son chemin ;
//   5. demande le parcours (mots figés dans la doc) à la route du Control Center, interrupteur Internet FERMÉ (aucun
//      fichier, aucun programme, base locale seulement), puis le détail des écrans étudiés ; mesures selon le
//      protocole figé (docs/CC_LOT5_UI_FLOW_INTELLIGENCE.md) ;
//   6. clé agent refusée, audit en compteurs, chaîne intègre.
// Le rôle, le second facteur et les sessions de la preuve sont retirés ; l'index, le graphe et les écrans restent.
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
const PORT = 3014;
const SLUG = "224connect";
const REPO_NAME = "224connect-local";
/**
 * Jeux d'étiquettes (privés, hors git), chacun figé par son empreinte publiée dans la doc du lot, étiquetés par un
 * agent indépendant qui ne voyait pas le moteur :
 *  - « canal » : jeu de DÉVELOPPEMENT (le moteur a été corrigé en le regardant) ;
 *  - « heldout » (CC05_LABELS=heldout) : parcours « live », jamais ouvert avant l'exécution unique, moteur figé.
 * Mots du parcours figés AVANT toute exécution (protocole de la doc).
 */
const LABEL_SETS = {
  canal: { file: "cc05-canal-labels.json", adjudications: "cc05-canal-adjudications.json", sha256: "058f2bcaadeb97e68f80767a9143ad23a07c4964b55833995451d270a3d5f941", query: "canal channel" },
  heldout: { file: "cc05-live-labels.json", adjudications: "cc05-live-adjudications.json", sha256: "db4ee13880d53253450a1d8ea44a5d4727ea5703c70249743f7ce64f81e9ffb7", query: "live direct" },
} as const;
const SET_NAME = process.env.CC05_LABELS === "heldout" ? "heldout" : "canal";
const SET = LABEL_SETS[SET_NAME];
const LABELS = path.join(HERE, "private", SET.file);
const ADJUDICATIONS = path.join(HERE, "private", SET.adjudications);
/** Interfaces du moteur pour les noms courts des étiquettes. */
const SURFACES: Record<string, string> = { web: "@224connect/web", admin: "@224connect/admin" };
/** Seuils figés AVANT la première exécution (protocole de la doc). */
const MIN_SCREEN_RECALL = 0.8;
const MIN_SCREEN_PRECISION = 0.8;
const MIN_ENDPOINT_RECALL = 0.85;
const MIN_ENDPOINT_PRECISION = 0.85;
const MIN_HANDLER = 0.95;
const MIN_CALL_FILE = 0.9;
const MIN_GUARDS = 0.8;
const MIN_FILES = 0.9;
/** Contrôles indépendants (lignes relues dans les fichiers). */
const MIN_LINES_OK = 0.98;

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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "soulbah-cc05-proof-"));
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
    await q("SELECT set_config('soulbah.trusted_core', 'unlocked', true), set_config('soulbah.actor', 'console:preuve-cc05', true), set_config('soulbah.change_reason', 'preuve CC LOT 5', true)");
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

const fileCache = new Map<string, string[] | null>();
function fileLines(rel: string): string[] | null {
  if (!fileCache.has(rel)) {
    const abs = path.join(REAL_LOCATION, ...rel.split("/"));
    fileCache.set(rel, fs.existsSync(abs) ? fs.readFileSync(abs, "utf8").split("\n") : null);
  }
  return fileCache.get(rel)!;
}
/** Lignes [from, to] (1-indexées, bornées) d'un fichier du projet, jointes. */
function linesAround(rel: string, from: number, to: number): string | null {
  const l = fileLines(rel);
  return l ? l.slice(Math.max(0, from - 1), Math.max(0, to)).join("\n") : null;
}

// --- évaluation (protocole figé) ----------------------------------------------------------------------------

interface LabelEndpoint {
  method: string;
  frontend_path?: string;
  backend_path: string;
  call_file: string;
  call_line?: number;
  handler_file: string;
  handler_line?: number;
  via?: unknown;
  tables?: string[];
}
interface Labels {
  flow: string;
  screens: { surface: string; route: string; component: string; file: string; status: "in" | "borderline" }[];
  deep: { surface: string; route: string; component: string; file: string; guard?: { auth: string; permission?: string | null }; endpoints: LabelEndpoint[]; uncertain_endpoints?: { method: string; backend_path: string }[]; navigations?: string[] }[];
}
interface Adjudication {
  kind: "screen" | "endpoint";
  surface: string;
  route: string;
  endpoint?: string;
  side: "fp" | "fn";
  verdict: "engine_right" | "label_right";
  reason: string;
  evidence: string;
}
interface FlowEndpoint {
  method: string;
  path: string;
  handler: { file: string; line: number } | null;
  call: { file: string; line: number } | null;
  tables: { name: string }[];
}
interface FlowStep {
  position: number;
  surface: string;
  path: string;
  screen: string | null;
  screen_file: string | null;
  auth_required: boolean | null;
  permissions: string[];
  endpoints: FlowEndpoint[];
}

/** « /x/:id/ », « /x/{id} », « /x/${id} » → « /x/:p » (protocole : paramètres, barre finale). */
export function normPath(p: string): string {
  let x = p.replace(/:[A-Za-z_][\w]*/g, ":p").replace(/\{[^}/]+\}/g, ":p").replace(/\$\{[^}]+\}/g, ":p");
  if (x.length > 1) x = x.replace(/\/+$/, "");
  return x;
}
const normEp = (method: string, p: string) => `${method.toUpperCase()} ${normPath(p)}`;
/** « @224connect/web » → « web » ; nom court des étiquettes laissé. */
const surf = (s: string) => s.split("/").pop()!.toLowerCase();
const screenKey = (surface: string, p: string) => `${surf(surface)}|${normPath(p)}`;
const ratio = (a: number, b: number) => (b ? a / b : 1);
const fmt = (x: number) => x.toFixed(3);

async function main(): Promise<number> {
  const labelsText = fs.readFileSync(LABELS);
  const labelsHash = createHash("sha256").update(labelsText).digest("hex");
  c.measures.labels_sha256 = labelsHash;
  c.measures.label_set = SET_NAME;
  c.measures.query = SET.query;
  c.check(labelsHash === SET.sha256, `étiquettes privées INCHANGÉES depuis le gel (jeu « ${SET_NAME} », SHA-256 ${labelsHash.slice(0, 16)}…)`, { expected: SET.sha256, got: labelsHash });
  const labels = JSON.parse(labelsText.toString("utf8")) as Labels;
  const adjudications: Adjudication[] = fs.existsSync(ADJUDICATIONS) ? (JSON.parse(fs.readFileSync(ADJUDICATIONS, "utf8")) as Adjudication[]) : [];
  if (fs.existsSync(ADJUDICATIONS)) c.measures.adjudications_sha256 = createHash("sha256").update(fs.readFileSync(ADJUDICATIONS)).digest("hex");
  c.check(labels.screens.length > 0 && labels.deep.length > 0, `étiquettes : ${labels.screens.filter((s) => s.status === "in").length} écrans du parcours, ${labels.screens.filter((s) => s.status === "borderline").length} en bordure, ${labels.deep.length} écrans étudiés en détail`);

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
    const boot = await bootstrapAdmin(db, { userId: USER, role: "super_admin", actor: "console:preuve-cc05", env: { ...process.env, SOULBAH_TRUSTED_CORE_KEY: TC_KEY } });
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
    for (const route of [`/api/admin/projects/${SLUG}/ui`, `/api/admin/projects/${SLUG}/ui/routes`, `/api/admin/projects/${SLUG}/ui/screen?path=/`, `/api/admin/projects/${SLUG}/ui/flow?q=x`]) {
      const viaAgent = await api("GET", route, undefined, { "x-agent-key": dev.SOULBAH_AGENT_KEY });
      c.check(viaAgent.status === 403, `clé agent refusée : GET ${route.split("?")[0].replace(SLUG, ":slug")} (403)`, viaAgent.json);
    }
    const repo = (await q("SELECT id, location, access FROM soulbah.project_repositories WHERE project_id = $1 AND name = $2 AND authorized", [projectId, REPO_NAME])).rows[0];
    c.check(repo?.access === "read_only" && fs.realpathSync.native(String(repo.location)).toLowerCase() === REAL_LOCATION.toLowerCase(), `dépôt ${REPO_NAME} en LECTURE SEULE sur ${REAL_LOCATION}`, repo);
    const internet = (await q("SELECT internet_allowed, external_ai_allowed FROM soulbah.system_state WHERE id = 1")).rows[0];
    c.check(internet.internet_allowed === false && internet.external_ai_allowed === false, "interrupteurs Internet et IA externe FERMÉS pendant toute la preuve");

    // 2. Indexation complète (code + graphe + écrans).
    const before = trace().length;
    const idx = await api("POST", `/api/admin/projects/${SLUG}/code/index`, {});
    const w = window(before);
    c.measures.index_ms = idx.ms;
    c.check(idx.status === 200, `indexation (code + graphe + écrans) terminée en ${(idx.ms / 1000).toFixed(1)} s`, idx.status === 200 ? undefined : idx.json);
    const ui = (idx.json.intelligence as { ui?: { model_ms: number; write_ms: number; stats: Record<string, number> } }).ui;
    const st = ui?.stats ?? {};
    Object.assign(c.measures, { ui_model_ms: ui?.model_ms, ui_write_ms: ui?.write_ms, ...Object.fromEntries(Object.entries(st).map(([k, v]) => [`ui_${k}`, v])) });
    c.check(!!ui && st.surfaces >= 2 && st.pages > 0, `écrans relevés : ${st.surfaces} interfaces, ${st.pages} pages (${st.screens_resolved} écrans résolus, ${st.screens_unresolved} non résolus), ${st.redirects} redirections, ${st.guarded} pages gardées, ${st.dynamic_paths} chemins calculés non placés, en ${ui?.model_ms} ms`);
    c.check(st.api_calls > 0 && st.links > 0, `appels : ${st.api_calls} appels d'API (${st.api_calls_matched} reliés, ${st.api_calls_ambiguous} ambigus, ${st.api_calls_unmatched} sans endpoint connu), ${st.navigation_calls} navigations ; ${st.links} liens écran → endpoint, ${st.navigations} liens écran → écran`);
    c.check(st.screens_unresolved <= Math.max(1, st.pages * 0.05), `écrans non résolus : ${st.screens_unresolved}/${st.pages} (≤ 5 %)`);
    const patterns = ((await q("SELECT excluded_patterns FROM soulbah.project_repositories WHERE id = $1", [repo.id])).rows[0]?.excluded_patterns ?? []) as string[];
    const exclusions = new ExclusionList(patterns);
    const touchedExcluded = w.fsAccess.filter((t) => t.rel && !t.rel.startsWith("..") && exclusions.match(t.rel));
    c.check(touchedExcluded.length === 0, `AUCUN chemin exclu ouvert, lu, listé ni interrogé pendant l'indexation (${w.fsAccess.length} accès tracés)`, touchedExcluded.slice(0, 20));
    const r0 = (idx.json.repositories as { repository: string; files_opened: number }[]).find((r) => r.repository === REPO_NAME)!;
    const reads = w.fsAccess.filter((t) => /readFile|open|createReadStream/i.test(t.op));
    c.check(reads.length === r0.files_opened, `trace : ${reads.length} lecture(s) = ${r0.files_opened} fichier(s) déclarés lus par le lecteur (écrans et graphe ne relisent rien)`);
    const py = w.spawns.filter((s) => /python/i.test(path.basename(String(s.cmd))));
    const others = w.spawns.filter((s) => !py.includes(s));
    const projectN = REAL_LOCATION.toLowerCase();
    const badPy = py.filter((s) => (s.args ?? []).slice(0, 4).join(" ") !== "-I -S -B -c" || !s.cwd || path.resolve(s.cwd).toLowerCase().startsWith(projectN) || (s.args ?? []).some((a) => a.toLowerCase().includes(projectN)));
    c.check(others.length === 0, "aucun autre programme lancé (ni navigateur, ni outil du projet, ni git) : le frontend n'est JAMAIS exécuté", others);
    c.check(badPy.length === 0, `interpréteur Python ISOLÉ seulement (-I -S -B, dossier temporaire) : ${py.length} lancement(s)`, badPy.slice(0, 3));
    const external = w.connects.filter((e) => !isLoopback(e));
    c.check(external.length === 0, `aucune connexion hors de la machine pendant l'indexation (${w.connects.length} connexion(s) locales : base de dev)`, external);

    // 3. Réindexation sans changement.
    const again = await api("POST", `/api/admin/projects/${SLUG}/code/index`, {});
    const sum = (o: Record<string, Record<string, number>> | undefined) => Object.values(o ?? {}).reduce((n, x) => n + (x.inserted ?? 0) + (x.updated ?? 0) + (x.deleted ?? 0), 0);
    const intel2 = again.json.intelligence as { writes: Record<string, Record<string, number>>; ui?: { writes: Record<string, Record<string, number>> } };
    const codeRewritten = sum(again.json.writes as Record<string, Record<string, number>>);
    const graphRewritten = sum(intel2?.writes);
    const uiRewritten = sum(intel2?.ui?.writes);
    Object.assign(c.measures, { reindex_ms: again.ms, reindex_code_rows: codeRewritten, reindex_graph_rows: graphRewritten, reindex_ui_rows: uiRewritten });
    c.check(again.status === 200 && graphRewritten === 0 && uiRewritten === 0, `réindexation en ${(again.ms / 1000).toFixed(1)} s : ${uiRewritten} ligne(s) des écrans et ${graphRewritten} du graphe réécrites (${codeRewritten} du code : fichiers du projet modifiés entre-temps)`, intel2?.ui?.writes);

    // 4. Vérifications indépendantes (fichiers relus ICI, hors de node-api).
    const routes = (
      await q(
        `SELECT s.name AS surface, r.path, r.role, df.path AS decl_file, r.declared_line, c.name AS screen, sf.path AS screen_file, ss.line_start AS screen_line
         FROM soulbah.ui_routes r JOIN soulbah.ui_surfaces s ON s.id = r.surface_id
         LEFT JOIN soulbah.code_files df ON df.id = r.declared_file_id
         LEFT JOIN soulbah.ui_components c ON c.id = r.screen_component_id
         LEFT JOIN soulbah.code_symbols ss ON ss.id = c.symbol_id LEFT JOIN soulbah.code_files sf ON sf.id = ss.file_id
         WHERE s.project_id = $1 AND s.repository_id = $2`,
        [projectId, repo.id],
      )
    ).rows as { surface: string; path: string; role: string; decl_file: string | null; declared_line: number | null; screen: string | null; screen_file: string | null; screen_line: number | null }[];
    // La déclaration porte le dernier segment du chemin tel qu'écrit (« :ref », « nouveau », « * »), ou « index ».
    const badDecl = routes.filter((r) => {
      if (!r.decl_file || !r.declared_line) return true;
      const text = linesAround(r.decl_file, r.declared_line, r.declared_line + 3);
      if (text === null) return true;
      const last = r.path.split("/").filter(Boolean).pop();
      return !(last ? text.includes(last) : /path|index/.test(text)) && !/\bindex\b/.test(text);
    });
    c.measures.routes_checked = routes.length;
    c.check(routes.length > 0 && ratio(routes.length - badDecl.length, routes.length) >= MIN_LINES_OK, `routes relues dans les fichiers : ${routes.length - badDecl.length}/${routes.length} pointent une ligne qui porte leur chemin`, badDecl.slice(0, 10));
    // L'écran pointe sa définition : la ligne (ou les deux suivantes) porte son nom, ou un export par défaut.
    const pages = routes.filter((r) => r.role === "page");
    const badScreen = pages.filter((r) => {
      if (!r.screen_file || !r.screen_line) return true;
      const text = linesAround(r.screen_file, r.screen_line, r.screen_line + 2);
      const name = (r.screen ?? "").split(".").pop() ?? "";
      return text === null || !(text.includes(name) || /export\s+default/.test(text) || /\b(Component|default)\b/.test(name));
    });
    c.check(pages.length > 0 && ratio(pages.length - badScreen.length, pages.length) >= MIN_LINES_OK, `écrans relus dans les fichiers : ${pages.length - badScreen.length}/${pages.length} pages pointent la définition de leur écran`, badScreen.slice(0, 10));
    const calls = (
      await q(
        `SELECT f.path AS file, k.line, k.path_pattern, k.kind FROM soulbah.ui_api_calls k JOIN soulbah.code_files f ON f.id = k.file_id
         WHERE k.project_id = $1 AND f.repository_id = $2 AND (k.endpoint_id IS NOT NULL OR k.target_route_id IS NOT NULL)`,
        [projectId, repo.id],
      )
    ).rows as { file: string; line: number; path_pattern: string; kind: string }[];
    // Un appel relié pointe une ligne (ou les 5 suivantes) qui porte un segment littéral de son chemin ; ou qui nomme
    // une constante (« to: X_PATH », « <Link to={target}> ») dont la déclaration le porte : même fichier, sinon
    // constante de l'index du projet (fichier et ligne relus ICI).
    const constantsOf = new Map<string, { file: string; line: number }[]>();
    for (const s of (
      await q(
        `SELECT s.name, f.path AS file, s.line_start AS line FROM soulbah.code_symbols s JOIN soulbah.code_files f ON f.id = s.file_id
         WHERE f.repository_id = $1 AND s.kind IN ('constant', 'variable', 'function')`,
        [repo.id],
      )
    ).rows as { name: string; file: string; line: number }[]) {
      constantsOf.set(s.name, [...(constantsOf.get(s.name) ?? []), { file: s.file, line: s.line }]);
    }
    const carries = (file: string, from: number, lits: string[]) => {
      const text = linesAround(file, from, from + 6);
      return text !== null && lits.some((s) => text.includes(s));
    };
    const viaConstant = (k: { file: string; line: number }, text: string, lits: string[]) => {
      const lines = fileLines(k.file) ?? [];
      for (const id of new Set(text.match(/\b[A-Za-z_$][\w$]*\b/g) ?? [])) {
        if (id.length < 3) continue;
        const decl = new RegExp(`\\b(const|let|var|function)\\s+${id.replace(/\$/g, "\\$")}\\b`);
        for (let i = 0; i < lines.length; i++) if (decl.test(lines[i]) && carries(k.file, i + 1, lits)) return true;
        for (const d of constantsOf.get(id) ?? []) if (carries(d.file, d.line, lits)) return true;
      }
      return false;
    };
    const withLiteral = calls.filter((k) => k.path_pattern.split("/").some((s) => s && s !== ":*"));
    let throughConstant = 0;
    const badCalls = withLiteral.filter((k) => {
      const text = linesAround(k.file, k.line, k.line + 5);
      const lits = k.path_pattern.split("/").filter((s) => s && s !== ":*");
      if (text === null) return true;
      if (lits.some((s) => text.includes(s))) return false;
      if (viaConstant(k, text, lits)) {
        throughConstant += 1;
        return false;
      }
      return true;
    });
    c.measures.calls_through_constant = throughConstant;
    c.measures.calls_checked = withLiteral.length;
    fs.writeFileSync(path.join(tmp, "lines-unmatched.json"), JSON.stringify({ routes: badDecl, screens: badScreen, calls: badCalls }, null, 2)); // PRIVÉ
    c.check(withLiteral.length > 0 && ratio(withLiteral.length - badCalls.length, withLiteral.length) >= MIN_LINES_OK, `appels relus dans les fichiers : ${withLiteral.length - badCalls.length}/${withLiteral.length} appels reliés pointent une ligne qui porte leur chemin (${throughConstant} par une constante relue à sa déclaration)`, badCalls.slice(0, 10));

    // 5. Le parcours, hors ligne.
    const evalStart = trace().length;
    const fr = await api("GET", `/api/admin/projects/${SLUG}/ui/flow?q=${encodeURIComponent(SET.query)}`);
    c.measures.flow_ms = fr.ms;
    const flow = fr.json as { found: boolean; steps: FlowStep[]; around: { path: string }[]; files: Record<string, string[]>; totals: Record<string, number> };
    c.check(fr.status === 200 && flow.found, `parcours « ${SET.query} » : ${flow.totals?.steps ?? 0} étapes, ${flow.totals?.endpoints ?? 0} endpoints, ${flow.totals?.tables ?? 0} tables, ${flow.totals?.files ?? 0} fichiers — ${fr.ms} ms`);
    const steps = new Map<string, FlowStep>((flow.steps ?? []).map((s) => [screenKey(s.surface, s.path), s]));
    const adj = (kind: Adjudication["kind"], side: Adjudication["side"]) => adjudications.filter((a) => a.kind === kind && a.side === side && a.verdict === "engine_right");

    // 5a. Écrans du parcours.
    const labelled = new Map(labels.screens.map((s) => [screenKey(s.surface, s.route), s]));
    const inKeys = labels.screens.filter((s) => s.status === "in").map((s) => screenKey(s.surface, s.route));
    const notReallyIn = new Set(adj("screen", "fn").map((a) => screenKey(a.surface, a.route)));
    const inCounted = inKeys.filter((k) => !notReallyIn.has(k));
    const screensFound = inCounted.filter((k) => steps.has(k));
    const screensMissed = inCounted.filter((k) => !steps.has(k));
    const unlabelled = [...steps.keys()].filter((k) => !labelled.has(k));
    const reallyIn = new Set(adj("screen", "fp").map((a) => screenKey(a.surface, a.route)));
    const stepsIn = [...steps.keys()].filter((k) => labelled.get(k)?.status === "in" || reallyIn.has(k)).length;
    const stepsOut = unlabelled.filter((k) => !reallyIn.has(k)).length;
    const borderline = [...steps.keys()].filter((k) => labelled.get(k)?.status === "borderline").length;
    const screenRecall = ratio(screensFound.length, inCounted.length);
    const screenPrecision = ratio(stepsIn, stepsIn + stepsOut);
    Object.assign(c.measures, { screens_in: inCounted.length, screens_found: screensFound.length, screens_borderline_steps: borderline, screens_unlabelled_steps: unlabelled.length, screen_recall: Number(fmt(screenRecall)), screen_precision: Number(fmt(screenPrecision)) });
    c.check(screenRecall >= MIN_SCREEN_RECALL, `écrans du parcours retrouvés : ${screensFound.length}/${inCounted.length} = ${fmt(screenRecall)} ≥ ${MIN_SCREEN_RECALL}`, { missed: screensMissed });
    c.check(screenPrecision >= MIN_SCREEN_PRECISION, `étapes justes : ${stepsIn}/${stepsIn + stepsOut} = ${fmt(screenPrecision)} ≥ ${MIN_SCREEN_PRECISION} (${borderline} étape(s) en bordure, neutres ; ${unlabelled.length} hors des étiquettes)`, { unlabelled });

    // 5b. Écrans étudiés en détail : endpoints, gestionnaires, fichiers d'appel, gardes, tables, navigations.
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let atp = 0;
    let afp = 0;
    let afn = 0;
    let handlerOk = 0;
    let callOk = 0;
    let guardsOk = 0;
    let tablesWant = 0;
    let tablesFound = 0;
    let navWant = 0;
    let navFound = 0;
    let navExtra = 0;
    const labelFiles = new Set<string>();
    const perScreen: Record<string, unknown>[] = [];
    for (const d of labels.deep) {
      const key = screenKey(d.surface, d.route);
      labelFiles.add(d.file);
      for (const e of d.endpoints) {
        labelFiles.add(e.call_file);
        labelFiles.add(e.handler_file);
      }
      const want = new Map(d.endpoints.map((e) => [normEp(e.method, e.backend_path), e]));
      const unsure = new Set((d.uncertain_endpoints ?? []).map((e) => normEp(e.method, e.backend_path)));
      const engineRightFp = new Set(adjudications.filter((a) => a.kind === "endpoint" && a.side === "fp" && a.verdict === "engine_right" && screenKey(a.surface, a.route) === key).map((a) => normEp(...(a.endpoint ?? "").split(" ") as [string, string])));
      const engineRightFn = new Set(adjudications.filter((a) => a.kind === "endpoint" && a.side === "fn" && a.verdict === "engine_right" && screenKey(a.surface, a.route) === key).map((a) => normEp(...(a.endpoint ?? "").split(" ") as [string, string])));
      const s = steps.get(key);
      if (!s) {
        fn += want.size;
        afn += [...want.keys()].filter((k) => !engineRightFn.has(k)).length;
        navWant += (d.navigations ?? []).length;
        perScreen.push({ screen: key, found: false });
        c.check(false, `${d.surface} ${d.route} : écran étudié présent dans le parcours`);
        continue;
      }
      const got = new Map<string, FlowEndpoint[]>();
      for (const e of s.endpoints) {
        const k = normEp(e.method, e.path);
        got.set(k, [...(got.get(k) ?? []), e]);
      }
      const hit = [...want.keys()].filter((k) => got.has(k));
      const extra = [...got.keys()].filter((k) => !want.has(k) && !unsure.has(k));
      const miss = [...want.keys()].filter((k) => !got.has(k));
      tp += hit.length;
      fp += extra.length;
      fn += miss.length;
      const stale = adjudications.filter((a) => a.kind === "endpoint" && a.verdict === "engine_right" && screenKey(a.surface, a.route) === key && !(a.side === "fp" ? extra : miss).includes(normEp(...(a.endpoint ?? "").split(" ") as [string, string])));
      if (stale.length) c.check(false, `${d.surface} ${d.route} : arbitrage sans désaccord correspondant`, stale);
      atp += hit.length + extra.filter((k) => engineRightFp.has(k)).length;
      afp += extra.filter((k) => !engineRightFp.has(k)).length;
      afn += miss.filter((k) => !engineRightFn.has(k)).length;
      for (const k of hit) {
        const wl = want.get(k)!;
        const g = got.get(k)!;
        if (g.some((e) => e.handler?.file === wl.handler_file)) handlerOk += 1;
        if (g.some((e) => e.call?.file === wl.call_file)) callOk += 1;
        const gt = new Set(g.flatMap((e) => e.tables.map((t) => t.name.toLowerCase().split(".").pop()!)));
        for (const t of wl.tables ?? []) {
          tablesWant += 1;
          if (gt.has(t.toLowerCase().split(".").pop()!)) tablesFound += 1;
        }
      }
      const authWanted = d.guard?.auth === "required";
      const perm = d.guard?.permission ?? null;
      const guardOk = (s.auth_required === true) === authWanted && (perm === null || s.permissions.includes(perm));
      if (guardOk) guardsOk += 1;
      // Navigations : détail de l'écran (toutes ses cibles, pas seulement celles du parcours).
      const sr = await api("GET", `/api/admin/projects/${SLUG}/ui/screen?surface=${encodeURIComponent(SURFACES[d.surface] ?? d.surface)}&path=${encodeURIComponent(d.route)}`);
      const navGot = new Set(((sr.json.navigates_to as { path: string }[] | undefined) ?? []).map((x) => normPath(x.path)));
      const navLab = new Set((d.navigations ?? []).map(normPath));
      navWant += navLab.size;
      navFound += [...navLab].filter((x) => navGot.has(x)).length;
      navExtra += [...navGot].filter((x) => !navLab.has(x)).length;
      perScreen.push({ screen: key, endpoints: { expected: want.size, found: hit.length, extra, missed: miss }, guard: { ok: guardOk, engine: { auth: s.auth_required, permissions: s.permissions }, label: d.guard }, navigations: { expected: navLab.size, found: [...navLab].filter((x) => navGot.has(x)).length } });
      c.check(true, `${d.surface} ${d.route} : ${hit.length}/${want.size} endpoints, ${extra.length} en plus, garde ${guardOk ? "juste" : "FAUSSE"}`);
    }
    const allFlowFiles = new Set(Object.values(flow.files ?? {}).flat());
    const filesFound = [...labelFiles].filter((f) => allFlowFiles.has(f));
    Object.assign(c.measures, {
      endpoints_raw_recall: Number(fmt(ratio(tp, tp + fn))),
      endpoints_raw_precision: Number(fmt(ratio(tp, tp + fp))),
      endpoints_adjudicated_recall: Number(fmt(ratio(atp, atp + afn))),
      endpoints_adjudicated_precision: Number(fmt(ratio(atp, atp + afp))),
      handler_files: `${handlerOk}/${tp}`,
      call_files: `${callOk}/${tp}`,
      guards: `${guardsOk}/${labels.deep.length}`,
      tables: `${tablesFound}/${tablesWant}`,
      navigations: `${navFound}/${navWant} (+${navExtra} hors étiquettes)`,
      labelled_files_in_flow: `${filesFound.length}/${labelFiles.size}`,
      adjudications: adjudications.length,
    });
    c.check(ratio(atp, atp + afn) >= MIN_ENDPOINT_RECALL, `rappel des endpoints des écrans étudiés (arbitré) ${fmt(ratio(atp, atp + afn))} ≥ ${MIN_ENDPOINT_RECALL} (brut ${tp}/${tp + fn})`);
    c.check(ratio(atp, atp + afp) >= MIN_ENDPOINT_PRECISION, `précision des endpoints des écrans étudiés (arbitrée) ${fmt(ratio(atp, atp + afp))} ≥ ${MIN_ENDPOINT_PRECISION} (brute ${tp}/${tp + fp})`);
    c.check(ratio(handlerOk, tp) >= MIN_HANDLER, `gestionnaire backend juste : ${handlerOk}/${tp} ≥ ${MIN_HANDLER}`);
    c.check(ratio(callOk, tp) >= MIN_CALL_FILE, `fichier d'appel frontend juste : ${callOk}/${tp} ≥ ${MIN_CALL_FILE}`);
    c.check(ratio(guardsOk, labels.deep.length) >= MIN_GUARDS, `garde (connexion, permission) juste : ${guardsOk}/${labels.deep.length} ≥ ${MIN_GUARDS}`);
    c.check(ratio(filesFound.length, labelFiles.size) >= MIN_FILES, `parcours reconstitué AVEC SES FICHIERS : ${filesFound.length}/${labelFiles.size} fichiers étiquetés (écran, appel, gestionnaire) présents dans le parcours ≥ ${MIN_FILES}`, [...labelFiles].filter((f) => !allFlowFiles.has(f)));
    const groups = flow.files ?? {};
    c.check(["screens", "ui_code", "api_handlers", "migrations"].every((g) => (groups[g] ?? []).length > 0), `fichiers par couche : ${Object.entries(groups).map(([g, l]) => `${g} ${l.length}`).join(", ")}`);
    const missingOnDisk = [...allFlowFiles].filter((f) => !fs.existsSync(path.join(REAL_LOCATION, ...f.split("/"))));
    c.check(missingOnDisk.length === 0, `chaque fichier du parcours existe dans le projet (${allFlowFiles.size} relus ICI)`, missingOnDisk.slice(0, 10));
    const ew = window(evalStart);
    c.check(ew.fsAccess.length === 0, "HORS LIGNE : parcours et détail des écrans n'ont touché AUCUN fichier du projet (base locale seulement)", ew.fsAccess.slice(0, 5));
    c.check(ew.spawns.length === 0, "HORS LIGNE : aucun programme lancé pendant le parcours", ew.spawns);
    c.check(ew.connects.every(isLoopback), `HORS LIGNE : aucune connexion hors de la machine pendant le parcours (${ew.connects.length} connexion(s) locales)`, ew.connects.filter((e: TraceEntry) => !isLoopback(e)));
    fs.writeFileSync(path.join(tmp, "screens.json"), JSON.stringify(perScreen, null, 2)); // PRIVÉ (décrit l'intérieur du projet)

    // 6. Vue d'ensemble, audit.
    const overview = await api("GET", `/api/admin/projects/${SLUG}/ui`);
    c.check(overview.status === 200 && Array.isArray(overview.json.surfaces) && (overview.json.surfaces as unknown[]).length >= 2, `vue d'ensemble : ${(overview.json.surfaces as unknown[] | undefined)?.length ?? 0} interfaces`);
    const audits = await q("SELECT actor, data FROM soulbah.audit_logs WHERE seq > $1 AND action = 'project.code_graph_built' ORDER BY seq", [seq0]);
    c.check(audits.rows.length === 2 && audits.rows.every((a) => a.actor === `user:${USER}` && a.data?.ui), `audit : ${audits.rows.length} construction(s), compteurs des écrans compris`, audits.rows.map((a) => a.data?.ui));
    c.check(!/\/v1\/|<Route|import\(/i.test(JSON.stringify(audits.rows)), "audit sans chemin, ni code, ni contenu de fichier");
    const chain = await api("GET", "/api/v2/audit/verify");
    c.check(chain.status === 200 && chain.json.ok === true, "chaîne d'audit intègre", chain.json);
    const outside = window(0).connects.filter((e) => !isLoopback(e));
    c.check(outside.length === 0, "toute la vie du processus node-api : aucune connexion hors de la machine", outside);
    await api("DELETE", "/api/admin/session");
    console.log("\nÉcrans (détail, PRIVÉ : décrit l'intérieur du projet) :", path.join(tmp, "screens.json"));
  } catch (e) {
    c.check(false, "exécution de la preuve", (e as Error).stack ?? (e as Error).message);
  } finally {
    procs.killAll();
    await cleanupAdmin().catch((e) => console.error("nettoyage :", (e as Error).message));
    await db.end().catch(() => {});
  }
  const report = { lot: "CC LOT 5", at: new Date().toISOString(), project: REAL_LOCATION, measures: c.measures, checks: c.list.length, failed: c.failed.length, logs: tmp };
  fs.writeFileSync(path.join(tmp, "report.json"), JSON.stringify({ ...report, details: c.list }, null, 2));
  console.log(`\n${JSON.stringify(report, null, 2)}`);
  return c.failed.length ? 1 : 0;
}

main().then((code) => process.exit(code));
