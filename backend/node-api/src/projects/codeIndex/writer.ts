// CC LOT 3 — écriture de l'index PAR DIFFÉRENCE, dans la transaction de l'indexation (sous verrou du projet).
//
// L'index précédent des dépôts est relu, puis :
//   - un fichier garde son identifiant (même dépôt, même chemin) ; un symbole garde le sien (même fichier, même
//     nom qualifié, même ligne de début) ; ce qui n'a pas changé (empreinte de ligne identique) n'est pas réécrit ;
//   - les références et dépendances sont comparées ligne à ligne (elles n'ont pas d'autres colonnes que leur clé) ;
//   - seuls les écarts sont supprimés, mis à jour ou insérés ;
//   - les fichiers « préservés » (absents d'un listage INCOMPLET : dossier illisible, budget atteint) gardent
//     leurs lignes telles quelles, symboles, références et dépendances compris : rien n'est supprimé à tort.
// Résultat identique à un remplacement complet (aucun index partiel visible : une seule transaction), mais une
// réindexation sans changement n'écrit presque rien (chaque suppression de symbole coûte cinq contrôles de clés
// étrangères, chaque insertion de référence trois : le remplacement complet de 224Connect prenait 20 à 30 s).
import { createHash } from "node:crypto";
import type { Queryable } from "../../db.js";

export interface FileRow {
  id: string;
  project_id: string;
  repository_id: string;
  path: string;
  language: string | null;
  size_bytes: number | null;
  line_count: number | null;
  content_hash: string | null;
  index_state: "indexed" | "failed" | "excluded";
  excluded_reason: string | null;
  indexed_at: Date | null;
}

export interface SymbolRow {
  id: string;
  project_id: string;
  file_id: string;
  kind: string;
  name: string;
  qualified_name: string;
  signature: string | null;
  line_start: number;
  line_end: number;
  exported: boolean;
  docstring: string | null;
  /** JSON (objet) ; contient `fp`, l'empreinte des colonnes hors clé. */
  metadata: string;
  fp: string;
}

export interface RefRow {
  id: string;
  project_id: string;
  from_symbol_id: string;
  to_symbol_id: string | null;
  to_name: string;
  kind: string;
  line: number;
  /** CC LOT 4 — cible SQL (« sql_function », « sql_table ») ; null pour une référence du code. */
  target_kind: string | null;
}

export interface DepRow {
  id: string;
  project_id: string;
  from_file_id: string;
  to_file_id: string | null;
  to_module: string | null;
  kind: string;
}

export interface Rows {
  files: FileRow[];
  symbols: SymbolRow[];
  refs: RefRow[];
  deps: DepRow[];
}

export interface WriteCounts {
  inserted: number;
  updated: number;
  deleted: number;
  unchanged: number;
}

export interface WriteReport {
  files: WriteCounts;
  symbols: WriteCounts;
  references: WriteCounts;
  dependencies: WriteCounts;
}

/** Empreinte des colonnes d'un symbole hors clé (type, nom, signature, fin, export, documentation, métadonnées). */
export function symbolFingerprint(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("base64url").slice(0, 22);
}

export const fileKey = (repositoryId: string, path: string) => `${repositoryId}\u0000${path}`;
export const symbolKey = (fileId: string, qualifiedName: string, lineStart: number) => `${fileId}\u0000${qualifiedName}\u0000${lineStart}`;
const refKey = (r: { from_symbol_id: string; to_symbol_id: string | null; to_name: string | null; kind: string; line: number | null; target_kind?: string | null }) =>
  `${r.from_symbol_id}\u0000${r.to_symbol_id ?? ""}\u0000${r.to_name ?? ""}\u0000${r.kind}\u0000${r.line ?? ""}\u0000${r.target_kind ?? ""}`;
const depKey = (d: { from_file_id: string; to_file_id: string | null; to_module: string | null; kind: string }) => `${d.from_file_id}\u0000${d.to_file_id ?? ""}\u0000${d.to_module ?? ""}\u0000${d.kind}`;

