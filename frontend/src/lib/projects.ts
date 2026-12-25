// Control Center (CC LOT 2) — registre des projets : types et appels de l'API /api/admin/projects.
// Le serveur ne renvoie jamais de contenu de fichier : noms, versions, chemins, compteurs. Les dépôts sont en
// lecture seule ; les fichiers exclus (secrets) ne sont jamais ouverts.
import { adminFetch, withCode } from "@/lib/controlCenter";

export const ENVIRONMENTS = ["LOCAL", "DEV", "TEST", "STAGING", "PRODUCTION"] as const;
export type EnvironmentName = (typeof ENVIRONMENTS)[number];

export const ENVIRONMENT_HELP: Record<EnvironmentName, string> = {
  LOCAL: "Poste de développement",
  DEV: "Développement partagé",
  TEST: "Tests automatisés",
  STAGING: "Pré-production",
  PRODUCTION: "Production : aucune action de Soulbah sans validation (Production Guard, LOT 17)",
};

export interface ExclusionPolicy {
  mandatory: string[];
  name_hints: string[];
  noise: string[];
  note: string;
}

export interface ReaderSummary {
  opened: number;
  excluded: { secret: number; noise: number; repository: number };
  secret_samples: string[];
  /** Fichiers non lus car à liens physiques multiples (l'autre lien pourrait être un secret). */
  hardlink_samples: string[];
  skipped: { symlinks: number; tooLarge: number; binary: number; outside: number; hardlinks: number; unreadable: number };
  entries_seen: number;
  truncated: boolean;
}

export interface GitSummary {
  present: boolean;
  commit: string | null;
  branch: string | null;
  dirty_files: number | null;
}

export interface BaselineComponent {
  key: string;
  name: string;
  kind: string;
  path: string;
  version: string | null;
  frameworks: string[];
  scripts: string[];
}

export interface BaselineRoute {
  method: string;
  path: string;
  file: string;
  line: number;
}

export interface BaselineMigrationSet {
  dir: string;
  count: number;
  first: string | null;
  last: string | null;
  files: string[];
}

export interface BaselineSummary {
  scanned_at: string;
  git: GitSummary;
  version: string | null;
  components: BaselineComponent[];
  dependencies: { total: number; dev: number };
  migrations: BaselineMigrationSet[];
  routes: BaselineRoute[];
  routes_truncated: boolean;
  files: { total: number; by_extension: Record<string, number> };
  reader: ReaderSummary;
}

export interface ProjectListItem {
  id: string;
  slug: string;
  name: string;
  kind: string;
  description: string;
  status: string;
  authorized: boolean;
  repositories: { id: string; name: string; location: string; access: string; vcs: string; authorized: boolean; last_indexed_at: string | null }[];
  environments: { environment_name: string; base_url: string | null; is_active: boolean }[];
  last_scan: { scanned_at: string; version: string | null; components: number; routes: number; git: GitSummary | null; excluded: ReaderSummary["excluded"] | null } | null;
}

export interface ProjectSheet {
  project: Omit<ProjectListItem, "repositories" | "environments" | "last_scan">;
  environments: { environment_name: EnvironmentName; configured: boolean; base_url: string | null; is_active: boolean; updated_at?: string }[];
  repositories: {
    id: string;
    name: string;
    location: string;
    access: string;
    vcs: string;
    authorized: boolean;
    excluded_patterns: string[];
    last_indexed_at: string | null;
    last_indexed_commit: string | null;
    baseline: BaselineSummary | null;
  }[];
  components: { key: string; name: string; kind: string; path: string; repository_id: string | null; metadata: { version?: string | null; frameworks?: string[] } }[];
  dependencies: { component_key: string | null; ecosystem: string; name: string; version: string; is_dev: boolean; vulnerability_status: string }[];
  /** Nombre total de dépendances (la liste renvoyée est plafonnée). */
  dependencies_total?: number;
  versions: { version: string; app_commit: string | null; environment_name: string | null; created_at: string }[];
  exclusions: ExclusionPolicy;
}

export interface ScanResponse {
  project: string;
  repositories: { repository: string; baseline: BaselineSummary; files_opened: number; opened: string[] }[];
}

export const fetchProjects = (signal?: AbortSignal) =>
  adminFetch<{ projects: ProjectListItem[]; environments: EnvironmentName[]; exclusions: ExclusionPolicy }>("/api/admin/projects", { signal });

export const fetchProjectSheet = (slug: string, signal?: AbortSignal) => adminFetch<ProjectSheet>(`/api/admin/projects/${encodeURIComponent(slug)}`, { signal });

export const addRepository = (slug: string, input: { name: string; location: string; patterns: string[] }, reason: string, totp?: string) =>
  adminFetch<{ repository: { id: string; name: string; location: string; access: string; vcs: string } }>(`/api/admin/projects/${encodeURIComponent(slug)}/repositories`, {
    method: "POST",
    json: withCode({ name: input.name.trim(), location: input.location.trim(), ...(input.patterns.length ? { patterns: input.patterns } : {}), reason }, totp),
  });

