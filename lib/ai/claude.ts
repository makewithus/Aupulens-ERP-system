import { getAzureOpenAIClient } from "@/lib/llm/adapters/azureOpenAI";

// Legacy facade (Phase 0 Azure OpenAI migration kept the callClaude* names so call
// sites didn't change). PLT-13: the vendor client now lives in lib/llm/adapters/;
// new agent code calls llm.run() from lib/llm instead of these helpers.
// shortcut: these helpers bypass model_routes/agent_runs; move each caller to llm.run() as its agent ships (PLT-10+).
const getClient = getAzureOpenAIClient;

/** Default Azure OpenAI *chat* deployment when no per-call/tenant override is given. */
export const CLAUDE_DEFAULT_MODEL = process.env.AZURE_OPENAI_CHAT_DEPLOYMENT ?? "";
export const CLAUDE_DEFAULT_MAX_TOKENS = 1024;

export interface ClaudeCallOptions {
  /** Tool-calling only: "required" makes the model call a tool instead of answering from memory. Default "auto". */
  toolChoice?: "auto" | "required";
  /** Azure OpenAI chat deployment name. Defaults to AZURE_OPENAI_CHAT_DEPLOYMENT. */
  model?: string;
  /** Maximum tokens in the response. Defaults to 1024. */
  maxTokens?: number;
  /** Optional system-level instructions prepended to every call. */
  systemPrompt?: string;
  /** Optional image (data URL) sent to gpt-4o's vision input alongside the text. */
  imageDataUrl?: string;
  /** Optional multiple images (data URLs) for gpt-4o vision (merged with imageDataUrl). */
  imageDataUrls?: string[];
}

/**
 * Build the user-message `content` — a plain string normally, or a multimodal
 * array (text + image) when an image is attached (gpt-4o vision). Kept in one
 * place so callClaude / callClaudeStream stay consistent.
 */
function buildUserContent(text: string, imageDataUrl?: string, imageDataUrls?: string[]): any {
  const images = [...(imageDataUrls || []), ...(imageDataUrl ? [imageDataUrl] : [])].filter(Boolean);
  if (images.length === 0) return text;
  return [
    { type: "text", text },
    ...images.map((url) => ({ type: "image_url" as const, image_url: { url } })),
  ];
}

/**
 * Call Azure OpenAI with a single user message and return the text response.
 *
 * All AI routes in this codebase should go through this function so that
 * model choice, error handling, and logging are in one place.
 */
export async function callClaude(
  userMessage: string,
  opts: ClaudeCallOptions = {}
): Promise<string> {
  const client = getClient();

  const response = await client.chat.completions.create({
    model: opts.model ?? CLAUDE_DEFAULT_MODEL,
    max_completion_tokens: opts.maxTokens ?? CLAUDE_DEFAULT_MAX_TOKENS,
    messages: [
      ...(opts.systemPrompt
        ? [{ role: "system" as const, content: opts.systemPrompt }]
        : []),
      { role: "user" as const, content: buildUserContent(userMessage, opts.imageDataUrl, opts.imageDataUrls) },
    ],
  });

  const text = response.choices[0]?.message?.content;
  if (!text) {
    throw new Error("Azure OpenAI returned no text content");
  }
  return text;
}

/**
 * Global Admin control plane (docs/admin/BRIEF-GLOBAL-ADMIN.md Phase 4) needs
 * real per-request token counts for AI usage metering — Azure OpenAI's chat
 * completions response already carries a `usage` object, but callClaude()
 * discards it, returning only the text. Additive only (Hard Rule 1): these
 * are NEW functions with the same call shape plus a usage object, never a
 * change to callClaude()'s existing signature or behaviour — every one of
 * its other call sites is completely unaffected. lib/ai/tenantAi.ts is the
 * only caller of these *WithUsage variants.
 */
export interface ClaudeUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

function toClaudeUsage(usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }): ClaudeUsage {
  return {
    promptTokens: usage?.prompt_tokens ?? 0,
    completionTokens: usage?.completion_tokens ?? 0,
    totalTokens: usage?.total_tokens ?? 0,
  };
}

