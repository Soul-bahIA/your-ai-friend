// CC LOT 3 — Code Indexer : index complet des dépôts d'un projet (fichiers, empreintes, symboles par AST,
// références, dépendances entre fichiers, index lexical par symbole) dans les tables du DB LOT 8
// (soulbah.code_files, code_symbols, code_references, code_dependencies, code_index_state, code_change_events).
//
// Déroulé (mêmes règles que l'analyse du LOT 2) :
//   1. LECTURE de tous les dépôts autorisés, en lecture seule, par ProjectReader (exclusions décidées avant toute
//      ouverture, emplacement revérifié) ; STOP SOULBAH vérifié en continu (et pendant l'analyse Python) ;
//   2. extraction (TypeScript/JavaScript : compilateur TypeScript ; Python : `ast` isolé ; SQL : lecteur
//      lexical), résolution des imports et des appels, sans aucun accès disque supplémentaire ;
//   3. ÉCRITURE par différence en UNE transaction (verrou consultatif par projet) : aucun index partiel n'est
//      jamais visible. STOP revérifié au début, puis SOUS VERROU PARTAGÉ en toute dernière instruction avant le
//      COMMIT : un STOP validé pendant l'écriture l'annule (ROLLBACK), et un STOP pressé à cet instant n'attend
//      que le COMMIT (jamais toute l'écriture : « STOP < 1 s » du LOT 1).
//   Un listage incomplet (dossier illisible, budget d'entrées) ne supprime rien : les fichiers non vus sont
//   gardés tels quels (« préservés »), sans événement « deleted ».
// Rien du contenu n'est stocké : chemins, empreintes SHA-256, noms, positions, signatures sans valeurs par défaut,
// première ligne de documentation, identifiants — masqués. Une seule indexation à la fois par projet.
//
// CC LOT 4 (Code Knowledge Graph) : les migrations SQL lues sont REJOUÉES (graph/dbModel.ts) pour obtenir le schéma
// actuel de chaque base ; les appels SQL et les tables visées sont résolus vers la définition ACTUELLE (base de
// l'appelant, indice « base1 », proximité ; sinon gardés par nom) ; puis, dans la même transaction, les tables
// soulbah.db_* (bases, tables, colonnes, relations, index, politiques, fonctions, déclencheurs, usages par le code)
// et soulbah.api_* (services, endpoints à chemin complet, dépendances) sont écrites par écarts (graph/writer.ts).
import { randomUUID } from "node:crypto";
import path from "node:path";
import { pool, withTransaction } from "../../db.js";
import { audit } from "../../v2/audit.js";
import { getProject, openCheckedReader, patternsOf, RegistryError, refuseDuringStop, REPO_COLS, stopCheckpoint, usableProject, type ProjectRow, type RepositoryRow } from "../registry.js";
import type { ProjectReader } from "../reader.js";
import { extractPython, knownPython } from "./pyExtractor.js";
import { buildRepoContext, fromSymbolId, SymbolResolver, type IndexedFile, type SqlCanon } from "./resolve.js";
import { extractSql } from "./sqlExtractor.js";
import { extractTypeScript, TS_EXTENSIONS } from "./tsExtractor.js";
import { cleanSpecifier, MODULE_LOCAL, TEST_FILE, type FileExtraction, type Language } from "./types.js";
import { buildApiModel, type ComponentRef } from "../graph/apiModel.js";
import { buildSourceModels, buildSqlCanon, sqlStates, type DefRef, type MigrationInput, type SourceModel } from "../graph/dbModel.js";
import { writeGraph, type GraphWriteReport, type SymbolFacts } from "../graph/writer.js";
import { buildUiModel, type UiComponentRef, type UiModel } from "../graph/uiModel.js";
import { writeUi, type UiWriteReport } from "../graph/uiWriter.js";
import { fileKey, loadExisting, symbolFingerprint, symbolKey, writeDiff, type Existing, type Rows, type WriteReport } from "./writer.js";

export const INDEX_STOP_REFUSAL = "STOP SOULBAH actif : indexation du code refusée";
/** Budgets de l'indexation (plus larges que l'analyse : tout le code est lu). */
export const INDEX_READER_LIMITS = { maxFilesRead: 20_000, maxEntries: 200_000 };
const LIST_DEPTH = 25;
const MAX_FAILURE_SAMPLES = 25;
const MAX_CHANGE_EVENTS = 500;

const indexing = new Set<string>();
export function isIndexing(projectId: string): boolean {
  return indexing.has(projectId);
}

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export function languageFor(rel: string): Language | null {
  const ext = path.posix.extname(rel).toLowerCase();
  if (ext === ".py") return "python";
  if (ext === ".sql") return "sql";
  if (!TS_EXTENSIONS.has(ext)) return null;
  return ext === ".tsx" ? "tsx" : ext === ".ts" || ext === ".mts" || ext === ".cts" ? "typescript" : "javascript";
}

/** Code minifié ou empaqueté (« *.min.js », lignes immenses) : écarté de l'index (aucun symbole utile). */
export function looksMinified(rel: string, text: string): boolean {
  if (/\.min\.(js|mjs|cjs)$/i.test(rel)) return true;
  if (text.length < 20_000) return false;
  const lines = text.split("\n").length;
  return text.length / lines > 1_000;
}