export interface OldFile {
  id: string;
  repository_id: string;
  path: string;
  language: string | null;
  size_bytes: string | null;
  line_count: number | null;
  content_hash: string | null;
  index_state: string;
  excluded_reason: string | null;
}

export interface Existing {
  files: OldFile[];
  /** clé (fichier, nom qualifié, ligne) → identifiant ; identifiant → empreinte. */
  symbolIds: Map<string, string>;
  symbolFp: Map<string, string | null>;
  /** identifiant de symbole → fichier. */
  symbolFile: Map<string, string>;
}

/** Index actuel des dépôts (fichiers et symboles) : de quoi garder les identifiants. */
export async function loadExisting(q: Queryable, repoIds: string[]): Promise<Existing> {
  const files = (
    await q.query(
      `SELECT id, repository_id, path, language, size_bytes, line_count, content_hash, index_state, excluded_reason
       FROM soulbah.code_files WHERE repository_id = ANY($1::uuid[])`,
      [repoIds],
    )
  ).rows as OldFile[];
  const syms = (
    await q.query(
      `SELECT s.id, s.file_id, s.qualified_name, s.line_start, s.metadata ->> 'fp' AS fp
       FROM soulbah.code_symbols s JOIN soulbah.code_files f ON f.id = s.file_id WHERE f.repository_id = ANY($1::uuid[])`,
      [repoIds],
    )
  ).rows as { id: string; file_id: string; qualified_name: string; line_start: number; fp: string | null }[];
  const symbolIds = new Map<string, string>();
  const symbolFp = new Map<string, string | null>();
  const symbolFile = new Map<string, string>();
  for (const s of syms) {
    symbolIds.set(symbolKey(s.file_id, s.qualified_name, s.line_start), s.id);
    symbolFp.set(s.id, s.fp);
    symbolFile.set(s.id, s.file_id);
  }
  return { files, symbolIds, symbolFp, symbolFile };
}

interface Column {
  name: string;
  type: string;
}

const FILE_COLS: Column[] = [
  { name: "id", type: "uuid" },
  { name: "project_id", type: "uuid" },
  { name: "repository_id", type: "uuid" },
  { name: "path", type: "text" },
  { name: "language", type: "text" },
  { name: "size_bytes", type: "bigint" },
  { name: "line_count", type: "int" },
  { name: "content_hash", type: "text" },
  { name: "index_state", type: "text" },
  { name: "excluded_reason", type: "text" },
  { name: "indexed_at", type: "timestamptz" },
];
const SYMBOL_COLS: Column[] = [
  { name: "id", type: "uuid" },
  { name: "project_id", type: "uuid" },
  { name: "file_id", type: "uuid" },
  { name: "kind", type: "text" },
  { name: "name", type: "text" },
  { name: "qualified_name", type: "text" },
  { name: "signature", type: "text" },
  { name: "line_start", type: "int" },
  { name: "line_end", type: "int" },
  { name: "exported", type: "boolean" },
  { name: "docstring", type: "text" },
  { name: "metadata", type: "jsonb" },
];
const REF_COLS: Column[] = [
  { name: "id", type: "uuid" },
  { name: "project_id", type: "uuid" },
  { name: "from_symbol_id", type: "uuid" },
  { name: "to_symbol_id", type: "uuid" },
  { name: "to_name", type: "text" },
  { name: "kind", type: "text" },
  { name: "line", type: "int" },
  { name: "target_kind", type: "text" },
];
const DEP_COLS: Column[] = [
  { name: "id", type: "uuid" },
  { name: "project_id", type: "uuid" },
  { name: "from_file_id", type: "uuid" },
  { name: "to_file_id", type: "uuid" },
  { name: "to_module", type: "text" },
  { name: "kind", type: "text" },
];

