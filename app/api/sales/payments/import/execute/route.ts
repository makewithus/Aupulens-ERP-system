import { NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Payment from "@/models/sales/Payment";
import Account from "@/models/finance/Account";
import { generatePaymentNumber } from "@/lib/sales/paymentNumbering";
import { validateAllocations, validateAllocationAmounts, applyAllocationsToInvoices } from "@/lib/sales/paymentAllocation";
import { normalizeCurrency } from "@/lib/accounting/fxRate";
import { postCustomerPaymentJournal } from "@/lib/accounting/payments";
import { reversePostedJournals } from "@/lib/accounting/posting";
import { PAYMENT_STATUS, PAYMENT_TYPE, SALES_INVOICE_STATUS } from "@/lib/constants/statuses";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import * as xlsx from "xlsx";
import { validateSpreadsheetFile } from "@/lib/utils/fileValidation";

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
    const autoGenerateNumbers = formData.get("autoGenerateNumbers") !== "false";

    if (!file || !mappingStr) {
      return NextResponse.json({ success: false, message: "Missing file or mapping" }, { status: 400 });
    }

    const fileError = validateSpreadsheetFile(file);
    if (fileError) return NextResponse.json({ error: fileError }, { status: 400 });

    const mapping = JSON.parse(mappingStr) as Record<string, string>;
    const bytes = await file.arrayBuffer();
    // raw:false — prevents date columns from arriving as raw Excel serial
    // numbers that `new Date()` would misread.
    const workbook = xlsx.read(Buffer.from(bytes), { type: "buffer" });
    const rows = xlsx.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { raw: false }) as any[];

    let imported = 0;
    let skipped = 0;
    const errors: { row: number; message: string }[] = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNumber = i + 2; // +1 for header row, +1 for 1-indexing
      const get = (key: string) => (mapping[key] ? row[mapping[key]] : undefined);

      const customerName = get("customerName");
      const dateRaw = get("date");
      const paymentAmountRaw = get("paymentAmount");

      if (!customerName) {
        errors.push({ row: rowNumber, message: "Customer Name is required" });
        skipped++;
        continue;
      }
      const paymentAmount = Number(paymentAmountRaw);
      if (!paymentAmount || paymentAmount <= 0) {
        errors.push({ row: rowNumber, message: "Payment Amount is required and must be greater than 0" });
        skipped++;
        continue;
      }

      const customer = await Customer.findOne({
        tenantId,
        $or: [{ "header.displayName": String(customerName).trim() }, { "header.name": String(customerName).trim() }],
      });
      if (!customer) {
        errors.push({ row: rowNumber, message: `Customer "${customerName}" not found — create the customer first` });
        skipped++;
        continue;
      }

      const bankCharges = Number(get("bankCharges")) || 0;
      const mode = get("mode") || "Cash";
      const reference = get("reference");
      const notes = get("notes");

      let depositToAccountId: any = undefined;
      const depositToName = get("depositTo");
      if (depositToName) {
        const account = await Account.findOne({
          tenantId,
          $or: [
            { accountName: String(depositToName).trim() },
            { name: String(depositToName).trim() },
            { accountCode: String(depositToName).trim() },
            { code: String(depositToName).trim() },
          ],
        });
        if (account) depositToAccountId = account._id;
        // Not found is fine for import: depositToAccountId is optional at the schema level.
      }

      let paymentNumber: string | undefined = autoGenerateNumbers ? undefined : get("paymentNumber");
      if (!paymentNumber) {
        const generated = await generatePaymentNumber(tenantId);
        paymentNumber = generated.number;
      }

      const paymentDate = dateRaw ? new Date(dateRaw) : new Date();
      const invoiceNumber = get("invoiceNumber");

      try {
        let invoice = null;
        if (invoiceNumber) {
          invoice = await (SalesInvoice as any).findOne({
            tenantId,
            number: String(invoiceNumber).trim(),
            customerId: customer._id,
          });
        }

        if (invoice) {
          // COR-01: the file's amount is what reached the bank; the charges were also paid by the customer.
          const settled = Number((paymentAmount + bankCharges).toFixed(2));
          const allocations = [{ invoiceId: String(invoice._id), amount: settled }];
          let unusedAmount: number;
          try {
            unusedAmount = validateAllocations(allocations, paymentAmount, bankCharges, 0);
          } catch (e: any) {
            errors.push({ row: rowNumber, message: e.message });
            skipped++;
            continue;
          }

          const fields = {
            tenantId,
            customerId: customer._id,
            paymentNumber,
            paymentDate,
            amountReceived: paymentAmount,
            bankCharges,
            mode,
            depositToAccountId,
            reference,
            taxDeducted: false,
            tdsAmount: 0,
            allocations,
            unusedAmount,
            status: PAYMENT_STATUS.PAID,
            paymentType: PAYMENT_TYPE.INVOICE_PAYMENT,
            notes,
          };

          // PAY-IMP (Phase 2): same rules as POST /api/sales/payments (C-46). The invoice is re-read inside one
          // transaction, a draft/cancelled invoice or an amount above its outstanding balance refuses the row, and
          // Payment, receipt journal and invoice row commit or roll back together.
          let created: any = null;
          let transactional = false;
          try {
            await runFinancialTransaction(async (tx) => {
              transactional = !!tx;
              const txSession = tx?.session ?? null;
              const current: any = await (SalesInvoice as any).findOne({ _id: invoice._id, tenantId }, null, { session: txSession }).lean();
              if (!current || current.status === SALES_INVOICE_STATUS.DRAFT || current.status === SALES_INVOICE_STATUS.CANCELLED) {
                throw new Error(`Invoice ${invoice.number} is ${current?.status ?? "missing"} and cannot receive a payment.`);
              }
              // COR-18: the import file has no exchange rate, so foreign money goes through Payments.
              if (normalizeCurrency(current.currencyId) !== "INR") throw new Error(`Invoice ${invoice.number} is in ${current.currencyId}. Record this payment in Payments, with its exchange rate.`);
              validateAllocationAmounts(allocations, [current]);
              const payment = tx ? (await Payment.create([fields], { session: txSession }))[0] : await Payment.create(fields);
              created = payment;
              await postCustomerPaymentJournal({
                payment,
                tenantId,
                createdBy: session.user.id,
                current: { allocatedTotal: settled, unusedAmount, bankCharges, tdsAmount: 0 },
                invoiceNumbers: [invoice.number],
                tx,
              });
              await payment.save(tx ? { session: txSession } : {});
              await applyAllocationsToInvoices({ tenantId, paymentId: String(payment._id), paymentNumber, paymentDate, mode, allocations, tx });
            });
          } catch (postingError: any) {
            // shortcut: standalone dev mongod has no transactions; undo by hand there (production refuses with 503).
            if (!transactional && created) {
              if (created.journalEntryIds?.length) {
                await reversePostedJournals(tenantId, created.journalEntryIds, {
                  ref: `Rollback failed payment import ${created.paymentNumber || created._id}`,
                  createdBy: session.user.id,
                });
              }
              await Payment.deleteOne({ _id: created._id, tenantId });
            }
            errors.push({ row: rowNumber, message: postingError.message });
            skipped++;
            continue;
          }
        } else {
          // No invoice number given or invoice not found: still a real
          // recorded payment — the money was received, just not yet applied.
          const unallocatedFields = {
            tenantId,
            customerId: customer._id,
            paymentNumber,
            paymentDate,
            amountReceived: paymentAmount,
            bankCharges,
            mode,
            depositToAccountId,
            reference,
            taxDeducted: false,
            tdsAmount: 0,
            allocations: [],
            unusedAmount: Number((paymentAmount + bankCharges).toFixed(2)),
            status: PAYMENT_STATUS.PAID,
            paymentType: PAYMENT_TYPE.INVOICE_PAYMENT,
            notes,
          };
          let unallocatedCreated: any = null;
          let unallocatedTransactional = false;
          try {
            await runFinancialTransaction(async (tx) => {
              unallocatedTransactional = !!tx;
              const txSession = tx?.session ?? null;
              const payment = tx ? (await Payment.create([unallocatedFields], { session: txSession }))[0] : await Payment.create(unallocatedFields);
              unallocatedCreated = payment;
              await postCustomerPaymentJournal({
                payment,
                tenantId,
                createdBy: session.user.id,
                current: { allocatedTotal: 0, unusedAmount: unallocatedFields.unusedAmount, bankCharges, tdsAmount: 0 },
                tx,
              });
              await payment.save(tx ? { session: txSession } : {});
            });
          } catch (postingError: any) {
            if (!unallocatedTransactional && unallocatedCreated) {
              if (unallocatedCreated.journalEntryIds?.length) {
                await reversePostedJournals(tenantId, unallocatedCreated.journalEntryIds, {
                  ref: `Rollback failed payment import ${unallocatedCreated.paymentNumber || unallocatedCreated._id}`,
                  createdBy: session.user.id,
                });
              }
              await Payment.deleteOne({ _id: unallocatedCreated._id, tenantId });
            }
            errors.push({ row: rowNumber, message: postingError.message });
            skipped++;
            continue;
          }
        }
        imported++;
      } catch (e: any) {
        errors.push({ row: rowNumber, message: e.message || "Failed to import row" });
        skipped++;
      }
    }

    return NextResponse.json({ success: true, imported, skipped, errors });
  } catch (error: any) {
    console.error("Payments Import Execution Error:", error);
    return NextResponse.json({ success: false, message: "Internal server error" }, { status: 500 });
  }
}
