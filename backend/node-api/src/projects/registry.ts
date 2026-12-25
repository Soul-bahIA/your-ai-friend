// CC LOT 2 — Project Registry : projets (DB LOT 2 : soulbah.projects…), dépôts en LECTURE SEULE, environnements
// LOCAL → PRODUCTION, baseline (composants, versions, dépendances, migrations, routes).
//
// Règles :
//   - un dépôt est enregistré par un super_admin / PDG (confirmation renforcée, route) ; accès forcé à read_only
//     dans ce lot ; emplacements refusés : chemin relatif ou réseau (UNC), dossier de secrets (.ssh, .claude…),
//     dossier personnel (de n'importe quel compte) ou l'un de ses parents, AppData, dossiers personnels larges
//     (Bureau, Documents, OneDrive…) — vérifiés sur le chemin saisi, sur le chemin réel ET par identité de fichier ;
//   - les entrées sont TOUTES validées avant la confirmation renforcée (un code TOTP n'est jamais dépensé pour une
//     requête refusée ensuite) ;
//   - toute lecture passe par ProjectReader (exclusions obligatoires + motifs du dépôt, aucun lien suivi) ;
//   - l'analyse lit d'abord tous les dépôts (STOP vérifié en continu), puis écrit tout en UNE transaction (verrou
//     consultatif par projet, STOP revérifié sous verrou) : jamais d'écriture partielle ni après un STOP ;
//   - les composants d'un dépôt sont préfixés par la clé du dépôt (deux dépôts ne s'écrasent jamais) ; ceux qui
//     ont disparu sont retirés avec leurs dépendances ;
//   - la baseline ne stocke JAMAIS de contenu : noms, versions, chemins de fichiers et de routes, compteurs ;
//   - chaque enregistrement, environnement et analyse est audité (sans contenu).
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pool, withTransaction, type Queryable } from "../db.js";
import { isPlainObject } from "../lib/sanitize.js";
import { audit } from "../v2/audit.js";
import { readSystemState } from "../trustedCore/systemState.js";
import { componentKey, computeBaseline, type Baseline } from "./baseline.js";
import { ExclusionList, isValidPattern, normalizePattern } from "./exclusions.js";
import { ProjectReader, ProjectReaderError, type ReaderOptions } from "./reader.js";

export const ENVIRONMENTS = ["LOCAL", "DEV", "TEST", "STAGING", "PRODUCTION"] as const;
export type EnvironmentName = (typeof ENVIRONMENTS)[number];
export const MAX_REPOSITORY_PATTERNS = 50;
export const MAX_DEPENDENCIES_LISTED = 2_000;

export class RegistryError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface ProjectRow {
  id: string;
  slug: string;
  name: string;
  kind: string;
  description: string;
  status: string;
  authorized: boolean;
}

export interface RepositoryRow {
  id: string;
  project_id: string;
  name: string;
  location: string;
  kind: string;
  vcs: string;
  access: string;
  authorized: boolean;
  excluded_patterns: unknown;
  last_indexed_commit: string | null;
  last_indexed_at: string | Date | null;
  metadata: Record<string, unknown>;
}

const PROJECT_COLS = "id, slug, name, kind, description, status, authorized";
export const REPO_COLS = "id, project_id, name, location, kind, vcs, access, authorized, excluded_patterns, last_indexed_commit, last_indexed_at, metadata";

export function isEnvironmentName(v: unknown): v is EnvironmentName {
  return typeof v === "string" && (ENVIRONMENTS as readonly string[]).includes(v);
}

export function patternsOf(row: RepositoryRow): string[] {
  return Array.isArray(row.excluded_patterns) ? (row.excluded_patterns as unknown[]).filter(isValidPattern).map(normalizePattern) : [];
}

/** Résumé de baseline stocké sur le dépôt (sans contenu). */
function baselineSummary(b: Baseline) {
  return {
    scanned_at: b.scanned_at,
    git: b.git,
    version: b.version,
    components: b.components.map((c) => ({ key: c.key, name: c.name, kind: c.kind, path: c.path, version: c.version, frameworks: c.frameworks, scripts: c.scripts.slice(0, 30) })),
    dependencies: { total: b.dependencies.length, dev: b.dependencies.filter((d) => d.is_dev).length },
    migrations: b.migrations,
    routes: b.routes,
    routes_truncated: b.routes_truncated,
    files: b.files,
    reader: b.reader,
  };
}

