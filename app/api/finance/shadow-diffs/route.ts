import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { canSeeModule } from "@/lib/agents/proposals";
import { cutoverGate, shadowDiffReport, SHADOW_WINDOW_DAYS } from "@/lib/accounting/shadowDiff";

/**
 * QA-05 (D43): shadow-mode daily report per IST day and flow, plus the cutover gate (blocked while any difference
 * in the last 14 days is unexplained). `?days=` (1..90, default 14), `?flow=` (event type, optional).
 */
export async function GET(req: NextRequest) {
  const ctx = await requireKernelSession();
  if (ctx.error) return ctx.error;
  if (!canSeeModule(ctx.actor.role, "finance")) return NextResponse.json({ error: "Forbidden", code: "FORBIDDEN" }, { status: 403 });
  const days = Number(req.nextUrl.searchParams.get("days") ?? SHADOW_WINDOW_DAYS);
  if (!Number.isInteger(days) || days < 1 || days > 90) return NextResponse.json({ error: "days must be 1..90", code: "BAD_REQUEST" }, { status: 400 });
  const flow = req.nextUrl.searchParams.get("flow") || undefined;
  const [report, gate] = await Promise.all([shadowDiffReport(ctx.tenantId, { days, flow }), cutoverGate(ctx.tenantId, { flow })]);
  return NextResponse.json({ success: true, report, gate });
}
