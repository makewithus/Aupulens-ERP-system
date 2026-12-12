import AiEmbedding from "@/models/ai/AiEmbedding";
import ModelRoute, { type IModelRoute } from "@/models/ai/ModelRoute";
import { embed } from "./index";
import type { RouteTarget } from "./port";

/**
 * PLT-13 re-embed job (Cross-module 03 p. 12, scheduler `llm-reembed`): after an embed route
 * change, build `pending` vectors with the new target for every row in the route's scope, and
 * swap them in only once none is missing. Queries keep reading the previous model until then
 * (`resolveRoute(...).serving`), so vectors from two models are never mixed.
 */

const BATCH = 64;

async function scopeFilter(route: IModelRoute): Promise<Record<string, unknown>> {
  if (route.tenantId !== "*") return { tenantId: route.tenantId };
  // A platform route does not cover tenants that have their own embed route.
  const own: string[] = await ModelRoute.distinct("tenantId", { tier: "embed", tenantId: { $ne: "*" } });
  return own.length ? { tenantId: { $nin: own } } : {};
}

export async function runReembedJob(opts: { budgetMs?: number } = {}) {
  const deadline = Date.now() + (opts.budgetMs ?? 50_000);
  const summary = { routes: 0, embedded: 0, switched: 0 };
  const routes = await ModelRoute.find({ tier: "embed", status: "reembedding" }).lean<IModelRoute[]>();

  for (const route of routes) {
    summary.routes++;
    const target: RouteTarget = { provider: route.provider, model: route.model, deployment: route.deployment, region: route.region };
    const scope = await scopeFilter(route);
    const missing = { ...scope, $or: [{ "pending.model": { $ne: target.model } }, { "pending.provider": { $ne: target.provider } }] };

    while (Date.now() < deadline) {
      const rows = await AiEmbedding.find(missing).select("_id tenantId text").limit(BATCH).lean<{ _id: unknown; tenantId: string; text: string }[]>();
      if (!rows.length) break;
      // Embed per tenant so each call passes that tenant's residency check and lands in its agent_runs.
      const byTenant = new Map<string, typeof rows>();
      for (const r of rows) byTenant.set(r.tenantId, [...(byTenant.get(r.tenantId) ?? []), r]);
      for (const [tenantId, group] of byTenant) {
        const res = await embed({ tenantId, agentId: "llm-reembed", texts: group.map((g) => g.text), target });
        await AiEmbedding.bulkWrite(group.map((g, i) => ({
          updateOne: {
            filter: { _id: g._id, text: g.text }, // a row rewritten meanwhile keeps no stale pending vector
            update: { $set: { pending: { embedding: res.vectors[i], provider: res.provider, model: res.model, dim: res.dim } } },
          },
        })));
        summary.embedded += group.length;
      }
    }

    if (await AiEmbedding.exists(missing)) continue; // budget spent; next run resumes
    // shortcut: a row an indexer rewrites between this swap and the route flip keeps the old model and stays hidden until it is re-indexed; acceptable while indexing is user-triggered (move the swap into a transaction when the outbox re-embeds on every event, PLT-11).
    await AiEmbedding.updateMany({ ...scope, "pending.model": target.model }, [
      { $set: { embedding: "$pending.embedding", provider: "$pending.provider", model: "$pending.model", dim: "$pending.dim" } },
      { $unset: "pending" },
    ]);
    await ModelRoute.updateOne({ _id: route._id, status: "reembedding", version: route.version }, { $set: { status: "active" }, $unset: { previous: 1 } });
    summary.switched++;
  }
  return summary;
}