export async function callClaudeWithUsage(
  userMessage: string,
  opts: ClaudeCallOptions = {}
): Promise<{ text: string; usage: ClaudeUsage }> {
  const client = getClient();

  const response = await client.chat.completions.create({
    model: opts.model ?? CLAUDE_DEFAULT_MODEL,
    max_completion_tokens: opts.maxTokens ?? CLAUDE_DEFAULT_MAX_TOKENS,
    messages: [
      ...(opts.systemPrompt
        ? [{ role: "system" as const, content: opts.systemPrompt }]
        : []),
      { role: "user" as const, content: buildUserContent(userMessage, opts.imageDataUrl, opts.imageDataUrls) },
    ],
  });

  const text = response.choices[0]?.message?.content;
  if (!text) {
    throw new Error("Azure OpenAI returned no text content");
  }
  return { text, usage: toClaudeUsage(response.usage) };
}

/**
 * Build a multi-turn messages array from a flat history array plus a new
 * user message. Used by routes that restore prior conversation turns.
 */
export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export async function callClaudeWithHistory(
  history: ChatTurn[],
  newUserMessage: string,
  opts: ClaudeCallOptions = {}
): Promise<string> {
  const client = getClient();

  const messages = [
    ...(opts.systemPrompt
      ? [{ role: "system" as const, content: opts.systemPrompt }]
      : []),
    ...history.map((t) => ({ role: t.role, content: t.content })),
    { role: "user" as const, content: buildUserContent(newUserMessage, opts.imageDataUrl, opts.imageDataUrls) },
  ];

  const response = await client.chat.completions.create({
    model: opts.model ?? CLAUDE_DEFAULT_MODEL,
    max_completion_tokens: opts.maxTokens ?? CLAUDE_DEFAULT_MAX_TOKENS,
    messages,
  });

  const text = response.choices[0]?.message?.content;
  if (!text) {
    throw new Error("Azure OpenAI returned no text content");
  }
  return text;
}

/** Usage-capturing sibling of callClaudeWithHistory — see callClaudeWithUsage's note. */
export async function callClaudeWithHistoryAndUsage(
  history: ChatTurn[],
  newUserMessage: string,
  opts: ClaudeCallOptions = {}
): Promise<{ text: string; usage: ClaudeUsage }> {
  const client = getClient();

  const messages = [
    ...(opts.systemPrompt
      ? [{ role: "system" as const, content: opts.systemPrompt }]
      : []),
    ...history.map((t) => ({ role: t.role, content: t.content })),
    { role: "user" as const, content: buildUserContent(newUserMessage, opts.imageDataUrl, opts.imageDataUrls) },
  ];

  const response = await client.chat.completions.create({
    model: opts.model ?? CLAUDE_DEFAULT_MODEL,
    max_completion_tokens: opts.maxTokens ?? CLAUDE_DEFAULT_MAX_TOKENS,
    messages,
  });

  const text = response.choices[0]?.message?.content;
  if (!text) {
    throw new Error("Azure OpenAI returned no text content");
  }
  return { text, usage: toClaudeUsage(response.usage) };
}

/** A function tool offered to the model (OpenAI tool-calling format). */
export interface AiToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
export interface AiToolCallRequest {
  name: string;
  /** Parsed JSON arguments; {} when the model sent invalid JSON (the caller validates anyway). */
  args: Record<string, unknown>;
}

/**
 * Native tool-calling (AI ERP brain). Additive: a NEW function, so callClaude* behaviour is unchanged.
 * Returns the model's text (may be empty) and the tool calls it requested; it never executes anything.
 */
export async function callClaudeWithToolsAndUsage(
  history: ChatTurn[],
  newUserMessage: string,
  tools: AiToolSpec[],
  opts: ClaudeCallOptions = {}
): Promise<{ text: string; usage: ClaudeUsage; toolCalls: AiToolCallRequest[] }> {
  const client = getClient();
  const response = await client.chat.completions.create({
    model: opts.model ?? CLAUDE_DEFAULT_MODEL,
    max_completion_tokens: opts.maxTokens ?? CLAUDE_DEFAULT_MAX_TOKENS,
    messages: [
      ...(opts.systemPrompt ? [{ role: "system" as const, content: opts.systemPrompt }] : []),
      ...history.map((t) => ({ role: t.role, content: t.content })),
      { role: "user" as const, content: newUserMessage },
    ],
    tools: tools.map((t) => ({ type: "function" as const, function: { name: t.name, description: t.description, parameters: t.parameters } })),
    tool_choice: opts.toolChoice ?? "auto",
  });
  const message = response.choices[0]?.message;
  const toolCalls = (message?.tool_calls ?? []).flatMap((call: any) => {
    if (call?.type !== "function" || !call.function?.name) return [];
    let args: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(call.function.arguments || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed;
    } catch { /* invalid JSON → empty args; validation rejects it */ }
    return [{ name: String(call.function.name), args }];
  });
  if (!message?.content && toolCalls.length === 0) throw new Error("Azure OpenAI returned neither text nor tool calls");
  return { text: message?.content ?? "", usage: toClaudeUsage(response.usage), toolCalls };
}

