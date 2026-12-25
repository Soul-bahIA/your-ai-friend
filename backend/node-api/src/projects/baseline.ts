// CC LOT 2 — baseline d'un dépôt enregistré : composants, versions, dépendances, migrations, routes.
//
// Tout passe par ProjectReader (exclusions vérifiées avant ouverture, aucun lien suivi, lecture seule). Le
// contenu lu n'est JAMAIS stocké : seuls des noms, versions, chemins de fichiers et chemins de routes en sont
// extraits, et masqués (scrub). Les routes sont relevées fichier par fichier (préfixes de montage : LOT 4).
// Aucun processus n'est lancé : la commande git exécuterait la configuration du dépôt analysé (filtres
// clean/smudge, fsmonitor…) et lirait les fichiers exclus qu'il suit. La présence d'un dépôt git est déduite du
// seul NOM « .git » dans le listage de la racine ; commit et branche viendront du LOT 7 (Git memory, isolé).
import path from "node:path";
import { redactText } from "../v2/security/redactSecrets.js";
import { wellFormedText } from "./codeIndex/types.js";
import type { ProjectReader, ReaderJournal } from "./reader.js";

export const MAX_ROUTES = 2_000;
export const MAX_MIGRATION_FILES = 1_000;
export const MAX_SOURCE_FILES_SCANNED = 4_000;

export type ComponentKind = "frontend" | "backend" | "api" | "database" | "worker" | "mobile" | "infrastructure" | "library" | "other";

export interface BaselineComponent {
  key: string;
  name: string;
  kind: ComponentKind;
  path: string;
  manifest: string;
  version: string | null;
  scripts: string[];
  frameworks: string[];
}

export interface BaselineDependency {
  component_key: string;
  ecosystem: "npm" | "pypi";
  name: string;
  version: string;
  is_dev: boolean;
}

export interface BaselineMigrationSet {
  dir: string;
  count: number;
  first: string | null;
  last: string | null;
  files: string[];
}

export interface BaselineRoute {
  method: string;
  path: string;
  file: string;
  line: number;
  framework: "fastify-express" | "fastapi-flask";
}

export interface BaselineGit {
  /** Un dossier « .git » figure à la racine (nom seulement : jamais ouvert). */
  present: boolean;
  commit: string | null;
  branch: string | null;
  dirty_files: number | null;
}

export interface Baseline {
  scanned_at: string;
  git: BaselineGit;
  version: string | null;
  components: BaselineComponent[];
  dependencies: BaselineDependency[];
  migrations: BaselineMigrationSet[];
  routes: BaselineRoute[];
  routes_truncated: boolean;
  files: { total: number; by_extension: Record<string, number> };
  reader: {
    opened: number;
    excluded: ReaderJournal["excluded"];
    secret_samples: string[];
    /** Fichiers non lus car à liens physiques multiples (noms non exclus). */
    hardlink_samples: string[];
    skipped: ReaderJournal["skipped"];
    entries_seen: number;
    truncated: boolean;
  };
}

// --- utilitaires purs -------------------------------------------------------------------------------------

/**
 * Clé de composant valide (^[a-z0-9][a-z0-9_.-]{0,99}$) depuis un dossier relatif. Deux dossiers peuvent donner
 * la même clé (« a.b » et « a/b », noms non latins) : computeBaseline les rend uniques.
 */
export function componentKey(dir: string): string {
  if (!dir) return "root";
  const k = dir
    .toLowerCase()
    .replace(/\//g, ".")
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 100);
  return k || "root";
}

const FRONTEND = ["react", "vue", "svelte", "next", "nuxt", "@angular/core", "solid-js", "vite", "preact"];
const BACKEND_JS = ["fastify", "express", "koa", "hono", "@nestjs/core", "@hapi/hapi", "restify"];
const MOBILE = ["react-native", "expo", "@capacitor/core", "@ionic/core"];
const BACKEND_PY = ["fastapi", "flask", "django", "starlette", "aiohttp", "sanic", "litestar"];
const WORKER_PY = ["celery", "rq", "dramatiq", "arq"];

