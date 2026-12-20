import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import CustomsEntry from "@/models/logistics/CustomsEntry";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { assertLogisticsEnabled, LogisticsKernelError } from "@/lib/logistics/logisticsKernel";
import { getNextSequenceAtLeast } from "@/lib/sales/invoiceNumbering";

/** LOG-05: GET /api/v2/logistics/customs */
export const GET = withApiRoute(
  { roles: ["admin", "inventory", "manufacturing", "manager", "accountant", "auditor"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    try {
      await assertLogisticsEnabled(ctx.tenantId);
    } catch (err) {
      if (err instanceof LogisticsKernelError) return NextResponse.json({ success: false, error: err.code, message: err.message }, { status: err.status });
      throw err;
    }
    const sp = (req.nextUrl ?? new URL(req.url)).searchParams;
    const state = sp.get("state");
    const query: Record<string, unknown> = { tenantId: ctx.tenantId };
    if (state) query.state = state;
    const items = await CustomsEntry.find(query).sort({ createdAt: -1 }).limit(100).lean();
    return NextResponse.json({ success: true, items });
  },
);

/** LOG-05: POST /api/v2/logistics/customs — Create draft Bill of Entry / Shipping Bill. */
export const POST = withApiRoute(
  { roles: ["admin", "inventory", "manufacturing", "manager", "accountant"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    try {
      await assertLogisticsEnabled(ctx.tenantId);
    } catch (err) {
      if (err instanceof LogisticsKernelError) return NextResponse.json({ success: false, error: err.code, message: err.message }, { status: err.status });
      throw err;
    }
    const body = await req.json().catch(() => ({}));
    if (!body?.customsOffice) {
      return NextResponse.json({ success: false, error: "MISSING_FIELDS", message: "customsOffice is required." }, { status: 400 });
    }
    const seq = await getNextSequenceAtLeast(ctx.tenantId, "logistics_customs_entry", 1);
    const entryNumber = body.entryNumber ? String(body.entryNumber) : `BOE-${String(seq).padStart(5, "0")}`;
    const entry = await CustomsEntry.create({
      tenantId: ctx.tenantId,
      entryNumber,
      declarationType: body.declarationType ?? "import",
      ...(body.shipmentId ? { shipmentId: body.shipmentId } : {}),
      ...(body.transferId ? { transferId: body.transferId } : {}),
      ...(body.customsAuthorityPartyId ? { customsAuthorityPartyId: body.customsAuthorityPartyId } : {}),
      customsOffice: String(body.customsOffice),
      portCode: body.portCode,
      country: body.country ?? "IN",
      currency: body.currency ?? "INR",
      assessableValueMinor: Math.max(0, Math.round(Number(body.assessableValueMinor ?? 0))),
      bcdMinor: Math.max(0, Math.round(Number(body.bcdMinor ?? 0))),
      swsMinor: Math.max(0, Math.round(Number(body.swsMinor ?? 0))),
      igstMinor: Math.max(0, Math.round(Number(body.igstMinor ?? 0))),
      items: Array.isArray(body.items) ? body.items : [],
      state: "draft",
    });
    return NextResponse.json({ success: true, entry }, { status: 201 });
  },
);