/**
 * Streaming variant — yields text deltas as the model generates them, so the UI
 * can render token-by-token (the ChatGPT-style experience). The endpoint is slow
 * to the FIRST token (~15s) but then streams quickly, so the wait feels far
 * shorter than waiting for the whole response at once.
 */
export async function* callClaudeStream(
  history: ChatTurn[],
  userMessage: string,
  opts: ClaudeCallOptions = {}
): AsyncGenerator<string, void, unknown> {
  const client = getClient();

  const stream = await client.chat.completions.create({
    model: opts.model ?? CLAUDE_DEFAULT_MODEL,
    max_completion_tokens: opts.maxTokens ?? CLAUDE_DEFAULT_MAX_TOKENS,
    stream: true,
    messages: [
      ...(opts.systemPrompt ? [{ role: "system" as const, content: opts.systemPrompt }] : []),
      ...history.map((t) => ({ role: t.role, content: t.content })),
      { role: "user" as const, content: buildUserContent(userMessage, opts.imageDataUrl, opts.imageDataUrls) },
    ],
  });

  for await (const chunk of stream) {
    const delta = chunk.choices[0]?.delta?.content;
    if (delta) yield delta;
  }
}

/**
 * Usage-capturing sibling of callClaudeStream. Azure OpenAI only includes a
 * `usage` object in a streaming response when `stream_options.include_usage`
 * is requested — that final chunk carries no text delta, only usage. The
 * generator's own return value carries the totals (accessible via
 * `yield* callClaudeStreamWithUsage(...)`'s expression value, which
 * lib/ai/tenantAi.ts's own gated wrapper generator captures).
 */
export async function* callClaudeStreamWithUsage(
  history: ChatTurn[],
  userMessage: string,
  opts: ClaudeCallOptions = {}
): AsyncGenerator<string, ClaudeUsage, unknown> {
  const client = getClient();

  const stream = await client.chat.completions.create({
    model: opts.model ?? CLAUDE_DEFAULT_MODEL,
    max_completion_tokens: opts.maxTokens ?? CLAUDE_DEFAULT_MAX_TOKENS,
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      ...(opts.systemPrompt ? [{ role: "system" as const, content: opts.systemPrompt }] : []),
      ...history.map((t) => ({ role: t.role, content: t.content })),
      { role: "user" as const, content: buildUserContent(userMessage, opts.imageDataUrl, opts.imageDataUrls) },
    ],
  });

  let usage: ClaudeUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  for await (const chunk of stream) {
    const delta = chunk.choices[0]?.delta?.content;
    if (delta) yield delta;
    if (chunk.usage) usage = toClaudeUsage(chunk.usage);
  }
  return usage;
}

/** Default Azure OpenAI *embedding* deployment (semantic search, RAG). */
export const EMBEDDING_DEFAULT_MODEL = process.env.AZURE_OPENAI_EMBEDDING_DEPLOYMENT ?? "";

/**
 * Produce an embedding vector for a piece of text via Azure OpenAI's
 * embeddings endpoint (uses AZURE_OPENAI_EMBEDDING_DEPLOYMENT). Used by
 * semantic search (Phase 6.7). Throws if the embedding deployment isn't
 * configured so callers can fall back to keyword search rather than silently
 * returning nothing.
 */
export async function embedText(text: string, opts: { model?: string } = {}): Promise<number[]> {
  const deployment = opts.model || EMBEDDING_DEFAULT_MODEL;
  if (!deployment) {
    throw new Error(
      "Azure OpenAI embeddings are not configured. Set AZURE_OPENAI_EMBEDDING_DEPLOYMENT in your .env file."
    );
  }
  const client = getClient();
  const response = await client.embeddings.create({ model: deployment, input: text });
  const vector = response.data[0]?.embedding;
  if (!vector) throw new Error("Azure OpenAI returned no embedding");
  return vector;
}
