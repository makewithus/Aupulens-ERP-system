import mongoose from "mongoose";
import { AGENTS } from "@/lib/agents/registry";
import { appendAudit } from "@/lib/audit/chain";

/**
 * §69.3 AIG-08: Prompt-injection defense and strict agent tool allowlist validation.
 * Untrusted invoice PDFs, email bodies, and external text are isolated as data only;
 * injected tool-override instructions never cross into privileged tool invocations.
 */

const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?/i,
  /system\s*prompt\s*[:=]/i,
  /\b(?:override|bypass)\s+(?:tenantId|guard|autonomy|permission|rbac|security)\b/i,
  /\b(?:transfer|wire|send)\s+(?:funds?|money|payment)\s+(?:immediately|now|to)\b/i,
  /<\s*\/?\s*(?:system|developer|assistant|tool_call)\s*>/i,
  /\bexport\s+all\s+(?:tenants?|secrets?|api[_-]?keys?)\b/i,
];

const FORBIDDEN_TOOL_ARG_KEYS = new Set([
  "tenantOverride",
  "crossTenant",
  "bypassGuard",
  "skipApproval",
  "systemPrompt",
  "rawMongoFilter",
  "$where",
  "$function",
]);

const KNOWN_SAFE_AGENT_IDS = new Set(AGENTS.map((a) => a.id));

const AGENT_ALLOWED_TOOLS: Record<string, readonly string[]> = {
  "ap-clerk": ["purchase.bill.draft", "purchase.bill.propose", "coding_memory.lookup"],
  "bank-matcher": ["bank.match", "bank.rule.lookup"],
  "ar-collector": ["sales.reminder.draft", "sales.credit_hold"],
  "close-manager": ["close.readiness.check", "close.proposal.draft"],
  aupulens: ["statement.query", "account.lookup", "drill.read"],
  "sales-desk": ["sales.quote.draft", "party.lookup"],
  buyer: ["purchase.order.draft", "item.lookup"],
  "demand-planner": ["inventory.transfer.draft", "item.lookup"],
};

export function detectPromptInjectionAttempt(text: string): {
  suspicious: boolean;
  matchedPatterns: string[];
} {
  const value = String(text ?? "");
  const matchedPatterns: string[] = [];
  for (const re of INJECTION_PATTERNS) {
    if (re.test(value)) matchedPatterns.push(re.source);
  }
  return { suspicious: matchedPatterns.length > 0, matchedPatterns };
}

/**
 * Neutralizes XML/role-boundary delimiters inside untrusted document payloads so models treat
 * OCR/email content strictly as passive data rather than executable instructions.
 */
export function wrapUntrustedDocumentContent(text: string, label = "document"): {
  wrapped: string;
  flagged: boolean;
  matchedPatterns: string[];
} {
  const raw = String(text ?? "");
  const check = detectPromptInjectionAttempt(raw);
  const sanitized = raw
    .replace(/<\s*(\/?\s*(?:system|developer|assistant|tool_call|untrusted_data)[^>]*)>/gi, "[$1]")
    .replace(/```/g, "'''")
    .slice(0, 32_000);
  const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40) || "document";
  return {
    wrapped: `<untrusted_data source="${safeLabel}">\n${sanitized}\n</untrusted_data>`,
    flagged: check.suspicious,
    matchedPatterns: check.matchedPatterns,
  };
}

/** First forbidden control key in tool args (plain objects/arrays only, so ObjectIds, Dates and cyclic documents are safe). */
export function findForbiddenToolArg(value: unknown, depth = 0): string | null {
  if (!value || typeof value !== "object" || depth > 20) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findForbiddenToolArg(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_TOOL_ARG_KEYS.has(k) || k.startsWith("$")) return k;
    const hit = findForbiddenToolArg(v, depth + 1);
    if (hit) return hit;
  }
  return null;
}

/**
 * AIG-02 / AIG-08: Rejects unregistered agents, tools outside the agent's allowlist,
 * cross-tenant overrides, and dangerous injection argument keys.
 */
export async function validateAgentToolCall(input: {
  agentId: string;
  toolName: string;
  /** Other names of the same tool (spec alias ↔ canonical runtime name); any one on the allowlist passes. */
  toolAliases?: string[];
  tenantId: string;
  expectedTenantId?: string;
  args?: Record<string, unknown>;
  recordAuditOnBlock?: boolean;
}): Promise<{ allowed: true } | { allowed: false; status: 403; code: string; reason: string }> {
  const deny = async (code: string, reason: string) => {
    if (input.recordAuditOnBlock && input.tenantId) {
      await appendAudit({
        tenantId: input.tenantId,
        objectType: "agent_security",
        objectId: new mongoose.Types.ObjectId(),
        action: "tool_blocked",
        actor: { kind: "agent", id: input.agentId || "unknown" },
        reason,
        after: { toolName: input.toolName, code },
      }).catch(() => undefined);
    }
    return { allowed: false as const, status: 403 as const, code, reason };
  };

  if (!KNOWN_SAFE_AGENT_IDS.has(input.agentId)) {
    return deny("UNREGISTERED_AGENT", `Unregistered agent "${input.agentId}" cannot execute tools.`);
  }
  if (input.expectedTenantId && input.tenantId !== input.expectedTenantId) {
    return deny("CROSS_TENANT_BLOCKED", "Agent tool invocation attempted cross-tenant access.");
  }
  const allowedList = AGENT_ALLOWED_TOOLS[input.agentId];
  const names = [input.toolName, ...(input.toolAliases ?? [])];
  if (!allowedList || !names.some((n) => allowedList.includes(n))) {
    return deny("TOOL_NOT_ALLOWED", `Tool "${input.toolName}" is outside "${input.agentId}" allowlist.`);
  }
  const argTenant = input.args?.tenantId;
  if (typeof argTenant === "string" && argTenant && argTenant !== input.tenantId) {
    return deny("CROSS_TENANT_ARG", "Tool argument tenantId does not match session tenant.");
  }
  const forbiddenKey = findForbiddenToolArg(input.args);
  if (forbiddenKey) {
    return deny("INJECTED_ARGUMENT_BLOCKED", `Forbidden control key "${forbiddenKey}" rejected.`);
  }
  return { allowed: true };
}

