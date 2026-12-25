// CC LOT 2 — liste d'exclusion des secrets et du bruit pour la lecture des projets enregistrés.
//
// Règle : un chemin exclu n'est JAMAIS ouvert, ni listé en profondeur. La décision se prend sur le NOM, avant
// toute ouverture : on ne lit jamais un fichier pour savoir s'il contient un secret.
//   - MANDATORY_SECRET_PATTERNS : toujours appliqués, aucun réglage ne les retire (fichiers .env, clés, jetons,
//     identifiants, dossiers d'outils qui gardent des sessions, états d'infrastructure) ;
//   - NOISE_PATTERNS : dossiers sans intérêt pour la connaissance du projet (dépendances, caches, builds) ;
//   - les motifs du dépôt (project_repositories.excluded_patterns) S'AJOUTENT ; ils ne retirent rien.
// Syntaxe (proche de .gitignore) : un motif sans « / » s'applique à CHAQUE segment du chemin (nom de fichier
// ou de dossier, à toute profondeur) ; un motif avec « / » s'applique au chemin relatif depuis la racine.
// « * » = tout sauf « / », « ? » = un caractère, « ** » = n'importe quelle profondeur. Comparaison insensible à
// la casse (Windows) : « .ENV » est exclu comme « .env ».

export const MANDATORY_SECRET_PATTERNS: readonly string[] = [
  // Variables d'environnement (dont .env.example : jamais de lecture, même d'un modèle).
  ".env", ".env.*", "*.env", ".envrc", "env.local",
  // Clés, certificats privés, magasins de clés.
  "*.pem", "*.key", "*.p12", "*.pfx", "*.jks", "*.keystore", "*.ppk", "*.asc", "*.gpg",
  "id_rsa*", "id_dsa*", "id_ecdsa*", "id_ed25519*", "known_hosts", "authorized_keys",
  // Identifiants (voir aussi SECRET_NAME_HINTS).
  "*.token", ".npmrc", ".yarnrc", ".yarnrc.yml", ".pypirc", ".netrc", "_netrc", ".git-credentials", ".htpasswd", ".pgpass",
  "service-account*.json", "*serviceaccount*.json", "google-services.json", "GoogleService-Info.plist",
  // États et variables d'infrastructure (contiennent souvent des secrets en clair).
  "*.tfstate", "*.tfstate.*", "*.tfvars",
  // Dossiers d'outils et de sessions (assistants, éditeurs, clouds, conteneurs).
  ".claude", ".copilot", ".cursor", ".local", ".vscode", ".vscode-shared", ".idea", ".ssh", ".gnupg", ".aws",
  ".azure", ".gcloud", ".kube", ".docker", ".config", ".supabase", ".vercel", ".netlify", ".firebase",
  // Clé et état locaux de Soulbah (Trusted Core).
  ".soulbah",
  // Données locales (bases, sauvegardes, dumps) : jamais de lecture dans ce lot.
  ".data", "*.sqlite", "*.sqlite3", "*.db", "*.dump", "*.bak", "*.backup",
  // Documents bureautiques : hors du périmètre « code » et déjà vecteurs de secrets en clair.
  "*.rtf", "*.doc", "*.docx", "*.xls", "*.xlsx", "*.kdbx",
  // Historique git : lu par la commande git, jamais en fichiers.
  ".git",
];

/**
 * Indices de nom : excluent tout DOSSIER qui les porte et tout fichier de données ou de configuration
 * (secrets.json, credentials.yml, passwords.csv…), mais pas un fichier SOURCE (resetPassword.tsx,
 * redactSecrets.ts) : le code qui traite des mots de passe fait partie de la connaissance du projet. Un secret
 * écrit en dur dans du code relève de la détection par contenu (LOT 13), pas du nom.
 */
export const SECRET_NAME_HINTS: readonly string[] = ["*credential*", "*secret*", "*password*", "*passwd*", "*apikey*", "*api_key*", "*api-key*"];

/** Extensions de code source exemptées des indices de nom (jamais des motifs obligatoires). */
export const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "py", "sql", "go", "rs", "java", "kt", "swift", "dart",
  "vue", "svelte", "css", "scss", "html", "md", "rb", "php", "cs",
]);

