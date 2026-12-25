// CC LOT 3 — Code Indexer : forme commune de ce que les extracteurs (TypeScript/JavaScript, Python, SQL) tirent
// d'un fichier. Rien du contenu n'est conservé : noms, positions, signatures SANS valeurs par défaut, première
// ligne de documentation, identifiants (index lexical) — tout masqué (redactText/scrub) avant stockage.
import { redactText } from "../../v2/security/redactSecrets.js";

/** Types de symboles de soulbah.code_symbols (contrainte code_symbols_kind_check, DB LOT 8). */
export type SymbolKind =
  | "module"
  | "class"
  | "function"
  | "method"
  | "interface"
  | "type"
  | "enum"
  | "variable"
  | "constant"
  | "component"
  | "route_handler"
  | "migration"
  | "sql_function"
  | "sql_table"
  | "test"
  | "other";

/** Types de références de soulbah.code_references (contrainte code_references_kind_check). */
export type RefKind = "call" | "read" | "write" | "instantiate" | "extend" | "implement" | "decorate" | "reference";

/** Types de dépendances de soulbah.code_dependencies. */
export type DependencyKind = "import" | "require" | "include" | "dynamic" | "type_only";

export type Language = "typescript" | "tsx" | "javascript" | "python" | "sql";

/** Nom local du symbole « module » (le fichier lui-même : appels de premier niveau). */
export const MODULE_LOCAL = "<module>";

export interface ExtractedSymbol {
  /** Nom qualifié DANS le fichier (« Classe.methode », « GET /api/x », « public.ma_fonction »), unique avec la ligne. */
  local: string;
  /** Nom simple (recherche « où est défini X »). */
  name: string;
  kind: SymbolKind;
  lineStart: number;
  lineEnd: number;
  signature: string | null;
  exported: boolean;
  /** Export par défaut (TypeScript/JavaScript). */
  isDefault?: boolean;
  docstring: string | null;
  /** Symbole conteneur (classe d'une méthode), nom local. */
  parent: string | null;
  /** Identifiants rencontrés dans le corps propre du symbole (index lexical ; hors chaînes et commentaires). */
  tokens: string[];
  meta?: Record<string, unknown>;
}

export interface ExtractedRef {
  /** Symbole appelant (nom local du symbole englobant ; MODULE_LOCAL au premier niveau). */
  from: string;
  /** Nom appelé tel qu'écrit : « f », « objet.methode », « this.m », « *.m » (receveur non nommé). */
  toName: string;
  kind: RefKind;
  line: number;
  /** Appel d'une fonction SQL depuis le code (« .rpc('nom') ») ou depuis une autre fonction SQL. */
  sql?: boolean;
  /**
   * Appel SQL repéré par sa forme (« nom( » dans du SQL) : retenu seulement si une fonction SQL de ce nom est
   * définie dans le projet (sinon c'est une fonction du moteur : count(, coalesce(…).
   */
  sqlCandidate?: boolean;
  /**
   * CC LOT 4 — table SQL visée depuis le code (« .from('t').select() », SQL écrit dans une chaîne) ou depuis un
   * corps SQL (FROM / JOIN / INSERT INTO…) : résolue vers les tables définies par les migrations du projet.
   */
  table?: boolean;
  /** Table repérée par sa forme : retenue seulement si une table de ce nom est définie dans le projet. */
  tableCandidate?: boolean;
  /**
   * Indice de base (« base1 » dans « core.base1.rpc(…) ») : quand deux bases du projet définissent le même nom, la
   * définition dont le chemin contient ce mot est préférée. Jamais stocké.
   */
  hint?: string;
  /**
   * CC LOT 5 — composant chargé à la demande (« const X = lazy(() => import('./pages/X')) ») : module importé et nom
   * exporté visé (« default » ou celui que choisit « (m) => m.X »). Résolu comme un import ; jamais stocké.
   */
  module?: string;
  imported?: string;
}

/**
 * CC LOT 4 — montage d'un plugin de routes (« app.register(postsRoutes, { prefix: '/v1' }) », FastAPI
 * « app.include_router(router, prefix='/x') ») : sert à calculer le chemin COMPLET des routes. Conservé dans les
 * métadonnées du symbole « module » du fichier qui monte.
 */
export interface RouteMount {
  /** Symbole (nom local) d'où le montage est fait. */
  from: string;
  /** Plugin monté, tel qu'écrit (« postsRoutes », « feed_router », « routes.default »). */
  target: string;
  /** Préfixe complet connu à cet endroit (préfixes des plugins écrits sur place compris). */
  prefix: string;
  line: number;
  /**
   * Objet sur lequel le montage est fait, quand c'est une variable du MODULE (« api.use('/feed', feed) »,
   * « api_router.include_router(feed_router) ») : les préfixes de CE routeur s'appliquent (routeurs imbriqués).
   */
  receiver?: string;
}
export const MAX_MOUNTS_PER_FILE = 500;

export interface ImportBinding {
  /** Nom local dans le fichier importateur (« * » : tout le module, sans nom). */
  local: string;
  /** Nom importé : un nom exporté, « default », ou « * » (espace de noms / module entier). */
  imported: string;
}

export interface ExtractedImport {
  specifier: string;
  kind: DependencyKind;
  line: number;
  bindings: ImportBinding[];
  /** Ré-export (« export { a } from './x' », « export * from './x' »). */
  reexport?: boolean;
  /** Python : niveau relatif (from .. import x → 2). */
  level?: number;
}

