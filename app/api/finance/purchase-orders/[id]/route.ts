import Product from "@/models/inventory/Product";
import Vendor from "@/models/admin/Vendor";
import Party from "@/models/shared/Party";
import { loadDocParties } from "@/lib/accounting/journalParties";
import { rejectForeignCustomer, rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { KernelError, transition, translateLegacyTransition, type KernelActor } from "@/lib/kernel";
import { kernelErrorResponse, readIdempotencyKey, withLegacyDeprecationHeaders } from "@/lib/kernel/http";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    await connectDB();

    const order = await PurchaseOrder.findOne({ _id: id, tenantId })
      .populate("orderLines.productId", "header.name tab_general_information")
      .lean();

    if (!order) {
      return NextResponse.json({ error: "Purchase Order not found" }, { status: 404 });
    }

    await loadDocParties([order], tenantId);
    return NextResponse.json({ item: order });
  } catch (error: any) {
    console.error("Error fetching purchase order detail:", error);
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 },
    );
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    const body = await req.json();
    await connectDB();
    const foreignPartner = await rejectForeignCustomer(body.partnerId, tenantId);
    if (foreignPartner) return foreignPartner;
    const foreignRef = await rejectForeignRecords([[Product, (body.orderLines ?? []).map((l: any) => l.productId)], [Vendor, [body.partnerId]], [Party, [body.partnerId]]], tenantId);
    if (foreignRef) return foreignRef;

    const existing = await PurchaseOrder.findOne({ _id: id, tenantId });
    if (!existing) {
      return NextResponse.json({ error: "Purchase Order not found" }, { status: 404 });
    }

    // Don't allow edits on closed/cancelled/posted orders unless specifically changing state
    if (existing.status === DOCUMENT_STATUS.POSTED && body.status !== DOCUMENT_STATUS.CANCELLED) {
      return NextResponse.json(
        { error: "Approved or Posted Purchase Orders cannot be modified" },
        { status: 400 },
      );
    }

    // C-22: received and billed quantities come only from goods receipts and matched bills.
    for (const key of Object.keys(body)) if (/(receivedQty|billedQty)$/.test(key)) delete body[key];
    if (Array.isArray(body.orderLines)) {
      body.orderLines = body.orderLines.map((line: any) => {
        const productId = String(line.productId?._id ?? line.productId);
        const prior =
          existing.orderLines.find((l: any) => line._id && String(l._id) === String(line._id)) ??
          existing.orderLines.find((l) => String(l.productId) === productId);
        return { ...line, receivedQty: prior?.receivedQty ?? 0, billedQty: prior?.billedQty ?? 0 };
      });
    }

    // Recalculate totals if orderLines change
    if (body.orderLines) {
      const amountUntaxed = body.orderLines.reduce((sum: number, line: any) => {
        const lineQty = Number(line.productQty) || 0;
        const linePrice = Number(line.priceUnit) || 0;
        const lineSubtotal = Number((lineQty * linePrice).toFixed(2));
        line.priceSubtotal = lineSubtotal;
        return sum + lineSubtotal;
      }, 0);

      body.totals = {
        amountUntaxed,
        amountTax: Number((amountUntaxed * 0.18).toFixed(2)),
        amountTotal: Number((amountUntaxed * 1.18).toFixed(2)),
      };
    }

    const targetStatus = typeof body.status === "string" ? body.status : undefined;
    const transitionReason = typeof body.reason === "string" ? body.reason : undefined;
    const isStatusTransition = targetStatus !== undefined && targetStatus !== existing.status;

    // Strip state keys before any field update so status never writes outside the kernel.
    delete body.status;
    delete body.state;
    delete body.reason;

    if (isStatusTransition) {
      const { action } = translateLegacyTransition("purchase.order", existing.status, targetStatus);
      if (Object.keys(body).length > 0) {
        await PurchaseOrder.findOneAndUpdate({ _id: id, tenantId }, { $set: body }, { new: true });
      }
      const user = session.user as Record<string, any>;
      const actor: KernelActor = {
        kind: "user",
        id: String(user.id ?? user._id ?? user.email ?? tenantId),
        role: typeof user.role === "string" ? user.role : undefined,
        name: typeof user.name === "string" ? user.name : undefined,
      };
      const res = await transition({
        tenantId,
        docType: "purchase.order",
        docId: id,
        action,
        actor,
        idempotencyKey: readIdempotencyKey(req, true),
        reason: transitionReason,
      });
      const populated = await PurchaseOrder.findOne({ _id: id, tenantId })
        .populate("orderLines.productId", "header.name")
        .lean();
      if (populated) await loadDocParties([populated], tenantId);
      return withLegacyDeprecationHeaders(
        NextResponse.json({ item: populated ?? res.doc }),
        "purchase.order",
        id,
        action,
      );
    }

    const order = await PurchaseOrder.findOneAndUpdate(
      { _id: id, tenantId },
      { $set: body },
      { new: true },
    )
      .populate("orderLines.productId", "header.name")
      .lean();
    if (order) await loadDocParties([order], tenantId);

    return NextResponse.json({ item: order });
  } catch (error: any) {
    if (error instanceof KernelError) return kernelErrorResponse(error);
    console.error("Error updating purchase order:", error);
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 },
    );
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    await connectDB();

    const existing = await PurchaseOrder.findOne({ _id: id, tenantId });
    if (!existing) {
      return NextResponse.json({ error: "Purchase Order not found" }, { status: 404 });
    }

    if (existing.status !== DOCUMENT_STATUS.DRAFT && existing.status !== DOCUMENT_STATUS.CANCELLED) {
      return NextResponse.json(
        { error: "Only draft or cancelled purchase orders can be deleted" },
        { status: 400 },
      );
    }

    await PurchaseOrder.findOneAndDelete({ _id: id, tenantId });

    return NextResponse.json({ success: true });
  } catch (error: any) {
    console.error("Error deleting purchase order:", error);
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 },
    );
  }
}
