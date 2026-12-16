/**
 * PLT-13 (Cross-module 03 pp. 11-12, 34): provider port, model_routes with fallback, residency,
 * provider/model on agent_runs, eval gate, provider flag, embedding provenance + re-embed job.
 * Deterministic fake adapters only: no vendor HTTP call is made.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import ModelRoute from "@/models/ai/ModelRoute";
import AgentRun from "@/models/ai/AgentRun";
import AiEmbedding from "@/models/ai/AiEmbedding";
import { embed, LlmProviderError, registerLlmProvider, run, setModelRoute, type LlmProvider, type LlmRequest } from "@/lib/llm";
import { clearResidencyCache, registerEvalSuite, requiredEvalSuites, resolveRoute } from "@/lib/llm/routes";
import { runReembedJob } from "@/lib/llm/reembed";

const runDb = process.env.QA_RUN_DB_TESTS === "1";
const IN_T = "t-plt13-in";
const US_T = "t-plt13-us";
const TENANTS = [IN_T, US_T];

const calls: string[] = [];
const failWith = new Map<string, number>(); // deployment → HTTP status to throw

function fake(id: string, strictTools = true): LlmProvider {
  return {
    id,
    capabilities: { strictTools, files: true, images: true, promptCache: false, batch: false },
    async run(req, target) {
      const dep = target.deployment || target.model;
      calls.push(`${id}:${dep}`);
      const status = failWith.get(dep);
      if (status) throw new LlmProviderError(`fake ${status}`, status);
      return {
        output: req.output ? { other: 1 } : `answer from ${dep}`,
        toolCalls: [],
        usage: { input: 10, cachedInput: 2, output: 5 },
        provider: id,
        model: target.model,
      };
    },
    async embed(texts, target) {
      calls.push(`${id}:embed:${target.model}`);
      const dim = target.model === "embed-v2" ? 3 : 2;
      return { vectors: texts.map(() => Array(dim).fill(0.5)), dim, model: target.model };
    },
  };
}

const req = (tenantId: string, extra: Partial<LlmRequest> = {}): LlmRequest => ({
  tier: "fast", tenantId, agentId: "test-agent", system: "s", input: [{ type: "text", text: "hi" }], ...extra,
});
// Every route change must also pass the PLT-10 agent eval sets on its tier.
const agentSets = Object.fromEntries((["fast", "reason", "extract", "embed"] as const).flatMap((t) => requiredEvalSuites(t)).map((id) => [id, { score: 1, passed: true }]));
const ok = (score = 0.9) => ({ ...agentSets, "GT-LLM-SMOKE": { score, passed: true } });
const india = (model: string, deployment = model) => ({ provider: "azure-openai", model, deployment, region: "centralindia" });

describe.skipIf(!runDb)("PLT-13 LLM provider port (DB)", () => {
  const env = { ...process.env };

  beforeAll(async () => {
    await connectDB();
    await Promise.all([ModelRoute.init(), AgentRun.init(), AiEmbedding.init()]);
    registerLlmProvider(fake("azure-openai"));
    registerLlmProvider(fake("fake-us", false));
  });

  beforeEach(async () => {
    calls.length = 0;
    failWith.clear();
    clearResidencyCache();
    Object.assign(process.env, {
      AZURE_OPENAI_CHAT_DEPLOYMENT: "gpt-4o-in",
      AZURE_OPENAI_EMBEDDING_DEPLOYMENT: "embed-v1",
      AZURE_OPENAI_REGION: "centralindia",
      LLM_ENABLED_PROVIDERS: "",
    });
    await Promise.all([
      ModelRoute.deleteMany({ tenantId: { $in: [...TENANTS, "*"] } }),
      AgentRun.collection.deleteMany({ tenantId: { $in: TENANTS } }),
      AiEmbedding.deleteMany({ tenantId: { $in: TENANTS } }),
      Organization.collection.deleteMany({ subdomain: { $in: TENANTS } }),
    ]);
    await Organization.collection.insertMany([
      { name: "IN", subdomain: IN_T, ownerUserId: new mongoose.Types.ObjectId(), settings: { country: "India" } },
      { name: "US", subdomain: US_T, ownerUserId: new mongoose.Types.ObjectId(), settings: { country: "US" } },
    ]);
  });

  afterAll(async () => {
    process.env = env;
    await Promise.all([
      ModelRoute.deleteMany({ tenantId: { $in: [...TENANTS, "*"] } }),
      AgentRun.collection.deleteMany({ tenantId: { $in: TENANTS } }),
      AiEmbedding.deleteMany({ tenantId: { $in: TENANTS } }),
      Organization.collection.deleteMany({ subdomain: { $in: TENANTS } }),
    ]);
  });

  it("uses the env default route with no model_routes row and records provider/model on agent_runs", async () => {
    const res = await run(req(IN_T));
    expect(res.output).toBe("answer from gpt-4o-in");
    const runRow = await AgentRun.findOne({ tenantId: IN_T }).lean();
    expect(runRow).toMatchObject({ agentId: "test-agent", provider: "azure-openai", model: "gpt-4o-in", routeScope: "builtin", ok: true });
    expect(runRow!.usage).toMatchObject({ input: 10, cachedInput: 2, output: 5 });
  });

  it("falls back on 429/5xx and records every attempt; a 400 does not fall back", async () => {
    await setModelRoute({ tenantId: IN_T, tier: "fast", target: india("gpt-4o", "primary"), fallback: [india("gpt-4o", "backup")], evalReport: ok() });
    failWith.set("primary", 429);
    const res = await run(req(IN_T));
    expect(res.output).toBe("answer from backup");
    const row = await AgentRun.findOne({ tenantId: IN_T }).sort({ createdAt: -1 }).lean();
    expect(row!.attempts.map((a) => a.ok)).toEqual([false, true]);
    expect(row!.attempts[0].status).toBe(429);

    calls.length = 0;
    failWith.set("primary", 400);
    await expect(run(req(IN_T))).rejects.toThrow("fake 400");
    expect(calls).toEqual(["azure-openai:primary"]);
    expect(await AgentRun.countDocuments({ tenantId: IN_T, ok: false })).toBe(1);
  });

  it("keeps Indian tenants on India-region Azure OpenAI and refuses batch", async () => {
    await expect(
      setModelRoute({ tenantId: IN_T, tier: "fast", target: { provider: "azure-openai", model: "gpt-4o", region: "eastus" }, evalReport: ok() }),
    ).rejects.toMatchObject({ code: "LLM_RESIDENCY" });

    // A platform route outside India is rejected at run time for the IN tenant, before any call.
    await setModelRoute({ tenantId: "*", tier: "fast", target: { provider: "azure-openai", model: "gpt-4o", deployment: "us-dep", region: "eastus" }, evalReport: ok() });
    await expect(run(req(IN_T))).rejects.toMatchObject({ code: "LLM_RESIDENCY" });
    expect(calls).toEqual([]);
    // The US tenant has no residency rule.
    expect((await run(req(US_T))).output).toBe("answer from us-dep");

    await ModelRoute.deleteMany({ tenantId: "*" });
    await expect(run(req(IN_T, { batch: true }))).rejects.toMatchObject({ code: "LLM_RESIDENCY" });
  });

  it("gates every route change on evals at or above the current scores", async () => {
    registerEvalSuite("reason", "GT-AGENT-CLOSE");
    const base = { tenantId: IN_T, tier: "reason" as const };
    await expect(setModelRoute({ ...base, target: india("o-reason") })).rejects.toMatchObject({ code: "LLM_EVAL_GATE" });
    await expect(setModelRoute({ ...base, target: india("o-reason"), evalReport: ok() })).rejects.toThrow("GT-AGENT-CLOSE: missing");
    await setModelRoute({ ...base, target: india("o-reason"), evalReport: { ...ok(0.9), "GT-AGENT-CLOSE": { score: 0.8, passed: true } } });

    await expect(
      setModelRoute({ ...base, target: india("o-reason-2"), evalReport: { ...ok(0.85), "GT-AGENT-CLOSE": { score: 0.9, passed: true } } }),
    ).rejects.toThrow("GT-LLM-SMOKE: 0.85 < current 0.9");
    await expect(
      setModelRoute({ ...base, target: india("o-reason-2"), evalReport: { ...ok(0.95), "GT-AGENT-CLOSE": { score: 0.9, passed: false } } }),
    ).rejects.toThrow("GT-AGENT-CLOSE: failed");
    const v = await setModelRoute({ ...base, target: india("o-reason-2"), evalReport: { ...ok(0.95), "GT-AGENT-CLOSE": { score: 0.9, passed: true } } });
    expect(v.version).toBe(2);
    // Re-saving the same target is not a change and needs no report.
    expect((await setModelRoute({ ...base, target: india("o-reason-2") })).version).toBe(2);
  });

  it("keeps OpenAI/Anthropic behind LLM_ENABLED_PROVIDERS and validates JSON for non-strict providers", async () => {
    await expect(
      setModelRoute({ tenantId: US_T, tier: "fast", target: { provider: "openai", model: "gpt-x" }, evalReport: ok() }),
    ).rejects.toMatchObject({ code: "LLM_PROVIDER_DISABLED" });
    process.env.LLM_ENABLED_PROVIDERS = "openai";
    await setModelRoute({ tenantId: US_T, tier: "fast", target: { provider: "openai", model: "gpt-x" }, evalReport: ok() });

    await setModelRoute({ tenantId: US_T, tier: "extract", target: { provider: "fake-us", model: "m" }, evalReport: ok() });
    await expect(
      run(req(US_T, { tier: "extract", output: { name: "bill", schema: { type: "object", required: ["total"] } } })),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("stores embedding provenance and re-embeds before switching models", async () => {
    await AiEmbedding.insertMany([
      { tenantId: IN_T, sourceType: "invoice", sourceId: "a", text: "A", embedding: [1, 0] }, // legacy, no provenance
      { tenantId: IN_T, sourceType: "invoice", sourceId: "b", text: "B", embedding: [0, 1], provider: "azure-openai", model: "embed-v1", dim: 2 },
    ]);
    await expect(
      setModelRoute({ tenantId: IN_T, tier: "embed", target: india("embed-v2"), fallback: [india("embed-v3")], evalReport: ok() }),
    ).rejects.toMatchObject({ code: "LLM_BAD_ROUTE" });
    await setModelRoute({ tenantId: IN_T, tier: "embed", target: india("embed-v2"), evalReport: ok() });

    let route = await resolveRoute(IN_T, "embed");
    expect(route.status).toBe("reembedding");
    expect(route.serving.model).toBe("embed-v1"); // queries keep the old vectors until the switch
    expect((await embed({ tenantId: IN_T, agentId: "q", texts: ["x"] })).model).toBe("embed-v1");

    const summary = await runReembedJob({ budgetMs: 10_000 });
    expect(summary).toMatchObject({ embedded: 2, switched: 1 });
    const rows = await AiEmbedding.find({ tenantId: IN_T }).lean();
    for (const r of rows) {
      expect(r).toMatchObject({ provider: "azure-openai", model: "embed-v2", dim: 3 });
      expect(r.embedding).toHaveLength(3);
      expect(r.pending).toBeUndefined();
    }
    route = await resolveRoute(IN_T, "embed");
    expect(route).toMatchObject({ status: "active", serving: { model: "embed-v2" } });
    expect(await AgentRun.countDocuments({ tenantId: IN_T, kind: "embed", agentId: "llm-reembed", model: "embed-v2" })).toBe(1);
  });
});
