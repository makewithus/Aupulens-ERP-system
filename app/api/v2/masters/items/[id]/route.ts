import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import ItemMaster, { ITEM_ACCOUNT_SLOTS, type ItemAccountSlot } from "@/models/shared/ItemMaster";
import { requireKernelSession } from "@/lib/kernel/http";
import { normalizeItemName, resolveItemAccount } from "@/lib/masters/itemService";
import { mastersErrorResponse } from "@/lib/masters/http";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return NextResponse.json({ error: "Item not found", code: "ITEM_NOT_FOUND" }, { status: 404 });
    }
    const item = await ItemMaster.findOne({ _id: id, tenantId: ctx.tenantId }).lean();
    if (!item) {
      return NextResponse.json({ error: "Item not found", code: "ITEM_NOT_FOUND" }, { status: 404 });
    }

    const slotParam = req.nextUrl.searchParams.get("accountSlot") as ItemAccountSlot | null;
    const resolvedAccount =
      slotParam && (ITEM_ACCOUNT_SLOTS as readonly string[]).includes(slotParam)
        ? await resolveItemAccount(ctx.tenantId, item as any, slotParam)
        : undefined;

    return NextResponse.json({ success: true, item, ...(resolvedAccount ? { resolvedAccount } : {}) });
  } catch (err) {
    return mastersErrorResponse(err);
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return NextResponse.json({ error: "Item not found", code: "ITEM_NOT_FOUND" }, { status: 404 });
    }

    const body = await req.json();
    const $set: Record<string, unknown> = {};
    if (typeof body.name === "string" && body.name.trim()) {
      $set.name = body.name.trim();
      $set.nameNorm = normalizeItemName(body.name);
    }
    for (const key of [
      "kind",
      "uom",
      "tracking",
      "shelfLifeDays",
      "valuation",
      "standardCostMinor",
      "hsnSac",
      "gstRate",
      "cessRate",
      "itcEligible",
      "sale",
      "purchase",
      "manufacture",
      "accounts",
      "categoryId",
      "status",
    ] as const) {
      if (body[key] !== undefined) $set[key] = body[key];
    }

    const updated = await ItemMaster.findOneAndUpdate(
      { _id: id, tenantId: ctx.tenantId },
      { $set },
      { new: true, runValidators: true },
    ).lean();

    if (!updated) {
      return NextResponse.json({ error: "Item not found", code: "ITEM_NOT_FOUND" }, { status: 404 });
    }

    return NextResponse.json({ success: true, item: updated });
  } catch (err) {
    return mastersErrorResponse(err);
  }
}

