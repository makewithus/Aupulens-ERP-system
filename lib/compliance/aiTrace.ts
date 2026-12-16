/**
 * §69.4 / AIG-05 (Decision A2): AI Action Trace service (`ai_actions` view over `AgentRun` / `agent_runs`)
 * with PII redaction on model outputs and linkage to `audit_events` (`DocumentAudit.aiActionId`).
 */
import AgentRun from "@/models/ai/AgentRun";
import { redactPii } from "./audit";

export interface AiActionTraceView {
  _id: string;
  tenantId: string;
  agentId: string;
  tier: string;
  kind: "run" | "embed";
  provider: string | null;
  model: string | null;
  region: string | null;
  promptTemplateId: string | null;
  inputHash: string | null;
  outputRedacted: string | null;
  toolsCalled: string[];
  costPaise: number | null;
  autonomy: "act" | "assist" | "ask" | null;
  approval: { required: boolean; by?: string; at?: string } | null;
  undoneBy: string | null;
  ok: boolean;
  latencyMs: number;
  createdAt: string;
}

export function toAiActionTrace(row: Record<string, any>): AiActionTraceView {
  return {
    _id: String(row._id),
    tenantId: String(row.tenantId),
    agentId: String(row.agentId),
    tier: String(row.tier),
    kind: row.kind === "embed" ? "embed" : "run",
    provider: row.provider ? String(row.provider) : null,
    model: row.model ? String(row.model) : null,
    region: row.region ? String(row.region) : null,
    promptTemplateId: row.promptTemplateId ? String(row.promptTemplateId) : null,
    inputHash: row.inputHash ? String(row.inputHash) : null,
    outputRedacted: row.output ? redactPii(String(row.output)) : null,
    toolsCalled: Array.isArray(row.toolsCalled) ? row.toolsCalled.map(String) : [],
    costPaise: typeof row.costPaise === "number" ? row.costPaise : null,
    autonomy: row.autonomy ?? null,
    approval: row.approval
      ? {
          required: Boolean(row.approval.required),
          ...(row.approval.by ? { by: String(row.approval.by) } : {}),
          ...(row.approval.at ? { at: new Date(row.approval.at).toISOString() } : {}),
        }
      : null,
    undoneBy: row.undoneBy ? String(row.undoneBy) : null,
    ok: Boolean(row.ok),
    latencyMs: Number(row.latencyMs ?? 0),
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : new Date().toISOString(),
  };
}

export async function queryAiActions(
  tenantId: string,
  filters: { agentId?: string; limit?: number } = {},
): Promise<AiActionTraceView[]> {
  const q: Record<string, unknown> = { tenantId };
  if (filters.agentId) q.agentId = filters.agentId;
  const limit = Math.max(1, Math.min(200, Math.trunc(filters.limit ?? 50)));
  const rows = await AgentRun.find(q).sort({ createdAt: -1 }).limit(limit).lean<Array<Record<string, any>>>();
  return rows.map(toAiActionTrace);
}

