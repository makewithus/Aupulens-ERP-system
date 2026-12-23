import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import EInvoice from "@/models/sales/EInvoice";
import EinvoiceGspCredential from "@/models/sales/EinvoiceGspCredential";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Organization from "@/models/admin/Organization";
import { inr } from "@/lib/accounting/fxRate";
import { businessDate } from "@/lib/accounting/reportDate";
import { decrypt } from "@/lib/crypto";
import { getGspService, GSP_NOT_CONNECTED_MESSAGE, isGspAvailable } from "@/lib/einvoice/gspService";
import { isStubIrn } from "@/lib/einvoice/irn";
import { GSP_CONNECTION_STATUS, EINVOICE_STATUS } from "@/lib/constants/statuses";

export async function POST(request: NextRequest, { params }: { params: Promise<{ invoiceId: string }> }) {
  try {
    const session = await auth();
    if (!session?.user?.tenantId) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    await connectDB();
    const tenantId = session.user.tenantId;
    const { invoiceId } = await params;

    const invoice = await (SalesInvoice as any).findOne({ _id: invoiceId, tenantId }).lean();
    if (!invoice) {
      return NextResponse.json({ success: false, message: "Invoice not found" }, { status: 404 });
    }

    const existing = await EInvoice.findOne({ tenantId, invoiceId });
    if (existing?.status === EINVOICE_STATUS.SUCCESS && existing?.irn && !isStubIrn(existing.irn)) {
      return NextResponse.json(
        {
          success: true,
          message: "E-invoice IRN already generated for this invoice",
          data: existing,
          alreadyGenerated: true,
        },
        { status: 200 },
      );
    }

    if (!isGspAvailable()) {
      return NextResponse.json({ success: false, code: "GSP_NOT_CONNECTED", message: GSP_NOT_CONNECTED_MESSAGE }, { status: 422 });
    }
    const credential = await EinvoiceGspCredential.findOne({
      tenantId,
      status: GSP_CONNECTION_STATUS.CONNECTED,
    });
    if (!credential) {
      return NextResponse.json(
        { success: false, message: "Connect to the E-Invoicing portal before generating an e-invoice" },
        { status: 422 },
      );
    }

    const org = await Organization.findOne({ subdomain: tenantId }, "settings.gstin").lean<any>();
    const result = await getGspService().generateEinvoice(
      { provider: credential.provider, username: credential.username, password: decrypt(credential.encryptedPassword) },
      {
        docId: String(invoice._id),
        invoiceNumber: invoice.number,
        invoiceDate: businessDate(invoice.invoiceDate),
        sellerGstin: invoice.companyGstin || org?.settings?.gstin,
        buyerGstin: invoice.customerGstin,
        totalAmount: inr(invoice, invoice.totalAmount),
        taxAmount: inr(invoice, (invoice.taxes?.gstBreakup ?? []).reduce((s: number, g: any) => s + Number(g.amount || 0), 0)),
      },
    );

    // Only a response that carries an IRN is a generated e-invoice.
    const ok = result.ok && Boolean(result.irn);
    const errorMessage = ok ? null : result.error || "The GSP returned no IRN.";
    const update = {
      tenantId,
      invoiceId,
      amount: (invoice as any).totalAmount,
      status: ok ? EINVOICE_STATUS.SUCCESS : EINVOICE_STATUS.FAILED,
      irn: ok ? result.irn : null,
      ackNo: ok ? result.ackNo : null,
      ackDate: ok ? result.ackDate : null,
      errorMessage,
      createdBy: session.user.id,
    };

    const record = existing
      ? await EInvoice.findOneAndUpdate({ _id: existing._id, tenantId }, update, { new: true })
      : await EInvoice.create(update);

    if (ok) {
      await (SalesInvoice as any).updateOne({ _id: invoiceId, tenantId }, { $set: { eInvoice: true, "einvoice.status": "generated", "einvoice.irn": result.irn, "einvoice.ackNo": result.ackNo, "einvoice.ackDate": result.ackDate?.toISOString() } });
    }

    return NextResponse.json(
      { success: ok, message: errorMessage ?? undefined, data: record },
      { status: ok ? 200 : 422 },
    );
  } catch (error: any) {
    console.error("E-Invoice generate POST error:", error);
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}
