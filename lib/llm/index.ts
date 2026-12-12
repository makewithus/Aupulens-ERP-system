import AgentRun, { type IAgentRunAttempt } from "@/models/ai/AgentRun";
import { azureOpenAIAdapter } from "./adapters/azureOpenAI";
import { openAIAdapter } from "./adapters/openai";
import { anthropicAdapter } from "./adapters/anthropic";
import {
  isRetryableLlmError,
  LlmProviderError,
  type LlmProvider,
  type LlmRequest,
  type LlmResult,
  type RouteTarget,
} from "./port";
import { assertResidency, isProviderEnabled, LlmRouteError, residencyFor, resolveRoute } from "./routes";

/**
 * PLT-13: the one entry point for model calls (Cross-module 03 pp. 11-12).
 * run(): resolve the tier's route → residency check → adapter call → on 429/5xx/timeout try
 * each fallback in order → one agent_runs row with the provider and model that answered.
 */

export * from "./port";
export { setModelRoute, resolveRoute, registerEvalSuite, checkEvalGate, LlmRouteError } from "./routes";

const providers = new Map<string, LlmProvider>(
  [azureOpenAIAdapter, openAIAdapter, anthropicAdapter].map((p) => [p.id, p]),
);

/** Register an extra adapter (e.g. bedrock) or a deterministic fake in tests. */
export function registerLlmProvider(provider: LlmProvider): void {
  providers.set(provider.id, provider);
}

function providerFor(target: RouteTarget): LlmProvider {
  const p = providers.get(target.provider);
  if (!p || !isProviderEnabled(target.provider)) {
    throw new LlmRouteError("LLM_PROVIDER_DISABLED", `Provider ${target.provider} is not available.`);
  }
  return p;
}

function attemptOf(target: RouteTarget, err?: unknown): IAgentRunAttempt {
  const e = err as { message?: string; status?: number } | undefined;
  return { provider: target.provider, model: target.model, ok: !err, ...(err ? { error: String(e?.message ?? err).slice(0, 300), status: e?.status } : {}) };
}

// shortcut: checks only the schema's top-level `required` keys for non-strict providers; add a full JSON Schema validator when an agent needs nested validation.
function assertOutputShape(req: LlmRequest, provider: LlmProvider, output: unknown) {
  if (!req.output || provider.capabilities.strictTools) return;
  const required = (req.output.schema.required as string[] | undefined) ?? [];
  const obj = output as Record<string, unknown> | null;
  if (!obj || typeof obj !== "object" || required.some((k) => !(k in obj))) {
    throw new LlmProviderError(`Structured output from ${provider.id} does not match ${req.output.name}`, 422);
  }
}

export async function run(req: LlmRequest): Promise<LlmResult> {
  const started = Date.now();
  const attempts: IAgentRunAttempt[] = [];
  let scope = "builtin";
  try {
    const route = await resolveRoute(req.tenantId, req.tier);
    scope = route.scope;
    const chain = [route.target, ...route.fallback];
    assertResidency(await residencyFor(req.tenantId), chain, req.batch);

    for (let i = 0; i < chain.length; i++) {
      const target = chain[i];
      try {
        const provider = providerFor(target);
        const res = await provider.run(req, target);
        assertOutputShape(req, provider, res.output);
        attempts.push(attemptOf(target));
        const result: LlmResult = { ...res, latencyMs: Date.now() - started };
        await AgentRun.create({
          tenantId: req.tenantId, agentId: req.agentId, tier: req.tier, kind: "run",
          provider: res.provider, model: res.model, routeScope: scope, attempts,
          usage: res.usage, latencyMs: result.latencyMs, ok: true,
        });
        return result;
      } catch (err) {
        attempts.push(attemptOf(target, err));
        if (!isRetryableLlmError(err) || i === chain.length - 1) throw err;
      }
    }
    throw new Error("unreachable");
  } catch (err) {
    await AgentRun.create({
      tenantId: req.tenantId, agentId: req.agentId, tier: req.tier, kind: "run",
      routeScope: scope, attempts, latencyMs: Date.now() - started, ok: false,
      error: String((err as Error)?.message ?? err).slice(0, 500),
    });
    throw err;
  }
}

export interface EmbedResult {
  vectors: number[][];
  dim: number;
  provider: string;
  model: string;
}

/**
 * Embed with the tenant's serving embed target (the previous one while a re-embed runs),
 * or with an explicit `target` (the re-embed job). No fallback: vectors cannot be mixed.
 */
export async function embed(input: { tenantId: string; agentId: string; texts: string[]; target?: RouteTarget }): Promise<EmbedResult> {
  const started = Date.now();
  let scope = "builtin";
  let target: RouteTarget | undefined = input.target;
  try {
    const route = await resolveRoute(input.tenantId, "embed");
    scope = input.target ? "reembed" : route.scope;
    target = input.target ?? route.serving;
    if (!target.model) throw new LlmRouteError("LLM_BAD_ROUTE", "No embed deployment is configured.");
    assertResidency(await residencyFor(input.tenantId), [target]);
    const res = await providerFor(target).embed(input.texts, target);
    await AgentRun.create({
      tenantId: input.tenantId, agentId: input.agentId, tier: "embed", kind: "embed",
      provider: target.provider, model: res.model, routeScope: scope, attempts: [attemptOf(target)],
      latencyMs: Date.now() - started, ok: true,
    });
    return { vectors: res.vectors, dim: res.dim, provider: target.provider, model: res.model };
  } catch (err) {
    await AgentRun.create({
      tenantId: input.tenantId, agentId: input.agentId, tier: "embed", kind: "embed",
      routeScope: scope, attempts: target ? [attemptOf(target, err)] : [], latencyMs: Date.now() - started, ok: false,
      error: String((err as Error)?.message ?? err).slice(0, 500),
    });
    throw err;
  }
}

export const llm = { run, embed };
