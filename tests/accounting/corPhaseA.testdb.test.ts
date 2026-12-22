/**
 * Regression suite for §61.14 Phase A accounting bugs:
 *  - #10 Expense status "submitted" (and "refused") accepted by schema
 *  - #11 Aged reports & cash-flow helpers match typed `accountClass` accounts (no legacy `account_type`)
 *  - #12 GST sales summary excludes draft & cancelled invoices
 *  - #13 Out-of-range posting dates (2019, 2028) refused with 422
 *  - #15 Bill/invoice overpayment refused instead of silently clamped
 *  - #16 checkJournal keeps `header.ref` so H-05 adjustment check runs accurately
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

const T = `cor-phase-a-${new mongoose.Types.ObjectId().toString().slice(-6)}`;
const USER_ID = new mongoose.Types.ObjectId().toString();

vi.mock("@/auth", () => ({
  auth: async () => ({
    user: { id: USER_ID, tenantId: T, role: "admin", email: "admin@test.local", name: "Admin" },
  }),
}));

import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import Expense from "@/models/finance/Expense";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { buildAgedPartnerReport, buildPostedCashFlowTotals } from "@/lib/accounting/reports";
import { buildGstReport } from "@/lib/tax/gstReport";
import { createPostedJournalEntry, checkJournal } from "@/lib/accounting/posting";
import { postInvoicePayment } from "@/lib/accounting/payments";
import { GET as getGstRoute } from "@/app/api/finance/reports/gst/route";
import { POST as checkJournalRoute } from "@/app/api/finance/journal-entries/check/route";
import { POST as createExpenseRoute } from "@/app/api/finance/expenses/route";
import { VOUCHER_TYPE } from "@/lib/constants/statuses";

const MONGO_URI = process.env.MONGODB_URI || "mongodb://127.0.0.1:27183/aupulens_test_cor_phase_a?replicaSet=rs0";

describe("§61.14 Phase A regressions", () => {
  let arAcc: any;
  let apAcc: any;
  let cashAcc: any;
  let revAcc: any;
  let expAcc: any;
  let customer: any;

  beforeAll(async () => {
    process.env.MONGODB_URI = MONGO_URI;
    await connectDB();
    await Promise.all([
      Account.init(),
      Expense.init(),
      Invoice.init(),
      JournalEntry.init(),
      Customer.init(),
      SalesInvoice.init(),
    ]);
  });

  beforeEach(async () => {
    await Promise.all([
      Account.deleteMany({ tenantId: T }),
      Expense.deleteMany({ tenantId: T }),
      Invoice.deleteMany({ tenantId: T }),
      JournalEntry.deleteMany({ tenantId: T }),
      Customer.deleteMany({ tenantId: T }),
      SalesInvoice.deleteMany({ tenantId: T }),
    ]);

    // Typed-class accounts WITHOUT legacy `account_type` (unset directly after insert to simulate new-org typed chart).
    const mk = async (code: string, name: string, accountClass: string, internal_group: string, normal_balance: "debit" | "credit") => {
      const doc = await Account.create({ tenantId: T, code, name, accountClass, internal_group, normal_balance, active: true, isPosting: true });
      await Account.collection.updateOne({ _id: doc._id }, { $unset: { account_type: "" } });
      return doc;
    };

    arAcc = await mk("113010", "Trade Receivables", "trade_receivable", "asset", "debit");
    apAcc = await mk("212010", "Trade Payables", "trade_payable", "liability", "credit");
    cashAcc = await mk("112010", "Cash in Hand", "cash", "asset", "debit");
    revAcc = await mk("411010", "Sales Revenue", "revenue", "income", "credit");
    expAcc = await mk("519010", "Office Expenses", "other_expense", "expense", "debit");
    customer = await Customer.create({ tenantId: T, header: { name: "Acme Buyer" }, createdBy: USER_ID });
  });

  afterAll(async () => {
    await Promise.all([
      Account.deleteMany({ tenantId: T }),
      Expense.deleteMany({ tenantId: T }),
      Invoice.deleteMany({ tenantId: T }),
      JournalEntry.deleteMany({ tenantId: T }),
      Customer.deleteMany({ tenantId: T }),
      SalesInvoice.deleteMany({ tenantId: T }),
    ]);
  });

  it("#10 creates an expense with status 'submitted' instead of returning 500", async () => {
    const req = new NextRequest("http://localhost/api/finance/expenses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        description: "Client lunch",
        category: "Meals",
        total: 1200,
        accountId: String(expAcc._id),
        paidBy: "company",
        status: "submitted",
      }),
    });
    const res = await createExpenseRoute(req);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.expense.status).toBe("submitted");
  });

  it("#11 aged reports and cash-flow totals include typed accountClass accounts even without account_type", async () => {
    await createPostedJournalEntry({
      tenantId: T,
      origin: "manual",
      createdBy: USER_ID,
      voucherType: VOUCHER_TYPE.SALES,
      header: { date: new Date("2026-10-01T00:00:00Z"), journalType: "sale", ref: "INV-1" },
      lineIds: [
        { accountId: arAcc._id, partnerId: customer._id, label: "AR", debit: 1000, credit: 0 },
        { accountId: revAcc._id, label: "Sales", debit: 0, credit: 1000 },
      ],
    });
    await createPostedJournalEntry({
      tenantId: T,
      origin: "manual",
      createdBy: USER_ID,
      voucherType: VOUCHER_TYPE.RECEIPT,
      header: { date: new Date("2026-10-10T00:00:00Z"), journalType: "cash", ref: "RCPT-1" },
      lineIds: [
        { accountId: cashAcc._id, label: "Cash", debit: 400, credit: 0 },
        { accountId: arAcc._id, partnerId: customer._id, label: "AR", debit: 0, credit: 400 },
      ],
    });
    await createPostedJournalEntry({
      tenantId: T,
      origin: "manual",
      createdBy: USER_ID,
      voucherType: VOUCHER_TYPE.PURCHASE,
      header: { date: new Date("2026-10-05T00:00:00Z"), journalType: "purchase", ref: "BILL-1" },
      lineIds: [
        { accountId: expAcc._id, label: "Exp", debit: 300, credit: 0 },
        { accountId: apAcc._id, partnerId: customer._id, label: "AP", debit: 0, credit: 300 },
      ],
    });

    const agedAr = await buildAgedPartnerReport({ tenantId: T, type: "receivable", asOfDate: new Date("2026-11-01T00:00:00Z") });
    const agedAp = await buildAgedPartnerReport({ tenantId: T, type: "payable", asOfDate: new Date("2026-11-01T00:00:00Z") });
    const cf = await buildPostedCashFlowTotals({ tenantId: T });

    expect(agedAr.totals.total).toBe(600);
    expect(agedAp.totals.total).toBe(300);
    expect(cf.inflow).toBe(400);
  });

  it("#12 GST sales summary excludes draft and cancelled invoices", async () => {
    const mkInv = (num: string, status: string, taxableValue: number, taxAmount: number) =>
      SalesInvoice.create({
        tenantId: T,
        number: num,
        customerId: customer._id,
        status,
        invoiceDate: new Date("2026-10-15T00:00:00Z"),
        dueDate: new Date("2026-11-15T00:00:00Z"),
        taxableAmount: taxableValue,
        totalAmount: taxableValue + taxAmount,
        lineItems: [{ name: "Widget", hsn: "4820", qty: 1, unitPrice: taxableValue, taxRate: 18, taxableValue, taxAmount, lineTotal: taxableValue + taxAmount }],
      });
    await mkInv("SI-OK", "saved", 1000, 180);
    await mkInv("SI-CANCEL", "cancelled", 5000, 900);
    await mkInv("SI-DRAFT", "draft", 2000, 360);

    const res = await getGstRoute(new NextRequest("http://localhost/api/finance/reports/gst?dateFrom=2026-10-01&dateTo=2026-10-31"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.totals.taxableValue).toBe(1000);
    expect(body.totals.taxAmount).toBe(180);

    const helperRows = buildGstReport([
      { status: "saved", lineItems: [{ hsn: "4820", taxRate: 18, taxableValue: 100, taxAmount: 18, lineTotal: 118 }] },
      { status: "cancelled", lineItems: [{ hsn: "4820", taxRate: 18, taxableValue: 900, taxAmount: 162, lineTotal: 1062 }] },
    ]);
    expect(helperRows[0].taxableValue).toBe(100);
  });

  it("#13 rejects out-of-open-years posting dates (2019 and 2028)", async () => {
    const postOn = (iso: string) =>
      createPostedJournalEntry({
        tenantId: T,
        origin: "manual",
        createdBy: USER_ID,
        voucherType: VOUCHER_TYPE.JOURNAL,
        header: { date: new Date(iso), journalType: "general", ref: `DT-${iso}` },
        lineIds: [
          { accountId: expAcc._id, label: "Dr", debit: 100, credit: 0 },
          { accountId: cashAcc._id, label: "Cr", debit: 0, credit: 100 },
        ],
      });

    await expect(postOn("2019-06-15T00:00:00Z")).rejects.toMatchObject({ status: 422 });
    await expect(postOn("2028-06-15T00:00:00Z")).rejects.toMatchObject({ status: 422 });
    await expect(postOn("2026-10-15T00:00:00Z")).resolves.toBeTruthy();
  });

  it("#15 refuses overpayment instead of silently clamping to residual", async () => {
    const bill = await Invoice.create({
      tenantId: T,
      name: `BILL-${Date.now()}`,
      partnerId: customer._id,
      moveType: "in_invoice",
      state: "posted",
      invoiceDate: new Date("2026-10-10T00:00:00Z"),
      amountUntaxed: 500,
      amountTax: 0,
      amountTotal: 500,
      amountResidual: 500,
      paymentState: "not_paid",
    });

    await expect(
      postInvoicePayment({
        invoice: bill as any,
        tenantId: T,
        createdBy: USER_ID,
        amount: 750,
        paymentDate: new Date("2026-10-12T00:00:00Z"),
        paymentAccountId: String(cashAcc._id),
      }),
    ).rejects.toThrow(/exceeds|overpay|outstanding/i);
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(0);
  });

  it("#16 checkJournal and /check preserve header.ref for H-05 adjustment check", async () => {
    const resWithoutRef = await checkJournalRoute(
      new NextRequest("http://localhost/api/finance/journal-entries/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          header: { date: "2026-10-15" },
          voucherType: VOUCHER_TYPE.JOURNAL,
          lineIds: [
            { accountId: String(arAcc._id), partnerId: String(customer._id), debit: 100, credit: 0 },
            { accountId: String(revAcc._id), debit: 0, credit: 100 },
          ],
        }),
      }),
    );
    const resWithRef = await checkJournalRoute(
      new NextRequest("http://localhost/api/finance/journal-entries/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          header: { date: "2026-10-15", ref: "Adjustment: opening correction" },
          voucherType: VOUCHER_TYPE.JOURNAL,
          lineIds: [
            { accountId: String(arAcc._id), partnerId: String(customer._id), debit: 100, credit: 0 },
            { accountId: String(revAcc._id), debit: 0, credit: 100 },
          ],
        }),
      }),
    );

    const withoutBody = await resWithoutRef.json();
    const withBody = await resWithRef.json();
    const h05Without = withoutBody.violations.find((v: any) => v.rule === "H-05");
    const h05With = withBody.violations.find((v: any) => v.rule === "H-05");
    expect(h05Without?.fix).toMatch(/mark it as an adjustment/i);
    expect(h05With?.fix ?? "").not.toMatch(/mark it as an adjustment/i);

    // Direct call parity
    const direct = await checkJournal({
      tenantId: T,
      origin: "manual",
      header: { date: "2026-10-15", ref: "Adjustment: opening correction" },
      lineIds: [
        { accountId: String(arAcc._id), partnerId: String(customer._id), debit: 100, credit: 0 },
        { accountId: String(revAcc._id), debit: 0, credit: 100 },
      ],
    });
    expect(direct.violations.find((v) => v.rule === "H-05")?.fix ?? "").not.toMatch(/mark it as an adjustment/i);
  });
});
