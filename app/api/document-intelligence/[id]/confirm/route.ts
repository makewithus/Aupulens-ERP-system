import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import ExtractedDocument from "@/models/ai/ExtractedDocument";
import "@/models/finance/Invoice";
import "@/models/sales/Customer";
import { coerceVendorBill, DOC_INTEL_STATUS } from "@/lib/docIntel/extractionSchemas";
import { createDraftBill } from "@/lib/docIntel/billCreate";
import { PaymentValidationError } from "@/lib/accounting/fxRate";
import { isDocKind } from "@/lib/docIntel/docKinds";

// POST /api/document-intelligence/[id]/confirm — create a DRAFT vendor bill from
// the (possibly edited) extraction. Idempotent: a document already confirmed is
// refused so a double-click can't create two bills.
export async function POST(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const session = await auth();
  if (!session?.user?.tenantId || !session.user.id) return NextResponse.json({ success: false }, { status: 401 });

  await dbConnect();
  const doc = await ExtractedDocument.findOne({ _id: id, tenantId: session.user.tenantId });
  if (!doc) return NextResponse.json({ success: false }, { status: 404 });
  if (doc.status === DOC_INTEL_STATUS.CONFIRMED) {
    return NextResponse.json({ success: false, message: "Already confirmed.", createdRecordId: doc.createdRecordId }, { status: 409 });
  }

  // PLT-12: new docKinds become a create_doc proposal (Inbox), never a vendor bill.
  if (isDocKind(doc.docType)) {
    return NextResponse.json({ success: false, message: "This document is handled through its proposal in the Inbox." }, { status: 409 });
  }

  const extraction = coerceVendorBill(doc.extraction as Record<string, unknown>);
  if (!extraction.vendorName && !extraction.vendorGstin) {
    return NextResponse.json({ success: false, message: "Enter the vendor name or GSTIN before confirming." }, { status: 422 });
  }

  // C-43: claim the document atomically (unchanged since it was read and validated) before creating the bill,
  // so simultaneous confirms create one bill; the losers get the same 409 as a later double-click.
  const claimed = await ExtractedDocument.updateOne(
    { _id: doc._id, tenantId: session.user.tenantId, status: doc.status, updatedAt: doc.updatedAt },
    { $set: { status: DOC_INTEL_STATUS.CONFIRMED } },
  );
  if (claimed.modifiedCount !== 1) {
    return NextResponse.json({ success: false, message: "This document is being confirmed or was changed. Reload it." }, { status: 409 });
  }

  let result;
  try {
    result = await createDraftBill(extraction, { tenantId: session.user.tenantId, userId: session.user.id });
  } catch (error) {
    await ExtractedDocument.updateOne({ _id: doc._id, tenantId: session.user.tenantId }, { $set: { status: doc.status } });
    if (error instanceof PaymentValidationError) return NextResponse.json({ success: false, message: error.message }, { status: 422 });
    throw error;
  }

  await ExtractedDocument.updateOne(
    { _id: doc._id, tenantId: session.user.tenantId },
    { $set: { createdRecordModel: "Invoice", createdRecordId: result.invoiceId } },
  );

  return NextResponse.json({
    success: true,
    data: { invoiceId: result.invoiceId, name: result.name, message: "Draft vendor bill created. Review and post it in Finance." },
  });
}
