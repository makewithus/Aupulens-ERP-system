import JournalEntry from "@/models/finance/JournalEntry";
import Party from "@/models/shared/Party";
import { financeToday } from "@/lib/accounting/financeToday";
import { answerFinanceStatementQuestion } from "@/lib/agents/statementQa";
import { registerCommand } from "@/lib/commands/registry";
import type {
  CommandDefinition,
  DraftResult,
  MasterSnapshot,
  ResolvedCommand,
} from "@/lib/commands/types";

/**
 * PRD §70 / FTG §70.7 Read-only Ask Commands:
 * - `ask.statement` (statement figures + drill citations via live statementQa)
 * - `ask.kpi` (live today KPI summary)
 * - `ask.search` (tenant-isolated search across parties & posted journals)
 */

export const askStatement: CommandDefinition = {
  id: "ask.statement",
  module: "ask",
  kind: "read",
  version: 1,
  permission: "finance.read",
  sensitivity: "routine",
  undoClass: "U8",
  confidenceThreshold: 0.6,
  formHref: "/finance/accounting/statements/pl",
  examples: ["Why did operating expenses increase in October?"],
  slots: [
    { name: "query", type: "text", required: true, description: "Financial question" },
    { name: "period", type: "period", required: false, description: "Optional date range" },
  ],
  async build(resolved: ResolvedCommand, snap: MasterSnapshot): Promise<DraftResult> {
    const query = String(resolved.slots.query?.value ?? resolved.slots.query?.rawText ?? "").trim();
    const periodVal = resolved.slots.period?.value as { from?: string; to?: string } | undefined;
    const qa = await answerFinanceStatementQuestion(snap.tenantId, query, {
      from: periodVal?.from,
      to: periodVal?.to,
    });
    const answer = qa.answer ?? `Checked statements for "${query}" (${qa.statement ?? "general"}).`;
    return {
      draft: { query, statement: qa.statement, period: qa.period },
      readOnlyAnswer: {
        answer,
        citations: (qa.citations ?? []) as unknown as Array<Record<string, unknown>>,
        data: { drivers: qa.drivers, ledgerRevision: qa.ledgerRevision },
      },
      checks: [],
      subject: { type: "ask.statement", id: qa.statement ?? "statement", label: answer.slice(0, 80) },
    };
  },
};

export const askKpi: CommandDefinition = {
  id: "ask.kpi",
  module: "ask",
  kind: "read",
  version: 1,
  permission: "finance.read",
  sensitivity: "routine",
  undoClass: "U8",
  confidenceThreshold: 0.6,
  formHref: "/finance/today",
  examples: ["What is our cash balance and overdue receivables today?"],
  slots: [{ name: "query", type: "text", required: true, description: "KPI question" }],
  async build(resolved: ResolvedCommand, snap: MasterSnapshot): Promise<DraftResult> {
    const query = String(resolved.slots.query?.value ?? "").trim();
    const today = await financeToday(snap.tenantId);
    const answer = `Finance Today summary: ${today.approvals?.count ?? 0} pending approvals, ${today.reviewCount ?? 0} review flags, ${today.draftCount ?? 0} draft journals, ${today.toClear?.length ?? 0} clearing balances.`;
    return {
      draft: { query, kpi: today },
      readOnlyAnswer: { answer, data: today },
      checks: [],
      subject: { type: "ask.kpi", id: "today", label: answer },
    };
  },
};

export const askSearch: CommandDefinition = {
  id: "ask.search",
  module: "ask",
  kind: "read",
  version: 1,
  permission: "finance.read",
  sensitivity: "routine",
  undoClass: "U8",
  confidenceThreshold: 0.6,
  formHref: "/finance/today",
  examples: ["Search transactions with Sharma"],
  slots: [{ name: "query", type: "text", required: true, description: "Search term" }],
  async build(resolved: ResolvedCommand, snap: MasterSnapshot): Promise<DraftResult> {
    const raw = String(resolved.slots.query?.value ?? "").replace(/^(?:search|find)\s+(?:transactions?\s+(?:with|for)\s+)?/i, "").trim();
    const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rx = new RegExp(escaped || ".", "i");
    const [parties, journals] = await Promise.all([
      Party.find({ tenantId: snap.tenantId, displayName: rx }).limit(5).select("_id displayName").lean<Array<{ _id: unknown; displayName: string }>>(),
      JournalEntry.find({ tenantId: snap.tenantId, "header.ref": rx }).limit(5).select("_id header.name header.ref status").lean<Array<Record<string, any>>>(),
    ]);
    const answer = `Found ${parties.length} matching parties and ${journals.length} matching journals for "${raw}".`;
    return {
      draft: { query: raw, partyCount: parties.length, journalCount: journals.length },
      readOnlyAnswer: { answer, data: { parties, journals } },
      checks: [],
      subject: { type: "ask.search", id: "search", label: answer },
    };
  },
};

export const ASK_COMMANDS: CommandDefinition[] = [askStatement, askKpi, askSearch];

export function registerAskCommands(): void {
  for (const def of ASK_COMMANDS) registerCommand(def);
}

