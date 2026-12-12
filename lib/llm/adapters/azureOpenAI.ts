import { AzureOpenAI, toFile } from "openai";
import { Agent } from "undici";
import type { LlmProvider } from "../port";
import { embedWith, RESPONSES_CAPABILITIES, runResponses } from "./responses";

/**
 * PLT-13 default adapter (Cross-module 03 p. 12). Also owns the Azure OpenAI clients the
 * legacy `lib/ai/claude.ts` facade and `lib/ai/speechToText.ts` use, so `openai` is
 * imported only under `lib/llm/adapters/`.
 *
 * shortcut: API-key auth; managed identity needs @azure/identity (not installed), add it when the Azure worker ships (PLT-15 follow-up).
 */

// The endpoint can take ~17s to first-respond, past undici's default 10s connect
// timeout; a dedicated dispatcher (not global) raises it for AI calls only.
let _azureFetch: typeof fetch | undefined;
function getAzureFetch(): typeof fetch {
  if (!_azureFetch) {
    const dispatcher = new Agent({
      connect: { timeout: 60_000 },
      headersTimeout: 120_000,
      bodyTimeout: 120_000,
    });
    _azureFetch = ((input: any, init: any = {}) =>
      fetch(input, { ...init, dispatcher })) as typeof fetch;
  }
  return _azureFetch;
}

let _client: AzureOpenAI | null = null;
/** Chat/embeddings client. The deployment is chosen per call, never pinned on the client. */
export function getAzureOpenAIClient(): AzureOpenAI {
  if (!_client) {
    const apiKey = process.env.AZURE_OPENAI_API_KEY;
    const endpoint = process.env.AZURE_OPENAI_ENDPOINT;
    const apiVersion = process.env.AZURE_OPENAI_API_VERSION;
    const deployment = process.env.AZURE_OPENAI_CHAT_DEPLOYMENT;
    if (!apiKey || !endpoint || !apiVersion || !deployment) {
      throw new Error(
        "Azure OpenAI is not configured. Set AZURE_OPENAI_API_KEY, AZURE_OPENAI_ENDPOINT, " +
          "AZURE_OPENAI_API_VERSION and AZURE_OPENAI_CHAT_DEPLOYMENT in your .env file. " +
          "See README.md / docs for how to obtain these from the Azure Portal / Azure AI Foundry."
      );
    }
    _client = new AzureOpenAI({
      apiKey,
      endpoint,
      apiVersion,
      timeout: 120_000,
      maxRetries: 1,
      fetch: getAzureFetch(),
    });
  }
  return _client;
}

let _transcribeClient: AzureOpenAI | null = null;
export function getAzureTranscribeClient(): AzureOpenAI {
  if (!_transcribeClient) {
    const apiKey = process.env.AZURE_OPENAI_API_KEY;
    const endpoint = process.env.AZURE_OPENAI_ENDPOINT;
    // Whisper audio needs a reasonably recent api-version.
    const apiVersion = process.env.AZURE_OPENAI_API_VERSION || "2024-06-01";
    if (!apiKey || !endpoint) {
      throw new Error("Azure OpenAI is not configured (AZURE_OPENAI_API_KEY / AZURE_OPENAI_ENDPOINT).");
    }
    _transcribeClient = new AzureOpenAI({ apiKey, endpoint, apiVersion });
  }
  return _transcribeClient;
}

export { toFile };

export const azureOpenAIAdapter: LlmProvider = {
  id: "azure-openai",
  capabilities: RESPONSES_CAPABILITIES,
  run: (req, target) => runResponses(getAzureOpenAIClient(), "azure-openai", req, target),
  embed: (texts, target) => embedWith(getAzureOpenAIClient(), texts, target),
};
