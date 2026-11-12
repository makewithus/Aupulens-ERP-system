export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Invoice from "@/models/finance/Invoice";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { ownTenantIds } from "@/lib/tenant/foreignCustomer";
import {
  assertTransactionNotLocked,
  lockModuleForMoveType,
  TransactionLockError,
} from "@/lib/accounting/transactionLock";

// D-03b: no middleware role gate covers /api/accounting, so the handlers restrict themselves to finance.
const ROLES = ["finance", "admin", "master-admin"];

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!ROLES.includes(session.user.role as string)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const user = session.user as any;
    const tenantIdGuard = requireTenantId(session);

    if (tenantIdGuard) return tenantIdGuard;

    const tenantId = user.tenantId;

    await connectDB();
    const { id } = await params;

    // D3: an older record may hold another workspace's partner id; never populate it.
    const invoice = await Invoice.findOne({
          _id: id,
          tenantId,
        }).populate({ path: "partnerId", match: { tenantId: { $in: ownTenantIds(tenantId) } } }).lean();

    if (!invoice) {
      return NextResponse.json({ error: "Invoice not found" }, { status: 404 });
    }

    return NextResponse.json(invoice);
  } catch (error: any) {
    console.error("Error fetching invoice:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// D-03b: retired. It let any role edit amounts and post to the ledger without a period lock or transaction, and no
// screen called it. Invoices are edited and paid through /api/finance/invoices/[id], bills through /api/finance/bills/[id].
export async function PATCH() {
  return NextResponse.json(
    { error: "This endpoint has been retired. Use /api/finance/invoices/[id] (customer invoices) or /api/finance/bills/[id] (vendor bills)." },
    { status: 410 },
  );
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
    if (!ROLES.includes(session.user.role as string)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const user = session.user as any;
    const tenantIdGuard = requireTenantId(session);

    if (tenantIdGuard) return tenantIdGuard;

    const tenantId = user.tenantId;

    await connectDB();
    const { id } = await params;

    const invoice = await Invoice.findOne({ _id: id, tenantId });
    if (!invoice) {
      return NextResponse.json({ error: "Invoice not found" }, { status: 404 });
    }

    // D2 (as MA-4 on /api/finance/invoices): vendor bills are deleted only through the bills API.
    if (invoice.moveType === "in_invoice") {
      return NextResponse.json({ error: "Delete vendor bills through /api/finance/bills/[id]." }, { status: 400 });
    }

    if (invoice.state !== DOCUMENT_STATUS.DRAFT) {
      return NextResponse.json(
        { error: "Only draft invoices can be deleted." },
        { status: 400 },
      );
    }

    try {
      await assertTransactionNotLocked(tenantId, lockModuleForMoveType(invoice.moveType), invoice.invoiceDate);
    } catch (lockError) {
      if (lockError instanceof TransactionLockError) {
        return NextResponse.json({ error: lockError.message }, { status: 403 });
      }
      throw lockError;
    }

    await Invoice.deleteOne({ _id: id, tenantId });

    return NextResponse.json({ message: "Invoice deleted successfully" });
  } catch (error: any) {
    console.error("Error deleting invoice:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
