import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import {
  BREAKDOWN_DIMENSIONS,
  StatementRequestError,
  buildStatement,
  type BreakdownDimension,
  type CompareMode,
  type StatementType,
} from "@/lib/accounting/statements/engine";
import { fiscalYearStartDay, isDay, type ColumnMode } from "@/lib/accounting/statements/periods";
import { BUSINESS_TIMEZONE, dateInTimeZone } from "@/lib/accounting/reportDate";

/**
 * ACC-12 (PRD §66.5): GET /api/finance/statements/:type?from&to&columns=month&compare=prior_year&breakdown=department
 * :type = pl | bs | cf | tb. Dimension filters: ?department=<id>&project=<id>… Drill-down is ACC-13.
 * Role and module gates come from middleware (/api/finance).
 */
const TYPES: StatementType[] = ["pl", "bs", "cf", "tb"];
const COLUMNS: ColumnMode[] = ["month", "quarter", "year", "total"];
const COMPARES: CompareMode[] = ["prior_period", "prior_year", "budget"];

export async function GET(req: NextRequest, { params }: { params: Promise<{ type: string }> }) {
  try {
    const session = await auth();
    if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId as string;

    const { type } = await params;
    if (!TYPES.includes(type as StatementType)) {
      return NextResponse.json({ error: `Unknown statement "${type}". Use pl, bs, cf or tb.` }, { status: 404 });
    }
    const q = new URL(req.url).searchParams;
    const to = q.get("to") || dateInTimeZone(new Date(), BUSINESS_TIMEZONE);
    const from = q.get("from") || fiscalYearStartDay(to);
    if (!isDay(from) || !isDay(to)) return NextResponse.json({ error: "from and to must be dates as YYYY-MM-DD." }, { status: 400 });

    const columns = (q.get("columns") || "total") as ColumnMode;
    if (!COLUMNS.includes(columns)) return NextResponse.json({ error: "columns must be month, quarter, year or total." }, { status: 400 });
    const compare = q.get("compare") as CompareMode | null;
    if (compare && !COMPARES.includes(compare)) return NextResponse.json({ error: "compare must be prior_period, prior_year or budget." }, { status: 400 });
    const breakdown = (q.get("breakdown") || "").split(",").map((s) => s.trim()).filter(Boolean);
    const unknown = breakdown.find((d) => !(d in BREAKDOWN_DIMENSIONS));
    if (unknown) return NextResponse.json({ error: `Unknown breakdown "${unknown}".` }, { status: 400 });
    const basis = q.get("basis");
    if (basis && basis !== "posted") {
      return NextResponse.json({ error: "Only posted entries are reported for now (basis=posted)." }, { status: 400 });
    }
    const filters: Partial<Record<BreakdownDimension, string>> = {};
    for (const d of Object.keys(BREAKDOWN_DIMENSIONS) as BreakdownDimension[]) {
      const v = q.get(d)?.trim();
      if (v) filters[d] = v;
    }

    await connectDB();
    const statement = await buildStatement({
      tenantId,
      type: type as StatementType,
      from,
      to,
      columns,
      compare,
      breakdown: breakdown as BreakdownDimension[],
      filters,
    });
    return NextResponse.json(statement);
  } catch (error: any) {
    if (error instanceof StatementRequestError) return NextResponse.json({ error: error.message }, { status: 400 });
    console.error("Statement GET Error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
