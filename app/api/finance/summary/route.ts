import { NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import { businessDayStart, businessMonthStart } from "@/lib/accounting/reportDate";
import Invoice from "@/models/finance/Invoice";
import {
  buildAgedPartnerReport,
  buildPostedCashFlowTotals,
  buildPostedCashFlowSeries,
  buildPostedJournalReport,
  buildPostedIncomeExpenseSeries,
  buildPostedCategoryBreakdown,
} from "@/lib/accounting/reports";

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

    // Rolling 30-day windows rather than calendar-month-to-date: a
    // month-to-date window reads as empty for several days at the start of
    // every calendar month (nothing posted yet in the new month), even when
    // there is plenty of recent activity just before the month boundary.
    // "Current" = last 30 days ending now, "previous" = the 30 days before
    // that, so the dashboard always reflects the most recent activity.
    const now = new Date();
    const currentPeriodStart = new Date(now);
    currentPeriodStart.setDate(currentPeriodStart.getDate() - 29);
    const prevPeriodEnd = new Date(currentPeriodStart);
    prevPeriodEnd.setDate(prevPeriodEnd.getDate() - 1);
    const prevPeriodStart = new Date(prevPeriodEnd);
    prevPeriodStart.setDate(prevPeriodStart.getDate() - 29);

    // Series windows start at 00:00 IST so the first month/day bucket is whole (A-07); the series are keyed in IST too.
    const twelveMonthsAgo = businessMonthStart(11, now);
    const ninetyDaysAgo = businessDayStart(89, now);

    const [
      currentJournalReport,
      prevJournalReport,
      allTimeCash,
      currentCash,
      prevCash,
      receivableAging,
      payableAging,
      monthlySeries,
      dailyCashSeries,
      categoryBreakdown,
    ] = await Promise.all([
      buildPostedJournalReport({
        tenantId,
        startDate: currentPeriodStart,
      }),
      buildPostedJournalReport({
        tenantId,
        startDate: prevPeriodStart,
        endDate: prevPeriodEnd,
      }),
      buildPostedCashFlowTotals({ tenantId }),
      buildPostedCashFlowTotals({
        tenantId,
        startDate: currentPeriodStart,
      }),
      buildPostedCashFlowTotals({
        tenantId,
        startDate: prevPeriodStart,
        endDate: prevPeriodEnd,
      }),
      buildAgedPartnerReport({
        tenantId,
        type: "receivable",
        asOfDate: now,
      }),
      buildAgedPartnerReport({
        tenantId,
        type: "payable",
        asOfDate: now,
      }),
      buildPostedIncomeExpenseSeries({
        tenantId,
        startDate: twelveMonthsAgo,
        groupBy: "month",
      }),
      buildPostedCashFlowSeries({
        tenantId,
        startDate: ninetyDaysAgo,
        groupBy: "day",
      }),
      buildPostedCategoryBreakdown({
        tenantId,
        startDate: currentPeriodStart,
      }),
    ]);

    const currentRevenue = currentJournalReport.income.total;
    const prevRevenue = prevJournalReport.income.total;
    const currentExpenses = currentJournalReport.expense.total;
    const prevExpenses = prevJournalReport.expense.total;
    const currentCashFlow = currentCash.net;
    const prevCashFlow = prevCash.net;

    const receivables = {
      total: receivableAging.totals.total,
      overdue:
        (receivableAging.totals["1-30"] || 0) +
        (receivableAging.totals["31-60"] || 0) +
        (receivableAging.totals["61-90"] || 0) +
        (receivableAging.totals["90+"] || 0),
      buckets: [
        // Labels name the getAgingBucket buckets (days past due) exactly (A-01).
        { label: "Not Yet Due", amount: receivableAging.totals.current || 0, risk: "low" },
        { label: "1-30 Days Overdue", amount: receivableAging.totals["1-30"] || 0, risk: "medium" },
        { label: "31-60 Days Overdue", amount: receivableAging.totals["31-60"] || 0, risk: "high" },
        { label: "61-90 Days Overdue", amount: receivableAging.totals["61-90"] || 0, risk: "critical" },
        { label: "90+ Days Overdue", amount: receivableAging.totals["90+"] || 0, risk: "critical" },
      ],
    };

    const payables = {
      total: payableAging.totals.total,
      overdue:
        (payableAging.totals["1-30"] || 0) +
        (payableAging.totals["31-60"] || 0) +
        (payableAging.totals["61-90"] || 0) +
        (payableAging.totals["90+"] || 0),
      buckets: [
        // Labels name the getAgingBucket buckets (days past due) exactly (A-01).
        { label: "Not Yet Due", amount: payableAging.totals.current || 0, risk: "low" },
        { label: "1-30 Days Overdue", amount: payableAging.totals["1-30"] || 0, risk: "medium" },
        { label: "31-60 Days Overdue", amount: payableAging.totals["31-60"] || 0, risk: "high" },
        { label: "61-90 Days Overdue", amount: payableAging.totals["61-90"] || 0, risk: "critical" },
        { label: "90+ Days Overdue", amount: payableAging.totals["90+"] || 0, risk: "critical" },
      ],
    };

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
        .populate("partnerId", "header.name")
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

    // Helper for percentage change
    const calcChange = (curr: number, prev: number) => {
      if (prev === 0) return curr > 0 ? 100 : 0;
      return ((curr - prev) / Math.abs(prev)) * 100;
    };

    const currentNetIncome = currentRevenue - currentExpenses;
    const prevNetIncome = prevRevenue - prevExpenses;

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

    // 7. Monthly Performance series (for discrete brick bar chart)
    const formattedMonthlySeries = (monthlySeries && monthlySeries.length > 0)
      ? monthlySeries.map((item) => ({
          // "Jan 2026": the 12-month window spans two years, so the month name alone is ambiguous (A-05).
          date: `${item.date} ${item.period.slice(0, 4)}`,
          period: item.period,
          revenue: item.revenue,
          expenses: item.expenses,
          value: item.revenue,
          net: item.revenue - item.expenses,
        }))
      : [];

    // 8. Daily timeline for TradingLineChart
    const revenueTimeline = (dailyCashSeries && dailyCashSeries.length > 0)
      ? dailyCashSeries.map((item) => ({
          date: item.date,
          value: item.inflow > 0 ? item.inflow : item.net > 0 ? item.net : 0,
          inflow: item.inflow,
          outflow: item.outflow,
          net: item.net,
        }))
      : [];

    return NextResponse.json({
      summary: {
        revenue: {
          current: currentRevenue,
          previous: prevRevenue,
          change: calcChange(currentRevenue, prevRevenue),
        },
        expenses: {
          current: currentExpenses,
          previous: prevExpenses,
          change: calcChange(currentExpenses, prevExpenses),
        },
        netIncome: {
          current: currentNetIncome,
          previous: prevNetIncome,
          change: calcChange(currentNetIncome, prevNetIncome),
        },
        cashFlow: {
          current: currentCashFlow,
          previous: prevCashFlow,
          change: calcChange(currentCashFlow, prevCashFlow),
        },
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
        monthlyPerformance: formattedMonthlySeries,
        revenueTimeline,
        recentTransactions: {
          bills: recentBills.map((b: any) => ({
            _id: b._id,
            name: b.name,
            partner: b.partnerId?.header?.name || "N/A",
            amount: b.amountTotal,
            state: b.state,
            date: b.invoiceDate,
          })),
          invoices: recentInvoices.map((i: any) => ({
            _id: i._id,
            name: i.name,
            partner: i.partnerId?.header?.name || "N/A",
            amount: i.amountTotal,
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