export function classify(deps: string[], ecosystem: "npm" | "pypi"): { kind: ComponentKind; frameworks: string[] } {
  const has = (list: string[]) => list.filter((d) => deps.includes(d));
  if (ecosystem === "npm") {
    const mobile = has(MOBILE);
    if (mobile.length) return { kind: "mobile", frameworks: mobile };
    const back = has(BACKEND_JS);
    if (back.length) return { kind: "backend", frameworks: back };
    const front = has(FRONTEND);
    if (front.length) return { kind: "frontend", frameworks: front };
    return { kind: deps.length ? "library" : "other", frameworks: [] };
  }
  const back = has(BACKEND_PY);
  if (back.length) return { kind: "backend", frameworks: back };
  const worker = has(WORKER_PY);
  if (worker.length) return { kind: "worker", frameworks: worker };
  return { kind: deps.length ? "library" : "other", frameworks: [] };
}

/**
 * Valeur extraite d'un fichier du projet avant tout stockage : identifiants d'URL (« //jeton@hôte ») et secrets
 * reconnaissables (clés d'API, jetons, JWT…) masqués. Une version de dépendance peut être une URL git portant
 * un jeton.
 */
export function scrub(s: string): string {
  let out = s.replace(/(\/\/)[^/@\s]+@/g, "$1***@");
  // Une URL porte souvent un jeton dans sa requête (?access_token=, ?sig=, X-Amz-Signature…) : retirée.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(out) || /^git\+/i.test(out)) out = out.replace(/[?#].*$/, "");
  return redactText(out);
}

/** Segment de chemin qui ressemble à un jeton (long, lettres ET chiffres, pas un paramètre « :id »/« {id} »). */
function tokenLike(segment: string): boolean {
  if (/^[:{]/.test(segment)) return false;
  return segment.length >= 24 && /[a-z]/i.test(segment) && /\d/.test(segment) && !/^[a-z]+(-[a-z]+)+$/i.test(segment);
}

/** Chemin de route : sans requête ni fragment, segments à l'allure de jeton masqués, secrets reconnaissables masqués. */
export function scrubRoutePath(p: string): string {
  const noQuery = wellFormedText(p).replace(/[?#].*$/, "");
  const parts = noQuery.split("/").map((seg) => (tokenLike(seg) ? "[secret masqué]" : seg));
  return scrub(parts.join("/")).slice(0, 300);
}

function cleanVersion(v: unknown): string {
  const s = typeof v === "string" ? v.trim() : "";
  return scrub(s || "*").slice(0, 100);
}

/** package.json → nom, version, scripts, dépendances (dev séparées). Null si illisible. */
export function parsePackageJson(text: string): { name: string | null; version: string | null; scripts: string[]; deps: { name: string; version: string; is_dev: boolean }[]; workspaces: boolean } | null {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) return null;
  const o = j as Record<string, unknown>;
  const deps: { name: string; version: string; is_dev: boolean }[] = [];
  for (const [field, isDev] of [["dependencies", false], ["devDependencies", true], ["optionalDependencies", false], ["peerDependencies", false]] as const) {
    const d = o[field];
    if (d && typeof d === "object" && !Array.isArray(d)) {
      for (const [name, version] of Object.entries(d as Record<string, unknown>)) {
        if (name && name.length <= 300 && !deps.some((x) => x.name === name)) deps.push({ name: scrub(name).slice(0, 300), version: cleanVersion(version), is_dev: isDev });
      }
    }
  }
  const scripts = o.scripts && typeof o.scripts === "object" && !Array.isArray(o.scripts) ? Object.keys(o.scripts as object).slice(0, 100) : [];
  return {
    name: typeof o.name === "string" && o.name.trim() ? scrub(o.name.trim()).slice(0, 200) : null,
    version: typeof o.version === "string" && o.version.trim() ? scrub(o.version.trim()).slice(0, 100) : null,
    scripts,
    deps,
    workspaces: o.workspaces !== undefined,
  };
}

/** « fastapi[all]>=0.110,<1 ; python_version>'3.8' » → { name: "fastapi", version: ">=0.110,<1" }. */
export function parseRequirement(raw: string): { name: string; version: string } | null {
  const s = raw.split(";")[0].split("#")[0].trim();
  if (!s || s.startsWith("-") || /^[a-z][a-z0-9+.-]*:\/\//i.test(s) || s.startsWith(".") || s.startsWith("/")) return null;
  const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(.*)$/.exec(s);
  if (!m) return null;
  const name = m[1].toLowerCase().replace(/_/g, "-");
  const rest = m[2].replace(/^@.*$/, "").trim();
  // Une version commence par un opérateur PEP 440 (==, >=, ~=, !=, <, >, ===) ; « CLE=valeur » (un fichier
  // .env déguisé ou lié) n'est PAS une exigence et n'est jamais retenue.
  if (rest && !/^(===|==|>=|<=|~=|!=|<|>)/.test(rest)) return null;
  return { name, version: cleanVersion(rest) };
}

/** Ligne TOML sans son commentaire (« # » hors chaîne). */
function stripTomlComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\" && quote === '"') i += 1;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#") return line.slice(0, i);
  }
  return line;
}

/** Profondeur des crochets d'un tableau TOML, chaînes ignorées (0 = tableau fermé). */
function arrayDepth(text: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\" && quote === '"') i += 1;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "[") depth += 1;
    else if (c === "]") depth -= 1;
  }
  return depth;
}