export async function getProject(slug: string, q: Queryable = pool): Promise<ProjectRow | null> {
  const { rows } = await q.query(`SELECT ${PROJECT_COLS} FROM soulbah.projects WHERE slug = $1`, [slug]);
  return (rows[0] as ProjectRow | undefined) ?? null;
}

export function usableProject(project: ProjectRow | null): ProjectRow {
  if (!project) throw new RegistryError(404, "Projet inconnu");
  if (!project.authorized || project.status !== "active") throw new RegistryError(409, "Projet non autorisé ou inactif");
  return project;
}

const jsonArrayLength = (expr: string) => `CASE WHEN jsonb_typeof(${expr}) = 'array' THEN jsonb_array_length(${expr}) ELSE 0 END`;

/** Liste des projets : résumés calculés en SQL (la baseline complète de chaque dépôt n'est pas chargée). */
export async function listProjects(q: Queryable = pool) {
  const projects = (await q.query(`SELECT ${PROJECT_COLS} FROM soulbah.projects ORDER BY kind = 'soulbah' DESC, name`)).rows as ProjectRow[];
  const repos = (
    await q.query(
      `SELECT id, project_id, name, location, access, vcs, authorized, last_indexed_at,
              metadata->'baseline'->>'scanned_at' AS scanned_at,
              metadata->'baseline'->>'version' AS version,
              ${jsonArrayLength("metadata->'baseline'->'components'")} AS components,
              ${jsonArrayLength("metadata->'baseline'->'routes'")} AS routes,
              metadata->'baseline'->'git' AS git,
              metadata->'baseline'->'reader'->'excluded' AS excluded
         FROM soulbah.project_repositories ORDER BY name`,
    )
  ).rows as {
    id: string;
    project_id: string;
    name: string;
    location: string;
    access: string;
    vcs: string;
    authorized: boolean;
    last_indexed_at: string | null;
    scanned_at: string | null;
    version: string | null;
    components: number;
    routes: number;
    git: unknown;
    excluded: unknown;
  }[];
  const envs = (await q.query("SELECT project_id, environment_name, base_url, is_active FROM soulbah.project_environments")).rows as {
    project_id: string;
    environment_name: string;
    base_url: string | null;
    is_active: boolean;
  }[];
  return projects.map((p) => {
    const mine = repos.filter((r) => r.project_id === p.id);
    const last = mine.filter((r) => r.scanned_at).sort((a, b) => String(b.scanned_at).localeCompare(String(a.scanned_at)))[0];
    return {
      ...p,
      repositories: mine.map((r) => ({ id: r.id, name: r.name, location: r.location, access: r.access, vcs: r.vcs, authorized: r.authorized, last_indexed_at: r.last_indexed_at })),
      environments: envs.filter((e) => e.project_id === p.id).map(({ environment_name, base_url, is_active }) => ({ environment_name, base_url, is_active })),
      last_scan: last
        ? {
            scanned_at: last.scanned_at,
            version: last.version ?? null,
            components: Number(last.components),
            routes: Number(last.routes),
            git: last.git ?? null,
            excluded: isPlainObject(last.excluded) ? last.excluded : null,
          }
        : null,
    };
  });
}

