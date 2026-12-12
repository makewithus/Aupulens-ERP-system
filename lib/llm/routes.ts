import Organization from "@/models/admin/Organization";
import ModelRoute, { type IModelRoute } from "@/models/ai/ModelRoute";
import { getBuiltInPack, isCountryPackId, normalizeCountryToPackId } from "@/lib/country-packs";
import { agentEvalSets } from "@/lib/agents/registry";
import type { ModelTier, RouteTarget } from "./port";

/**
 * PLT-13 routing (Cross-module 03 pp. 11-12): resolve {tenant | "*", tier} → target + fallback,
 * enforce data residency from the tenant's country pack, and gate every route change on evals.
 */

export class LlmRouteError extends Error {
  constructor(readonly code: "LLM_RESIDENCY" | "LLM_EVAL_GATE" | "LLM_PROVIDER_DISABLED" | "LLM_BAD_ROUTE", message: string) {
    super(message);
    this.name = "LlmRouteError";
  }
}

export interface ResolvedRoute {
  /** "tenant", "*" or "builtin" (env default when no model_routes row exists). */
  scope: string;
  target: RouteTarget;
  fallback: RouteTarget[];
  /** embed tier: the target whose vectors serve queries (previous one while re-embedding). */
  serving: RouteTarget;
  status: "active" | "reembedding";
  evalScores: Record<string, number>;
}

const BUILT_IN_PROVIDERS = ["azure-openai", "openai", "anthropic"];

/** Feature flag: Azure OpenAI is always on; others only when listed in LLM_ENABLED_PROVIDERS. */
export function isProviderEnabled(provider: string): boolean {
  if (provider === "azure-openai") return true;
  const flag = (process.env.LLM_ENABLED_PROVIDERS ?? "").split(",").map((s) => s.trim());
  return flag.includes(provider) || !BUILT_IN_PROVIDERS.includes(provider);
}

/** Env default, so a tenant with no model_routes row keeps today's Azure deployments. */
export function builtInTarget(tier: ModelTier): RouteTarget {
  const chat = process.env.AZURE_OPENAI_CHAT_DEPLOYMENT ?? "";
  const model =
    tier === "embed"
      ? process.env.AZURE_OPENAI_EMBEDDING_DEPLOYMENT ?? ""
      : tier === "reason"
        ? process.env.AZURE_OPENAI_REASON_DEPLOYMENT || chat
        : chat;
  return { provider: "azure-openai", model, deployment: model, region: process.env.AZURE_OPENAI_REGION || undefined };
}

function targetOf(doc: RouteTarget): RouteTarget {
  return { provider: doc.provider, model: doc.model, deployment: doc.deployment, region: doc.region };
}

export function sameTarget(a?: RouteTarget, b?: RouteTarget): boolean {
  return Boolean(a && b) && a!.provider === b!.provider && a!.model === b!.model && (a!.deployment ?? "") === (b!.deployment ?? "");
}

export async function resolveRoute(tenantId: string, tier: ModelTier): Promise<ResolvedRoute> {
  const rows = await ModelRoute.find({ tenantId: { $in: [tenantId, "*"] }, tier }).lean<IModelRoute[]>();
  const row = rows.find((r) => r.tenantId === tenantId) ?? rows.find((r) => r.tenantId === "*");
  if (!row) {
    const target = builtInTarget(tier);
    return { scope: "builtin", target, fallback: [], serving: target, status: "active", evalScores: {} };
  }
  const target = targetOf(row);
  const reembedding = row.status === "reembedding" && row.previous;
  return {
    scope: row.tenantId === "*" ? "*" : "tenant",
    target,
    fallback: (row.fallback ?? []).map(targetOf),
    serving: reembedding ? targetOf(row.previous!) : target,
    status: reembedding ? "reembedding" : "active",
    evalScores: row.evalScores ?? {},
  };
}

// ── Residency ──────────────────────────────────────────────────────────────────

type Residency = { providers: string[]; regions: string[]; globalBatch: boolean } | null;
const residencyCache = new Map<string, { at: number; rule: Residency }>();
const RESIDENCY_TTL_MS = 5 * 60_000;

/** The tenant's pack residency rule (bundled pack data is authoritative), or null when unrestricted. */
export async function residencyFor(tenantId: string): Promise<Residency> {
  const hit = residencyCache.get(tenantId);
  if (hit && Date.now() - hit.at < RESIDENCY_TTL_MS) return hit.rule;
  const org = await Organization.findOne({ subdomain: tenantId })
    .select("settings.country settings.countryPack")
    .lean<{ settings?: { country?: string; countryPack?: { packId?: unknown } } } | null>();
  const raw = org?.settings?.countryPack?.packId;
  const packId = isCountryPackId(raw) ? raw : normalizeCountryToPackId(org?.settings?.country);
  // shortcut: tenant-level pack only; per-entity (OrgUnit Company) packs are not consulted until journals carry an entity.
  const rule = getBuiltInPack(packId).privacy.aiResidency ?? null;
  residencyCache.set(tenantId, { at: Date.now(), rule });
  return rule;
}

export function clearResidencyCache(): void {
  residencyCache.clear();
}