export function isSourceFile(name: string): boolean {
  const dot = name.lastIndexOf(".");
  return dot > 0 && SOURCE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

export const NOISE_PATTERNS: readonly string[] = [
  "node_modules", ".pnpm-store", ".venv", "venv", "__pycache__", ".mypy_cache", ".pytest_cache", ".pytest-tmp",
  ".ruff_cache", ".tox", ".nox", "dist", "build", "out", ".next", ".nuxt", ".svelte-kit", ".turbo", ".cache",
  "coverage", ".gradle", ".cxx", ".expo", "target", ".parcel-cache", "*.min.js", "*.map", "*.lock", "*.log",
];

export type ExclusionKind = "secret" | "noise" | "repository";
export interface ExclusionHit {
  kind: ExclusionKind;
  pattern: string;
}

/**
 * « * » et « ? » dans UN segment (sans « / ») : algorithme glouton à deux pointeurs, en O(n × m) au pire, jamais
 * exponentiel (une expression régulière « *a*a*a*…b » pouvait bloquer le processus : motif de dépôt hostile).
 * Les deux chaînes arrivent déjà en minuscules.
 */
export function wildcardMatch(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    // « * » du motif d'abord : un « * » littéral dans le nom (permis hors NTFS) ne doit pas le consommer.
    if (p < pattern.length && pattern[p] === "*") {
      star = p;
      p += 1;
      mark = t;
    } else if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
      p += 1;
      t += 1;
    } else if (star !== -1) {
      p = star + 1;
      mark += 1;
      t = mark;
    } else return false;
  }
  while (p < pattern.length && pattern[p] === "*") p += 1;
  return p === pattern.length;
}

/** Segments d'un motif de chemin : « ** » seul = zéro ou plusieurs segments ; « a**b » = « a*b ». */
function patternSegments(pattern: string): string[] {
  return pattern
    .toLowerCase()
    .split("/")
    .filter((seg) => seg !== "")
    .map((seg) => (seg === "**" ? "**" : seg.replace(/\*+/g, "*")));
}

/** Testeur d'UN segment (déjà en minuscules) : égalité, préfixe, suffixe ou contenu sans algorithme général. */
function segmentMatcher(p: string): (s: string) => boolean {
  if (p === "*") return () => true;
  if (!/[*?]/.test(p)) return (s) => s === p;
  const inner = p.slice(1, -1);
  if (p.length > 1 && p.startsWith("*") && p.endsWith("*") && !/[*?]/.test(inner)) return (s) => s.includes(inner);
  if (p.startsWith("*") && !/[*?]/.test(p.slice(1))) {
    const suffix = p.slice(1);
    return (s) => s.endsWith(suffix);
  }
  if (p.endsWith("*") && !/[*?]/.test(p.slice(0, -1))) {
    const prefix = p.slice(0, -1);
    return (s) => s.startsWith(prefix);
  }
  return (s) => wildcardMatch(p, s);
}

export interface Glob {
  /** Chemin POSIX quelconque (mis en minuscules ici). */
  test(path: string): boolean;
  /** Les `n` premiers segments (déjà en minuscules) : sans découpage ni allocation de chaîne. */
  testSegments(segments: readonly string[], n: number): boolean;
  /** Motif d'UN segment sans « ** » : testeur direct de ce segment (règles « à toute profondeur »). */
  single: ((segment: string) => boolean) | null;
}

/**
 * Motif → testeur (insensible à la casse, chemin POSIX), sans expression régulière. « ** » seul = zéro ou plusieurs
 * segments (programmation dynamique sur une ligne, O(P × T)) ; sans « ** », comparaison segment à segment.
 */
export function compileGlob(pattern: string): Glob {
  const ps = patternSegments(pattern);
  const ms = ps.map((p) => (p === "**" ? null : segmentMatcher(p)));
  const globstar = ms.includes(null);
  const testSegments = (ts: readonly string[], n: number): boolean => {
    if (!globstar) {
      if (n !== ms.length) return false;
      for (let i = 0; i < n; i++) if (!ms[i]!(ts[i])) return false;
      return true;
    }
    // next[j] : ps[i+1:] correspond à ts[j:n] ; cur[j] : ps[i:] correspond à ts[j:n].
    let next = new Uint8Array(n + 1);
    next[n] = 1;
    for (let i = ms.length - 1; i >= 0; i -= 1) {
      const cur = new Uint8Array(n + 1);
      const m = ms[i];
      for (let j = n; j >= 0; j -= 1) {
        if (m === null) cur[j] = next[j] || (j < n && cur[j + 1]) ? 1 : 0;
        else cur[j] = j < n && next[j + 1] && m(ts[j]) ? 1 : 0;
      }
      next = cur;
    }
    return next[0] === 1;
  };
  return {
    test: (p: string) => {
      const ts = p.toLowerCase().split("/").filter((x) => x !== "");
      return testSegments(ts, ts.length);
    },
    testSegments,
    single: !globstar && ms.length === 1 ? ms[0] : null,
  };
}