function arraysOf(rows: object[], cols: Column[]): unknown[][] {
  return cols.map((c) => rows.map((r) => (r as Record<string, unknown>)[c.name] ?? null));
}

/** Insertion en masse par tableaux (unnest) : une requête par tranche, aucune concaténation de valeurs. */
async function bulkInsert(q: Queryable, table: string, cols: Column[], rows: object[], chunk: number) {
  for (let i = 0; i < rows.length; i += chunk) {
    const params = cols.map((c, k) => `$${k + 1}::${c.type}[]`).join(", ");
    await q.query(`INSERT INTO soulbah.${table} (${cols.map((c) => c.name).join(", ")}) SELECT * FROM unnest(${params})`, arraysOf(rows.slice(i, i + chunk), cols));
  }
}

/** Mise à jour en masse par identifiant (toutes les colonnes de `cols` sauf la première, l'identifiant). */
async function bulkUpdate(q: Queryable, table: string, cols: Column[], rows: object[], chunk: number) {
  const set = cols.slice(1).map((c) => `${c.name} = u.${c.name}`).join(", ");
  const params = cols.map((c, k) => `$${k + 1}::${c.type}[]`).join(", ");
  const alias = cols.map((c) => c.name).join(", ");
  for (let i = 0; i < rows.length; i += chunk) {
    await q.query(`UPDATE soulbah.${table} t SET ${set} FROM unnest(${params}) AS u(${alias}) WHERE t.id = u.id`, arraysOf(rows.slice(i, i + chunk), cols));
  }
}

async function deleteIds(q: Queryable, table: string, ids: string[], chunk = 10_000) {
  for (let i = 0; i < ids.length; i += chunk) await q.query(`DELETE FROM soulbah.${table} WHERE id = ANY($1::uuid[])`, [ids.slice(i, i + chunk)]);
}

const counts = (): WriteCounts => ({ inserted: 0, updated: 0, deleted: 0, unchanged: 0 });

/**
 * Applique `rows` (index complet recalculé, identifiants déjà repris de `existing`) : supprime, met à jour et
 * insère seulement les écarts. Ordre imposé par les clés étrangères : suppressions références → dépendances →
 * symboles → fichiers, puis fichiers → symboles → références → dépendances.
 */
