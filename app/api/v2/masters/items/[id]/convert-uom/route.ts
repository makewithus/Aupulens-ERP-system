import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import ItemMaster from "@/models/shared/ItemMaster";
import { requireKernelSession } from "@/lib/kernel/http";
import { convertQuantity } from "@/lib/masters/itemService";
import { mastersErrorResponse } from "@/lib/masters/http";

/**
 * PLT-03: POST /api/v2/masters/items/:id/convert-uom — converts quantities across an item's declared UoM graph.
 */
export async function POST(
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

    const item = await ItemMaster.findOne({ _id: id, tenantId: ctx.tenantId }, "uom").lean();
    if (!item) {
      return NextResponse.json({ error: "Item not found", code: "ITEM_NOT_FOUND" }, { status: 404 });
    }

    const body = await req.json();
    const res = convertQuantity(
      item.uom,
      Number(body?.quantity),
      String(body?.fromUom ?? ""),
      String(body?.toUom ?? item.uom.base),
    );
    return NextResponse.json({ success: true, ...res });
  } catch (err) {
    return mastersErrorResponse(err);
  }
}

