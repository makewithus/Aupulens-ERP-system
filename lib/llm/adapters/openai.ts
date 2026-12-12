import OpenAI from "openai";
import type { LlmProvider } from "../port";
import { embedWith, RESPONSES_CAPABILITIES, runResponses } from "./responses";

/** PLT-13: OpenAI adapter, enabled only via LLM_ENABLED_PROVIDERS (feature flag). */
let _client: OpenAI | null = null;
function client(): OpenAI {
  if (!_client) {
    if (!process.env.OPENAI_API_KEY) throw new Error("OpenAI is not configured (OPENAI_API_KEY).");
    _client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: 120_000, maxRetries: 0 });
  }
  return _client;
}

export const openAIAdapter: LlmProvider = {
  id: "openai",
  capabilities: RESPONSES_CAPABILITIES,
  run: (req, target) => runResponses(client(), "openai", req, target),
  embed: (texts, target) => embedWith(client(), texts, target),
};
