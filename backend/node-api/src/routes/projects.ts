// CC LOT 2 — Project Registry : routes du Control Center (onglet « Projets »).
//
//   GET  /api/admin/projects                         (admin) projets, dépôts, environnements, dernière analyse,
//                                                    liste d'exclusion obligatoire
//   GET  /api/admin/projects/:slug                   (admin) fiche projet : environnements LOCAL → PRODUCTION,
//                                                    dépôts, composants, dépendances, versions, baseline
//   POST /api/admin/projects/:slug/repositories      (super_admin/pdg + confirmation renforcée + raison)
//        {name, location, patterns?, reason, totp_code?}  dépôt local en LECTURE SEULE (aucun autre accès ici)
//   PUT  /api/admin/projects/:slug/environments/:env (super_admin/pdg + confirmation renforcée + raison)
//        {base_url, is_active, reason, totp_code?}
//   POST /api/admin/projects/:slug/scan              (admin) baseline en lecture seule ; refusée pendant un STOP
//
// Toute lecture de fichier passe par ProjectReader : les fichiers exclus (secrets : .env*, clés, identifiants,
// dossiers d'outils…) ne sont jamais ouverts. Les réponses ne contiennent aucun contenu de fichier : des noms,
// versions, chemins et compteurs seulement. Clé agent refusée (garde /api/admin/*).
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isPlainObject, unknownKeys } from "../lib/sanitize.js";
import { userActor } from "../v2/audit.js";
import { requireAdmin, requireStepUp } from "../trustedCore/requireAdmin.js";
import { cleanReason } from "../trustedCore/systemState.js";
import { MANDATORY_SECRET_PATTERNS, NOISE_PATTERNS, SECRET_NAME_HINTS } from "../projects/exclusions.js";
import {
  ENVIRONMENTS,
  MAX_REPOSITORY_PATTERNS,
  RegistryError,
  addRepository,
  isEnvironmentName,
  listProjects,
  prepareEnvironment,
  prepareRepository,
  projectSheet,
  scanProject,
  setEnvironment,
} from "../projects/registry.js";

const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SCAN_RATE_LIMIT = { rateLimit: { max: 6, timeWindow: "1 minute" } };

function body(request: FastifyRequest): Record<string, unknown> {
  return isPlainObject(request.body) ? request.body : {};
}

function bad(reply: FastifyReply, error: string) {
  return reply.status(400).send({ error });
}

function slugOf(request: FastifyRequest): string | null {
  const { slug } = request.params as { slug?: unknown };
  return typeof slug === "string" && SLUG.test(slug) ? slug : null;
}

/** Erreur métier du registre → réponse HTTP ; toute autre erreur remonte (500 journalisé). */
function registryFailure(reply: FastifyReply, e: unknown) {
  if (e instanceof RegistryError) return reply.status(e.status).send({ error: e.message });
  throw e;
}

/** Liste d'exclusion affichée dans la fiche : ce que Soulbah ne lit JAMAIS, quel que soit le dépôt. */
export function exclusionPolicy() {
  return {
    mandatory: [...MANDATORY_SECRET_PATTERNS],
    name_hints: [...SECRET_NAME_HINTS],
    noise: [...NOISE_PATTERNS],
    note: "Les motifs obligatoires ne peuvent pas être retirés ; les motifs d'un dépôt s'y ajoutent. Un fichier exclu n'est jamais ouvert : la décision se prend sur son nom.",
  };
}

