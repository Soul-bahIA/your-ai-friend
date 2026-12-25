// CC LOT 5 — UI / User Flow Intelligence : routes du Control Center (onglet « Écrans »).
//
//   GET /api/admin/projects/:slug/ui                                  (admin) interfaces relevées (pages, contrôles
//                                                                      d'accès, appels d'API reliés ou non), appels
//                                                                      dont aucun endpoint ne correspond
//   GET /api/admin/projects/:slug/ui/routes[?q=…][&surface=…]          (admin) routes à chemin complet, écran et fichier
//   GET /api/admin/projects/:slug/ui/screen?path=/x[&surface=…]        (admin) un écran : endpoints appelés (preuve :
//                                                                      appel et chaîne), tables, navigation
//   GET /api/admin/projects/:slug/ui/flow?q=canal                      (admin) parcours reconstitué avec ses fichiers
//
// Tout vient de l'indexation du code (POST …/code/index) : ces routes CONSULTENT la base locale, sans relire aucun
// fichier, sans réseau. Aucune réponse ne contient de contenu de fichier. Clé agent refusée (garde /api/admin/*).
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isPlainObject, unknownKeys } from "../lib/sanitize.js";
import { requireAdmin } from "../trustedCore/requireAdmin.js";
import { RegistryError } from "../projects/registry.js";
import { validLookupName } from "../projects/codeIndex/lookup.js";
import { listUiRoutes, uiFlow, uiOverview, uiScreen } from "../projects/graph/uiQuery.js";

const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const HEAVY_RATE_LIMIT = { rateLimit: { max: 60, timeWindow: "1 minute" } };
const MAX_FLOW_QUERY = 120;

function slugOf(request: FastifyRequest): string | null {
  const { slug } = request.params as { slug?: unknown };
  return typeof slug === "string" && SLUG.test(slug) ? slug : null;
}

function failure(reply: FastifyReply, e: unknown) {
  if (e instanceof RegistryError) return reply.status(e.status).send({ error: e.message });
  throw e;
}

function queryOf(request: FastifyRequest, allowed: string[]): Record<string, unknown> | string {
  const query = (isPlainObject(request.query) ? request.query : {}) as Record<string, unknown>;
  const extra = unknownKeys(query, allowed);
  return extra.length ? `paramètre(s) inconnu(s) : ${extra.join(", ")}` : query;
}

/** Paramètre facultatif : absent → null ; présent → 1 à 200 caractères imprimables, sinon erreur (undefined). */
function optional(v: unknown): string | null | undefined {
  if (v === undefined) return null;
  return validLookupName(v) ?? undefined;
}

export async function uiRoutes(app: FastifyInstance) {
  app.get("/api/admin/projects/:slug/ui", { preHandler: requireAdmin("admin"), config: HEAVY_RATE_LIMIT }, async (request, reply) => {
    const slug = slugOf(request);
    if (!slug) return reply.status(400).send({ error: "slug de projet invalide" });
    const q = queryOf(request, []);
    if (typeof q === "string") return reply.status(400).send({ error: q });
    try {
      return await uiOverview(slug);
    } catch (e) {
      return failure(reply, e);
    }
  });

  app.get("/api/admin/projects/:slug/ui/routes", { preHandler: requireAdmin("admin"), config: HEAVY_RATE_LIMIT }, async (request, reply) => {
    const slug = slugOf(request);
    if (!slug) return reply.status(400).send({ error: "slug de projet invalide" });
    const q = queryOf(request, ["q", "surface"]);
    if (typeof q === "string") return reply.status(400).send({ error: q });
    const filter = optional(q.q);
    const surface = optional(q.surface);
    if (filter === undefined) return reply.status(400).send({ error: "q : 1 à 200 caractères imprimables" });
    if (surface === undefined) return reply.status(400).send({ error: "surface : 1 à 200 caractères imprimables" });
    try {
      return await listUiRoutes(slug, { q: filter, surface });
    } catch (e) {
      return failure(reply, e);
    }
  });

  app.get("/api/admin/projects/:slug/ui/screen", { preHandler: requireAdmin("admin"), config: HEAVY_RATE_LIMIT }, async (request, reply) => {
    const slug = slugOf(request);
    if (!slug) return reply.status(400).send({ error: "slug de projet invalide" });
    const q = queryOf(request, ["path", "surface"]);
    if (typeof q === "string") return reply.status(400).send({ error: q });
    const path = optional(q.path);
    const surface = optional(q.surface);
    if (!path || !path.startsWith("/")) return reply.status(400).send({ error: "path : chemin de route commençant par « / » requis" });
    if (surface === undefined) return reply.status(400).send({ error: "surface : 1 à 200 caractères imprimables" });
    try {
      return await uiScreen(slug, { surface, path });
    } catch (e) {
      return failure(reply, e);
    }
  });

  app.get("/api/admin/projects/:slug/ui/flow", { preHandler: requireAdmin("admin"), config: HEAVY_RATE_LIMIT }, async (request, reply) => {
    const slug = slugOf(request);
    if (!slug) return reply.status(400).send({ error: "slug de projet invalide" });
    const q = queryOf(request, ["q"]);
    if (typeof q === "string") return reply.status(400).send({ error: q });
    const text = optional(q.q);
    if (!text || text.length > MAX_FLOW_QUERY) return reply.status(400).send({ error: `q : 1 à ${MAX_FLOW_QUERY} caractères imprimables (mots du parcours, ex. « paiement »)` });
    try {
      return await uiFlow(slug, text);
    } catch (e) {
      return failure(reply, e);
    }
  });
}