export interface RepositoryIndexReport {
  repository: string;
  files: { candidates: number; indexed: number; failed: number; excluded: number };
  by_language: Record<string, { indexed: number; failed: number; excluded: number }>;
  excluded_reasons: Record<string, number>;
  failures: { path: string; state: "failed" | "excluded"; reason: string }[];
  symbols: number;
  symbols_by_kind: Record<string, number>;
  references: { total: number; resolved: number };
  dependencies: { internal: number; external: number };
  changes: { created: number; modified: number; deleted: number; unchanged: number } | null;
  reader: { opened: number; excluded: { secret: number; noise: number; repository: number }; truncated: boolean };
  /** Listage complet ? Sinon, fichiers de l'index précédent non vus et gardés tels quels. */
  listing: { complete: boolean; unreadable_dirs: number; preserved: number };
  duration_ms: number;
}

export interface IndexResult {
  project: string;
  python: "available" | "absent" | "unused";
  duration_ms: number;
  /** Durées des trois phases : lecture et extraction, résolution, écriture (transaction). */
  timings: { read_extract_ms: number; resolve_ms: number; write_ms: number };
  /** Lignes réellement écrites (l'écriture se fait par différence avec l'index précédent). */
  writes: WriteReport;
  repositories: (RepositoryIndexReport & { opened: string[] })[];
  /** CC LOT 4 — bases (rejeu des migrations), endpoints, usages des tables, écritures du graphe. */
  intelligence: IntelligenceReport;
}

export interface IntelligenceReport {
  model_ms: number;
  graph_write_ms: number;
  databases: GraphWriteReport["sources"];
  api: ReturnType<typeof buildApiModel>["stats"];
  endpoints: number;
  table_usages: number;
  api_dependencies: number;
  sql_states: Record<string, number>;
  writes: GraphWriteReport["writes"];
  /** CC LOT 5 — interfaces : routes, écrans, gardes, appels d'API et navigations (compteurs), écritures. */
  ui: { model_ms: number; write_ms: number; stats: UiModel["stats"] | null; surfaces: number; routes: number; components: number; calls: number; links: number; navigations: number; writes: UiWriteReport["writes"] };
  /**
   * Graphe NON réécrit, et pourquoi : listage incomplet d'un dépôt (dossier illisible, plafond) ou migration SQL
   * illisible. Le rejeu ne verrait qu'une partie des migrations et effacerait des tables qui existent toujours :
   * le graphe précédent est gardé tel quel (comme les fichiers non listés de l'index).
   */
  skipped: "incomplete_listing" | "migration_unreadable" | null;
}

/** Symboles SQL décrits par le rejeu (fonctions, tables et vues, politiques, déclencheurs). */
const SQL_STATEFUL = (kind: string, sqlKind: unknown) => kind === "sql_function" || kind === "sql_table" || sqlKind === "policy" || sqlKind === "trigger";

/**
 * Bases du projet (une par dossier de migrations) et état de chaque définition SQL de l'index : « current »,
 * « superseded » (redéfinie plus tard), « dropped » ; « outside » pour une définition SQL hors migrations quand le
 * projet a des migrations (modèle, test, brouillon : jamais appliquée telle quelle). Rangé dans les métadonnées.
 */
function modelDatabases(reads: RepoRead[]): { models: SourceModel[]; states: Record<string, number> } {
  const inputs: MigrationInput[] = [];
  for (const r of reads) for (const f of r.files) if (f.extraction?.ddl) inputs.push({ repositoryId: f.repositoryId, repositoryName: f.repositoryName, path: f.path, sha256: f.sha256, ddl: f.extraction.ddl });
  const models = buildSourceModels(inputs);
  const sqlSymbols: Parameters<typeof sqlStates>[1] = [];
  for (const r of reads) {
    for (const f of r.files) {
      if (f.language !== "sql" || !f.extraction) continue;
      for (const s of f.extraction.symbols) {
        const sqlKind = s.meta?.sql_kind;
        if (SQL_STATEFUL(s.kind, sqlKind)) sqlSymbols.push({ repositoryId: f.repositoryId, path: f.path, local: s.local, kind: s.kind, sqlKind: typeof sqlKind === "string" ? sqlKind : null, qname: s.local, table: typeof s.meta?.table === "string" ? s.meta.table : null });
      }
    }
  }
  const states = sqlStates(models, sqlSymbols);
  const counts: Record<string, number> = {};
  for (const r of reads) {
    for (const f of r.files) {
      if (f.language !== "sql" || !f.extraction) continue;
      for (const s of f.extraction.symbols) {
        if (!SQL_STATEFUL(s.kind, s.meta?.sql_kind)) continue;
        const st = states.get(`${f.repositoryId}\u0000${f.path}\u0000${s.local}`) ?? (models.length ? "outside" : null);
        if (!st) continue;
        s.meta = { ...(s.meta ?? {}), sql_state: st };
        counts[st] = (counts[st] ?? 0) + 1;
      }
    }
  }
  return { models, states: counts };
}

