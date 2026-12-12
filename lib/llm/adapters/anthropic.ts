import { LlmProviderError, type LlmProvider, type ToolCall } from "../port";

/**
 * PLT-13: Anthropic adapter, enabled only via LLM_ENABLED_PROVIDERS (feature flag).
 * Plain HTTPS to the Messages API (no SDK dependency). Anthropic has no embeddings endpoint,
 * so an `embed` route must never point here (setModelRoute refuses it).
 */
const API_URL = "https://api.anthropic.com/v1/messages";

function dataUrlParts(dataUrl: string) {
  const m = /^data:([^;]+);base64,([\s\S]*)$/.exec(dataUrl);
  if (!m) throw new LlmProviderError("Anthropic adapter needs base64 data URLs for images and files", 400);
  return { media_type: m[1], data: m[2] };
}

export const anthropicAdapter: LlmProvider = {
  id: "anthropic",
  capabilities: { strictTools: false, files: true, images: true, promptCache: true, batch: false },
  async run(req, target) {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error("Anthropic is not configured (ANTHROPIC_API_KEY).");
    const content = req.input.map((p) => {
      if (p.type === "text") return { type: "text", text: p.text };
      if (p.type === "image") return { type: "image", source: { type: "base64", ...dataUrlParts(p.dataUrl) } };
      return { type: "document", source: { type: "base64", ...dataUrlParts(p.dataUrl) }, title: p.filename };
    });
    const tools = [
      ...(req.tools ?? []).map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })),
      // Structured output via a forced tool: the runtime validates the JSON itself (strictTools: false).
      ...(req.output ? [{ name: req.output.name, description: "Return the structured result.", input_schema: req.output.schema }] : []),
    ];
    let res: Response;
    try {
      res = await fetch(API_URL, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: target.deployment || target.model,
          max_tokens: req.maxOutputTokens ?? 1024,
          system: req.system,
          messages: [{ role: "user", content }],
          ...(tools.length ? { tools } : {}),
          ...(req.output ? { tool_choice: { type: "tool", name: req.output.name } } : {}),
        }),
        signal: AbortSignal.timeout(120_000),
      });
    } catch (err) {
      throw new LlmProviderError(String((err as Error)?.message ?? err), undefined, /timeout|abort/i.test((err as Error)?.name ?? ""));
    }
    if (!res.ok) throw new LlmProviderError(`Anthropic returned ${res.status}`, res.status);
    const body: any = await res.json();
    let text = "";
    let structured: unknown;
    const toolCalls: ToolCall[] = [];
    for (const block of body.content ?? []) {
      if (block.type === "text") text += block.text;
      if (block.type === "tool_use") {
        if (req.output && block.name === req.output.name) structured = block.input ?? {};
        else toolCalls.push({ id: block.id, name: block.name, args: block.input ?? {} });
      }
    }
    return {
      output: req.output ? (structured ?? {}) : text,
      toolCalls,
      usage: { input: body.usage?.input_tokens ?? 0, cachedInput: body.usage?.cache_read_input_tokens ?? 0, output: body.usage?.output_tokens ?? 0 },
      provider: "anthropic",
      model: body.model ?? target.model,
    };
  },
  async embed() {
    throw new LlmProviderError("Anthropic has no embeddings endpoint; route the embed tier elsewhere", 400);
  },
};