export interface FileExtraction {
  language: Language;
  lineCount: number;
  symbols: ExtractedSymbol[];
  refs: ExtractedRef[];
  imports: ExtractedImport[];
  /** Nom exporté → nom local (export { a as b }, module.exports = { a }) ; complète ExtractedSymbol.exported. */
  exportAliases?: Record<string, string>;
  /** Échec d'analyse (erreur de syntaxe, imbrication excessive…) : le fichier est enregistré en « failed ». */
  error?: string;
  /**
   * CC LOT 4 — instructions de définition (DDL) d'un fichier de migration SQL, dans l'ordre : rejouées migration
   * après migration pour obtenir le schéma ACTUEL de chaque base. Gardées en mémoire seulement (jamais stockées).
   */
  ddl?: import("../graph/ddl.js").DdlStatement[];
  /**
   * CC LOT 5 — interface : arbres de routes du frontend (React Router), appels d'un chemin (API ou navigation).
   * Gardés en mémoire seulement : le modèle des écrans (graph/uiModel.ts) en est tiré à chaque indexation.
   */
  ui?: import("./uiExtract.js").UiExtraction;
}

// --- bornes et masquage ---------------------------------------------------------------------------------

export const MAX_TOKENS_PER_SYMBOL = 300;
export const MAX_TOKENS_PER_MODULE = 1_500;
export const MAX_SYMBOLS_PER_FILE = 2_000;
export const MAX_REFS_PER_FILE = 6_000;
/** Imports d'un fichier (comme Python) : au-delà, ignorés (un « barrel » hostile ne fait pas exploser la résolution). */
export const MAX_IMPORTS_PER_FILE = 2_000;
export const MAX_SIGNATURE = 300;
export const MAX_DOCSTRING = 200;
export const MAX_NAME = 200;

/** Identifiant qui ressemble à un jeton (long, lettres ET chiffres) : jamais conservé dans l'index lexical. */
export function tokenLooksSecret(t: string): boolean {
  return t.length >= 24 && /[A-Za-z]/.test(t) && /\d/.test(t);
}

/** Identifiants dédoublonnés, bornés, sans jeton apparent. */
export function cleanTokens(tokens: Iterable<string>, max: number): string[] {
  const out = new Set<string>();
  for (const t of tokens) {
    if (out.size >= max) break;
    if (t.length < 2 || t.length > 80 || tokenLooksSecret(t)) continue;
    out.add(t);
  }
  return [...out];
}

/**
 * Chaînes littérales de 16 caractères ou plus masquées (« "…" »), quelle que soit la quote qu'elles contiennent
 * (« "it's …" »). À appliquer AVANT toute coupe : une chaîne coupée (sans quote fermante) ne serait plus reconnue.
 */
export function maskLiterals(s: string): string {
  return s.replace(/"[^"\n]{16,}?"|'[^'\n]{16,}?'|`[^`\n]{16,}?`/g, (m) => `${m[0]}…${m[0]}`);
}

/**
 * Caractères de contrôle retirés et demi-paires UTF-16 isolées remplacées : un littéral « \u0000 » ou « \uD800 »
 * écrit dans le code analysé ne doit jamais faire échouer l'écriture (jsonb les refuse).
 */
export function wellFormedText(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

/** Adresse électronique écrite dans le code (jamais conservée dans un chemin, une permission). */
export const EMAIL_LIKE = /[^\s@/]+@[^\s@/]+\.[a-z]{2,}/i;

/**
 * Texte court extrait du code (signature, documentation) : une ligne, bornée, masquée (secrets reconnus, et
 * contenu des chaînes littérales de 16 caractères ou plus : une signature ne cite jamais une valeur).
 */
export function cleanText(s: string | null | undefined, max: number): string | null {
  if (!s) return null;
  const one = wellFormedText(s).replace(/\s+/g, " ").trim();
  if (!one) return null;
  const lit = maskLiterals(one);
  const masked = redactText(lit.length > max * 4 ? lit.slice(0, max * 4) : lit);
  return masked.length > max ? `${masked.slice(0, max - 1)}…` : masked;
}

/** Mots qui ressemblent à un jeton (longs, lettres ET chiffres) remplacés par « [masqué] ». */
export function maskTokenWords(s: string): string {
  return s.replace(/[A-Za-z0-9_\-+/=]{24,}/g, (w) => (tokenLooksSecret(w) ? "[masqué]" : w));
}

/**
 * Module importé tel qu'il est STOCKÉ (dépendance externe) : sans requête ni fragment d'URL, secrets reconnus
 * et mots-jetons masqués, borné. La résolution, elle, utilise le texte d'origine (jamais stocké).
 */
export function cleanSpecifier(spec: string): string {
  const noQuery = /^[a-z][a-z0-9+.-]*:\/\//i.test(spec) || spec.includes("?") ? spec.replace(/[?#].*$/, "") : spec;
  return maskTokenWords(redactText(noQuery.replace(/\s+/g, " "))).slice(0, 300);
}

/** Première ligne de documentation : comme `cleanText`, et tout mot qui ressemble à un jeton est masqué. */
export function cleanDoc(s: string | null | undefined, max: number): string | null {
  const t = cleanText(s, max);
  return t && maskTokenWords(t);
}

/** Nom de symbole utilisable (borne de la table : 1 à 300 caractères ; ici 200). */
export function cleanName(s: string): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > MAX_NAME ? one.slice(0, MAX_NAME) : one;
}

/** Fichier de test (exclu de rien, mais signalé dans les réponses « qui l'appelle »). */
export const TEST_FILE = /(^|\/)(tests?|__tests__|spec|e2e|fixtures?)(\/|$)|\.(test|spec)\.[a-z]+$|(^|\/)test_[^/]*\.py$|_test\.py$/i;