interface RepoRead {
  repo: RepositoryRow;
  files: IndexedFile[];
  configs: { path: string; text: string }[];
  reader: ProjectReader;
  started: number;
  readMs: number;
}

function assignSymbolIds(f: IndexedFile) {
  for (const s of f.extraction?.symbols ?? []) f.symbolIds.set(s.local, randomUUID());
}

function applyExtraction(f: IndexedFile, ex: FileExtraction) {
  f.language = ex.language;
  if (ex.lineCount) f.lineCount = ex.lineCount;
  if (ex.error) {
    f.state = "failed";
    f.reason = ex.error;
    return;
  }
  f.state = "indexed";
  f.extraction = ex;
  assignSymbolIds(f);
}

/** Lectures simultanées (descripteurs ouverts en même temps) et taille d'une tranche lue puis extraite. */
const READ_CONCURRENCY = 8;
const READ_CHUNK = 64;

type SourceRead = Awaited<ReturnType<ProjectReader["readSource"]>>;

/**
 * Lit une liste de fichiers, `READ_CONCURRENCY` à la fois, dans l'ordre (STOP vérifié avant chaque lecture). La
 * première erreur (STOP, échec) arrête TOUTES les lectures, et plus rien ne lit quand la fonction rend la main.
 */
export async function readMany(reader: Pick<ProjectReader, "readSource">, rels: string[], checkpoint: () => Promise<void>): Promise<SourceRead[]> {
  const out: SourceRead[] = new Array(rels.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < rels.length) {
      const i = next++;
      try {
        await checkpoint();
        if (failed) return;
        out[i] = await reader.readSource(rels[i]);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: Math.min(READ_CONCURRENCY, rels.length) }, worker));
  const error = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (error) throw error.reason;
  return out;
}

/** Texte d'un fichier lu, sans marque d'ordre d'octets (BOM, fréquente sous Windows ; les positions ne changent pas). */
const withoutBom = (text: string) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

/**
 * Lecture et extraction d'un dépôt (aucune écriture en base). Les fichiers Python sont lus d'abord et analysés
 * par l'interpréteur isolé PENDANT que le TypeScript et le SQL sont lus et extraits ici, par tranches (le texte
 * d'une tranche n'est plus retenu une fois extrait).
 */
async function readRepository(repo: RepositoryRow, checkpoint: () => Promise<void>, pythonState: { used: boolean }): Promise<RepoRead> {
  const started = Date.now();
  if (repo.access !== "read_only") throw new RegistryError(409, `Dépôt « ${repo.name} » : seul l'accès en lecture seule est pris en charge`);
  const reader = await openCheckedReader(repo.location, 409, `Dépôt « ${repo.name} » : `, patternsOf(repo), INDEX_READER_LIMITS);
  const listed = await reader.listFiles({ maxDepth: LIST_DEPTH });
  await checkpoint();
  const configs: { path: string; text: string }[] = [];
  for (const rel of listed) {
    const base = path.posix.basename(rel).toLowerCase();
    if (base === "package.json" || (base.startsWith("tsconfig") && base.endsWith(".json"))) {
      const text = await reader.readText(rel);
      if (text !== null) configs.push({ path: rel, text });
    }
  }
  const files: IndexedFile[] = [];
  const python: IndexedFile[] = [];
  const others: IndexedFile[] = [];
  for (const rel of listed) {
    const language = languageFor(rel);
    if (!language) continue;
    const f: IndexedFile = { id: randomUUID(), repositoryId: repo.id, repositoryName: repo.name, path: rel, language, size: null, sha256: null, lineCount: null, state: "excluded", reason: null, extraction: null, symbolIds: new Map() };
    files.push(f);
    (language === "python" ? python : others).push(f);
  }
  /** Empreinte et texte d'un fichier lu ; null si refusé, illisible ou minifié (raison notée). */
  const accept = (f: IndexedFile, r: SourceRead): string | null => {
    if (!r.ok) {
      f.reason = r.reason;
      return null;
    }
    f.size = r.size;
    f.sha256 = r.sha256;
    f.lineCount = r.text ? r.text.split("\n").length : 0;
    if (looksMinified(f.path, r.text)) {
      f.reason = "minified";
      return null;
    }
    return withoutBom(r.text);
  };

  // 1. Python : lu, puis confié à l'interpréteur isolé (en arrière-plan).
  const pyQueue: { path: string; text: string }[] = [];
  const pyRead = await readMany(reader, python.map((f) => f.path), checkpoint);
  python.forEach((f, i) => {
    const text = accept(f, pyRead[i]);
    if (text !== null) pyQueue.push({ path: f.path, text });
  });
  pyRead.length = 0;
  const abort = new AbortController();
  let pyTask: Promise<Map<string, FileExtraction>> | null = null;
  if (pyQueue.length) {
    pythonState.used = true;
    pyTask = extractPython(pyQueue, { checkpoint, signal: abort.signal });
    pyTask.catch(() => {}); // attendue plus bas ; évite un rejet non suivi si la lecture échoue avant
  }
  try {
    // 2. TypeScript/JavaScript et SQL : lus par tranches et extraits ici.
    for (let c = 0; c < others.length; c += READ_CHUNK) {
      const chunk = others.slice(c, c + READ_CHUNK);
      const reads = await readMany(reader, chunk.map((f) => f.path), checkpoint);
      for (let i = 0; i < chunk.length; i++) {
        const f = chunk[i];
        const text = accept(f, reads[i]);
        if (text === null) continue;
        applyExtraction(f, f.language === "sql" ? extractSql(f.path, text) : extractTypeScript(f.path, text));
        await yieldToLoop(); // après CHAQUE fichier : un STOP ou une consultation passent entre deux analyses
      }
      await checkpoint();
    }
  } catch (e) {
    abort.abort(); // arrête l'interpréteur : rien ne doit tourner après l'échec (ni après un STOP)
    await pyTask?.catch(() => {}); // et attend qu'il soit arrêté avant de rendre la main
    throw e;
  }
  if (pyTask) {
    const results = await pyTask;
    for (const f of python) {
      if (f.sha256 === null || f.reason === "minified") continue;
      applyExtraction(f, results.get(f.path) ?? { language: "python", lineCount: f.lineCount ?? 0, symbols: [], refs: [], imports: [], error: "analyse impossible" });
    }
  }
  return { repo, files, configs, reader, started, readMs: Date.now() - started };
}