function tomlStrings(arrayBody: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(arrayBody))) out.push(m[1] ?? m[2]);
  return out;
}

/**
 * pyproject.toml (sous-ensemble) : [project] name, version, dependencies ; groupes optionnels et de dev
 * ([project.optional-dependencies], [dependency-groups], [tool.uv] dev-dependencies) ; [tool.poetry.dependencies].
 */
export function parsePyproject(text: string): { name: string | null; version: string | null; deps: { name: string; version: string; is_dev: boolean }[] } {
  const lines = text.split(/\r?\n/);
  let table = "";
  let name: string | null = null;
  let version: string | null = null;
  const deps: { name: string; version: string; is_dev: boolean }[] = [];
  const add = (req: string, isDev: boolean) => {
    const r = parseRequirement(req);
    if (r && r.name !== "python" && !deps.some((d) => d.name === r.name)) deps.push({ ...r, is_dev: isDev });
  };
  for (let i = 0; i < lines.length; i++) {
    const line = stripTomlComment(lines[i]).trim();
    const t = /^\[\[?([^\]]+)\]\]?$/.exec(line);
    if (t) {
      table = t[1].trim();
      continue;
    }
    const kv = /^([A-Za-z0-9_."-]+)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].replace(/"/g, "");
    let value = kv[2];
    // Tableau (éventuellement sur plusieurs lignes) : fin au crochet fermant de PROFONDEUR 0, hors chaînes
    // (« uvicorn[standard] » ne ferme pas le tableau), commentaires des lignes suivantes retirés.
    if (value.startsWith("[")) {
      let depth = arrayDepth(value);
      while (depth > 0 && i + 1 < lines.length) {
        const next = stripTomlComment(lines[++i]);
        value += `\n${next}`;
        depth = arrayDepth(value);
      }
    }
    const str = /^"([^"]*)"|^'([^']*)'/.exec(value);
    if (table === "project" && key === "name" && str && (str[1] ?? str[2]).trim()) name = scrub((str[1] ?? str[2]).trim()).slice(0, 200);
    else if (table === "project" && key === "version" && str && (str[1] ?? str[2]).trim()) version = scrub((str[1] ?? str[2]).trim()).slice(0, 100);
    else if (table === "project" && key === "dependencies") tomlStrings(value).forEach((d) => add(d, false));
    else if (table === "project.optional-dependencies" || table === "dependency-groups") tomlStrings(value).forEach((d) => add(d, /dev|test|lint/i.test(key)));
    else if (table === "tool.uv" && key === "dev-dependencies") tomlStrings(value).forEach((d) => add(d, true));
    else if (/^tool\.poetry\.(dev-)?dependencies$|^tool\.poetry\.group\.[^.]+\.dependencies$/.test(table)) {
      const isDev = !/^tool\.poetry\.dependencies$/.test(table);
      const ver = str ? (str[1] ?? str[2]) : (/version\s*=\s*"([^"]*)"/.exec(value)?.[1] ?? "*");
      if (key.toLowerCase() !== "python" && !deps.some((d) => d.name === key.toLowerCase())) deps.push({ name: key.toLowerCase().slice(0, 300), version: cleanVersion(ver), is_dev: isDev });
    }
  }
  return { name, version, deps };
}

