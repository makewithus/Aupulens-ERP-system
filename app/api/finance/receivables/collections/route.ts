import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { scanAndProposeCollections } from "@/lib/agents/arCollector";
import AiActionProposal from "@/models/ai/AiActionProposal";
import connectDB from "@/lib/db";

export async function GET() {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    await connectDB();
    const proposals = await AiActionProposal.find({
      tenantId: ctx.tenantId,
      agentId: "ar-collector",
      status: { $in: ["proposed", "approved"] },
    })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    return NextResponse.json({ success: true, proposals });
  } catch (err) {
    console.error("[GET /api/finance/receivables/collections]", err);
    return NextResponse.json({ error: "Failed to load collection proposals" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    const body = await req.json().catch(() => ({}));
    const result = await scanAndProposeCollections(ctx.tenantId, {
      customerId: typeof body?.customerId === "string" ? body.customerId : undefined,
      minOverdueDays: typeof body?.minOverdueDays === "number" ? body.minOverdueDays : undefined,
      holdThresholdDays: typeof body?.holdThresholdDays === "number" ? body.holdThresholdDays : undefined,
      holdThresholdAmountMinor:
        typeof body?.holdThresholdAmountMinor === "number" ? body.holdThresholdAmountMinor : undefined,
      limit: typeof body?.limit === "number" ? body.limit : undefined,
    });
    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    console.error("[POST /api/finance/receivables/collections]", err);
    return NextResponse.json({ error: "Failed to scan collections queue" }, { status: 500 });
  }
}

