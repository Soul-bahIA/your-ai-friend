// CC LOT 3 — consultation de l'index (hors ligne : base locale seulement, aucun fichier relu) :
//   - état de l'index de chaque dépôt (fichiers par langage et par état, symboles par type, références,
//     dépendances, dernier index, échecs) ;
//   - « où est défini X, qui l'appelle » : définitions (nom simple ou qualifié « Classe.methode »), appelants
//     RÉSOLUS (import suivi jusqu'à la définition) puis appelants PAR NOM (non résolus : à vérifier), apparitions
//     de l'identifiant (index lexical par symbole), suggestions si X n'est défini nulle part.
// Les réponses ne contiennent que des chemins, positions, noms et signatures déjà masqués : aucun contenu.
import { pool } from "../../db.js";
import { getProject, RegistryError } from "../registry.js";
import { isIndexing } from "./indexer.js";
import { sqlDefinitionOrder } from "./resolve.js";
import { findPython } from "./pyExtractor.js";
import { TEST_FILE } from "./types.js";

export const MAX_DEFINITIONS = 50;
export const MAX_CALLERS = 300;
/** Appelants par nom listés à part : les résolus, triés d'abord, ne doivent pas les évincer. */
export const MAX_BY_NAME = 100;
export const NOT_INDEXED_SHOWN = 50;
export const MAX_OCCURRENCES = 100;

async function projectOf(slug: string) {
  const project = await getProject(slug);
  if (!project) throw new RegistryError(404, "Projet inconnu");
  return project;
}

export async function codeOverview(slug: string) {
  const project = await projectOf(slug);
  const repos = (
    await pool.query(
      `SELECT r.id, r.name, r.access, s.status, s.last_full_index_at, s.files_total, s.files_indexed, s.symbols_total, s.error
       FROM soulbah.project_repositories r LEFT JOIN soulbah.code_index_state s ON s.repository_id = r.id
       WHERE r.project_id = $1 AND r.authorized ORDER BY r.name`,
      [project.id],
    )
  ).rows as { id: string; name: string; access: string; status: string | null; last_full_index_at: string | null; files_total: number | null; files_indexed: number | null; symbols_total: number | null; error: string | null }[];
  const files = (await pool.query("SELECT repository_id, language, index_state, count(*)::int AS n FROM soulbah.code_files WHERE project_id = $1 GROUP BY 1, 2, 3", [project.id])).rows as { repository_id: string; language: string | null; index_state: string; n: number }[];
  const kinds = (
    await pool.query("SELECT f.repository_id, s.kind, count(*)::int AS n FROM soulbah.code_symbols s JOIN soulbah.code_files f ON f.id = s.file_id WHERE s.project_id = $1 GROUP BY 1, 2", [project.id])
  ).rows as { repository_id: string; kind: string; n: number }[];
  const refs = (
    await pool.query(
      `SELECT f.repository_id, count(*)::int AS total, count(r.to_symbol_id)::int AS resolved
       FROM soulbah.code_references r JOIN soulbah.code_symbols s ON s.id = r.from_symbol_id JOIN soulbah.code_files f ON f.id = s.file_id
       WHERE r.project_id = $1 GROUP BY 1`,
      [project.id],
    )
  ).rows as { repository_id: string; total: number; resolved: number }[];
  const deps = (
    await pool.query(
      `SELECT f.repository_id, count(d.to_file_id)::int AS internal, (count(*) - count(d.to_file_id))::int AS external
       FROM soulbah.code_dependencies d JOIN soulbah.code_files f ON f.id = d.from_file_id WHERE d.project_id = $1 GROUP BY 1`,
      [project.id],
    )
  ).rows as { repository_id: string; internal: number; external: number }[];
  const failures = (
    await pool.query(
      // Par dépôt, les ${NOT_INDEXED_SHOWN} premiers : les ÉCHECS d'abord (à corriger), puis les fichiers écartés.
      `SELECT repository_id, path, index_state, excluded_reason FROM (
         SELECT repository_id, path, index_state, excluded_reason,
                row_number() OVER (PARTITION BY repository_id ORDER BY (index_state = 'failed') DESC, path) AS rank
         FROM soulbah.code_files WHERE project_id = $1 AND index_state IN ('failed', 'excluded')) x
       WHERE rank <= ${NOT_INDEXED_SHOWN} ORDER BY repository_id, rank`,
      [project.id],
    )
  ).rows as { repository_id: string; path: string; index_state: string; excluded_reason: string | null }[];
  return {
    project: { slug: project.slug, name: project.name },
    running: isIndexing(project.id),
    python: (await findPython()) ? "available" : "absent",
    repositories: repos.map((r) => {
      const byLanguage: Record<string, { indexed: number; failed: number; excluded: number }> = {};
      for (const f of files.filter((x) => x.repository_id === r.id)) {
        const b = (byLanguage[f.language ?? "?"] ??= { indexed: 0, failed: 0, excluded: 0 });
        if (f.index_state === "indexed" || f.index_state === "failed" || f.index_state === "excluded") b[f.index_state] += f.n;
      }
      const ref = refs.find((x) => x.repository_id === r.id);
      const dep = deps.find((x) => x.repository_id === r.id);
      return {
        id: r.id,
        name: r.name,
        access: r.access,
        state: r.status
          ? { status: r.status, last_full_index_at: r.last_full_index_at, files_total: r.files_total ?? 0, files_indexed: r.files_indexed ?? 0, symbols_total: r.symbols_total ?? 0, error: r.error }
          : null,
        by_language: byLanguage,
        symbols_by_kind: Object.fromEntries(kinds.filter((k) => k.repository_id === r.id).map((k) => [k.kind, k.n])),
        references: { total: ref?.total ?? 0, resolved: ref?.resolved ?? 0 },
        dependencies: { internal: dep?.internal ?? 0, external: dep?.external ?? 0 },
        not_indexed: failures.filter((f) => f.repository_id === r.id).map((f) => ({ path: f.path, state: f.index_state, reason: f.excluded_reason })),
      };
    }),
  };
}

