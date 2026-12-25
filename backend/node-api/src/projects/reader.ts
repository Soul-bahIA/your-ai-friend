// CC LOT 2 — lecteur de projet : SEUL point de passage entre Soulbah et les fichiers d'un projet enregistré.
//
// Garanties (prouvées par test/projectReader.test.ts) :
//   - un chemin exclu (ExclusionList : secrets obligatoires, bruit, motifs du dépôt) n'est jamais ouvert, et un
//     dossier exclu n'est jamais listé ; la décision se prend sur le nom, avant tout accès au contenu ;
//   - aucun lien symbolique ni jonction n'est suivi (parcours : entrées ignorées ; lecture : le chemin réel doit
//     être exactement racine + chemin demandé) ; aucune remontée « .. », aucun chemin absolu ;
//   - lecture seule (aucune API d'écriture ici), taille plafonnée À LA LECTURE (descripteur), fichiers binaires
//     ignorés, budgets d'entrées et de fichiers lus ; un fichier à plusieurs liens physiques n'est jamais lu (un
//     « requirements.txt » lié à un .env serait sinon lu sous un nom anodin) ; un fichier illisible (verrouillé,
//     disparu) est compté et ignoré, sans interrompre l'analyse ;
//   - noms que Windows résout autrement (flux « a:b », points ou espaces finaux, noms courts « ~1 ») : refusés
//     avant tout appel au système ;
//   - journal : chaque fichier ouvert (chemin relatif) et chaque refus (règle), pour le rapport de baseline.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ExclusionList, type ExclusionKind } from "./exclusions.js";

export const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
export const DEFAULT_MAX_FILES_READ = 5_000;
export const DEFAULT_MAX_ENTRIES = 100_000;
const SAMPLE_LIMIT = 25;

export interface ReaderOptions {
  repositoryPatterns?: readonly string[];
  maxFileBytes?: number;
  maxFilesRead?: number;
  maxEntries?: number;
}

export interface ReaderJournal {
  opened: string[];
  /** Un dossier « .git » figure à la racine (vu dans le listage : jamais ouvert). */
  gitDirAtRoot: boolean;
  excluded: Record<ExclusionKind, number>;
  /** Exemples de chemins exclus comme secrets (noms seulement, jamais de contenu). */
  secretSamples: string[];
  /**
   * Exemples de fichiers NON lus parce qu'ils ont plusieurs liens physiques (nom non exclu, donc affichable).
   * Un second lien pourrait porter un nom de secret ou se trouver hors du projet : il n'est jamais cherché.
   */
  hardlinkSamples: string[];
  skipped: { symlinks: number; tooLarge: number; binary: number; outside: number; hardlinks: number; unreadable: number };
  entriesSeen: number;
  truncated: boolean;
  /**
   * Listage incomplet : dossiers illisibles (droits, antivirus, disparus) et budget d'entrées atteint. Un fichier
   * absent d'un listage incomplet n'est PAS un fichier supprimé (l'index du LOT 3 le garde tel quel).
   */
  listing: { unreadableDirs: number; truncated: boolean };
}

export class ProjectReaderError extends Error {}

/** Raison d'un refus de lecture (CC LOT 3 : état « excluded » d'un fichier de l'index, avec sa raison). */
export type ReadRefusal = "outside" | "excluded" | "budget" | "missing" | "symlink" | "hardlink" | "too_large" | "binary" | "unreadable";

/** Chemin relatif POSIX propre, ou null (absolu, remontée, vide, caractère de contrôle). */
export function normalizeRel(rel: string): string | null {
  if (typeof rel !== "string") return null;
  const posix = rel.replace(/\\/g, "/").replace(/^\.\/+/, "");
  // eslint-disable-next-line no-control-regex
  if (!posix || posix.startsWith("/") || /^[a-zA-Z]:/.test(posix) || /[\u0000-\u001f]/.test(posix)) return null;
  const parts = posix.split("/").filter((p) => p && p !== ".");
  if (!parts.length || parts.includes("..")) return null;
  // Alias Windows : flux de données (« .env:$DATA »), points/espaces finaux (« .env. »), noms courts 8.3
  // (« ENV~1 ») — refusés : l'exclusion ne jugerait pas le nom que le système ouvrirait réellement.
  if (parts.some((p) => p.includes(":") || /[. ]$/.test(p) || /~\d/.test(p))) return null;
  return parts.join("/");
}