export const setEnvironment = (slug: string, env: EnvironmentName, input: { base_url: string | null; is_active: boolean }, reason: string, totp?: string) =>
  adminFetch<{ environment: { environment_name: string; base_url: string | null; is_active: boolean } }>(
    `/api/admin/projects/${encodeURIComponent(slug)}/environments/${env}`,
    { method: "PUT", json: withCode({ base_url: input.base_url, is_active: input.is_active, reason }, totp) },
  );

export const scanProject = (slug: string) => adminFetch<ScanResponse>(`/api/admin/projects/${encodeURIComponent(slug)}/scan`, { method: "POST", json: {} });

export const MAX_REPOSITORY_PATTERNS = 50;

/** Motifs refusés par le serveur, signalés avant l'envoi (le code TOTP n'est pas dépensé pour rien). */
export function patternsProblem(patterns: string[]): string | null {
  if (patterns.length > MAX_REPOSITORY_PATTERNS) return `${MAX_REPOSITORY_PATTERNS} motifs au plus`;
  for (const p of patterns) {
    if (p.includes("\\")) return `« ${p} » : utilisez « / » comme séparateur (pas « \\ »)`;
    if (p.split("/").includes("..")) return `« ${p} » : « .. » interdit`;
    if (p.length > 200) return "200 caractères au plus par motif";
  }
  return null;
}

/** Motifs saisis (un par ligne) → liste propre, sans doublon ni ligne vide. */
export function parsePatterns(text: string): string[] {
  return [...new Set(text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean))];
}

/** Valeur d'URL d'environnement : vide → null ; sinon http(s) sans identifiants (le serveur revérifie). */
export function checkBaseUrl(text: string): { ok: true; value: string | null } | { ok: false; error: string } {
  const t = text.trim();
  if (!t) return { ok: true, value: null };
  try {
    const u = new URL(t);
    if (!["http:", "https:"].includes(u.protocol)) return { ok: false, error: "URL http(s) attendue" };
    if (u.username || u.password) return { ok: false, error: "Pas d'identifiants dans l'URL" };
    return { ok: true, value: t };
  } catch {
    return { ok: false, error: "URL invalide" };
  }
}

export const STATUS_LABELS: Record<string, string> = { active: "actif", paused: "en pause", archived: "archivé", inactive: "inactif" };

/**
 * Baseline lue en base (métadonnées JSON) : forme vérifiée, valeurs par défaut sûres. Une baseline ancienne ou
 * incomplète ne doit jamais faire tomber la fiche.
 */
export function normalizeBaseline(raw: unknown): BaselineSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const b = raw as Partial<BaselineSummary> & Record<string, unknown>;
  const arr = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
  const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const reader = obj(b.reader);
  const excluded = obj(reader.excluded);
  const skipped = obj(reader.skipped);
  const git = obj(b.git);
  const files = obj(b.files);
  return {
    scanned_at: typeof b.scanned_at === "string" ? b.scanned_at : "",
    git: {
      present: git.present === true,
      commit: typeof git.commit === "string" ? git.commit : null,
      branch: typeof git.branch === "string" ? git.branch : null,
      dirty_files: typeof git.dirty_files === "number" ? git.dirty_files : null,
    },
    version: typeof b.version === "string" ? b.version : null,
    components: arr<BaselineComponent>(b.components),
    dependencies: { total: num(obj(b.dependencies).total), dev: num(obj(b.dependencies).dev) },
    migrations: arr<BaselineMigrationSet>(b.migrations),
    routes: arr<BaselineRoute>(b.routes),
    routes_truncated: b.routes_truncated === true,
    files: { total: num(files.total), by_extension: obj(files.by_extension) as Record<string, number> },
    reader: {
      opened: num(reader.opened),
      excluded: { secret: num(excluded.secret), noise: num(excluded.noise), repository: num(excluded.repository) },
      secret_samples: arr<string>(reader.secret_samples).filter((x) => typeof x === "string"),
      hardlink_samples: arr<string>(reader.hardlink_samples).filter((x) => typeof x === "string"),
      skipped: {
        symlinks: num(skipped.symlinks),
        tooLarge: num(skipped.tooLarge),
        binary: num(skipped.binary),
        outside: num(skipped.outside),
        hardlinks: num(skipped.hardlinks),
        unreadable: num(skipped.unreadable),
      },
      entries_seen: num(reader.entries_seen),
      truncated: reader.truncated === true,
    },
  };
}

export const KIND_LABELS: Record<string, string> = {
  frontend: "Interface",
  backend: "Serveur",
  api: "API",
  database: "Base de données",
  worker: "Tâches de fond",
  mobile: "Mobile",
  infrastructure: "Infrastructure",
  library: "Bibliothèque",
  other: "Autre",
};