/** Nom recherché : 1 à 200 caractères imprimables (identifiant, « Classe.methode », « schema.fonction », « GET /x »). */
export function validLookupName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  // eslint-disable-next-line no-control-regex
  if (!s || s.length > 200 || /[\u0000-\u001f\u007f]/.test(s)) return null;
  return s;
}

const SYMBOL_COLS = `s.id, s.kind, s.name, s.qualified_name, s.signature, s.line_start, s.line_end, s.exported, s.docstring,
  s.metadata - 'tokens' - 'fp' AS meta, f.path, f.language, rp.name AS repository`;
// Seuls les dépôts AUTORISÉS sont consultés (un dépôt archivé garde son historique, pas sa consultation).
const SYMBOL_FROM = `soulbah.code_symbols s JOIN soulbah.code_files f ON f.id = s.file_id JOIN soulbah.project_repositories rp ON rp.id = f.repository_id AND rp.authorized`;

interface SymbolRow {
  id: string;
  kind: string;
  name: string;
  qualified_name: string;
  signature: string | null;
  line_start: number;
  line_end: number | null;
  exported: boolean;
  docstring: string | null;
  meta: Record<string, unknown> | null;
  path: string;
  language: string | null;
  repository: string;
}

function symbolOut(r: SymbolRow) {
  return {
    id: r.id,
    kind: r.kind,
    name: r.name,
    qualified_name: r.qualified_name,
    signature: r.signature,
    repository: r.repository,
    path: r.path,
    language: r.language,
    line_start: r.line_start,
    line_end: r.line_end,
    exported: r.exported,
    docstring: r.docstring,
    is_test: TEST_FILE.test(r.path),
    ...(r.meta && typeof r.meta === "object" && Object.keys(r.meta).length ? { meta: r.meta } : {}),
  };
}

