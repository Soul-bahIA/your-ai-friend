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
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
      p += 1;
      t += 1;
    } else if (p < pattern.length && pattern[p] === "*") {
      star = p;
      p += 1;
      mark = t;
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

/** Correspondance segment par segment (programmation dynamique, O(P × T)). */
function matchSegments(ps: string[], ts: string[]): boolean {
  // ok[i][j] : ps[i:] correspond à ts[j:].
  const ok: boolean[][] = Array.from({ length: ps.length + 1 }, () => new Array<boolean>(ts.length + 1).fill(false));
  ok[ps.length][ts.length] = true;
  for (let i = ps.length - 1; i >= 0; i -= 1) {
    for (let j = ts.length; j >= 0; j -= 1) {
      if (ps[i] === "**") ok[i][j] = ok[i + 1][j] || (j < ts.length && ok[i][j + 1]);
      else ok[i][j] = j < ts.length && wildcardMatch(ps[i], ts[j]) && ok[i + 1][j + 1];
    }
  }
  return ok[0][0];
}

/** Motif → testeur (insensible à la casse, chemin POSIX), sans expression régulière. */
export function compileGlob(pattern: string): { test(path: string): boolean } {
  const ps = patternSegments(pattern);
  return { test: (p: string) => matchSegments(ps, p.toLowerCase().split("/").filter((x) => x !== "")) };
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
  re: { test(path: string): boolean };
  segment: boolean;
  /** Indice de nom : un fichier source final n'est pas concerné. */
  sourceExempt: boolean;
}

function compile(kind: ExclusionKind, patterns: readonly string[], sourceExempt = false): Compiled[] {
  return patterns.map((p) => {
    // « dossier/** » ou « dossier/ » : le dossier lui-même est exclu (on n'y descend pas).
    const trimmed = normalizePattern(p).replace(/\/\*\*$/, "").replace(/\/$/, "");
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
    const prefixes = segments.map((_, i) => segments.slice(0, i + 1).join("/"));
    const last = segments.length - 1;
    const lastIsSource = !opts.isDirectory && last >= 0 && isSourceFile(segments[last]);
    let found: Compiled | null = null;
    for (const rule of this.rules) {
      const hit = rule.segment
        ? segments.some((s, i) => !(rule.sourceExempt && i === last && lastIsSource) && rule.re.test(s))
        : prefixes.some((p) => rule.re.test(p));
      if (hit && (!found || (found.kind !== "secret" && rule.kind === "secret"))) found = rule;
      if (found?.kind === "secret") break;
    }
    return found ? { kind: found.kind, pattern: found.pattern } : null;
  }
}