/** Fiche complète d'un projet (Control Center). */
export async function projectSheet(slug: string, q: Queryable = pool) {
  const project = await getProject(slug, q);
  if (!project) return null;
  const repos = (await q.query(`SELECT ${REPO_COLS} FROM soulbah.project_repositories WHERE project_id = $1 ORDER BY name`, [project.id])).rows as RepositoryRow[];
  const envs = (await q.query("SELECT environment_name, base_url, is_active, updated_at FROM soulbah.project_environments WHERE project_id = $1", [project.id])).rows;
  const components = (await q.query("SELECT key, name, kind, path, repository_id, metadata FROM soulbah.project_components WHERE project_id = $1 ORDER BY key", [project.id])).rows;
  const deps = (
    await q.query(
      `SELECT c.key AS component_key, d.ecosystem, d.name, d.version, d.is_dev, d.vulnerability_status
         FROM soulbah.project_dependencies d LEFT JOIN soulbah.project_components c ON c.id = d.component_id
        WHERE d.project_id = $1 ORDER BY c.key, d.is_dev, d.name LIMIT ${MAX_DEPENDENCIES_LISTED}`,
      [project.id],
    )
  ).rows;
  const depsTotal = Number((await q.query("SELECT count(*)::int AS n FROM soulbah.project_dependencies WHERE project_id = $1", [project.id])).rows[0].n);
  // « Dernière vue » (metadata.last_seen_at, mise à jour à chaque analyse) : un retour 1.1.0 → 1.0.0 remonte bien 1.0.0.
  const versions = (
    await q.query(
      `SELECT version, app_commit, environment_name, created_at,
              coalesce((metadata->>'last_seen_at')::timestamptz, created_at) AS last_seen_at
         FROM soulbah.project_versions WHERE project_id = $1
        ORDER BY coalesce((metadata->>'last_seen_at')::timestamptz, created_at) DESC LIMIT 20`,
      [project.id],
    )
  ).rows;
  const byName = new Map(envs.map((e) => [String((e as { environment_name: string }).environment_name), e]));
  return {
    project,
    environments: ENVIRONMENTS.map((name) => ({ environment_name: name, configured: byName.has(name), ...(byName.get(name) ?? { base_url: null, is_active: false }) })),
    repositories: repos.map((r) => ({
      id: r.id,
      name: r.name,
      location: r.location,
      access: r.access,
      vcs: r.vcs,
      authorized: r.authorized,
      excluded_patterns: patternsOf(r),
      last_indexed_at: r.last_indexed_at,
      last_indexed_commit: r.last_indexed_commit,
      baseline: isPlainObject(r.metadata) && isPlainObject(r.metadata.baseline) ? r.metadata.baseline : null,
    })),
    components,
    dependencies: deps,
    dependencies_total: depsTotal,
    versions,
  };
}

// --- emplacements ------------------------------------------------------------------------------------------

/** Dossiers personnels trop larges pour être un projet (ils mêlent documents, secrets et projets). */
const BROAD_HOME_DIRS = ["desktop", "bureau", "documents", "mes documents", "downloads", "téléchargements", "pictures", "images", "videos", "vidéos", "music", "musique", "favorites", "links", "saved games", "searches", "contacts"];

const norm = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));

function sameOrAncestor(candidate: string, of: string): boolean {
  const a = norm(candidate);
  const b = norm(of);
  return a === b || b.startsWith(a.endsWith(path.sep) ? a : a + path.sep);
}

/** Segments relatifs de `p` sous `base`, ou null si `p` n'est pas sous `base`. */
function segmentsUnder(base: string, p: string): string[] | null {
  if (!sameOrAncestor(base, p)) return null;
  return path.relative(path.resolve(base), path.resolve(p)).split(path.sep).filter(Boolean);
}

/**
 * Règles sur les segments sous un dossier personnel (le sien ou celui d'un autre compte) : le dossier personnel
 * lui-même, AppData (données d'applications : jetons, sessions), un dossier OneDrive racine, et les dossiers
 * larges (Bureau, Documents…), y compris sous OneDrive (redirection des dossiers connus).
 */
function homeSegmentsRefusal(segs: string[]): string | null {
  if (segs.length === 0) return "chemin refusé : dossier personnel (ou l'un de ses parents), trop large pour un projet";
  const lower = segs.map((x) => x.toLowerCase());
  if (lower[0] === "appdata") return "chemin refusé : AppData contient les données (et les jetons) des applications";
  let rest = lower;
  if (/^onedrive( |$|-)/.test(lower[0])) {
    if (lower.length === 1) return "chemin refusé : dossier OneDrive entier, trop large pour un projet";
    rest = lower.slice(1);
  }
  if (rest.length === 1 && BROAD_HOME_DIRS.includes(rest[0])) {
    return "chemin refusé : dossier personnel large (Bureau, Documents, Téléchargements…) ; indiquez le dossier du projet";
  }
  return null;
}

/**
 * Raison de refus d'un emplacement de dépôt (vérification sur le TEXTE du chemin), ou null :
 *   - chemin relatif, réseau ou d'espace de noms (« \\serveur\partage », « \\?\… », « \\.\… ») ;
 *   - chemin qui traverse un dossier ou fichier de secrets (.ssh, .aws, .claude, .soulbah…) ;
 *   - dossier personnel de n'importe quel compte (ou l'un de ses parents), AppData, OneDrive racine, dossiers
 *     personnels larges (Bureau, Documents…).
 * À compléter par locationIdentityRefusal (identité de fichier : alias, lecteurs substitués).
 */
