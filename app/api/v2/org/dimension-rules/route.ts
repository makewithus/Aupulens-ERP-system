import { NextRequest, NextResponse } from "next/server";
import DimensionRule from "@/models/finance/DimensionRule";
import { requireKernelSession } from "@/lib/kernel/http";
import { mastersErrorResponse } from "@/lib/masters/http";

/**
 * PLT-04 (CM03 p. 7): GET & POST /api/v2/org/dimension-rules.
 */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    await DimensionRule.init().catch(() => {});

    const eventType = req.nextUrl.searchParams.get("eventType")?.trim();
    const filter: Record<string, unknown> = { tenantId: ctx.tenantId };
    if (eventType) filter.eventType = eventType;

    const rules = await DimensionRule.find(filter).sort({ priority: -1, _id: 1 }).lean();
    return NextResponse.json({ success: true, rules });
  } catch (err) {
    return mastersErrorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    await DimensionRule.init().catch(() => {});

    const body = await req.json();
    const name = String(body?.name ?? "").trim();
    if (!name) {
      return NextResponse.json({ error: "name is required", code: "VALIDATION_ERROR" }, { status: 422 });
    }

    const rule = await DimensionRule.create({
      tenantId: ctx.tenantId,
      name,
      eventType: String(body?.eventType ?? "*").trim() || "*",
      when: body?.when,
      set: body?.set ?? {},
      priority: Number.isFinite(Number(body?.priority)) ? Number(body.priority) : 100,
      active: body?.active !== false,
    });

    return NextResponse.json({ success: true, rule: rule.toObject() }, { status: 201 });
  } catch (err) {
    return mastersErrorResponse(err);
  }
}

