import { NextRequest, NextResponse } from "next/server";
import ItemMaster from "@/models/shared/ItemMaster";
import { requireKernelSession } from "@/lib/kernel/http";
import { ensureItemMastersReady, upsertItem } from "@/lib/masters/itemService";
import { mastersErrorResponse } from "@/lib/masters/http";

/**
 * PLT-03: GET & POST /api/v2/masters/items (tenant-scoped unified item master).
 */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    await ensureItemMastersReady();

    const sp = req.nextUrl.searchParams;
    const filter: Record<string, unknown> = { tenantId: ctx.tenantId };
    if (sp.get("kind")) filter.kind = sp.get("kind")!.trim();
    if (sp.get("hsnSac")) filter.hsnSac = sp.get("hsnSac")!.trim();
    if (sp.get("status")) filter.status = sp.get("status")!.trim();

    const limitRaw = Number(sp.get("limit") ?? 50);
    const skipRaw = Number(sp.get("skip") ?? 0);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 200) : 50;
    const skip = Number.isFinite(skipRaw) ? Math.max(Math.trunc(skipRaw), 0) : 0;

    const items = await ItemMaster.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean();
    const total = await ItemMaster.countDocuments(filter);

    return NextResponse.json({ success: true, items, total, limit, skip });
  } catch (err) {
    return mastersErrorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;

    const body = await req.json();
    const res = await upsertItem({
      tenantId: ctx.tenantId,
      code: body?.code,
      name: body?.name,
      kind: body?.kind,
      uom: body?.uom,
      tracking: body?.tracking,
      shelfLifeDays: body?.shelfLifeDays,
      valuation: body?.valuation,
      standardCostMinor: body?.standardCostMinor,
      hsnSac: body?.hsnSac,
      gstRate: body?.gstRate,
      cessRate: body?.cessRate,
      itcEligible: body?.itcEligible,
      sale: body?.sale,
      purchase: body?.purchase,
      manufacture: body?.manufacture,
      accounts: body?.accounts,
      categoryId: body?.categoryId,
      status: body?.status,
    });

    return NextResponse.json(
      { success: true, item: res.item, created: res.created },
      { status: res.created ? 201 : 200 },
    );
  } catch (err) {
    return mastersErrorResponse(err);
  }
}