export function locationRefusal(location: string, home: string = os.homedir()): string | null {
  if (typeof location !== "string" || !location.trim() || location.length > 1000) return "location : chemin absolu attendu (1000 caractères au plus)";
  if (/^[\\/]{2}/.test(location)) return "chemin refusé : chemin réseau ou d'espace de noms (\\\\…) ; indiquez un dossier local (C:\\…)";
  if (!path.isAbsolute(location)) return "chemin absolu attendu";
  const resolved = path.resolve(location);
  const parsed = path.parse(resolved);
  const rel = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean).join("/");
  const hit = new ExclusionList([], { nameHints: false }).match(rel, { isDirectory: true });
  if (hit?.kind === "secret") return `chemin refusé : il traverse un dossier ou fichier de secrets (« ${hit.pattern} »)`;
  if (!home) return null;
  if (sameOrAncestor(resolved, home)) return "chemin refusé : dossier personnel (ou l'un de ses parents), trop large pour un projet";
  const own = segmentsUnder(home, resolved);
  if (own) return homeSegmentsRefusal(own);
  // Autres comptes : sous le dossier des utilisateurs (C:\Users\<autre>\…).
  const usersDir = path.dirname(path.resolve(home));
  const other = segmentsUnder(usersDir, resolved);
  if (other && usersDir !== path.parse(usersDir).root) {
    if (other.length === 1) return "chemin refusé : dossier personnel d'un autre compte";
    return homeSegmentsRefusal(other.slice(1));
  }
  return null;
}

type Identity = { dev: bigint; ino: bigint };

