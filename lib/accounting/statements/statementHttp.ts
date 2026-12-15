import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { BUSINESS_TIMEZONE, dateInTimeZone } from "@/lib/accounting/reportDate";
import {
  BREAKDOWN_DIMENSIONS,
  type BreakdownDimension,
  type CompareMode,
  type StatementRequest,
  type StatementType,
  type StatementView,
} from "./engine";
import { fiscalYearStartDay, isDay, type ColumnMode } from "./periods";

const TYPES: StatementType[] = ["pl", "bs", "cf", "tb"];
const COLUMNS: ColumnMode[] = ["month", "quarter", "year", "total"];
const COMPARES: CompareMode[] = ["prior_period", "prior_year", "budget"];

/** Session tenant for the statement routes; role and module gates come from middleware (/api/finance). */
export async function sessionTenant(): Promise<string | NextResponse> {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const guard = requireTenantId(session);
  if (guard) return guard;
  return (session.user as any).tenantId as string;
}

/** ACC-12 query → engine request (shared by the JSON route and the ACC-14 xlsx export). */
export function parseStatementQuery(tenantId: string, type: string, q: URLSearchParams): StatementRequest | NextResponse {
  if (!TYPES.includes(type as StatementType)) {
    return NextResponse.json({ error: `Unknown statement "${type}". Use pl, bs, cf or tb.` }, { status: 404 });
  }
  const to = q.get("to") || dateInTimeZone(new Date(), BUSINESS_TIMEZONE);
  const from = q.get("from") || fiscalYearStartDay(to);
  if (!isDay(from) || !isDay(to)) return NextResponse.json({ error: "from and to must be dates as YYYY-MM-DD." }, { status: 400 });

  const columns = (q.get("columns") || "total") as ColumnMode;
  if (!COLUMNS.includes(columns)) return NextResponse.json({ error: "columns must be month, quarter, year or total." }, { status: 400 });
  const rawView = q.get("view");
  if (rawView && rawView !== "management" && rawView !== "statutory") {
    return NextResponse.json({ error: "view must be management or statutory." }, { status: 400 });
  }
  const view = (rawView as StatementView | null) ?? undefined;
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
  return {
    tenantId,
    type: type as StatementType,
    ...(view ? { view } : {}),
    from,
    to,
    columns,
    compare,
    breakdown: breakdown as BreakdownDimension[],
    filters,
  };
}
