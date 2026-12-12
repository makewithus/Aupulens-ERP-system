/**
 * PLT-13 (Cross-module 03 pp. 11-12): the provider-neutral LLM port. Agents and services
 * name a logical tier, never a vendor model or deployment; `lib/llm/index.ts` resolves the
 * tier through `model_routes` and calls one adapter from `lib/llm/adapters/`. Vendor SDKs
 * may be imported only inside `lib/llm/adapters/**` (ESLint, AC: vendor-SDK import lint).
 */

export type ModelTier = "reason" | "fast" | "extract" | "embed";
export const MODEL_TIERS: readonly ModelTier[] = ["reason", "fast", "extract", "embed"];

export type LlmPart =
  | { type: "text"; text: string }
  | { type: "image"; dataUrl: string }
  | { type: "file"; filename: string; dataUrl: string };

/** JSON Schema object (strict function / structured-output schema). */
export type JsonSchema = Record<string, unknown>;

export interface ToolDef {
  name: string;
  description: string;
  parameters: JsonSchema;
}

export interface ToolCall {
  id?: string;
  name: string;
  /** Parsed arguments; {} when the model sent invalid JSON (the caller validates anyway). */
  args: Record<string, unknown>;
}

export interface LlmRequest {
  tier: ModelTier;
  tenantId: string;
  agentId: string;
  system: string;
  input: LlmPart[];
  tools?: ToolDef[];
  output?: { name: string; schema: JsonSchema };
  cacheKey?: string;
  maxOutputTokens?: number;
  batch?: boolean;
}

export interface LlmUsage {
  input: number;
  cachedInput: number;
  output: number;
}

export interface LlmResult {
  output: unknown;
  toolCalls: ToolCall[];
  usage: LlmUsage;
  provider: string;
  model: string;
  latencyMs: number;
}

/** One concrete target a route points at. */
export interface RouteTarget {
  provider: string;
  model: string;
  deployment?: string;
  /** Cloud region of the deployment (residency check), e.g. "southindia". */
  region?: string;
}

export interface ProviderCapabilities {
  strictTools: boolean;
  files: boolean;
  images: boolean;
  promptCache: boolean;
  batch: boolean;
}

/** Adapter contract. `target` is the resolved route entry the call must use. */
export interface LlmProvider {
  id: "azure-openai" | "openai" | "anthropic" | "bedrock" | "vertex" | (string & {});
  run(req: LlmRequest, target: RouteTarget): Promise<Omit<LlmResult, "latencyMs">>;
  embed(texts: string[], target: RouteTarget): Promise<{ vectors: number[][]; dim: number; model: string }>;
  submitBatch?(reqs: LlmRequest[], target: RouteTarget): Promise<string>;
  capabilities: ProviderCapabilities;
}

/** Thrown by adapters with the HTTP status when the vendor answers with an error. */
export class LlmProviderError extends Error {
  constructor(message: string, readonly status?: number, readonly timeout = false) {
    super(message);
    this.name = "LlmProviderError";
  }
}

/** 429, 5xx or a timeout fall through to the route's fallback list; anything else does not. */
export function isRetryableLlmError(err: unknown): boolean {
  const e = err as { status?: number; timeout?: boolean; name?: string; code?: string } | null;
  if (!e) return false;
  if (e.timeout) return true;
  if (typeof e.status === "number") return e.status === 429 || e.status >= 500;
  return /timeout|abort/i.test(e.name ?? "") || e.code === "ETIMEDOUT" || e.code === "ECONNRESET";
}

/** When a provider says `strictTools: false`, the runtime validates JSON itself. */
export function parseJsonArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  try {
    const parsed = JSON.parse(String(raw || "{}"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