/** Identifiants repris de l'index précédent : fichier (dépôt + chemin), symbole (fichier + nom qualifié + ligne). */
function reuseIds(reads: RepoRead[], existing: Existing) {
  const oldFiles = new Map(existing.files.map((o) => [fileKey(o.repository_id, o.path), o.id]));
  for (const r of reads) {
    for (const f of r.files) {
      const id = oldFiles.get(fileKey(f.repositoryId, storedPath(f.path)));
      if (id) f.id = id;
      for (const s of f.extraction?.symbols ?? []) {
        const old = existing.symbolIds.get(symbolKey(f.id, storedQualified(s.local), Math.max(1, s.lineStart)));
        if (old) f.symbolIds.set(s.local, old);
      }
    }
  }
}

const storedPath = (p: string) => p.slice(0, 1000);
const storedQualified = (local: string) => local.slice(0, 600) || "?";

/** Lignes à écrire (résolution comprise) et compteurs du rapport. */
async function buildRows(project: ProjectRow, reads: RepoRead[], canon: SqlCanon | null) {
  const contexts = new Map(reads.map((r) => [r.repo.id, buildRepoContext(r.files, r.configs)]));
  const all = reads.flatMap((r) => r.files);
  const resolver = new SymbolResolver(contexts, all, canon);
  const now = new Date();
  const rows: Rows = { files: [], symbols: [], refs: [], deps: [] };
  const perRepo = new Map<string, { refs: number; resolved: number; internal: number; external: number }>();
  const seenFiles = new Set<string>();
  const writtenFiles = new Set<string>();
  const writtenSymbols = new Set<string>();
  const refRepo: string[] = [];
  const depSpec: string[] = [];
  let k = 0;
  for (const f of all) {
    if (++k % 100 === 0) await yieldToLoop();
    const stats = perRepo.get(f.repositoryId) ?? { refs: 0, resolved: 0, internal: 0, external: 0 };
    perRepo.set(f.repositoryId, stats);
    const fk = fileKey(f.repositoryId, storedPath(f.path));
    if (seenFiles.has(fk)) continue; // chemin tronqué identique à un autre : un seul est gardé
    seenFiles.add(fk);
    writtenFiles.add(f.id);
    rows.files.push({ id: f.id, project_id: project.id, repository_id: f.repositoryId, path: storedPath(f.path), language: f.language, size_bytes: f.size, line_count: f.lineCount, content_hash: f.sha256, index_state: f.state, excluded_reason: f.reason, indexed_at: f.state === "indexed" ? now : null });
    const ex = f.extraction;
    if (!ex) continue;
    const written = new Set<string>();
    const seenSymbols = new Set<string>();
    for (const s of ex.symbols) {
      const id = f.symbolIds.get(s.local);
      const qualified = storedQualified(s.local);
      const lineStart = Math.max(1, s.lineStart);
      const sk = symbolKey(f.id, qualified, lineStart);
      if (!id || written.has(id) || seenSymbols.has(sk)) continue; // jamais deux lignes pour une même clé
      written.add(id);
      writtenSymbols.add(id);
      seenSymbols.add(sk);
      const meta: Record<string, unknown> = { tokens: s.tokens, ...(s.parent ? { parent: s.parent } : {}), ...(s.isDefault ? { default: true } : {}), ...(s.meta ?? {}) };
      const name = s.name.slice(0, 300) || "?";
      const lineEnd = Math.max(lineStart, s.lineEnd);
      const fp = symbolFingerprint([s.kind, name, s.signature, lineEnd, s.exported, s.docstring, meta]);
      rows.symbols.push({ id, project_id: project.id, file_id: f.id, kind: s.kind, name, qualified_name: qualified, signature: s.signature, line_start: lineStart, line_end: lineEnd, exported: s.exported, docstring: s.docstring, metadata: JSON.stringify({ ...meta, fp }), fp });
    }
    const seenDeps = new Set<string>();
    for (const imp of ex.imports) {
      const target = resolver.moduleOf(f, imp);
      const toFile = target && target.id !== f.id ? target.id : null;
      // Module externe STOCKÉ nettoyé (une URL d'import peut porter une clé en paramètre).
      const toModule = toFile ? null : cleanSpecifier(imp.specifier);
      if (!toFile && !toModule) continue;
      const key = `${toFile}\u0000${toModule}\u0000${imp.kind}`;
      if (seenDeps.has(key)) continue;
      seenDeps.add(key);
      rows.deps.push({ id: randomUUID(), project_id: project.id, from_file_id: f.id, to_file_id: toFile, to_module: toModule, kind: imp.kind });
      depSpec.push(cleanSpecifier(imp.specifier));
    }
    for (const ref of ex.refs) {
      if (ref.sqlCandidate && !resolver.hasSqlFunction(ref.toName)) continue;
      // Table repérée par sa forme (FROM x, .from('x'), SQL d'une chaîne) : retenue si le projet définit x.
      if (ref.tableCandidate && !resolver.hasSqlTable(ref.toName)) continue;
      const from = fromSymbolId(f, ref);
      if (!from || !written.has(from)) continue;
      const to = resolver.resolve(f, ref);
      // Nature SQL de la cible (appel RPC ou SQL, table lue ou écrite) : une référence NON résolue de ce genre ne se
      // confond pas, dans l'analyse d'impact, avec un appel du code qui porte le même nom.
      const targetKind = ref.sql ? "sql_function" : (ref.table || f.language === "sql") && (ref.kind === "read" || ref.kind === "write" || ref.kind === "reference") ? "sql_table" : null;
      rows.refs.push({ id: randomUUID(), project_id: project.id, from_symbol_id: from, to_symbol_id: to, to_name: ref.toName.slice(0, 600), kind: ref.kind, line: Math.max(1, ref.line), target_kind: targetKind });
      refRepo.push(f.repositoryId);
    }
  }
  // Une cible jamais écrite (doublon écarté) n'est pas référencée : la référence reste « par nom ». Les doublons
  // exacts qui en résultent ne sont écrits (ni comptés) qu'une fois.
  const fileRepo = new Map(rows.files.map((f) => [f.id, f.repository_id]));
  const refKeys = new Set<string>();
  rows.refs = rows.refs.filter((r, i) => {
    if (r.to_symbol_id && !writtenSymbols.has(r.to_symbol_id)) r.to_symbol_id = null;
    const key = `${r.from_symbol_id}\u0000${r.to_symbol_id ?? ""}\u0000${r.to_name}\u0000${r.kind}\u0000${r.line}`;
    if (refKeys.has(key)) return false;
    refKeys.add(key);
    const st = perRepo.get(refRepo[i])!;
    st.refs += 1;
    if (r.to_symbol_id) st.resolved += 1;
    return true;
  });
  const depKeys = new Set<string>();
  rows.deps = rows.deps.filter((d, i) => {
    if (d.to_file_id && !writtenFiles.has(d.to_file_id)) {
      d.to_file_id = null;
      d.to_module = depSpec[i];
    }
    const key = `${d.from_file_id}\u0000${d.to_file_id}\u0000${d.to_module}\u0000${d.kind}`;
    if (depKeys.has(key)) return false;
    depKeys.add(key);
    const st = perRepo.get(fileRepo.get(d.from_file_id)!)!;
    if (d.to_file_id) st.internal += 1;
    else st.external += 1;
    return true;
  });
  return { rows, perRepo, now, resolver, writtenSymbols };
}