export function parseRequirementsTxt(text: string, isDev: boolean): { name: string; version: string; is_dev: boolean }[] {
  const out: { name: string; version: string; is_dev: boolean }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const r = parseRequirement(line);
    if (r && !out.some((d) => d.name === r.name)) out.push({ ...r, is_dev: isDev });
  }
  return out;
}

// Quantificateurs BORNÉS (pas de balayage jusqu'à la fin du fichier à chaque tentative : linéaire). Les
// blancs autorisent les retours à la ligne (`app.get(\n  "/x",` : forme courante en Fastify) et les
// paramètres de type peuvent être imbriqués (`app.get<{ Querystring: Record<string, string> }>(`) : ils
// restent bornés (40 blancs, 400 caractères de type).
const JS_ROUTE = /\b(?:app|router|fastify|server|instance|api|routes|r)\s{0,40}\.\s{0,40}(get|post|put|patch|delete|options|head|all)\s{0,40}(?:<[^()]{0,400}?>)?\s{0,40}\(\s{0,40}(['"`])(\/[^'"`\n]{0,300})\2/g;
const PY_ROUTE = /@[ \t]*\w{1,60}[ \t]*\.[ \t]*(get|post|put|patch|delete|options|head|websocket|api_route|route)[ \t]*\(\s{0,40}(?:path[ \t]*=[ \t]*)?(['"])(\/[^'"\n]{0,300})\2/g;

/**
 * Routes déclarées dans un fichier source (chemin local au fichier : préfixes de montage non résolus). Les
 * numéros de ligne sont comptés au fil de l'eau (linéaire : un fichier hostile de 500 Ko et 30 000 routes ne
 * bloque plus le processus) ; au plus `budget` routes.
 */
export function extractRoutes(file: string, text: string, budget = MAX_ROUTES): BaselineRoute[] {
  const ext = path.posix.extname(file).toLowerCase();
  const out: BaselineRoute[] = [];
  if (budget <= 0) return out;
  const py = ext === ".py";
  const re = new RegExp((py ? PY_ROUTE : JS_ROUTE).source, "g");
  let m: RegExpExecArray | null;
  let line = 1;
  let counted = 0;
  while ((m = re.exec(text))) {
    for (let i = counted; i < m.index; i++) if (text.charCodeAt(i) === 10) line += 1;
    counted = m.index;
    const method = m[1].toUpperCase() === "API_ROUTE" || m[1].toUpperCase() === "ROUTE" ? "ANY" : m[1].toUpperCase();
    out.push({ method, path: scrubRoutePath(m[3]), file, line, framework: py ? "fastapi-flask" : "fastify-express" });
    if (out.length >= budget) break;
  }
  return out;
}

const SOURCE_FOR_ROUTES = new Set([".ts", ".js", ".mjs", ".cjs", ".py"]);
const TEST_PATH = /(^|\/)(tests?|__tests__|spec|e2e|fixtures?)(\/|$)|\.(test|spec)\.[a-z]+$/i;

/** Fichier de migration : sous un dossier « migrations » (ou alembic/versions), extension sql/ts/js/py. */
export function isMigrationFile(rel: string): boolean {
  const parts = rel.split("/");
  const ext = path.posix.extname(rel).toLowerCase();
  if (![".sql", ".ts", ".js", ".py"].includes(ext)) return false;
  const dirs = parts.slice(0, -1).map((p) => p.toLowerCase());
  if (dirs.includes("migrations") || dirs.includes("migration")) return !/^(index|__init__)\./i.test(parts[parts.length - 1]);
  const v = dirs.lastIndexOf("versions");
  return v > 0 && dirs[v - 1] === "alembic" && ext === ".py";
}

/** Rend la main à la boucle d'événements (STOP, autres requêtes) pendant une longue analyse. */
const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export interface BaselineOptions {
  /**
   * Appelée régulièrement pendant la lecture (tous les 25 fichiers) : elle lève une erreur pour interrompre
   * l'analyse (STOP SOULBAH pressé en cours de route).
   */
  checkpoint?: () => Promise<void>;
}

// --- baseline ---------------------------------------------------------------------------------------------

export async function computeBaseline(reader: ProjectReader, opts: BaselineOptions = {}): Promise<Baseline> {
  let sinceCheckpoint = 0;
  const step = async () => {
    sinceCheckpoint += 1;
    if (sinceCheckpoint >= 25) {
      sinceCheckpoint = 0;
      await yieldToLoop();
      await opts.checkpoint?.();
    }
  };
  await opts.checkpoint?.();
  const files = await reader.listFiles();
  await opts.checkpoint?.();
  const byExt: Record<string, number> = {};
  for (const f of files) {
    const ext = path.posix.extname(f).toLowerCase() || "(sans)";
    byExt[ext] = (byExt[ext] ?? 0) + 1;
  }

  const components: BaselineComponent[] = [];
  const dependencies: BaselineDependency[] = [];
  const manifests = files.filter((f) => /(^|\/)(package\.json|pyproject\.toml|requirements(-dev)?\.txt)$/i.test(f) && !TEST_PATH.test(f));
  const byDir = new Map<string, string[]>();
  for (const m of manifests) {
    const dir = path.posix.dirname(m) === "." ? "" : path.posix.dirname(m);
    byDir.set(dir, [...(byDir.get(dir) ?? []), m]);
  }
  const usedKeys = new Set<string>();
  for (const [dir, list] of [...byDir.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    await step();
    let key = componentKey(dir);
    for (let n = 2; usedKeys.has(key); n += 1) key = `${componentKey(dir).slice(0, 95)}-${n}`;
    const pkg = list.find((m) => m.endsWith("package.json"));
    const pyproject = list.find((m) => m.endsWith("pyproject.toml"));
    const reqs = list.filter((m) => /requirements(-dev)?\.txt$/i.test(m));
    let comp: BaselineComponent | null = null;
    const deps: { name: string; version: string; is_dev: boolean }[] = [];
    let ecosystem: "npm" | "pypi" = "npm";
    if (pkg) {
      const text = await reader.readText(pkg);
      const p = text === null ? null : parsePackageJson(text);
      if (p) {
        deps.push(...p.deps);
        const c = classify(p.deps.filter((d) => !d.is_dev || d.name === "vite").map((d) => d.name), "npm");
        comp = { key, name: p.name || dir || "racine", kind: p.workspaces && !p.deps.length ? "other" : c.kind, path: dir || ".", manifest: pkg, version: p.version, scripts: p.scripts, frameworks: c.frameworks };
      }
    } else if (pyproject || reqs.length) {
      ecosystem = "pypi";
      let name: string | null = null;
      let version: string | null = null;
      if (pyproject) {
        const text = await reader.readText(pyproject);
        if (text !== null) {
          const p = parsePyproject(text);
          name = p.name;
          version = p.version;
          deps.push(...p.deps);
        }
      }
      for (const r of reqs) {
        const text = await reader.readText(r);
        if (text !== null) for (const d of parseRequirementsTxt(text, /-dev/i.test(r))) if (!deps.some((x) => x.name === d.name)) deps.push(d);
      }
      const c = classify(deps.filter((d) => !d.is_dev).map((d) => d.name), "pypi");
      comp = { key, name: name || dir || "racine", kind: c.kind, path: dir || ".", manifest: pyproject ?? reqs[0], version, scripts: [], frameworks: c.frameworks };
    }
    if (!comp) continue;
    usedKeys.add(key);
    components.push(comp);
    for (const d of deps) dependencies.push({ component_key: key, ecosystem, name: d.name, version: d.version, is_dev: d.is_dev });
  }

  // Migrations, regroupées par dossier.
  const migFiles = files.filter(isMigrationFile).slice(0, MAX_MIGRATION_FILES);
  const migByDir = new Map<string, string[]>();
  for (const f of migFiles) migByDir.set(path.posix.dirname(f), [...(migByDir.get(path.posix.dirname(f)) ?? []), path.posix.basename(f)]);
  const migrations: BaselineMigrationSet[] = [...migByDir.entries()]
    .map(([dir, list]) => {
      const sorted = [...list].sort();
      return { dir, count: sorted.length, first: sorted[0] ?? null, last: sorted[sorted.length - 1] ?? null, files: sorted };
    })
    .sort((a, b) => a.dir.localeCompare(b.dir));

  // Routes déclarées (fichiers source hors tests, budget de fichiers).
  const routes: BaselineRoute[] = [];
  let routesTruncated = false;
  // Dans une interface ou une application mobile, « api.get('/x') » est un APPEL client, pas une route servie :
  // les fichiers dont le composant le plus proche est frontend/mobile sont ignorés.
  const clientDirs = components.filter((c) => c.kind === "frontend" || c.kind === "mobile").map((c) => c.path);
  const ownerKindIsClient = (f: string) => {
    const owner = components
      .filter((c) => c.path === "." || f.startsWith(`${c.path}/`))
      .sort((a, b) => b.path.length - a.path.length)[0];
    return owner ? clientDirs.includes(owner.path) : false;
  };
  const sources = files.filter((f) => SOURCE_FOR_ROUTES.has(path.posix.extname(f).toLowerCase()) && !TEST_PATH.test(f) && !isMigrationFile(f) && !ownerKindIsClient(f));
  if (sources.length > MAX_SOURCE_FILES_SCANNED) routesTruncated = true;
  for (const f of sources.slice(0, MAX_SOURCE_FILES_SCANNED)) {
    await step();
    if (routes.length >= MAX_ROUTES) {
      routesTruncated = true;
      break;
    }
    const text = await reader.readText(f);
    if (text === null) continue;
    if (!/\.(get|post|put|patch|delete|route|api_route|websocket)\s*[(<]/.test(text)) continue;
    const found = extractRoutes(f, text, MAX_ROUTES - routes.length);
    routes.push(...found);
    if (routes.length >= MAX_ROUTES) routesTruncated = true;
  }
  await opts.checkpoint?.();

  const gitInfo: BaselineGit = { present: reader.journal.gitDirAtRoot, commit: null, branch: null, dirty_files: null };
  const root = components.find((c) => c.path === ".");
  const j = reader.journal;
  return {
    scanned_at: new Date().toISOString(),
    git: gitInfo,
    version: root?.version ?? null,
    components,
    dependencies,
    migrations,
    routes,
    routes_truncated: routesTruncated,
    files: { total: files.length, by_extension: Object.fromEntries(Object.entries(byExt).sort((a, b) => b[1] - a[1]).slice(0, 30)) },
    reader: { opened: j.opened.length, excluded: { ...j.excluded }, secret_samples: [...j.secretSamples], hardlink_samples: [...j.hardlinkSamples], skipped: { ...j.skipped }, entries_seen: j.entriesSeen, truncated: j.truncated },
  };
}
