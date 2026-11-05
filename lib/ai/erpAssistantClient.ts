import type { ErpStructuredResponse } from "./erpTypes";

export type ErpReply = {
  usage?: { creditsUsed: 0; source: "erp" };
  handled: boolean;
  message?: string;
  conversationId?: string;
  chatId?: string;
  actions?: { label: string; value: string }[];
  structured?: ErpStructuredResponse;
};

export const SESSION_EXPIRED_MESSAGE = "Your session has expired, so this question wasn't answered. Please sign in again.";

/** No client transcript/results are accepted as authoritative ERP context. */
// Roles whose module has its own role-gated assistant route (app/api/<role>/ai-assistant).
const MODULE_AI_ROLES = ["sales", "finance", "hr", "inventory", "manufacturing", "crm"];

/** The assistant route a role may use. The admin route is admin-only. */
export const assistantEndpoint = (role: string) =>
  role === "project" ? "/api/projects/ai-assistant" : MODULE_AI_ROLES.includes(role) ? `/api/${role}/ai-assistant` : "/api/admin/ai-assistant";

export async function runErpAssistant(input: { text: string; module: "sales" | "admin"; chatId?: string; conversationId?: string; requestId: string }): Promise<ErpReply> {
  try {
    const res = await fetch("/api/sales/ai-memory-query", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...input, authoritativeOnly: true }) });
    if (res.status === 401) return { handled: true, message: SESSION_EXPIRED_MESSAGE };
    const body = await res.json();
    if (!res.ok) return { handled: true, message: body.message || body.error || "The record lookup is temporarily unavailable." };
    return body as ErpReply;
  } catch {
    return { handled: true, message: "I couldn't reach the assistant. Please check your connection and try again." };
  }
}
