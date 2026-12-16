import { NextResponse } from "next/server";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { buildFinanceDigest } from "@/lib/agents/digest";
import { agentErrorResponse } from "@/lib/agents/http";

/** S6-EXP-04 / X-01: morning brief, ranked work queue (money at risk -> due date), and undoable overnight actions. */
export const GET = withApiRoute({}, async (req, ctx) => {
  try {
    const minMinorParam = req.nextUrl.searchParams.get("minAmountMinor");
    const minAmountMinor = minMinorParam ? Number(minMinorParam) : undefined;
    const hoursParam = req.nextUrl.searchParams.get("hours");
    const hours = hoursParam && Number(hoursParam) > 0 ? Math.min(168, Number(hoursParam)) : 24;
    const since = new Date(Date.now() - hours * 3600_000);
    const digest = await buildFinanceDigest(ctx.tenantId, {
      ...(Number.isFinite(minAmountMinor) && minAmountMinor! > 0 ? { minAmountMinor } : {}),
      since,
    });
    return NextResponse.json({ success: true, digest });
  } catch (err) {
    return agentErrorResponse(err);
  }
});