export function assertResidency(rule: Residency, targets: RouteTarget[], batch = false): void {
  if (!rule) return;
  if (batch && !rule.globalBatch) throw new LlmRouteError("LLM_RESIDENCY", "Batch inference is not allowed for this tenant's country pack.");
  for (const t of targets) {
    if (!rule.providers.includes(t.provider) || !t.region || !rule.regions.includes(t.region)) {
      throw new LlmRouteError(
        "LLM_RESIDENCY",
        `Route target ${t.provider}/${t.model} (${t.region ?? "no region"}) is outside the allowed regions (${rule.regions.join(", ")}).`,
      );
    }
  }
}

// ── Writes (eval gate) ─────────────────────────────────────────────────────────

/** Eval result per suite id (GT-* golden fixtures, each agent's eval set) on the candidate route. */
export type EvalReport = Record<string, { score: number; passed: boolean }>;

const requiredSuitesByTier = new Map<ModelTier, Set<string>>();
/** Agents register their eval set for the tier they run on (PLT-10 registry). */
export function registerEvalSuite(tier: ModelTier, suiteId: string): void {
  if (!requiredSuitesByTier.has(tier)) requiredSuitesByTier.set(tier, new Set());
  requiredSuitesByTier.get(tier)!.add(suiteId);
}

/** Suites a route change on `tier` must pass: the current route's, registered extras and every PLT-10 agent's eval set on that tier. */
export function requiredEvalSuites(tier: ModelTier, current: Record<string, number> = {}): string[] {
  return [...new Set([...Object.keys(current), ...(requiredSuitesByTier.get(tier) ?? []), ...agentEvalSets(tier)])];
}

/**
 * The gate: a candidate is promoted only when every required suite (the current route's
 * suites plus registered agent eval sets) passed at or above the current route's score.
 */
export function checkEvalGate(tier: ModelTier, current: Record<string, number>, report: EvalReport | undefined): string[] {
  if (!report || Object.keys(report).length === 0) return ["an eval report is required for any route change"];
  const required = new Set(requiredEvalSuites(tier, current));
  const problems: string[] = [];
  for (const suite of required) if (!report[suite]) problems.push(`${suite}: missing`);
  for (const [suite, r] of Object.entries(report)) {
    if (!r.passed) problems.push(`${suite}: failed`);
    else if (r.score < (current[suite] ?? 0)) problems.push(`${suite}: ${r.score} < current ${current[suite]}`);
  }
  return problems;
}

export interface SetModelRouteInput {
  tenantId: string; // tenant subdomain or "*"
  tier: ModelTier;
  target: RouteTarget;
  fallback?: RouteTarget[];
  evalReport?: EvalReport;
  updatedBy?: string;
}

/** The only writer of model_routes. */
export async function setModelRoute(input: SetModelRouteInput): Promise<IModelRoute> {
  const fallback = input.fallback ?? [];
  const all = [input.target, ...fallback];
  for (const t of all) {
    if (!t.provider || !t.model) throw new LlmRouteError("LLM_BAD_ROUTE", "Every route target needs provider and model.");
    if (!isProviderEnabled(t.provider)) throw new LlmRouteError("LLM_PROVIDER_DISABLED", `Provider ${t.provider} is not enabled (LLM_ENABLED_PROVIDERS).`);
  }
  if (input.tier === "embed") {
    if (input.target.provider === "anthropic") throw new LlmRouteError("LLM_BAD_ROUTE", "Anthropic has no embeddings endpoint.");
    // Vectors from different models cannot be mixed, so the embed tier never falls back.
    if (fallback.length) throw new LlmRouteError("LLM_BAD_ROUTE", "The embed tier has no fallback.");
  }
  if (input.tenantId !== "*") assertResidency(await residencyFor(input.tenantId), all);

  const existing = await ModelRoute.findOne({ tenantId: input.tenantId, tier: input.tier });
  const current = existing ? targetOf(existing) : builtInTarget(input.tier);
  const currentScores = existing?.evalScores ?? {};
  const changed =
    !existing ||
    !sameTarget(current, input.target) ||
    (existing.region ?? "") !== (input.target.region ?? "") ||
    (existing.fallback ?? []).length !== fallback.length ||
    fallback.some((f, i) => !sameTarget(f, existing.fallback[i]) || (f.region ?? "") !== (existing.fallback[i].region ?? ""));
  if (!changed) return existing!;

  const problems = checkEvalGate(input.tier, currentScores, input.evalReport);
  if (problems.length) throw new LlmRouteError("LLM_EVAL_GATE", `Route change refused by the eval gate: ${problems.join("; ")}.`);

  const evalScores = Object.fromEntries(Object.entries(input.evalReport!).map(([k, v]) => [k, v.score]));
  const newEmbedModel = input.tier === "embed" && !sameTarget(current, input.target);
  const set: Record<string, unknown> = {
    ...input.target,
    fallback,
    evalScores,
    updatedBy: input.updatedBy,
    version: (existing?.version ?? 0) + 1,
    ...(newEmbedModel ? { status: "reembedding", previous: existing?.status === "reembedding" && existing.previous ? existing.previous : current } : {}),
  };
  return (await ModelRoute.findOneAndUpdate(
    { tenantId: input.tenantId, tier: input.tier },
    { $set: set },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ))!;
}