export async function projectRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/admin/projects", { preHandler: requireAdmin("admin") }, async () => ({
    projects: await listProjects(),
    environments: ENVIRONMENTS,
    exclusions: exclusionPolicy(),
  }));

  app.get("/api/admin/projects/:slug", { preHandler: requireAdmin("admin") }, async (request, reply) => {
    const slug = slugOf(request);
    if (!slug) return bad(reply, "slug de projet invalide");
    const sheet = await projectSheet(slug);
    if (!sheet) return reply.status(404).send({ error: "Projet inconnu" });
    return { ...sheet, exclusions: exclusionPolicy() };
  });

  app.post("/api/admin/projects/:slug/repositories", { preHandler: requireAdmin("super_admin") }, async (request, reply) => {
    const slug = slugOf(request);
    if (!slug) return bad(reply, "slug de projet invalide");
    const b = body(request);
    const extra = unknownKeys(b, ["name", "location", "patterns", "reason", "totp_code"]);
    if (extra.length) return bad(reply, `champ(s) inconnu(s) : ${extra.join(", ")}`);
    if (typeof b.name !== "string") return bad(reply, "name requis");
    if (typeof b.location !== "string") return bad(reply, "location requis (chemin absolu du dossier du projet)");
    if (b.patterns !== undefined && (!Array.isArray(b.patterns) || b.patterns.length > MAX_REPOSITORY_PATTERNS)) {
      return bad(reply, `patterns : liste de ${MAX_REPOSITORY_PATTERNS} motifs au plus`);
    }
    const reason = cleanReason(b.reason);
    if (!reason) return bad(reply, "raison obligatoire (3 à 500 caractères)");
    // Tout est validé AVANT la confirmation renforcée : un code TOTP n'est jamais dépensé pour une requête refusée.
    let prepared: Awaited<ReturnType<typeof prepareRepository>>;
    try {
      prepared = await prepareRepository(slug, { name: b.name, location: b.location, patterns: b.patterns as string[] | undefined });
    } catch (e) {
      return registryFailure(reply, e);
    }
    if (!(await requireStepUp(request, reply, b.totp_code, `project:${slug}:repository`))) return;
    let repo: Awaited<ReturnType<typeof addRepository>>;
    try {
      repo = await addRepository(prepared, { actor: userActor(request.admin!.userId), userId: request.admin!.userId, reason });
    } catch (e) {
      return registryFailure(reply, e);
    }
    return reply.status(201).send({ repository: { id: repo.id, name: repo.name, location: repo.location, access: repo.access, vcs: repo.vcs, excluded_patterns: repo.excluded_patterns } });
  });

  app.put("/api/admin/projects/:slug/environments/:env", { preHandler: requireAdmin("super_admin") }, async (request, reply) => {
    const slug = slugOf(request);
    if (!slug) return bad(reply, "slug de projet invalide");
    const { env } = request.params as { env?: unknown };
    const name = typeof env === "string" ? env.toUpperCase() : "";
    if (!isEnvironmentName(name)) return bad(reply, `environnement inconnu (${ENVIRONMENTS.join(", ")})`);
    const b = body(request);
    const extra = unknownKeys(b, ["base_url", "is_active", "reason", "totp_code"]);
    if (extra.length) return bad(reply, `champ(s) inconnu(s) : ${extra.join(", ")}`);
    if (b.base_url !== null && typeof b.base_url !== "string") return bad(reply, "base_url : URL http(s) ou null");
    if (typeof b.is_active !== "boolean") return bad(reply, "is_active : booléen requis");
    const reason = cleanReason(b.reason);
    if (!reason) return bad(reply, "raison obligatoire (3 à 500 caractères)");
    const input = { base_url: typeof b.base_url === "string" && b.base_url.trim() ? b.base_url.trim() : null, is_active: b.is_active };
    let project: Awaited<ReturnType<typeof prepareEnvironment>>;
    try {
      project = await prepareEnvironment(slug, input);
    } catch (e) {
      return registryFailure(reply, e);
    }
    if (!(await requireStepUp(request, reply, b.totp_code, `project:${slug}:environment:${name}`))) return;
    try {
      return { environment: await setEnvironment(project, name, input, { actor: userActor(request.admin!.userId), userId: request.admin!.userId, reason }) };
    } catch (e) {
      return registryFailure(reply, e);
    }
  });

  app.post("/api/admin/projects/:slug/scan", { preHandler: requireAdmin("admin"), config: SCAN_RATE_LIMIT }, async (request, reply) => {
    const slug = slugOf(request);
    if (!slug) return bad(reply, "slug de projet invalide");
    const b = body(request);
    const extra = unknownKeys(b, []);
    if (extra.length) return bad(reply, `champ(s) inconnu(s) : ${extra.join(", ")}`);
    let results: Awaited<ReturnType<typeof scanProject>>;
    try {
      results = await scanProject(slug, { actor: userActor(request.admin!.userId), userId: request.admin!.userId });
    } catch (e) {
      return registryFailure(reply, e);
    }
    return {
      project: slug,
      repositories: results.map((r) => ({ repository: r.repository, baseline: r.baseline, files_opened: r.opened.length, opened: r.opened })),
    };
  });
}
