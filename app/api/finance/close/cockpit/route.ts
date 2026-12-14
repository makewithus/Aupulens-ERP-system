import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import {
  generateCloseProposals,
  getCloseCockpit,
  initiateTwoPersonPeriodLock,
  PeriodLockError,
} from "@/lib/agents/closeManager";

export async function GET(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    const { searchParams } = new URL(req.url);
    const cockpit = await getCloseCockpit(ctx.tenantId, {
      periodClosingId: searchParams.get("periodClosingId") ?? undefined,
      period: searchParams.get("period") ?? undefined,
      refresh: searchParams.get("refresh") !== "0",
    });
    return NextResponse.json({ success: true, ...cockpit });
  } catch (err) {
    if (err instanceof PeriodLockError) {
      return NextResponse.json(err.body, { status: err.status });
    }
    console.error("[GET /api/finance/close/cockpit]", err);
    return NextResponse.json({ error: "Failed to load close cockpit" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action ?? "refresh");

    if (action === "initiate_lock") {
      const res = await initiateTwoPersonPeriodLock({
        tenantId: ctx.tenantId,
        periodClosingId: String(body?.periodClosingId ?? ""),
        actor: ctx.actor,
        overrideReason: typeof body?.overrideReason === "string" ? body.overrideReason : undefined,
        notes: typeof body?.notes === "string" ? body.notes : undefined,
      });
      return NextResponse.json({ success: true, ...res });
    }

    if (action === "generate_proposals") {
      const year = Number(body?.fiscalYear ?? new Date().getUTCFullYear());
      const month = Number(body?.month ?? new Date().getUTCMonth() + 1);
      const res = await generateCloseProposals(ctx.tenantId, year, month, ctx.actor.id);
      return NextResponse.json({ success: true, ...res });
    }

    const cockpit = await getCloseCockpit(ctx.tenantId, {
      periodClosingId: typeof body?.periodClosingId === "string" ? body.periodClosingId : undefined,
      period: typeof body?.period === "string" ? body.period : undefined,
      refresh: true,
    });
    return NextResponse.json({ success: true, ...cockpit });
  } catch (err) {
    if (err instanceof PeriodLockError) {
      return NextResponse.json(err.body, { status: err.status });
    }
    console.error("[POST /api/finance/close/cockpit]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to run close cockpit action" },
      { status: 500 },
    );
  }
}

