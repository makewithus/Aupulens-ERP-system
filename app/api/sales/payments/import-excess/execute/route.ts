import { NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Payment from "@/models/sales/Payment";
import { applyAllocationsToInvoices, validateAllocationAmounts } from "@/lib/sales/paymentAllocation";
import { normalizeCurrency } from "@/lib/accounting/fxRate";
import { postCustomerPaymentJournal } from "@/lib/accounting/payments";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { SALES_INVOICE_STATUS } from "@/lib/constants/statuses";
import * as xlsx from "xlsx";
import { validateSpreadsheetFile } from "@/lib/utils/fileValidation";

// Applies previously-recorded excess/unused payment amounts to invoices.
// Core rule (spec §7.7): the target invoice must not be in Draft or Paid
// status — only Saved / Partially Paid / Overdue invoices can receive an
// applied excess payment.
export async function POST(request: Request) {
  try {
    const session = await auth();
    if (!session?.user?.tenantId) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }
    await connectDB();
    const tenantId = session.user.tenantId;

    const formData = await request.formData();
    const file = formData.get("file") as File;
    const mappingStr = formData.get("mapping") as string;

    if (!file || !mappingStr) {
      return NextResponse.json({ success: false, message: "Missing file or mapping" }, { status: 400 });
    }

    const fileError = validateSpreadsheetFile(file);
    if (fileError) return NextResponse.json({ error: fileError }, { status: 400 });

    const mapping = JSON.parse(mappingStr) as Record<string, string>;
    const bytes = await file.arrayBuffer();
    const workbook = xlsx.read(Buffer.from(bytes), { type: "buffer" });
    const rows = xlsx.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { raw: false }) as any[];

    let imported = 0;
    let skipped = 0;
    const errors: { row: number; reason: string }[] = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNumber = i + 2;
      const get = (key: string) => (mapping[key] ? row[mapping[key]] : undefined);

      const customerName = get("customerName");
      const paymentNumber = get("paymentNumber");
      const invoiceNumber = get("invoiceNumber");
      const amountRaw = get("amount");

      const amount = Number(amountRaw);
      if (!amount || amount <= 0) {
        errors.push({ row: rowNumber, reason: "Amount to Apply is required and must be greater than 0" });
        skipped++;
        continue;
      }
      if (!invoiceNumber) {
        errors.push({ row: rowNumber, reason: "Invoice Number is required" });
        skipped++;
        continue;
      }
      if (!customerName && !paymentNumber) {
        errors.push({ row: rowNumber, reason: "Either Customer Name or Payment Number is required to identify the source payment" });
        skipped++;
        continue;
      }

      // Resolve the source payment (the one holding existing unused amount).
      let sourcePayment: any = null;
      if (paymentNumber) {
        sourcePayment = await Payment.findOne({ tenantId, paymentNumber: String(paymentNumber).trim() });
        if (!sourcePayment) {
          errors.push({ row: rowNumber, reason: `Payment "${paymentNumber}" not found` });
          skipped++;
          continue;
        }
      } else {
        const customer = await Customer.findOne({
          tenantId,
          $or: [{ "header.displayName": String(customerName).trim() }, { "header.name": String(customerName).trim() }],
        });
        if (!customer) {
          errors.push({ row: rowNumber, reason: `Customer "${customerName}" not found — create the customer first` });
          skipped++;
          continue;
        }
        sourcePayment = await Payment.findOne({ tenantId, customerId: customer._id, unusedAmount: { $gt: 0 } }).sort({
          paymentDate: -1,
        });
        if (!sourcePayment) {
          errors.push({ row: rowNumber, reason: `No payment with unused/excess amount found for customer "${customerName}"` });
          skipped++;
          continue;
        }
      }

      const invoice = await (SalesInvoice as any).findOne({
        tenantId,
        number: String(invoiceNumber).trim(),
        customerId: sourcePayment.customerId,
      });
      if (!invoice) {
        errors.push({ row: rowNumber, reason: `Invoice "${invoiceNumber}" not found for this customer` });
        skipped++;
        continue;
      }

      if (invoice.status === SALES_INVOICE_STATUS.DRAFT || invoice.status === SALES_INVOICE_STATUS.PAID) {
        errors.push({
          row: rowNumber,
          reason: `Invoice "${invoiceNumber}" is in ${invoice.status === SALES_INVOICE_STATUS.DRAFT ? "Draft" : "Paid"} status — excess payments cannot be imported for Draft or Paid invoices`,
        });
        skipped++;
        continue;
      }

      if (sourcePayment.unusedAmount < amount - 0.005) {
        errors.push({
          row: rowNumber,
          reason: `Source payment "${sourcePayment.paymentNumber}" has an unused amount of ${sourcePayment.unusedAmount}, which is less than the requested ${amount}`,
        });
        skipped++;
        continue;
      }

      try {
        // PAY-IMP (Phase 2): one transaction per row. The source payment and the invoice are re-read inside it, the
        // unused amount and the invoice's outstanding balance are re-checked (a cancelled invoice or an amount above
        // what is due refuses the row), and journal, payment and invoice row commit or roll back together.
        await runFinancialTransaction(async (tx) => {
          const txSession = tx?.session ?? null;
          const source: any = tx ? await Payment.findOne({ _id: sourcePayment._id, tenantId }, null, { session: txSession }) : sourcePayment;
          const current: any = await (SalesInvoice as any).findOne({ _id: invoice._id, tenantId }, null, { session: txSession }).lean();
          if (!source || source.unusedAmount < amount - 0.005) throw new Error(`Source payment "${sourcePayment.paymentNumber}" no longer has ${amount} unused.`);
          if (!current || [SALES_INVOICE_STATUS.DRAFT, SALES_INVOICE_STATUS.PAID, SALES_INVOICE_STATUS.CANCELLED].includes(current.status)) {
            throw new Error(`Invoice "${invoiceNumber}" is ${current?.status ?? "missing"} — excess payments cannot be applied to it.`);
          }
          // COR-18: the import file has no exchange rate, so foreign money goes through Payments.
          if (normalizeCurrency(current.currencyId) !== "INR" || normalizeCurrency(source.currencyId) !== "INR") throw new Error(`Invoice "${invoiceNumber}" or payment "${source.paymentNumber}" is in a foreign currency. Edit the payment in Payments instead.`);
          validateAllocationAmounts([{ invoiceId: String(invoice._id), amount }], [current]);

          source.allocations.push({ invoiceId: invoice._id, amount });
          source.unusedAmount = Math.max(0, source.unusedAmount - amount);

          // The reclass entry: applying previously-unused/excess amount to a
          // newly-allocated invoice nets to a clean Dr Customer Advances / Cr
          // AR posting (no new cash line) — the diff against the source payment's
          // last-posted snapshot handles this automatically.
          const newAllocatedTotal = source.allocations.reduce((acc: number, a: any) => acc + (Number(a.amount) || 0), 0);
          await postCustomerPaymentJournal({
            payment: source,
            tenantId,
            createdBy: session.user.id,
            current: {
              allocatedTotal: newAllocatedTotal,
              unusedAmount: source.unusedAmount,
              bankCharges: source.bankCharges,
              tdsAmount: source.tdsAmount,
            },
            invoiceNumbers: [invoice.number],
            tx,
          });
          await source.save(tx ? { session: txSession } : {});
          await applyAllocationsToInvoices({
            tenantId,
            paymentId: String(source._id),
            paymentNumber: source.paymentNumber,
            paymentDate: source.paymentDate,
            mode: source.mode,
            allocations: [{ invoiceId: String(invoice._id), amount }],
            tx,
          });
        });
        imported++;
      } catch (e: any) {
        errors.push({ row: rowNumber, reason: e.message || "Failed to apply excess payment" });
        skipped++;
      }
    }

    return NextResponse.json({ success: true, imported, skipped, errors });
  } catch (error: any) {
    console.error("Applied Excess Payments Import Execution Error:", error);
    return NextResponse.json({ success: false, message: "Internal server error" }, { status: 500 });
  }
}