function emptyReport(name: string): RepositoryIndexReport {
  return {
    repository: name,
    files: { candidates: 0, indexed: 0, failed: 0, excluded: 0 },
    by_language: {},
    excluded_reasons: {},
    failures: [],
    symbols: 0,
    symbols_by_kind: {},
    references: { total: 0, resolved: 0 },
    dependencies: { internal: 0, external: 0 },
    changes: null,
    reader: { opened: 0, excluded: { secret: 0, noise: 0, repository: 0 }, truncated: false },
    listing: { complete: true, unreadable_dirs: 0, preserved: 0 },
    duration_ms: 0,
  };
}

/**
 * Indexe le code de tous les dépôts autorisés du projet. Refusée pendant un STOP (avant, pendant la lecture et
 * l'analyse Python, au début de l'écriture, puis sous verrou juste avant le COMMIT) ; une seule indexation à la
 * fois par projet (409).
 */
export async function indexProject(slug: string, ctx: { actor: string; userId: string | null }): Promise<IndexResult> {
  const project = usableProject(await getProject(slug));
  await refuseDuringStop(pool, undefined, INDEX_STOP_REFUSAL);
  if (indexing.has(project.id)) throw new RegistryError(409, "Une indexation du code de ce projet est déjà en cours");
  indexing.add(project.id);
  try {
    return await indexRepositories(project, ctx);
  } finally {
    indexing.delete(project.id);
  }
}

