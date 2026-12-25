// CC LOT 3 — Code Indexer : routes du Control Center (onglet « Code »).
//
//   GET  /api/admin/projects/:slug/code                     (admin) état de l'index de chaque dépôt
//   GET  /api/admin/projects/:slug/code/lookup?name=X        (admin) où est défini X, qui l'appelle, où il apparaît
//        [&definition=<id>]                                  (appelants résolus vers UNE définition)
//   POST /api/admin/projects/:slug/code/index               (admin) indexation complète en lecture seule ;
//                                                            423 pendant un STOP ; 409 si déjà en cours
//
// Toute lecture passe par ProjectReader (exclusions décidées avant ouverture) ; la consultation n'utilise que la
// base locale (hors ligne). Aucune réponse ne contient de contenu de fichier. Clé agent refusée (garde /api/admin/*).
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isPlainObject, unknownKeys } from "../lib/sanitize.js";
import { userActor } from "../v2/audit.js";
import { requireAdmin } from "../trustedCore/requireAdmin.js";
import { RegistryError } from "../projects/registry.js";
import { indexProject } from "../projects/codeIndex/indexer.js";
import { codeOverview, lookupName, validLookupName } from "../projects/codeIndex/lookup.js";

const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INDEX_RATE_LIMIT = { rateLimit: { max: 4, timeWindow: "1 minute" } };
const LOOKUP_RATE_LIMIT = { rateLimit: { max: 120, timeWindow: "1 minute" } };

function slugOf(request: FastifyRequest): string | null {
  const { slug } = request.params as { slug?: unknown };
  return typeof slug === "string" && SLUG.test(slug) ? slug : null;
}

function failure(reply: FastifyReply, e: unknown) {
  if (e instanceof RegistryError) return reply.status(e.status).send({ error: e.message });
  throw e;
}

export async function codeRoutes(app: FastifyInstance) {
  app.get("/api/admin/projects/:slug/code", { preHandler: requireAdmin("admin") }, async (request, reply) => {
    const slug = slugOf(request);
    if (!slug) return reply.status(400).send({ error: "slug de projet invalide" });
    try {
      return await codeOverview(slug);
    } catch (e) {
      return failure(reply, e);
    }
  });

  app.get("/api/admin/projects/:slug/code/lookup", { preHandler: requireAdmin("admin"), config: LOOKUP_RATE_LIMIT }, async (request, reply) => {
    const slug = slugOf(request);
    if (!slug) return reply.status(400).send({ error: "slug de projet invalide" });
    const query = (isPlainObject(request.query) ? request.query : {}) as Record<string, unknown>;
    const extra = unknownKeys(query, ["name", "definition"]);
    if (extra.length) return reply.status(400).send({ error: `paramètre(s) inconnu(s) : ${extra.join(", ")}` });
    const name = validLookupName(query.name);
    if (!name) return reply.status(400).send({ error: "name : 1 à 200 caractères imprimables" });
    const definition = query.definition === undefined ? null : typeof query.definition === "string" && UUID.test(query.definition) ? query.definition : undefined;
    if (definition === undefined) return reply.status(400).send({ error: "definition : identifiant de symbole attendu" });
    try {
      return await lookupName(slug, name, { definition });
    } catch (e) {
      return failure(reply, e);
    }
  });

  app.post("/api/admin/projects/:slug/code/index", { preHandler: requireAdmin("admin"), config: INDEX_RATE_LIMIT }, async (request, reply) => {
    const slug = slugOf(request);
    if (!slug) return reply.status(400).send({ error: "slug de projet invalide" });
    const b = isPlainObject(request.body) ? request.body : {};
    const extra = unknownKeys(b, []);
    if (extra.length) return reply.status(400).send({ error: `champ(s) inconnu(s) : ${extra.join(", ")}` });
    try {
      const result = await indexProject(slug, { actor: userActor(request.admin!.userId), userId: request.admin!.userId });
      return { ...result, repositories: result.repositories.map((r) => ({ ...r, files_opened: r.opened.length })) };
    } catch (e) {
      return failure(reply, e);
    }
  });
}