async function identityOf(p: string): Promise<Identity | null> {
  try {
    const st = await fs.stat(p, { bigint: true });
    return st.ino === 0n ? null : { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

/**
 * Vérification par IDENTITÉ de fichier (volume + numéro de fichier) du chemin réel : le dossier personnel, ses
 * parents et les dossiers larges ne sont pas acceptés sous un autre nom (lecteur substitué, partage administratif,
 * casse ou forme courte). Complète locationRefusal.
 */
export async function locationIdentityRefusal(real: string, home: string = os.homedir()): Promise<string | null> {
  if (!home) return null;
  const target = await identityOf(real);
  if (!target) return null;
  const same = (i: Identity | null) => !!i && i.dev === target.dev && i.ino === target.ino;
  for (let dir = path.resolve(home); ; dir = path.dirname(dir)) {
    if (same(await identityOf(dir))) return "chemin refusé : dossier personnel (ou l'un de ses parents), trop large pour un projet";
    if (path.dirname(dir) === dir) break;
  }
  const broad: string[] = [path.join(home, "AppData")];
  let entries: string[] = [];
  try {
    entries = await fs.readdir(home);
  } catch {
    entries = [];
  }
  for (const name of entries) {
    const lower = name.toLowerCase();
    if (BROAD_HOME_DIRS.includes(lower)) broad.push(path.join(home, name));
    if (/^onedrive( |$|-)/.test(lower)) {
      broad.push(path.join(home, name));
      for (const sub of BROAD_HOME_DIRS) broad.push(path.join(home, name, sub));
    }
  }
  for (const b of broad) if (same(await identityOf(b))) return "chemin refusé : dossier personnel large (Bureau, Documents, OneDrive, AppData…) sous un autre nom";
  return null;
}

/** Ouvre un lecteur sur un emplacement contrôlé (texte, chemin réel, identité), ou lève RegistryError(status). */
export async function openCheckedReader(location: string, status: number, label: string, patterns: string[] = [], opts: Omit<ReaderOptions, "repositoryPatterns"> = {}): Promise<ProjectReader> {
  const refusal = locationRefusal(location);
  if (refusal) throw new RegistryError(status, `${label}${refusal}`);
  let reader: ProjectReader;
  try {
    reader = await ProjectReader.open(location, { ...opts, repositoryPatterns: patterns });
  } catch (e) {
    if (e instanceof ProjectReaderError) throw new RegistryError(status, `${label}location : ${e.message}`);
    throw e;
  }
  // Le chemin réel (après liens et jonctions) est soumis aux mêmes règles, puis comparé par identité.
  const realRefusal = locationRefusal(reader.root) ?? (await locationIdentityRefusal(reader.root));
  if (realRefusal) throw new RegistryError(status, `${label}${realRefusal}`);
  return reader;
}

// --- dépôts ------------------------------------------------------------------------------------------------

export interface AddRepositoryInput {
  name: string;
  location: string;
  patterns?: string[];
}

export interface PreparedRepository {
  project: ProjectRow;
  slug: string;
  name: string;
  root: string;
  vcs: "git" | "none";
  patterns: string[];
}

/** Validation COMPLÈTE d'un enregistrement de dépôt, sans rien écrire (avant la confirmation renforcée). */
export async function prepareRepository(slug: string, input: AddRepositoryInput): Promise<PreparedRepository> {
  const project = usableProject(await getProject(slug));
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 200) throw new RegistryError(400, "name : 1 à 200 caractères");
  const extra = input.patterns ?? [];
  if (!Array.isArray(extra) || extra.length > MAX_REPOSITORY_PATTERNS || !extra.every(isValidPattern)) {
    throw new RegistryError(400, `patterns : liste de motifs valides (au plus ${MAX_REPOSITORY_PATTERNS} ; séparateur « / », sans « .. » ni « ./ »)`);
  }
  const reader = await openCheckedReader(input.location, 400, "");
  const exists = await pool.query("SELECT 1 FROM soulbah.project_repositories WHERE project_id = $1 AND name = $2", [project.id, name]);
  if (exists.rows.length) throw new RegistryError(409, `Un dépôt « ${name} » existe déjà pour ce projet`);
  // Présence d'un dépôt git : le NOM « .git » dans le listage de la racine (jamais ouvert).
  let vcs: "git" | "none" = "none";
  try {
    const entries = await fs.readdir(reader.root);
    if (entries.some((e) => e.toLowerCase() === ".git")) vcs = "git";
  } catch {
    vcs = "none";
  }
  return { project, slug, name, root: reader.root, vcs, patterns: [...new Set(extra.map(normalizePattern))] };
}

export async function addRepository(prepared: PreparedRepository, ctx: { actor: string; userId: string | null; reason: string }) {
  const { project, slug, name, root, vcs, patterns } = prepared;
  return withTransaction(async (q) => {
    // Motifs par défaut du schéma (DB LOT 2) + motifs du dépôt (ils s'ajoutent ; les obligatoires sont dans le code).
    const ins = await q.query(
      `INSERT INTO soulbah.project_repositories (project_id, name, location, kind, vcs, access)
       VALUES ($1, $2, $3, 'local_path', $4, 'read_only')
       ON CONFLICT (project_id, name) DO NOTHING
       RETURNING ${REPO_COLS}`,
      [project.id, name, root, vcs],
    );
    if (ins.rows.length !== 1) throw new RegistryError(409, `Un dépôt « ${name} » existe déjà pour ce projet`);
    let repo = ins.rows[0] as RepositoryRow;
    if (patterns.length) {
      const upd = await q.query(
        `UPDATE soulbah.project_repositories SET excluded_patterns = excluded_patterns || $2::jsonb WHERE id = $1 RETURNING ${REPO_COLS}`,
        [repo.id, JSON.stringify(patterns)],
      );
      repo = upd.rows[0] as RepositoryRow;
    }
    await audit(
      {
        userId: ctx.userId,
        actor: ctx.actor,
        action: "project.repository_added",
        entity: "project_repository",
        entityId: repo.id,
        data: { project: slug, name, location: root, access: "read_only", vcs, extra_patterns: patterns, reason: ctx.reason },
      },
      q,
    );
    return repo;
  });
}

// --- environnements --------------------------------------------------------------------------------------------

export interface EnvironmentInput {
  base_url: string | null;
  is_active: boolean;
}

/** Validation complète d'un environnement (avant la confirmation renforcée). */
export async function prepareEnvironment(slug: string, input: EnvironmentInput): Promise<ProjectRow> {
  const project = usableProject(await getProject(slug));
  if (input.base_url !== null) {
    let u: URL;
    try {
      u = new URL(input.base_url);
    } catch {
      throw new RegistryError(400, "base_url : URL http(s) attendue");
    }
    if (!["http:", "https:"].includes(u.protocol) || input.base_url.length > 1000 || u.username || u.password) {
      throw new RegistryError(400, "base_url : URL http(s) sans identifiants, 1000 caractères au plus");
    }
  }
  return project;
}

export async function setEnvironment(project: ProjectRow, env: EnvironmentName, input: EnvironmentInput, ctx: { actor: string; userId: string | null; reason: string }) {
  return withTransaction(async (q) => {
    const { rows } = await q.query(
      `INSERT INTO soulbah.project_environments (project_id, environment_name, base_url, is_active)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (project_id, environment_name) DO UPDATE SET base_url = EXCLUDED.base_url, is_active = EXCLUDED.is_active, updated_at = now()
       RETURNING environment_name, base_url, is_active`,
      [project.id, env, input.base_url, input.is_active],
    );
    await audit(
      {
        userId: ctx.userId,
        actor: ctx.actor,
        action: "project.environment_set",
        entity: "project_environment",
        entityId: project.id,
        data: { project: project.slug, environment: env, base_url: input.base_url, is_active: input.is_active, reason: ctx.reason },
      },
      q,
    );
    return rows[0];
  });
}

// --- analyse -----------------------------------------------------------------------------------------------

export interface ScanResult {
  repository: string;
  baseline: ReturnType<typeof baselineSummary>;
  opened: string[];
}

/** Projets en cours d'analyse dans ce processus (une analyse à la fois par projet ; écritures sérialisées en base). */
const scanning = new Set<string>();
const STOP_REFUSAL = "STOP SOULBAH actif : analyse de projet refusée";

export async function refuseDuringStop(q: Queryable = pool, lock?: "share", message = STOP_REFUSAL): Promise<void> {
  const state = await readSystemState(q, lock ? { lock } : {});
  if (state.emergency_stop) throw new RegistryError(423, message);
}

/** Point de contrôle de la lecture : état relu au plus une fois par seconde (STOP pressé en cours d'analyse). */
export function stopCheckpoint(message = STOP_REFUSAL): () => Promise<void> {
  let last = 0;
  return async () => {
    if (Date.now() - last < 1_000) return;
    last = Date.now();
    await refuseDuringStop(pool, undefined, message);
  };
}

/** Préfixe des composants d'un dépôt : deux dépôts d'un même projet ne partagent jamais une clé. */
export function repositoryComponentKey(repoName: string, key: string): string {
  const prefix = componentKey(repoName).slice(0, 40);
  return `${prefix}.${key}`.slice(0, 100);
}

/**
 * Analyse (baseline) de chaque dépôt autorisé du projet : lecture seule, résultat sans contenu. Refusée pendant
 * un STOP (vérifié avant, pendant la lecture, et sous verrou avant d'écrire) ; une seule analyse à la fois par
 * projet.
 */
export async function scanProject(slug: string, ctx: { actor: string; userId: string | null }): Promise<ScanResult[]> {
  const project = usableProject(await getProject(slug));
  await refuseDuringStop();
  if (scanning.has(project.id)) throw new RegistryError(409, "Une analyse de ce projet est déjà en cours");
  scanning.add(project.id);
  try {
    return await scanRepositories(project, ctx);
  } finally {
    scanning.delete(project.id);
  }
}

async function scanRepositories(project: ProjectRow, ctx: { actor: string; userId: string | null }): Promise<ScanResult[]> {
  const repos = (await pool.query(`SELECT ${REPO_COLS} FROM soulbah.project_repositories WHERE project_id = $1 AND authorized ORDER BY name`, [project.id])).rows as RepositoryRow[];
  if (!repos.length) throw new RegistryError(409, "Aucun dépôt enregistré pour ce projet");
  // 1. Lecture de tous les dépôts (aucune écriture) ; STOP vérifié en continu.
  const checkpoint = stopCheckpoint();
  const scanned: { repo: RepositoryRow; baseline: Baseline; opened: string[] }[] = [];
  for (const repo of repos) {
    await refuseDuringStop();
    if (repo.access !== "read_only") throw new RegistryError(409, `Dépôt « ${repo.name} » : seul l'accès en lecture seule est pris en charge`);
    // Les règles d'emplacement s'appliquent à chaque analyse (elles peuvent s'être durcies depuis l'enregistrement).
    const reader = await openCheckedReader(repo.location, 409, `Dépôt « ${repo.name} » : `, patternsOf(repo));
    const baseline = await computeBaseline(reader, { checkpoint });
    scanned.push({ repo, baseline, opened: [...reader.journal.opened] });
  }
  // 2. Écriture de tout, en une transaction : verrou consultatif du projet, STOP revérifié sous verrou.
  const scanStart = new Date();
  await withTransaction(async (q) => {
    await q.query("SELECT pg_advisory_xact_lock(hashtext('soulbah.project_scan'), hashtext($1))", [project.id]);
    await refuseDuringStop(q, "share");
    for (const { repo, baseline } of scanned) await writeRepositoryBaseline(q, project, repo, baseline, scanStart, ctx);
  });
  return scanned.map(({ repo, baseline, opened }) => ({ repository: repo.name, baseline: baselineSummary(baseline), opened }));
}

async function writeRepositoryBaseline(q: Queryable, project: ProjectRow, repo: RepositoryRow, baseline: Baseline, scanStart: Date, ctx: { actor: string; userId: string | null }) {
  const summary = baselineSummary(baseline);
  const componentIds = new Map<string, string>();
  for (const c of baseline.components) {
    const key = repositoryComponentKey(repo.name, c.key);
    const { rows } = await q.query(
      `INSERT INTO soulbah.project_components (project_id, repository_id, key, name, kind, path, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
       ON CONFLICT (project_id, key) DO UPDATE SET repository_id = EXCLUDED.repository_id, name = EXCLUDED.name, kind = EXCLUDED.kind,
         path = EXCLUDED.path, metadata = EXCLUDED.metadata, updated_at = now()
       RETURNING id`,
      [project.id, repo.id, key, c.name.slice(0, 200) || "composant", c.kind, c.path.slice(0, 1000), JSON.stringify({ manifest: c.manifest, version: c.version, frameworks: c.frameworks, scripts: c.scripts.slice(0, 30), local_key: c.key })],
    );
    componentIds.set(c.key, rows[0].id as string);
  }
  for (const d of baseline.dependencies) {
    await q.query(
      `INSERT INTO soulbah.project_dependencies (project_id, component_id, ecosystem, name, version, is_dev, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (project_id, component_id, ecosystem, name, version) DO UPDATE SET is_dev = EXCLUDED.is_dev, last_seen_at = EXCLUDED.last_seen_at`,
      [project.id, componentIds.get(d.component_key) ?? null, d.ecosystem, d.name.slice(0, 300), d.version.slice(0, 100) || "*", d.is_dev, scanStart],
    );
  }
  const seen = [...componentIds.values()];
  // Dépendances disparues des composants encore présents.
  if (seen.length) {
    await q.query("DELETE FROM soulbah.project_dependencies WHERE project_id = $1 AND component_id = ANY($2::uuid[]) AND last_seen_at < $3", [project.id, seen, scanStart]);
  }
  // Composants de CE dépôt qui ont disparu (manifeste supprimé) : leurs dépendances, puis eux.
  await q.query(
    `DELETE FROM soulbah.project_dependencies WHERE project_id = $1 AND component_id IN (
       SELECT id FROM soulbah.project_components WHERE project_id = $1 AND repository_id = $2 AND NOT (id = ANY($3::uuid[])))`,
    [project.id, repo.id, seen],
  );
  await q.query("DELETE FROM soulbah.project_components WHERE project_id = $1 AND repository_id = $2 AND NOT (id = ANY($3::uuid[]))", [project.id, repo.id, seen]);
  if (baseline.version) {
    await q.query(
      `INSERT INTO soulbah.project_versions (project_id, version, app_commit, environment_name, metadata)
       VALUES ($1, $2, NULL, 'LOCAL', $3::jsonb)
       ON CONFLICT (project_id, version, environment_name) DO UPDATE SET metadata = EXCLUDED.metadata`,
      [project.id, baseline.version.slice(0, 100), JSON.stringify({ repository: repo.name, scanned_at: baseline.scanned_at, last_seen_at: scanStart.toISOString() })],
    );
  }
  await q.query(
    `UPDATE soulbah.project_repositories SET last_indexed_at = $2, vcs = $3,
       metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('baseline', $4::jsonb), updated_at = now()
     WHERE id = $1`,
    [repo.id, scanStart, baseline.git.present ? "git" : "none", JSON.stringify(summary)],
  );
  await audit(
    {
      userId: ctx.userId,
      actor: ctx.actor,
      action: "project.scanned",
      entity: "project_repository",
      entityId: repo.id,
      data: {
        project: project.slug,
        repository: repo.name,
        components: baseline.components.length,
        dependencies: baseline.dependencies.length,
        migrations: baseline.migrations.reduce((n, m) => n + m.count, 0),
        routes: baseline.routes.length,
        files_opened: baseline.reader.opened,
        excluded: baseline.reader.excluded,
        skipped: baseline.reader.skipped,
        vcs: baseline.git.present ? "git" : "none",
      },
    },
    q,
  );
}
