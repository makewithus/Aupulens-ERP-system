import { auth } from "@/auth";
import { redirect } from "next/navigation";
import QRCode from "qrcode";
import connectDB from "@/lib/db";
import Invoice from "@/models/finance/Invoice";
import Customer from "@/models/sales/Customer";
import Organization from "@/models/admin/Organization";
import BankAccount from "@/models/finance/BankAccount";
import { BANK_ACCOUNT_TYPE } from "@/lib/constants/statuses";
import { buildUpiUri } from "@/lib/invoiceTemplates/helpers";
import { InvoiceTemplate } from "@/components/accounting/InvoiceTemplate";
import { PrintToolbar } from "@/components/accounting/PrintToolbar";

export default async function InvoicePrintPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await auth();
  const tenantId = session?.user?.tenantId;
  if (!tenantId) redirect("/auth/sales");

  await connectDB();
  const { id } = await params;

  const [invoice, organization, primaryBank] = await Promise.all([
    Invoice.findOne({ _id: id, tenantId }).populate("partnerId").lean<any>(),
    Organization.findOne({ subdomain: tenantId }).lean<any>(),
    BankAccount.findOne({ tenantId, isPrimary: true, accountType: BANK_ACCOUNT_TYPE.BANK }).lean<any>(),
  ]);

  if (!invoice) {
    return (
      <div className="flex h-screen items-center justify-center">
        <div className="text-xl text-red-500">Invoice Not Found</div>
      </div>
    );
  }

  const data = JSON.parse(JSON.stringify(invoice));
  const settings = organization?.settings ?? {};
  const company = {
    name: organization?.name,
    address: [settings.addressLine1, settings.addressLine2, settings.city, settings.state, settings.pincode].filter(Boolean).join(", "),
    gstin: settings.gstin,
  };
  // Our bank belongs on what customers pay us, not on a vendor's bill. UPI collects rupees only.
  const bank = invoice.moveType === "out_invoice" && primaryBank
    ? { accountName: primaryBank.accountName, bankName: primaryBank.bankName, accountNumber: primaryBank.accountNumber, ifsc: primaryBank.ifsc }
    : null;
  const due = Number(invoice.amountResidual) || 0;
  const upiUri = bank && due > 0 && (invoice.currencyId || "INR") === "INR"
    ? buildUpiUri(company.name ?? "", primaryBank.upiId, due, `Invoice ${invoice.name}`, id)
    : null;
  const upiQrDataUrl = upiUri ? await QRCode.toDataURL(upiUri, { margin: 1, width: 200 }) : null;

  return (
    <div className="min-h-screen bg-gray-100 print:bg-white">
      {/* Toolbar - Hidden when printing */}
      <div className="bg-white p-4 shadow mb-8 print:hidden flex justify-between items-center container mx-auto rounded-b-lg">
        <div className="font-bold text-lg">Invoice Preview</div>
        <div className="space-x-4">
          <PrintToolbar />
        </div>
      </div>

      <div className="container mx-auto print:max-w-none print:w-full print:mx-0">
        <InvoiceTemplate data={data} company={company} bank={bank} upiQrDataUrl={upiQrDataUrl} />
      </div>
    </div>
  );
}
