import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { drillErrorResponse, drillTenant } from "@/lib/accounting/statements/drillHttp";
import { accountLedger } from "@/lib/accounting/statements/drill";
import { exportAccountLedger } from "@/lib/accounting/statements/drillExport";
import { fiscalYearStartDay } from "@/lib/accounting/statements/periods";
import { BUSINESS_TIMEZONE, dateInTimeZone } from "@/lib/accounting/reportDate";
import { XLSX_MIME } from "@/lib/export/styledWorkbook";

/**
 * COA-07 account page (§67.4): GET /api/finance/accounting/accounts/:id/ledger?from&to&cursor&limit&startBalanceMinor
 * (default FY to date). `format=xlsx` exports up to 10,000 lines with running balances (D15.2).
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const tenantId = await drillTenant();
    if (tenantId instanceof NextResponse) return tenantId;
    const { id } = await params;
    const q = new URL(req.url).searchParams;
    const to = q.get("to") || dateInTimeZone(new Date(), BUSINESS_TIMEZONE);
    const from = q.get("from") || fiscalYearStartDay(to);
    await connectDB();
    if (q.get("format") === "xlsx") {
      const { file, filename } = await exportAccountLedger(tenantId, id, from, to);
      return new NextResponse(file as BodyInit, { headers: { "Content-Type": XLSX_MIME, "Content-Disposition": `attachment; filename="${filename}"` } });
    }
    const start = q.get("startBalanceMinor");
    return NextResponse.json(
      await accountLedger(tenantId, id, {
        from,
        to,
        cursor: q.get("cursor") ?? undefined,
        limit: q.get("limit") ? Number(q.get("limit")) : undefined,
        startBalanceMinor: start === null ? undefined : Number(start),
      }),
    );
  } catch (error) {
    return drillErrorResponse(error, "Account ledger");
  }
}