/**
 * Nom tel que Windows le résout : sans flux de données alternatif (« .env:$DATA » → « .env ») ni points ou
 * espaces finaux (« .env. », « .ssh  » → « .env », « .ssh »). L'exclusion juge le nom RÉSOLU.
 */
export function resolvedName(segment: string): string {
  const noStream = segment.includes(":") ? segment.slice(0, segment.indexOf(":")) : segment;
  const trimmed = noStream.replace(/[. ]+$/, "");
  return trimmed || noStream || segment;
}

/**
 * Motif de dépôt acceptable : texte court, sans caractère de contrôle ni « \\ », sans remontée « .. », ni « ./ »
 * ni lettre de lecteur. Un « / » initial (ancrage à la racine, comme dans .gitignore) est admis et retiré par
 * normalizePattern : « /private/** » protège bien le dossier « private » de la racine.
 */
export function isValidPattern(p: unknown): p is string {
  return (
    typeof p === "string" &&
    p.length >= 1 &&
    p.length <= 200 &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\\]/.test(p) &&
    !p.split("/").includes("..") &&
    !/^\.\//.test(p) &&
    !/^[a-zA-Z]:/.test(p) &&
    normalizePattern(p) !== ""
  );
}

/** « /private/** » → « private/** » (le motif avec « / » s'applique déjà depuis la racine). */
export function normalizePattern(p: string): string {
  return p.replace(/^\/+/, "");
}

interface Compiled {
  kind: ExclusionKind;
  pattern: string;
  re: Glob;
  segment: boolean;
  /** Indice de nom : un fichier source final n'est pas concerné. */
  sourceExempt: boolean;
}

function compile(kind: ExclusionKind, patterns: readonly string[], sourceExempt = false): Compiled[] {
  return patterns.map((p) => {
    // « dossier/** » ou « dossier/ » : le dossier lui-même est exclu (on n'y descend pas).
    // « **/x » (x sans « / ») équivaut à « x » à toute profondeur : testé segment par segment (plus rapide).
    const trimmed = normalizePattern(p).replace(/\/\*\*$/, "").replace(/\/$/, "").replace(/^(\*\*\/)+(?=[^/]+$)/, "");
    return { kind, pattern: p, re: compileGlob(trimmed), segment: !trimmed.includes("/"), sourceExempt };
  });
}

export class ExclusionList {
  private readonly rules: Compiled[];

  /**
   * @param opts.nameHints false : sans les indices de nom (*secret*, *password*…) — pour juger l'EMPLACEMENT d'un
   *   projet (un projet « password-manager » est légitime) ; les motifs obligatoires restent appliqués.
   */
  constructor(repositoryPatterns: readonly string[] = [], opts: { nameHints?: boolean } = {}) {
    this.rules = [
      ...compile("secret", MANDATORY_SECRET_PATTERNS),
      ...(opts.nameHints === false ? [] : compile("secret", SECRET_NAME_HINTS, true)),
      ...compile("noise", NOISE_PATTERNS),
      ...compile("repository", repositoryPatterns.filter(isValidPattern)),
    ];
  }

  /**
   * Règle qui exclut ce chemin relatif (POSIX, sans « ./ »), ou null. Un chemin est exclu si l'un de ses segments
   * (dossier parent compris) correspond à un motif de segment, ou si lui-même ou l'un de ses parents correspond à
   * un motif de chemin. Priorité aux secrets dans le rapport.
   */
  match(relPath: string, opts: { isDirectory?: boolean } = {}): ExclusionHit | null {
    const segments = relPath.split("/").filter((s) => s && s !== ".").map(resolvedName);
    const lower = segments.map((s) => s.toLowerCase());
    const last = segments.length - 1;
    const lastIsSource = !opts.isDirectory && last >= 0 && isSourceFile(segments[last]);
    let found: Compiled | null = null;
    for (const rule of this.rules) {
      let hit = false;
      if (rule.segment) {
        const one = rule.re.single;
        for (let i = 0; i <= last && !hit; i++) {
          if (rule.sourceExempt && i === last && lastIsSource) continue;
          hit = one ? one(lower[i]) : rule.re.testSegments([lower[i]], 1);
        }
      } else {
        // Le chemin lui-même ou l'un de ses parents.
        for (let n = 1; n <= lower.length && !hit; n++) hit = rule.re.testSegments(lower, n);
      }
      if (hit && (!found || (found.kind !== "secret" && rule.kind === "secret"))) found = rule;
      if (found?.kind === "secret") break;
    }
    return found ? { kind: found.kind, pattern: found.pattern } : null;
  }
}
