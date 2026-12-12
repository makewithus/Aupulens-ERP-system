import type OpenAI from "openai";
import {
  LlmProviderError,
  parseJsonArgs,
  type LlmProvider,
  type LlmRequest,
  type LlmResult,
  type RouteTarget,
  type ToolCall,
} from "../port";

/**
 * Shared Responses-API mapping for the OpenAI-family adapters (Azure OpenAI and OpenAI).
 * `store: false`: nothing persists vendor conversation state, so a provider switch never loses history.
 */

function toInputContent(req: LlmRequest) {
  return req.input.map((part) => {
    if (part.type === "text") return { type: "input_text" as const, text: part.text };
    if (part.type === "image") return { type: "input_image" as const, image_url: part.dataUrl, detail: "auto" as const };
    return { type: "input_file" as const, filename: part.filename, file_data: part.dataUrl };
  });
}

function wrapError(err: unknown): never {
  const e = err as { status?: number; name?: string; message?: string };
  const timeout = /timeout/i.test(e?.name ?? "");
  throw new LlmProviderError(e?.message ?? String(err), e?.status, timeout);
}

export async function runResponses(
  client: OpenAI,
  providerId: string,
  req: LlmRequest,
  target: RouteTarget,
): Promise<Omit<LlmResult, "latencyMs">> {
  const model = target.deployment || target.model;
  let response: any;
  try {
    response = await client.responses.create({
      model,
      store: false,
      instructions: req.system,
      input: [{ role: "user", content: toInputContent(req) }] as any,
      max_output_tokens: req.maxOutputTokens,
      ...(req.cacheKey ? { prompt_cache_key: req.cacheKey } : {}),
      ...(req.tools?.length
        ? { tools: req.tools.map((t) => ({ type: "function" as const, name: t.name, description: t.description, parameters: t.parameters, strict: true })) }
        : {}),
      ...(req.output ? { text: { format: { type: "json_schema" as const, name: req.output.name, schema: req.output.schema, strict: true } } } : {}),
    } as any);
  } catch (err) {
    wrapError(err);
  }

  const toolCalls: ToolCall[] = [];
  let text = "";
  for (const item of response?.output ?? []) {
    if (item?.type === "function_call") toolCalls.push({ id: item.call_id, name: String(item.name), args: parseJsonArgs(item.arguments) });
    if (item?.type === "message") for (const c of item.content ?? []) if (c?.type === "output_text") text += c.text ?? "";
  }
  const usage = response?.usage ?? {};
  return {
    output: req.output ? parseJsonArgs(text) : text,
    toolCalls,
    usage: {
      input: usage.input_tokens ?? 0,
      cachedInput: usage.input_tokens_details?.cached_tokens ?? 0,
      output: usage.output_tokens ?? 0,
    },
    provider: providerId,
    model: response?.model ?? model,
  };
}

export async function embedWith(client: OpenAI, texts: string[], target: RouteTarget) {
  const model = target.deployment || target.model;
  let response: any;
  try {
    response = await client.embeddings.create({ model, input: texts });
  } catch (err) {
    wrapError(err);
  }
  const vectors: number[][] = (response?.data ?? []).map((d: any) => d.embedding as number[]);
  if (vectors.length !== texts.length) throw new LlmProviderError(`${model} returned ${vectors.length} vectors for ${texts.length} texts`);
  return { vectors, dim: vectors[0]?.length ?? 0, model: target.model };
}

export const RESPONSES_CAPABILITIES: LlmProvider["capabilities"] = {
  strictTools: true,
  files: true,
  images: true,
  promptCache: true,
  batch: false,
};
