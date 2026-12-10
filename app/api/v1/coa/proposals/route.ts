import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import { CoaProposalError, proposeChart, readChartFacts } from "@/lib/accounting/coaProposals";
import { StartingChartError } from "@/lib/accounting/startingChart";
import { financeUser, schedule3ErrorResponse } from "@/lib/accounting/statements/v1Http";

/**
 * §62.5.2 / AC-COA-AD-01: propose (or extend) a chart from a description, archetype hint and facts. Deterministic,
 * writes nothing; accounts the tenant already has are marked `exists`. Applying it is a person's first-time action.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await financeUser();
    if (user instanceof NextResponse) return user;
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") return NextResponse.json({ error: "Send a JSON body with description, archetype or facts.", code: "INVALID_BODY" }, { status: 400 });
    const facts = readChartFacts(body);
    await connectDB();
    const existing = await Account.find({ tenantId: user.tenantId }, "code accountCode").lean<Array<{ code?: string; accountCode?: string }>>();
    const codes = new Set(existing.flatMap((a) => [a.code, a.accountCode].filter(Boolean) as string[]));
    return NextResponse.json({ success: true, data: proposeChart(facts, codes) });
  } catch (error) {
    if (error instanceof CoaProposalError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    if (error instanceof StartingChartError) return NextResponse.json({ error: error.message, code: "CHART_INVALID", problems: error.problems }, { status: 422 });
    return schedule3ErrorResponse(error, "POST /api/v1/coa/proposals");
  }
}