/** Distance d'édition bornée (au-delà de `max`, rend max + 1) : suggestions pour une faute de frappe. */
export function editDistance(a: string, b: string, max = 2): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < best) best = cur[j];
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * « Où est défini X, qui l'appelle » sur l'index du projet. `definition` restreint les appelants résolus à une
 * définition précise (les appelants par nom restent listés : ils peuvent viser n'importe laquelle).
 */
export async function lookupName(slug: string, name: string, opts: { definition?: string | null } = {}) {
  const project = await projectOf(slug);
  const last = name.includes(".") && !/\s/.test(name) ? name.split(".").pop()! : name;
  const defs = (
    await pool.query(
      `SELECT ${SYMBOL_COLS} FROM ${SYMBOL_FROM}
       WHERE s.project_id = $1 AND s.kind <> 'module' AND s.kind <> 'migration'
         AND (s.name = $2 OR s.qualified_name = $2 OR (s.kind IN ('sql_function', 'sql_table', 'enum', 'type', 'other') AND (s.name = lower($2) OR s.qualified_name = lower($2))))
       ORDER BY rp.name, f.path, s.line_start LIMIT ${MAX_DEFINITIONS + 1}`,
      [project.id, name],
    )
  ).rows as SymbolRow[];
  const definitions = defs.slice(0, MAX_DEFINITIONS).map(symbolOut);
  // Fonctions SQL redéfinies migration après migration : la dernière est signalée, dans le MÊME ordre que celui
  // de la résolution des appels (chemin, dépôt, ligne ; comparaison de JavaScript, pas la collation de la base).
  const latestSql = new Map<string, (typeof definitions)[number]>();
  for (const d of definitions) {
    if (d.kind !== "sql_function" && d.kind !== "sql_table") continue;
    const base = d.qualified_name.replace(/ \(\d+\)$/, "");
    const prev = latestSql.get(base);
    if (!prev || sqlDefinitionOrder({ path: prev.path, repository: prev.repository, line: prev.line_start }, { path: d.path, repository: d.repository, line: d.line_start }) < 0) latestSql.set(base, d);
  }
  const definitionsOut = definitions.map((d) => ((d.kind === "sql_function" || d.kind === "sql_table") && latestSql.get(d.qualified_name.replace(/ \(\d+\)$/, ""))?.id === d.id ? { ...d, latest: true } : d));

  const wanted = opts.definition && definitions.some((d) => d.id === opts.definition) ? [opts.definition] : definitions.map((d) => d.id);
  const resolvedWhere = (p: string) => `r.to_symbol_id = ANY(${p}::uuid[])`;
  const byNameWhere = (p: string) => `r.to_symbol_id IS NULL AND (r.to_name = ${p} OR r.to_name = lower(${p}) OR right(r.to_name, length(${p}) + 1) = '.' || ${p})`;
  const callerWhere = `r.project_id = $1 AND ((${resolvedWhere("$2")}) OR (${byNameWhere("$3")}))`;
  type CallerRow = { id: string; kind: string; line: number; to_name: string; to_symbol_id: string | null; from_id: string; from_kind: string; from_name: string; from_qualified: string; path: string; language: string | null; repository: string };
  const callersWhere = async (where: string, param: unknown, limit: number) =>
    (
      await pool.query(
        `SELECT r.id, r.kind, r.line, r.to_name, r.to_symbol_id, fs.id AS from_id, fs.kind AS from_kind, fs.name AS from_name,
                fs.qualified_name AS from_qualified, f.path, f.language, rp.name AS repository
         FROM soulbah.code_references r
         JOIN soulbah.code_symbols fs ON fs.id = r.from_symbol_id
         JOIN soulbah.code_files f ON f.id = fs.file_id
         JOIN soulbah.project_repositories rp ON rp.id = f.repository_id AND rp.authorized
         WHERE r.project_id = $1 AND ${where}
         ORDER BY rp.name, f.path, r.line LIMIT ${limit + 1}`,
        [project.id, param],
      )
    ).rows as CallerRow[];
  const resolvedRows = await callersWhere(resolvedWhere("$2"), wanted, MAX_CALLERS);
  const byNameRows = await callersWhere(byNameWhere("$2"), last, MAX_BY_NAME);
  const counts = (
    await pool.query(
      `SELECT count(*) FILTER (WHERE r.to_symbol_id IS NOT NULL)::int AS resolved, count(*) FILTER (WHERE r.to_symbol_id IS NULL)::int AS by_name
       FROM soulbah.code_references r
       JOIN soulbah.code_symbols fs ON fs.id = r.from_symbol_id JOIN soulbah.code_files f ON f.id = fs.file_id
       JOIN soulbah.project_repositories rp ON rp.id = f.repository_id AND rp.authorized
       WHERE ${callerWhere}`,
      [project.id, wanted, last],
    )
  ).rows[0] as { resolved: number; by_name: number };
  const callerOut = (c: CallerRow) => ({
    kind: c.kind,
    called_as: c.to_name,
    line: c.line,
    repository: c.repository,
    path: c.path,
    language: c.language,
    is_test: TEST_FILE.test(c.path),
    caller: { id: c.from_id, kind: c.from_kind, name: c.from_name, qualified_name: c.from_qualified },
    ...(c.to_symbol_id ? { definition_id: c.to_symbol_id } : {}),
  });

  const occ = (
    await pool.query(
      `SELECT ${SYMBOL_COLS} FROM ${SYMBOL_FROM}
       WHERE s.project_id = $1 AND (s.metadata -> 'tokens') ?| $2::text[]
       ORDER BY rp.name, f.path, s.line_start LIMIT ${MAX_OCCURRENCES + 1}`,
      [project.id, [...new Set([last, last.toLowerCase()])]],
    )
  ).rows as SymbolRow[];
  const occTotal = (await pool.query(`SELECT count(*)::int AS n FROM ${SYMBOL_FROM} WHERE s.project_id = $1 AND (s.metadata -> 'tokens') ?| $2::text[]`, [project.id, [...new Set([last, last.toLowerCase()])]])).rows[0].n as number;

  let suggestions: string[] = [];
  if (!definitions.length) {
    suggestions = (
      await pool.query(
        `SELECT name FROM (SELECT DISTINCT s.name FROM ${SYMBOL_FROM} WHERE s.project_id = $1 AND s.kind NOT IN ('module', 'migration') AND s.name ILIKE $2 ESCAPE '\\') x
         ORDER BY length(name), name LIMIT 20`,
        [project.id, `%${escapeLike(last)}%`],
      )
    ).rows.map((r) => r.name as string);
    if (!suggestions.length && last.length >= 4 && last.length <= 64) {
      // Faute de frappe : noms de longueur voisine commençant par la même lettre, à 2 modifications au plus.
      const near = (
        await pool.query(
          `SELECT DISTINCT s.name FROM ${SYMBOL_FROM} WHERE s.project_id = $1 AND s.kind NOT IN ('module', 'migration')
             AND lower(left(s.name, 1)) = lower(left($2, 1)) AND length(s.name) BETWEEN $3 AND $4 LIMIT 20000`,
          [project.id, last, last.length - 2, last.length + 2],
        )
      ).rows.map((r) => r.name as string);
      const target = last.toLowerCase();
      suggestions = near
        .map((n) => ({ n, d: editDistance(n.toLowerCase(), target) }))
        .filter((x) => x.d <= 2)
        .sort((x, y) => x.d - y.d || x.n.localeCompare(y.n))
        .slice(0, 20)
        .map((x) => x.n);
    }
  }
  const indexed = Number(
    (await pool.query("SELECT count(*)::int AS n FROM soulbah.code_files f JOIN soulbah.project_repositories rp ON rp.id = f.repository_id AND rp.authorized WHERE f.project_id = $1 AND f.index_state = 'indexed'", [project.id])).rows[0].n,
  );
  return {
    project: project.slug,
    name,
    indexed_files: indexed,
    definitions: definitionsOut,
    definitions_truncated: defs.length > MAX_DEFINITIONS,
    callers: {
      resolved: resolvedRows.slice(0, MAX_CALLERS).map(callerOut),
      by_name: byNameRows.slice(0, MAX_BY_NAME).map(callerOut),
      total_resolved: counts.resolved,
      total_by_name: counts.by_name,
      truncated: resolvedRows.length > MAX_CALLERS || byNameRows.length > MAX_BY_NAME,
    },
    occurrences: { items: occ.slice(0, MAX_OCCURRENCES).map(symbolOut), total: occTotal },
    suggestions,
  };
}
