import { NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import {
  buildPostedCashFlowSeries,
  buildPostedIncomeExpenseSeries,
} from "@/lib/accounting/reports";
import { businessMonthStart } from "@/lib/accounting/reportDate";

export async function GET() {
  try {
    const session = await auth();

    if (
      !session ||
      !session.user ||
      (session.user.role !== "admin" && session.user.role !== "finance")
    ) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    await connectDB();

    // 1st of the business month six months back, 00:00 IST (A-07): same 7 monthly buckets, IST boundaries.
    const sixMonthsAgo = businessMonthStart(6);

    const [incomeExpenseSeries, cashFlow] = await Promise.all([
      buildPostedIncomeExpenseSeries({
        tenantId,
        startDate: sixMonthsAgo,
        groupBy: "month",
      }),
      buildPostedCashFlowSeries({
        tenantId,
        startDate: sixMonthsAgo,
        groupBy: "month",
      }),
    ]);

    return NextResponse.json({
      accountingBasis: "posted_journal_entries",
      // `period` (YYYY-MM, IST) is additive: `month` stays the display label for existing consumers.
      revenue: incomeExpenseSeries.map((item) => ({
        month: item.date,
        period: item.period,
        amount: Math.round(item.revenue),
      })),
      expenses: incomeExpenseSeries.map((item) => ({
        month: item.date,
        period: item.period,
        amount: Math.round(item.expenses),
      })),
      cashFlow: cashFlow.map((item) => ({
        month: item.date,
        inflow: Math.round(item.inflow),
        outflow: Math.round(item.outflow),
      })),
    });
  } catch (error) {
    console.error("Error fetching finance analytics:", error);
    return NextResponse.json(
      { error: "Failed to fetch analytics" },
      { status: 500 },
    );
  }
}
