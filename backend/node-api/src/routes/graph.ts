// CC LOT 4 — Code Knowledge Graph : routes du Control Center (onglet « Graphe »).
//
//   GET /api/admin/projects/:slug/graph                       (admin) bases (rejeu des migrations), services,
//                                                              endpoints, risques déclarés (fonctions, politiques)
//   GET /api/admin/projects/:slug/graph/endpoints[?q=…]        (admin) endpoints à chemin complet, authentification
//   GET /api/admin/projects/:slug/graph/impact?name=X          (admin) analyse d'impact d'une fonction ou d'une table
//       [&kind=function|table|symbol][&source=base1][&file=chemin][&line=n][&symbol=<id>]
//
// Le graphe est construit par l'indexation du code (POST …/code/index) ; ces routes ne font que le CONSULTER,
// hors ligne (base locale), sans relire aucun fichier ni se connecter à la base du projet. Aucune réponse ne
// contient de contenu de fichier. Clé agent refusée (garde /api/admin/*).
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isPlainObject, unknownKeys } from "../lib/sanitize.js";
import { requireAdmin } from "../trustedCore/requireAdmin.js";
import { RegistryError } from "../projects/registry.js";
import { validLookupName } from "../projects/codeIndex/lookup.js";
import { graphOverview, listEndpoints, projectImpact, type ImpactQuery } from "../projects/graph/graph.js";

const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IMPACT_RATE_LIMIT = { rateLimit: { max: 60, timeWindow: "1 minute" } };
const KINDS = new Set(["function", "table", "symbol"]);

function slugOf(request: FastifyRequest): string | null {
  const { slug } = request.params as { slug?: unknown };
  return typeof slug === "string" && SLUG.test(slug) ? slug : null;
}

function failure(reply: FastifyReply, e: unknown) {
  if (e instanceof RegistryError) return reply.status(e.status).send({ error: e.message });
  throw e;
}

/** Paramètres de l'analyse d'impact, validés (chaînes courtes imprimables, ligne entière, identifiant). */
export function parseImpactQuery(query: Record<string, unknown>): ImpactQuery | string {
  const extra = unknownKeys(query, ["name", "kind", "source", "file", "line", "symbol"]);
  if (extra.length) return `paramètre(s) inconnu(s) : ${extra.join(", ")}`;
  const q: ImpactQuery = {};
  if (query.kind !== undefined) {
    if (typeof query.kind !== "string" || !KINDS.has(query.kind)) return "kind : function, table ou symbol";
    q.kind = query.kind as ImpactQuery["kind"];
  }
  if (query.symbol !== undefined) {
    if (typeof query.symbol !== "string" || !UUID.test(query.symbol)) return "symbol : identifiant de symbole attendu";
    q.symbol = query.symbol;
  }
  for (const k of ["name", "source", "file"] as const) {
    if (query[k] === undefined) continue;
    const v = validLookupName(query[k]);
    if (!v) return `${k} : 1 à 200 caractères imprimables`;
    q[k] = v;
  }
  if (query.line !== undefined) {
    const n = typeof query.line === "string" && /^\d{1,7}$/.test(query.line) ? Number(query.line) : NaN;
    if (!Number.isInteger(n) || n < 1) return "line : entier positif";
    q.line = n;
  }
  if (!q.name && !q.symbol) return "name ou symbol requis";
  return q;
}

export async function graphRoutes(app: FastifyInstance) {
  app.get("/api/admin/projects/:slug/graph", { preHandler: requireAdmin("admin") }, async (request, reply) => {
    const slug = slugOf(request);
    if (!slug) return reply.status(400).send({ error: "slug de projet invalide" });
    try {
      return await graphOverview(slug);
    } catch (e) {
      return failure(reply, e);
    }
  });

  app.get("/api/admin/projects/:slug/graph/endpoints", { preHandler: requireAdmin("admin") }, async (request, reply) => {
    const slug = slugOf(request);
    if (!slug) return reply.status(400).send({ error: "slug de projet invalide" });
    const query = (isPlainObject(request.query) ? request.query : {}) as Record<string, unknown>;
    const extra = unknownKeys(query, ["q"]);
    if (extra.length) return reply.status(400).send({ error: `paramètre(s) inconnu(s) : ${extra.join(", ")}` });
    const filter = query.q === undefined ? null : validLookupName(query.q);
    if (query.q !== undefined && !filter) return reply.status(400).send({ error: "q : 1 à 200 caractères imprimables" });
    try {
      return await listEndpoints(slug, filter);
    } catch (e) {
      return failure(reply, e);
    }
  });

  app.get("/api/admin/projects/:slug/graph/impact", { preHandler: requireAdmin("admin"), config: IMPACT_RATE_LIMIT }, async (request, reply) => {
    const slug = slugOf(request);
    if (!slug) return reply.status(400).send({ error: "slug de projet invalide" });
    const parsed = parseImpactQuery((isPlainObject(request.query) ? request.query : {}) as Record<string, unknown>);
    if (typeof parsed === "string") return reply.status(400).send({ error: parsed });
    try {
      const { result, candidates, note } = await projectImpact(slug, parsed);
      // note « other_source » : rien de ce nom dans la base demandée ; les candidats sont ceux des autres bases.
      if (!result) return { found: false, candidates, note };
      return { found: true, ...result };
    } catch (e) {
      return failure(reply, e);
    }
  });
}