export async function writeDiff(q: Queryable, repoIds: string[], existing: Existing, rows: Rows, preserved: ReadonlySet<string> = new Set()): Promise<WriteReport> {
  const report: WriteReport = { files: counts(), symbols: counts(), references: counts(), dependencies: counts() };

  // Références : la ligne entière est la clé.
  const oldRefs = (
    await q.query(
      `SELECT r.id, r.from_symbol_id, r.to_symbol_id, r.to_name, r.kind, r.line, r.target_kind, s.file_id FROM soulbah.code_references r
       JOIN soulbah.code_symbols s ON s.id = r.from_symbol_id JOIN soulbah.code_files f ON f.id = s.file_id
       WHERE f.repository_id = ANY($1::uuid[])`,
      [repoIds],
    )
  ).rows as (RefRow & { file_id: string })[];
  const wantedRefs = new Map<string, RefRow>();
  for (const r of rows.refs) if (!wantedRefs.has(refKey(r))) wantedRefs.set(refKey(r), r);
  const refDeletes: string[] = [];
  for (const r of oldRefs) {
    const k = refKey(r);
    if (preserved.has(r.file_id) || wantedRefs.delete(k)) report.references.unchanged += 1;
    else refDeletes.push(r.id);
  }

  const oldDeps = (
    await q.query(
      `SELECT d.id, d.from_file_id, d.to_file_id, d.to_module, d.kind FROM soulbah.code_dependencies d
       JOIN soulbah.code_files f ON f.id = d.from_file_id WHERE f.repository_id = ANY($1::uuid[])`,
      [repoIds],
    )
  ).rows as DepRow[];
  const wantedDeps = new Map<string, DepRow>();
  for (const d of rows.deps) if (!wantedDeps.has(depKey(d))) wantedDeps.set(depKey(d), d);
  const depDeletes: string[] = [];
  for (const d of oldDeps) {
    if (preserved.has(d.from_file_id) || wantedDeps.delete(depKey(d))) report.dependencies.unchanged += 1;
    else depDeletes.push(d.id);
  }

  // Symboles : identifiant repris → mis à jour si l'empreinte diffère ; les autres anciens sont supprimés.
  const keptSymbols = new Set<string>();
  const symInserts: SymbolRow[] = [];
  const symUpdates: SymbolRow[] = [];
  for (const s of rows.symbols) {
    if (existing.symbolFp.has(s.id)) {
      keptSymbols.add(s.id);
      if (existing.symbolFp.get(s.id) === s.fp) report.symbols.unchanged += 1;
      else symUpdates.push(s);
    } else symInserts.push(s);
  }
  const symDeletes: string[] = [];
  for (const id of existing.symbolFp.keys()) {
    if (keptSymbols.has(id)) continue;
    if (preserved.has(existing.symbolFile.get(id)!)) report.symbols.unchanged += 1;
    else symDeletes.push(id);
  }

  // Fichiers : même dépôt et même chemin → même identifiant ; mis à jour si une colonne diffère.
  const oldFiles = new Map(existing.files.map((f) => [f.id, f]));
  const keptFiles = new Set<string>();
  const fileInserts: FileRow[] = [];
  const fileUpdates: FileRow[] = [];
  for (const f of rows.files) {
    const o = oldFiles.get(f.id);
    if (!o) {
      fileInserts.push(f);
      continue;
    }
    keptFiles.add(f.id);
    const same =
      o.language === f.language &&
      (o.size_bytes === null ? null : Number(o.size_bytes)) === f.size_bytes &&
      o.line_count === f.line_count &&
      o.content_hash === f.content_hash &&
      o.index_state === f.index_state &&
      o.excluded_reason === f.excluded_reason;
    if (same) report.files.unchanged += 1;
    else fileUpdates.push(f);
  }
  const fileDeletes: string[] = [];
  for (const f of existing.files) {
    if (keptFiles.has(f.id)) continue;
    if (preserved.has(f.id)) report.files.unchanged += 1;
    else fileDeletes.push(f.id);
  }

  await deleteIds(q, "code_references", refDeletes);
  await deleteIds(q, "code_dependencies", depDeletes);
  await deleteIds(q, "code_symbols", symDeletes);
  await deleteIds(q, "code_files", fileDeletes);
  await bulkUpdate(q, "code_files", FILE_COLS.filter((c) => c.name !== "project_id" && c.name !== "repository_id" && c.name !== "path"), fileUpdates, 2_000);
  await bulkInsert(q, "code_files", FILE_COLS, fileInserts, 2_000);
  await bulkUpdate(q, "code_symbols", SYMBOL_COLS.filter((c) => c.name !== "project_id" && c.name !== "file_id" && c.name !== "qualified_name" && c.name !== "line_start"), symUpdates, 1_000);
  await bulkInsert(q, "code_symbols", SYMBOL_COLS, symInserts, 1_000);
  await bulkInsert(q, "code_references", REF_COLS, [...wantedRefs.values()], 5_000);
  await bulkInsert(q, "code_dependencies", DEP_COLS, [...wantedDeps.values()], 5_000);

  report.references.inserted = wantedRefs.size;
  report.references.deleted = refDeletes.length;
  report.dependencies.inserted = wantedDeps.size;
  report.dependencies.deleted = depDeletes.length;
  report.symbols.inserted = symInserts.length;
  report.symbols.updated = symUpdates.length;
  report.symbols.deleted = symDeletes.length;
  report.files.inserted = fileInserts.length;
  report.files.updated = fileUpdates.length;
  report.files.deleted = fileDeletes.length;
  return report;
}
