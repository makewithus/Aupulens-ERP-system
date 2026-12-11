import { NextRequest, NextResponse } from "next/server";
import ItemCategory from "@/models/shared/ItemCategory";
import { requireKernelSession } from "@/lib/kernel/http";
import { ensureItemMastersReady } from "@/lib/masters/itemService";
import { mastersErrorResponse } from "@/lib/masters/http";

export async function GET() {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    await ensureItemMastersReady();

    const categories = await ItemCategory.find({ tenantId: ctx.tenantId }).sort({ code: 1 }).lean();
    return NextResponse.json({ success: true, categories });
  } catch (err) {
    return mastersErrorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    await ensureItemMastersReady();

    const body = await req.json();
    const code = String(body?.code ?? "").trim().toUpperCase();
    const name = String(body?.name ?? "").trim();
    if (!code || !name) {
      return NextResponse.json({ error: "code and name are required", code: "VALIDATION_ERROR" }, { status: 422 });
    }

    const cat = await ItemCategory.findOneAndUpdate(
      { tenantId: ctx.tenantId, code },
      {
        $set: {
          name,
          ...(body.parentId ? { parentId: body.parentId } : {}),
          ...(body.defaultKind ? { defaultKind: body.defaultKind } : {}),
          ...(body.defaultValuation ? { defaultValuation: body.defaultValuation } : {}),
          ...(body.hsnSac !== undefined ? { hsnSac: body.hsnSac } : {}),
          ...(body.gstRate !== undefined ? { gstRate: body.gstRate } : {}),
          ...(body.itcEligible !== undefined ? { itcEligible: body.itcEligible } : {}),
          ...(body.accounts ? { accounts: body.accounts } : {}),
        },
      },
      { upsert: true, new: true, runValidators: true },
    ).lean();

    return NextResponse.json({ success: true, category: cat }, { status: 201 });
  } catch (err) {
    return mastersErrorResponse(err);
  }
}