function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export class ProjectReader {
  readonly journal: ReaderJournal = {
    opened: [],
    gitDirAtRoot: false,
    excluded: { secret: 0, noise: 0, repository: 0 },
    secretSamples: [],
    hardlinkSamples: [],
    skipped: { symlinks: 0, tooLarge: 0, binary: 0, outside: 0, hardlinks: 0, unreadable: 0 },
    entriesSeen: 0,
    truncated: false,
    listing: { unreadableDirs: 0, truncated: false },
  };
  private readonly exclusions: ExclusionList;
  private readonly maxFileBytes: number;
  private readonly maxFilesRead: number;
  private readonly maxEntries: number;

  private constructor(readonly root: string, opts: ReaderOptions) {
    this.exclusions = new ExclusionList(opts.repositoryPatterns ?? []);
    this.maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxFilesRead = opts.maxFilesRead ?? DEFAULT_MAX_FILES_READ;
    this.maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  /** Ouvre un lecteur sur une racine : chemin absolu, dossier existant, pas une racine de disque. */
  static async open(location: string, opts: ReaderOptions = {}): Promise<ProjectReader> {
    if (!path.isAbsolute(location)) throw new ProjectReaderError("chemin absolu attendu");
    let real: string;
    try {
      real = await fs.realpath(location);
    } catch {
      throw new ProjectReaderError("dossier introuvable");
    }
    const st = await fs.stat(real);
    if (!st.isDirectory()) throw new ProjectReaderError("ce chemin n'est pas un dossier");
    if (path.parse(real).root === real) throw new ProjectReaderError("une racine de disque ne peut pas être un projet");
    return new ProjectReader(real, opts);
  }

  /** Règle d'exclusion applicable (pour les appelants qui veulent expliquer un refus). */
  excludedBy(rel: string, isDirectory = false) {
    const n = normalizeRel(rel);
    return n ? this.exclusions.match(n, { isDirectory }) : { kind: "secret" as const, pattern: "(chemin invalide)" };
  }

  private noteExcluded(rel: string, kind: ExclusionKind) {
    this.journal.excluded[kind] += 1;
    if (kind === "secret" && this.journal.secretSamples.length < SAMPLE_LIMIT) this.journal.secretSamples.push(rel);
  }

  /**
   * Parcourt l'arborescence (largeur d'abord, profondeur bornée) et rend les fichiers non exclus.
   * Les dossiers exclus ne sont jamais listés ; les liens symboliques et jonctions sont ignorés.
   */
  async listFiles(opts: { under?: string; maxDepth?: number } = {}): Promise<string[]> {
    const start = opts.under ? normalizeRel(opts.under) : "";
    if (start === null) return [];
    if (start && this.exclusions.match(start, { isDirectory: true })) return [];
    const maxDepth = opts.maxDepth ?? 12;
    const files: string[] = [];
    const queue: { rel: string; depth: number }[] = [{ rel: start, depth: 0 }];
    while (queue.length) {
      const { rel, depth } = queue.shift()!;
      let entries: import("node:fs").Dirent[];
      try {
        entries = await fs.readdir(path.join(this.root, rel), { withFileTypes: true });
      } catch {
        this.journal.listing.unreadableDirs += 1;
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        if (++this.journal.entriesSeen > this.maxEntries) {
          this.journal.truncated = true;
          this.journal.listing.truncated = true;
          return files;
        }
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        if (!rel && e.name.toLowerCase() === ".git") this.journal.gitDirAtRoot = true;
        if (e.isSymbolicLink()) {
          this.journal.skipped.symlinks += 1;
          continue;
        }
        const isDir = e.isDirectory();
        if (!isDir && !e.isFile()) continue;
        const hit = this.exclusions.match(childRel, { isDirectory: isDir });
        if (hit) {
          this.noteExcluded(childRel, hit.kind);
          continue;
        }
        if (isDir) {
          if (depth + 1 <= maxDepth) queue.push({ rel: childRel, depth: depth + 1 });
        } else files.push(childRel);
      }
    }
    return files;
  }

  /**
   * Lit un fichier texte du projet, ou rend null (exclu, introuvable, lien, trop gros, binaire, budget épuisé).
   * L'exclusion est vérifiée AVANT tout accès disque.
   */
  async readText(rel: string): Promise<string | null> {
    const r = await this.readChecked(rel);
    return r.ok ? r.data.toString("utf8") : null;
  }

  /**
   * Comme readText, avec l'empreinte SHA-256 des octets lus et, en cas de refus, sa raison (CC LOT 3 : état de
   * chaque fichier de l'index). Mêmes garanties : exclusion décidée avant tout accès disque.
   */
  async readSource(rel: string): Promise<{ ok: true; text: string; sha256: string; size: number } | { ok: false; reason: ReadRefusal }> {
    const r = await this.readChecked(rel);
    if (!r.ok) return r;
    return { ok: true, text: r.data.toString("utf8"), sha256: createHash("sha256").update(r.data).digest("hex"), size: r.data.length };
  }

  private async readChecked(rel: string): Promise<{ ok: true; data: Buffer } | { ok: false; reason: ReadRefusal }> {
    const n = normalizeRel(rel);
    if (n === null) {
      this.journal.skipped.outside += 1;
      return { ok: false, reason: "outside" };
    }
    const hit = this.exclusions.match(n);
    if (hit) {
      this.noteExcluded(n, hit.kind);
      return { ok: false, reason: "excluded" };
    }
    if (this.journal.opened.length >= this.maxFilesRead) {
      this.journal.truncated = true;
      return { ok: false, reason: "budget" };
    }
    const full = path.join(this.root, n);
    let real: string;
    try {
      real = await fs.realpath(full);
    } catch {
      return { ok: false, reason: "missing" };
    }
    // Aucun lien symbolique ni jonction sur le chemin : le chemin réel doit être exactement celui demandé.
    if (!samePath(real, full)) {
      this.journal.skipped.symlinks += 1;
      return { ok: false, reason: "symlink" };
    }
    let handle: import("node:fs/promises").FileHandle | null = null;
    try {
      const before = await fs.lstat(real, { bigint: true });
      if (!before.isFile()) return { ok: false, reason: "missing" };
      if (before.nlink > 1n) {
        this.journal.skipped.hardlinks += 1;
        if (this.journal.hardlinkSamples.length < SAMPLE_LIMIT) this.journal.hardlinkSamples.push(n);
        return { ok: false, reason: "hardlink" };
      }
      if (before.size > BigInt(this.maxFileBytes)) {
        this.journal.skipped.tooLarge += 1;
        return { ok: false, reason: "too_large" };
      }
      handle = await fs.open(real, "r");
      // Le fichier OUVERT doit être celui qui vient d'être vérifié (pas d'échange entre la vérification et
      // l'ouverture), toujours à un seul lien.
      const st = await handle.stat({ bigint: true });
      if (!st.isFile() || st.ino !== before.ino || st.dev !== before.dev || st.nlink > 1n) {
        this.journal.skipped.symlinks += 1;
        return { ok: false, reason: "symlink" };
      }
      this.journal.opened.push(n);
      // Lecture bornée par le descripteur : un fichier qui grossit entre-temps ne dépasse jamais le plafond. Le
      // tampon suit la taille annoncée (+1 octet pour voir une croissance) et ne grandit qu'au besoin.
      const cap = this.maxFileBytes + 1;
      let buf = Buffer.allocUnsafe(Math.min(cap, Number(before.size) + 1));
      let total = 0;
      while (total < cap) {
        if (total === buf.length) {
          const bigger = Buffer.allocUnsafe(Math.min(cap, buf.length * 2));
          buf.copy(bigger, 0, 0, total);
          buf = bigger;
        }
        const { bytesRead } = await handle.read(buf, total, buf.length - total, total);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      if (total > this.maxFileBytes) {
        this.journal.skipped.tooLarge += 1;
        return { ok: false, reason: "too_large" };
      }
      const data = buf.subarray(0, total);
      if (data.includes(0)) {
        this.journal.skipped.binary += 1;
        return { ok: false, reason: "binary" };
      }
      return { ok: true, data };
    } catch {
      // Verrouillé, disparu, accès refusé : compté, l'analyse continue.
      this.journal.skipped.unreadable += 1;
      return { ok: false, reason: "unreadable" };
    } finally {
      await handle?.close().catch(() => {});
    }
  }
}
