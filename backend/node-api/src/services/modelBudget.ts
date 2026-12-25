// Budgets des appels de modèles (CC LOT 1, défaut c) : sessions.budget_usd / spent_usd et
// user_settings.daily_budget_usd n'étaient jamais comptés. Désormais :
//   - chaque appel de modèle rapporté par python-ia (en-tête x-llm-usage → soulbah.tool_calls) est attribué à
//     un CONTEXTE : explicite (withModelContext : utilisateur, mission, tâche — exécutants P1, évaluation,
//     planification) ou, à défaut, l'utilisateur de la requête HTTP courante ;
//   - son coût est ajouté à sessions.spent_usd de la mission concernée (même transaction que la ligne
//     tool_calls) ;
//   - AVANT tout nouvel appel : refus si la mission a atteint son budget, ou si l'utilisateur a atteint son
//     budget quotidien (somme des coûts du jour, jour civil de la base) ;
//   - le scheduler ne donne plus de bail à une tâche d'une mission à court de budget (raison « budget épuisé »).
// Base injoignable : pas de contrôle (le métrage n'est pas possible non plus) ; requête en erreur : refus.
import { AsyncLocalStorage } from "node:async_hooks";
import { isDbReady, pool, type Queryable } from "../db.js";
import { currentUserId } from "../lib/requestStore.js";

export interface ModelContext {
  userId: string;
  sessionId?: string | null;
  taskId?: string | null;
}

const store = new AsyncLocalStorage<ModelContext>();

/** Exécute `fn` en attribuant ses appels de modèles à ce contexte (utilisateur, mission, tâche). */
export function withModelContext<T>(ctx: ModelContext, fn: () => Promise<T>): Promise<T> {
  return store.run(ctx, fn);
}

/** Contexte explicite, sinon utilisateur de la requête courante (JWT ou clé agent), sinon aucun. */
export function currentModelContext(): ModelContext | undefined {
  const explicit = store.getStore();
  if (explicit) return explicit;
  const userId = currentUserId();
  return userId ? { userId } : undefined;
}

export const BUDGET_EXHAUSTED = "budget épuisé";
export const SESSION_BUDGET_REASON = `${BUDGET_EXHAUSTED} : la mission a atteint son budget (budget_usd)`;
export const DAILY_BUDGET_REASON = `${BUDGET_EXHAUSTED} : budget quotidien de l'utilisateur atteint (daily_budget_usd)`;

/** Mission à court de budget (alias de soulbah.sessions). */
export const sessionBudgetExhaustedSql = (s: string) => `(${s}.budget_usd IS NOT NULL AND ${s}.spent_usd >= ${s}.budget_usd)`;

/** Utilisateur à court de budget quotidien (expression SQL sur une colonne user_id). */
export const dailyBudgetExhaustedSql = (userCol: string) => `EXISTS (
  SELECT 1 FROM soulbah.user_settings us
   WHERE us.user_id = ${userCol} AND us.daily_budget_usd IS NOT NULL
     AND (SELECT coalesce(sum(tc.cost_usd), 0) FROM soulbah.tool_calls tc
           WHERE tc.user_id = ${userCol} AND tc.kind = 'model' AND tc.created_at >= date_trunc('day', now())) >= us.daily_budget_usd)`;

export type BudgetCheck = { ok: true } | { ok: false; scope: "session" | "daily"; reason: string; spent: number; budget: number };

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));

/** Budget de la mission puis budget quotidien de l'utilisateur. */
export async function checkModelBudget(ctx: ModelContext, q: Queryable = pool): Promise<BudgetCheck> {
  if (ctx.sessionId) {
    const { rows } = await q.query("SELECT budget_usd, spent_usd FROM soulbah.sessions WHERE id = $1", [ctx.sessionId]);
    const s = rows[0] as { budget_usd: string | number | null; spent_usd: string | number } | undefined;
    if (s && s.budget_usd !== null && s.budget_usd !== undefined && num(s.spent_usd) >= num(s.budget_usd)) {
      return { ok: false, scope: "session", reason: SESSION_BUDGET_REASON, spent: num(s.spent_usd), budget: num(s.budget_usd) };
    }
  }
  const { rows } = await q.query(
    `SELECT us.daily_budget_usd,
            (SELECT coalesce(sum(tc.cost_usd), 0) FROM soulbah.tool_calls tc
              WHERE tc.user_id = us.user_id AND tc.kind = 'model' AND tc.created_at >= date_trunc('day', now())) AS spent
       FROM soulbah.user_settings us WHERE us.user_id = $1`,
    [ctx.userId],
  );
  const u = rows[0] as { daily_budget_usd: string | number | null; spent: string | number } | undefined;
  if (u && u.daily_budget_usd !== null && u.daily_budget_usd !== undefined && num(u.spent) >= num(u.daily_budget_usd)) {
    return { ok: false, scope: "daily", reason: DAILY_BUDGET_REASON, spent: num(u.spent), budget: num(u.daily_budget_usd) };
  }
  return { ok: true };
}

/**
 * Contrôle avant un appel de modèle : null si permis, sinon le refus. Sans contexte attribuable : permis (rien à
 * imputer). Base jamais connectée dans ce processus : permis (dégradé, rien n'est métré non plus).
 */
export async function modelBudgetRefusal(ctx: ModelContext | undefined = currentModelContext()): Promise<string | null> {
  if (!ctx || !ctx.userId) return null;
  try {
    const r = await checkModelBudget(ctx);
    return r.ok ? null : r.reason;
  } catch {
    // Base connue (processus démarré avec elle) devenue injoignable : refus. Démarrage dégradé sans base
    // (rien n'est métré non plus) : permis, comme avant ce lot.
    return isDbReady() ? "budget invérifiable (base injoignable) : appel de modèle refusé" : null;
  }
}