async function indexRepositories(project: ProjectRow, ctx: { actor: string; userId: string | null }): Promise<IndexResult> {
  const started = Date.now();
  const repos = (await pool.query(`SELECT ${REPO_COLS} FROM soulbah.project_repositories WHERE project_id = $1 AND authorized ORDER BY name`, [project.id])).rows as RepositoryRow[];
  if (!repos.length) throw new RegistryError(409, "Aucun dépôt enregistré pour ce projet");
  const checkpoint = stopCheckpoint(INDEX_STOP_REFUSAL);
  const pythonState = { used: false };
  // 1. Lecture et extraction (aucune écriture).
  const reads: RepoRead[] = [];
  try {
    for (const repo of repos) {
      await refuseDuringStop(pool, undefined, INDEX_STOP_REFUSAL);
      reads.push(await readRepository(repo, checkpoint, pythonState));
    }
  } catch (e) {
    if (!(e instanceof RegistryError)) await markFailed(repos).catch(() => {});
    throw e;
  }
  await checkpoint();
  // CC LOT 4 — schéma actuel des bases (rejeu des migrations lues ; mémoire seulement, aucune connexion).
  const modelStart = Date.now();
  const { models, states } = modelDatabases(reads);
  const modelMs = Date.now() - modelStart;
  await checkpoint();
  const readDone = Date.now();
  let resolveMs = 0;
  let graphMs = 0;
  let graph: GraphWriteReport | null = null;
  let uiModel: UiModel | null = null;
  let uiWrite: UiWriteReport | null = null;
  let uiModelMs = 0;
  let uiWriteMs = 0;
  let graphSkipped: IntelligenceReport["skipped"] = null;
  let apiStats: IntelligenceReport["api"] | null = null;

  // 2 et 3. Sous verrou du projet, dans UNE transaction : identifiants repris de l'index précédent, résolution
  // (mémoire seulement), puis écriture des seuls écarts. STOP : voir l'en-tête (début, puis fin sous verrou).
  const repoIds = reads.map((r) => r.repo.id);
  const reports = new Map<string, RepositoryIndexReport & { opened: string[] }>();
  let writes: WriteReport | null = null;
  try {
    await withTransaction(async (q) => {
      await q.query("SELECT pg_advisory_xact_lock(hashtext('soulbah.code_index'), hashtext($1))", [project.id]);
      await refuseDuringStop(q, undefined, INDEX_STOP_REFUSAL);
      const existing = await loadExisting(q, repoIds);
      // Listage incomplet : les fichiers de l'index précédent non vus sont gardés tels quels.
      const preserved = new Set<string>();
      const preservedByRepo = new Map<string, number>();
      for (const r of reads) {
        const l = r.reader.journal.listing;
        if (!l.unreadableDirs && !l.truncated) continue;
        const seen = new Set(r.files.map((f) => storedPath(f.path)));
        for (const o of existing.files) {
          if (o.repository_id !== r.repo.id || seen.has(o.path)) continue;
          preserved.add(o.id);
          preservedByRepo.set(r.repo.id, (preservedByRepo.get(r.repo.id) ?? 0) + 1);
        }
      }
      const t = Date.now();
      reuseIds(reads, existing);
      // Symbole de l'instruction qui définit un objet d'une base (identifiants repris : stables d'une indexation à l'autre).
      const byPath = new Map(reads.flatMap((r) => r.files.map((f) => [`${f.repositoryId}\u0000${f.path}`, f] as const)));
      const defId = (d: DefRef) => (d.local ? byPath.get(`${d.repositoryId}\u0000${d.path}`)?.symbolIds.get(d.local) ?? null : null);
      const canon = models.length ? buildSqlCanon(models, defId) : null;
      const { rows, perRepo, now, resolver, writtenSymbols } = await buildRows(project, reads, canon);
      resolveMs = Date.now() - t;
      const symbolsByFile = new Map<string, { kind: string }[]>();
      for (const s of rows.symbols) {
        const list = symbolsByFile.get(s.file_id) ?? [];
        list.push(s);
        symbolsByFile.set(s.file_id, list);
      }
      for (const r of reads) {
        const rep: RepositoryIndexReport & { opened: string[] } = { ...emptyReport(r.repo.name), opened: [...r.reader.journal.opened] };
        for (const f of r.files) {
          rep.files.candidates += 1;
          rep.files[f.state] += 1;
          const lang = f.language ?? "?";
          const bl = (rep.by_language[lang] ??= { indexed: 0, failed: 0, excluded: 0 });
          bl[f.state] += 1;
          if (f.state === "excluded" && f.reason) rep.excluded_reasons[f.reason] = (rep.excluded_reasons[f.reason] ?? 0) + 1;
          if (f.state !== "indexed" && rep.failures.length < MAX_FAILURE_SAMPLES) rep.failures.push({ path: f.path, state: f.state, reason: f.reason ?? "?" });
          for (const s of symbolsByFile.get(f.id) ?? []) {
            rep.symbols += 1;
            rep.symbols_by_kind[s.kind] = (rep.symbols_by_kind[s.kind] ?? 0) + 1;
          }
        }
        const st = perRepo.get(r.repo.id);
        if (st) {
          rep.references = { total: st.refs, resolved: st.resolved };
          rep.dependencies = { internal: st.internal, external: st.external };
        }
        rep.reader = { opened: r.reader.journal.opened.length, excluded: { ...r.reader.journal.excluded }, truncated: r.reader.journal.truncated };
        const l = r.reader.journal.listing;
        rep.listing = { complete: !l.unreadableDirs && !l.truncated, unreadable_dirs: l.unreadableDirs, preserved: preservedByRepo.get(r.repo.id) ?? 0 };
        reports.set(r.repo.id, rep);
      }

      writes = await writeDiff(q, repoIds, existing, rows, preserved);

      // CC LOT 4 — graphe des bases et des API (écarts seulement), dans la même transaction.
      const g0 = Date.now();
      const componentRows = (await q.query("SELECT id, name, kind, repository_id, path FROM soulbah.project_components WHERE project_id = $1 ORDER BY key", [project.id])).rows as { id: string; name: string; kind: string; repository_id: string | null; path: string | null }[];
      const components = componentRows.map((c) => ({ id: c.id, name: c.name, repositoryId: c.repository_id, path: c.path })) as ComponentRef[];
      const uiComponents: UiComponentRef[] = componentRows.map((c) => ({ id: c.id, name: c.name, kind: c.kind, repositoryId: c.repository_id, path: c.path }));
      const allFiles = reads.flatMap((r) => r.files);
      const api = buildApiModel(allFiles, resolver, components);
      api.endpoints = api.endpoints.filter((e) => writtenSymbols.has(e.handlerId));
      api.services = api.services.filter((s) => api.endpoints.some((e) => e.service === s.name));
      apiStats = api.stats;
      const facts = new Map<string, SymbolFacts>();
      for (const f of allFiles) {
        const test = TEST_FILE.test(f.path);
        for (const s of f.extraction?.symbols ?? []) {
          const id = f.symbolIds.get(s.local);
          if (!id || !writtenSymbols.has(id)) continue;
          facts.set(id, { fileId: f.id, path: f.path, kind: s.kind, sqlKind: typeof s.meta?.sql_kind === "string" ? s.meta.sql_kind : null, sqlState: typeof s.meta?.sql_state === "string" ? s.meta.sql_state : null, test });
        }
      }
      const writtenDef = (d: DefRef) => {
        const id = defId(d);
        return id && writtenSymbols.has(id) ? id : null;
      };
      graphSkipped = reads.some((r) => r.reader.journal.listing.unreadableDirs || r.reader.journal.listing.truncated)
        ? "incomplete_listing"
        : reads.some((r) => r.files.some((f) => f.language === "sql" && f.state === "failed"))
          ? "migration_unreadable"
          : null;
      graph = graphSkipped ? null : await writeGraph(q, { projectId: project.id, repositoryIds: repoIds, models, api, idOf: writtenDef, refs: rows.refs, symbols: facts, now });
      graphMs = Date.now() - g0;
      // CC LOT 5 — interfaces (écrans, gardes, appels, navigations), après les endpoints qu'elles visent.
      if (graph) {
        const u0 = Date.now();
        uiModel = buildUiModel({ files: allFiles, resolver, components: uiComponents, endpoints: api.endpoints, refs: rows.refs, written: writtenSymbols });
        uiModelMs = Date.now() - u0;
        const names = new Map<string, string>();
        for (const f of allFiles) for (const s of f.extraction?.symbols ?? []) {
          const id = f.symbolIds.get(s.local);
          if (id) names.set(id, s.name);
        }
        const w0 = Date.now();
        uiWrite = await writeUi(q, { projectId: project.id, repositoryIds: repoIds, model: uiModel, endpoints: api.endpoints, endpointIds: graph.endpointIds, symbolName: (id) => names.get(id) ?? null });
        uiWriteMs = Date.now() - w0;
      }
      if (graph) await audit(
        {
          userId: ctx.userId,
          actor: ctx.actor,
          action: "project.code_graph_built",
          entity: "project",
          entityId: project.id,
          // Compteurs seulement : aucun nom tiré du projet analysé (dossiers, tables), ni SQL, ni chemin.
          data: { project: project.slug, databases: graph.sources.map((d) => ({ migrations: d.migrations, tables: d.tables, views: d.views, functions: d.functions, policies: d.policies, triggers: d.triggers, snapshot: d.snapshot })), endpoints: graph.endpoints, table_usages: graph.usages, api_dependencies: graph.api_dependencies, api: api.stats, sql_states: states, writes: graph.writes, ui: uiModel ? { ...uiModel.stats, writes: uiWrite?.writes ?? {} } : null },
        },
        q,
      );

      for (const r of reads) {
        const rep = reports.get(r.repo.id)!;
        const before = existing.files.filter((p) => p.repository_id === r.repo.id);
        if (before.length) {
          const oldHash = new Map(before.map((p) => [p.path, p.content_hash]));
          const newHash = new Map(r.files.map((f) => [storedPath(f.path), f.sha256]));
          const created = r.files.filter((f) => !oldHash.has(storedPath(f.path))).map((f) => f.path);
          const deleted = before.filter((p) => !newHash.has(p.path) && !preserved.has(p.id)).map((p) => p.path);
          const modified = r.files.filter((f) => oldHash.has(storedPath(f.path)) && oldHash.get(storedPath(f.path)) !== f.sha256).map((f) => f.path);
          rep.changes = { created: created.length, modified: modified.length, deleted: deleted.length, unchanged: r.files.length - created.length - modified.length };
          const events = [...created.map((p) => [p, "created"]), ...modified.map((p) => [p, "modified"]), ...deleted.map((p) => [p, "deleted"])].slice(0, MAX_CHANGE_EVENTS);
          if (events.length) {
            await q.query(
              `INSERT INTO soulbah.code_change_events (project_id, repository_id, path, kind, detail)
               SELECT $1, $2, e.path, e.kind, '{"source": "indexation"}'::jsonb FROM unnest($3::text[], $4::text[]) AS e(path, kind)`,
              [project.id, r.repo.id, events.map((e) => storedPath(e[0])), events.map((e) => e[1])],
            );
          }
        }
        rep.duration_ms = Date.now() - r.started;
        await q.query(
          `INSERT INTO soulbah.code_index_state (repository_id, status, last_full_index_at, files_total, files_indexed, symbols_total, error)
           VALUES ($1, 'idle', $2, $3, $4, $5, NULL)
           ON CONFLICT (repository_id) DO UPDATE SET status = 'idle', last_full_index_at = EXCLUDED.last_full_index_at,
             files_total = EXCLUDED.files_total, files_indexed = EXCLUDED.files_indexed, symbols_total = EXCLUDED.symbols_total, error = NULL`,
          [r.repo.id, now, rep.files.candidates, rep.files.indexed, rep.symbols],
        );
        const summary = { files: rep.files, symbols: rep.symbols, references: rep.references, dependencies: rep.dependencies, changes: rep.changes, listing: rep.listing, excluded_reasons: rep.excluded_reasons, by_language: rep.by_language, duration_ms: rep.duration_ms };
        await q.query(`INSERT INTO soulbah.code_change_events (project_id, repository_id, kind, detail) VALUES ($1, $2, 'reindex', $3::jsonb)`, [project.id, r.repo.id, JSON.stringify(summary)]);
        await audit(
          {
            userId: ctx.userId,
            actor: ctx.actor,
            action: "project.code_indexed",
            entity: "project_repository",
            entityId: r.repo.id,
            data: { project: project.slug, repository: r.repo.name, ...summary, files_opened: rep.reader.opened, reader_excluded: rep.reader.excluded, truncated: rep.reader.truncated, python: pythonState.used ? (knownPython() ? "available" : "absent") : "unused", writes },
          },
          q,
        );
      }
      // Dernière instruction avant le COMMIT : STOP relu sous verrou partagé (voir l'en-tête).
      await refuseDuringStop(q, "share", INDEX_STOP_REFUSAL);
    });
  } catch (e) {
    // Échec de l'écriture (hors STOP et refus métier) : l'état « échec » est visible dans le Control Center.
    if (!(e instanceof RegistryError)) await markFailed(repos).catch(() => {});
    throw e;
  }
  const python = pythonState.used ? (knownPython() ? "available" : "absent") : "unused";
  const end = Date.now();
  const timings = { read_extract_ms: readDone - started, resolve_ms: resolveMs, write_ms: end - readDone - resolveMs };
  const g = graph as GraphWriteReport | null;
  // Affectés dans la transaction (fonction rappelée) : le typage ne le voit pas.
  const um = uiModel as UiModel | null;
  const uw = uiWrite as UiWriteReport | null;
  const intelligence: IntelligenceReport = { model_ms: modelMs, graph_write_ms: graphMs, databases: g?.sources ?? [], api: apiStats ?? { routes: 0, endpoints: 0, mounts: 0, mounts_resolved: 0, duplicates: 0, unmounted_roots: 0 }, endpoints: g?.endpoints ?? 0, table_usages: g?.usages ?? 0, api_dependencies: g?.api_dependencies ?? 0, sql_states: states, writes: g?.writes ?? {}, ui: { model_ms: uiModelMs, write_ms: uiWriteMs, stats: um?.stats ?? null, surfaces: uw?.surfaces ?? 0, routes: uw?.routes ?? 0, components: uw?.components ?? 0, calls: uw?.calls ?? 0, links: uw?.links ?? 0, navigations: uw?.navigations ?? 0, writes: uw?.writes ?? {} }, skipped: graphSkipped };
  return { project: project.slug, python, duration_ms: end - started, timings, writes: writes!, repositories: reads.map((r) => reports.get(r.repo.id)!), intelligence };
}

/** Échec inattendu (hors STOP et refus métier) : état « failed » visible dans le Control Center, sans détail. */
async function markFailed(repos: RepositoryRow[]) {
  for (const r of repos) {
    await pool.query(
      `INSERT INTO soulbah.code_index_state (repository_id, status, error) VALUES ($1, 'failed', 'échec de l''indexation (voir les journaux du serveur)')
       ON CONFLICT (repository_id) DO UPDATE SET status = 'failed', error = EXCLUDED.error`,
      [r.id],
    );
  }
}

export { MODULE_LOCAL };
