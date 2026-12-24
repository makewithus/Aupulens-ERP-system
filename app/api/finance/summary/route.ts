import { loadDocParties } from "@/lib/accounting/journalParties";
import { NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Invoice from "@/models/finance/Invoice";
import { buildPostedCashFlowTotals, buildPostedJournalReport } from "@/lib/accounting/reports";
import { ageOpenItems } from "@/lib/analytics/metrics/ageing";
import { AGEING_BUCKETS } from "@/lib/analytics/metrics/contract";
import { inr } from "@/lib/accounting/fxRate";

const RISK = ["low", "medium", "high", "critical", "critical"] as const;
/** Bucket labels as the summary has always named them (A-01), from the CH-07 subledger ageing. */
const BUCKET_LABELS = ["Not Yet Due", "1-30 Days Overdue", "31-60 Days Overdue", "61-90 Days Overdue", "90+ Days Overdue"];

/**
 * Finance home's matrices, AR/AP position and recent documents. F22 (CH-07): KPIs and charts come from the
 * metrics layer, so this route reads one 30-day journal window, the all-time cash total and the subledger
 * open items, and no other ledger history.
 */
export async function GET() {
  try {
    const session = await auth();
    if (
      !session ||
      (session.user.role !== "admin" && session.user.role !== "finance")
    ) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await connectDB();
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;

    // Rolling 30-day window ending now (a month-to-date window reads as empty early in every month).
    const currentPeriodStart = new Date();
    currentPeriodStart.setDate(currentPeriodStart.getDate() - 29);

    const [currentJournalReport, allTimeCash, receivableAging, payableAging] = await Promise.all([
      buildPostedJournalReport({ tenantId, startDate: currentPeriodStart }),
      buildPostedCashFlowTotals({ tenantId }),
      ageOpenItems(tenantId, "ar"),
      ageOpenItems(tenantId, "ap"),
    ]);

    const currentRevenue = currentJournalReport.income.total;
    const currentExpenses = currentJournalReport.expense.total;

    const position = (aged: Awaited<ReturnType<typeof ageOpenItems>>) => ({
      total: aged.totalMinor / 100,
      overdue: (aged.totalMinor - aged.buckets.not_due) / 100,
      buckets: AGEING_BUCKETS.map((b, i) => ({ label: BUCKET_LABELS[i], amount: aged.buckets[b.id] / 100, risk: RISK[i] })),
    });
    const receivables = position(receivableAging);
    const payables = position(payableAging);

    // Cash is the whole posted history of asset_cash accounts. With no posted cash movement the balance is unknown, not zero.
    const hasPostedCash = allTimeCash.inflow !== 0 || allTimeCash.outflow !== 0;
    const effectiveCash = hasPostedCash ? allTimeCash.net : null;

    // Recent operational documents are still shown for activity context, while
    // financial KPIs above are computed from posted ledger entries. These four
    // queries are independent of each other and of the Promise.all above, so
    // they run concurrently instead of as a 4-request waterfall.
    const [Expense, StockTransfer] = await Promise.all([
      import("@/models/finance/Expense").then((m) => m.default),
      import("@/models/inventory/StockTransfer").then((m) => m.default),
    ]);

    const [recentBills, recentInvoices, recentExpenses, recentReturns] = await Promise.all([
      Invoice.find({ moveType: "in_invoice", tenantId })
        .sort({ createdAt: -1 })
        .limit(5)
        .lean(),
      Invoice.find({ moveType: "out_invoice", tenantId })
        .populate("partnerId", "header.name")
        .sort({ createdAt: -1 })
        .limit(5)
        .lean(),
      Expense.find({ tenantId })
        .populate("employeeId", "name")
        .sort({ createdAt: -1 })
        .limit(5)
        .lean(),
      StockTransfer.find({
        tenantId,
        $or: [
          { "header.name": { $regex: /RET/i } },
          { "header.sourceDocument": { $exists: true, $ne: "" } },
        ],
      })
        .populate("header.partnerId", "header.name")
        .sort({ createdAt: -1 })
        .limit(5)
        .lean(),
    ]);

    await loadDocParties(recentBills, tenantId);
    const currentNetIncome = currentRevenue - currentExpenses;

    // 5. Additional Financial Matrices
    const workingCapital = receivables.total - payables.total;
    // null means "no data to calculate this from"; the pages show that, never a placeholder.
    const currentRatio =
      payables.total > 0
        ? Number((receivables.total / payables.total).toFixed(2))
        : null;
    const quickRatio =
      payables.total > 0 && effectiveCash !== null
        ? Number(((effectiveCash + receivables.total) / payables.total).toFixed(2))
        : null;
    const profitMargin =
      currentRevenue > 0
        ? Number(((currentNetIncome / currentRevenue) * 100).toFixed(1))
        : null;
    const avgCollectionPeriod =
      currentRevenue > 0
        ? Math.round(receivables.total / (currentRevenue / 30))
        : null;
    const payablesTurnover =
      currentExpenses > 0 && payables.total > 0
        ? Number((currentExpenses / payables.total).toFixed(1))
        : null;
    const cashRunway =
      effectiveCash !== null && currentExpenses > 0
        ? Number((effectiveCash / currentExpenses).toFixed(1))
        : null;
    // The ledger doesn't separate depreciation, interest and tax, so these can't be calculated yet.
    const ebitda = null;
    const operatingMargin = null;

    // 6. Expense Breakdown from posted ledger accounts
    const rawExpenseAccounts = Object.values(currentJournalReport.expense?.accounts || {});
    const expenseBreakdown = rawExpenseAccounts
      .filter((a: any) => (a.amount || 0) > 0)
      .map((a: any) => ({
        name: a.name || a.code || "Operating Expense",
        value: Math.round(Math.abs(a.amount)),
      }))
      .sort((a, b) => b.value - a.value);

    return NextResponse.json({
      summary: {
        accountsReceivable: receivables,
        accountsPayable: payables,
        matrices: {
          workingCapital,
          currentRatio,
          quickRatio,
          profitMargin,
          operatingMargin,
          cashRunway,
          ebitda,
          avgCollectionPeriod,
          payablesTurnover,
          effectiveCash,
        },
        expenseBreakdown,
        recentTransactions: {
          bills: recentBills.map((b: any) => ({
            _id: b._id,
            name: b.name,
            partner: b.partnerId?.header?.name || "N/A",
            amount: inr(b, b.amountTotal),
            state: b.state,
            date: b.invoiceDate,
          })),
          invoices: recentInvoices.map((i: any) => ({
            _id: i._id,
            name: i.name,
            partner: i.partnerId?.header?.name || "N/A",
            amount: inr(i, i.amountTotal),
            state: i.state,
            date: i.invoiceDate,
          })),
          expenses: recentExpenses.map((e: any) => ({
            _id: e._id,
            name: e.description || "Expense",
            employee: e.employeeId?.name || "N/A",
            amount: e.total,
            status: e.status,
            date: e.expenseDate || e.createdAt,
          })),
          returns: recentReturns.map((r: any) => ({
            _id: r._id,
            name: r.header?.name || "Return",
            partner: r.header?.partnerId?.header?.name || "N/A",
            status: r.status,
            date: r.header?.scheduledDate || r.createdAt,
          })),
        },
      },
    });
  } catch (error: any) {
    console.error("Finance summary error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
