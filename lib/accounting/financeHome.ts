/**
 * SCR-01 (PRD §61.13): the figures beside the decision list on Finance home: books health, close progress and cash.
 * Every figure comes from the statement engine, the metrics layer, bank statements or the close run. A part that cannot
 * be read is null and the screen says "Not checked": it never shows a pass or a zero it did not measure.
 */
import Organization from "@/models/admin/Organization";
import JournalEntry from "@/models/finance/JournalEntry";
import BankStatement from "@/models/finance/BankStatement";
import CloseRun, { type ICloseTask } from "@/models/ai/CloseRun";
import { computeSeries } from "@/lib/analytics/metrics/service";
import { businessDate, businessMonthEndDay, businessMonthKey } from "@/lib/accounting/reportDate";
import { buildStatement } from "@/lib/accounting/statements/engine";
import { fiscalYearStartDay } from "@/lib/accounting/statements/periods";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";

export interface FinanceHome {
  asOf: string;
  companyName: string | null;
  hasEntries: boolean | null;
  trialBalanceOk: boolean | null;
  balanceSheetOk: boolean | null;
  /** `statements` 0 means no bank statement was uploaded, so there is nothing to call reconciled. */
  bank: { statements: number; unreconciledLines: number } | null;
  cash: { balanceMinor: number; burnMinor: number | null; burnMonth: string; runwayMonths: number | null } | null;
  /** `close: null` with `closeChecked: true` means no close is running. */
  closeChecked: boolean;
  close: CloseProgress | null;
}

export interface CloseProgress {
  period: string;
  readyForReview: boolean;
  day: number;
  days: number;
  tasksDone: number;
  tasksTotal: number;
  doneByAgents: number;
  blocking: string | null;
}

export function closeProgress(
  run: { period: string; status: string; tasks?: Array<Pick<ICloseTask, "dueDate" | "status" | "agentCanRun">>; blockers?: Array<{ label: string }> },
  asOf: string,
): CloseProgress {
  const tasks = run.tasks ?? [];
  const days = [...new Set(tasks.map((t) => businessDate(t.dueDate)))].sort();
  const done = tasks.filter((t) => t.status === "done");
  return {
    period: run.period,
    readyForReview: run.status === "ready_for_review" || run.status === "soft_closed",
    day: days.filter((d) => d <= asOf).length,
    days: days.length,
    tasksDone: done.length,
    tasksTotal: tasks.length,
    doneByAgents: done.filter((t) => t.agentCanRun).length,
    blocking: run.blockers?.[0]?.label ?? null,
  };
}

async function cashPosition(tenantId: string, asOf: string): Promise<FinanceHome["cash"]> {
  const burnMonth = businessMonthKey(1);
  const [balance, flow] = await computeSeries(tenantId, [
    { metric: "fin.cash_balance", from: asOf, to: asOf, grain: "month", compare: "none" },
    { metric: "fin.cash_flow", from: `${burnMonth}-01`, to: businessDate(businessMonthEndDay(1)), grain: "month", compare: "none" },
  ]);
  if (balance.total === null) return null;
  const balanceMinor = Math.round(balance.total * 100);
  const net = flow.total === null ? null : Math.round(flow.total * 100);
  const burnMinor = net === null ? null : Math.max(0, -net);
  return { balanceMinor, burnMinor, burnMonth, runwayMonths: burnMinor && balanceMinor > 0 ? Math.floor(balanceMinor / burnMinor) : null };
}

export async function financeHome(tenantId: string): Promise<FinanceHome> {
  const asOf = businessDate(new Date());
  const range = { tenantId, from: fiscalYearStartDay(asOf), to: asOf };
  const ties = async (type: "tb" | "bs", code: string) => {
    const s = await buildStatement({ ...range, type });
    return s.status === "OK" && !s.validations.some((v) => v.code === code);
  };
  const [org, entry, tb, bs, bank, cash, close] = await Promise.allSettled([
    Organization.findOne({ subdomain: tenantId }).select("name").lean<{ name?: string } | null>(),
    JournalEntry.exists({ tenantId, status: DOCUMENT_STATUS.POSTED }),
    ties("tb", "TB_NOT_BALANCED"),
    ties("bs", "BS_NOT_BALANCED"),
    BankStatement.aggregate<{ statements: number; open: number }>([
      { $match: { tenantId } },
      { $group: { _id: null, statements: { $sum: 1 }, open: { $sum: { $size: { $filter: { input: { $ifNull: ["$lineIds", []] }, cond: { $ne: ["$$this.isReconciled", true] } } } } } } },
    ]),
    cashPosition(tenantId, asOf),
    CloseRun.findOne({ tenantId, status: { $nin: ["closed", "locked"] } }).sort({ period: -1 }).select("period status tasks blockers").lean(),
  ]);
  const value = <V,>(r: PromiseSettledResult<V>): V | null => {
    if (r.status === "fulfilled") return r.value;
    console.error("[finance-home]", r.reason);
    return null;
  };
  const bankRow = value(bank);
  const run = value(close);
  return {
    asOf,
    companyName: value(org)?.name ?? null,
    hasEntries: entry.status === "fulfilled" ? Boolean(entry.value) : (value(entry), null),
    trialBalanceOk: value(tb),
    balanceSheetOk: value(bs),
    bank: bankRow ? { statements: bankRow[0]?.statements ?? 0, unreconciledLines: bankRow[0]?.open ?? 0 } : null,
    cash: value(cash),
    closeChecked: close.status === "fulfilled",
    close: run ? closeProgress(run, asOf) : null,
  };
}
