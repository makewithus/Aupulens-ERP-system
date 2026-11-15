/**
 * REC-01 (Phase 2, 2026-11-15): customer and vendor subledgers reconcile to the General Ledger, through the real routes,
 * on a disposable replica set. Skipped unless QA_RUN_DB_TESTS=1. No global fail point.
 *
 * Reconciliation rules (from lib/accounting/salesInvoicePosting.ts, payments.ts and the bills route):
 *   AR      GL 1200 (asset_receivable), per customer  = Σ over non-draft SalesInvoices (totalAmount − Σ payments rows)
 *   Adv.    GL 2150 Customer Advances, per customer   = −Σ unusedAmount of paid Payments            (credit balance)
 *   Cash    deposit account                           = Σ amountReceived of paid Payments − Σ bill payments
 *   AP      GL liability_payable, per vendor          = −Σ amountResidual of posted vendor bills     (credit balance)
 *   Every posted journal balances; the trial balance nets to zero.
 */
import { describe, it, expect, vi, beforeAll } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Payment from "@/models/sales/Payment";
import JournalEntry from "@/models/finance/JournalEntry";
import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { supportsTransactions } from "@/lib/accounting/financialTransaction";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-rec01-subledger";
const USER = new mongoose.Types.ObjectId().toString();
const FUTURE = new Date(Date.now() + 30 * 86_400_000).toISOString();
const r2 = (n: number) => Math.round(n * 100) / 100;

let acct: { ar: string; adv: string; cash: string; ap: string; revenue: string };
const id = (x: any) => String(x);

const call = async (handler: any, url: string, method: string, body: object, params?: object) => {
  const res = await handler(makeRequest(url, { method, body: JSON.stringify(body) }), params ? { params: Promise.resolve(params) } : undefined);
  return { status: res.status as number, body: await res.json() };
};
const createInvoice = async (customerId: string, unitPrice: number, extra: object = {}) => {
  const { POST } = await import("@/app/api/sales/invoices/route");
  const r = await call(POST, "http://localhost/api/sales/invoices", "POST", {
    customerId, invoiceDate: new Date().toISOString(), dueDate: FUTURE, status: "saved",
    lineItems: [{ name: "Service", qty: 1, unitPrice, discount: 0, discountMode: "percent", taxRate: 0 }], ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return id(r.body.data._id);
};
const pay = async (customerId: string, amountReceived: number, allocations: { invoiceId: string; amount: number }[]) => {
  const { POST } = await import("@/app/api/sales/payments/route");
  const r = await call(POST, "http://localhost/api/sales/payments", "POST", {
    customerId, depositToAccountId: acct.cash, amountReceived, mode: "Bank Transfer", status: "paid", allocations,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return id(r.body.data._id);
};
const patchPayment = async (paymentId: string, body: object) => {
  const { PATCH } = await import("@/app/api/sales/payments/[id]/route");
  return call(PATCH, `http://localhost/api/sales/payments/${paymentId}`, "PATCH", body, { id: paymentId });
};
const patchBill = async (billId: string, body: object) => {
  const { PATCH } = await import("@/app/api/finance/bills/[id]/route");
  const r = await call(PATCH, `http://localhost/api/finance/bills/${billId}`, "PATCH", body, { id: billId });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
const approvedBill = async (partnerId: string, untaxed: number, tax = 0, extra: object = {}) =>
  id((await Invoice.create({
    tenantId: T, name: `BILL-REC-${new mongoose.Types.ObjectId()}`, partnerId, moveType: "in_invoice", state: "approved",
    invoiceDate: new Date(), dueDate: new Date(Date.now() + 30 * 86_400_000), poMatchStatus: "matched",
    invoiceLines: [{ name: "Service", quantity: 1, priceUnit: untaxed, priceSubtotal: untaxed }],
    amountUntaxed: untaxed, amountTax: tax, amountTotal: untaxed + tax, amountResidual: untaxed + tax, paymentState: "not_paid", ...extra,
  }))._id);

/** Σ(debit − credit) on posted journal lines, optionally for one partner. Also asserts every posted journal balances. */
async function gl(accountId: string, partnerId?: string) {
  let net = 0;
  for (const je of (await JournalEntry.find({ tenantId: T, status: "posted" }).lean()) as any[]) {
    for (const l of je.lineIds) {
      if (id(l.accountId) !== accountId) continue;
      if (partnerId && id(l.partnerId) !== partnerId) continue;
      net += (l.debit || 0) - (l.credit || 0);
    }
  }
  return r2(net);
}
async function assertJournalsBalanced() {
  let dr = 0, cr = 0;
  for (const je of (await JournalEntry.find({ tenantId: T, status: "posted" }).lean()) as any[]) {
    const d = je.lineIds.reduce((s: number, l: any) => s + (l.debit || 0), 0);
    const c = je.lineIds.reduce((s: number, l: any) => s + (l.credit || 0), 0);
    expect(r2(d), `journal ${je.header?.name}`).toBe(r2(c));
    dr += d; cr += c;
  }
  expect(r2(dr)).toBe(r2(cr));
}
/** AR subledger for one customer, from the invoices themselves. */
async function arSubledger(customerId: string) {
  const invoices: any[] = await (SalesInvoice as any).find({ tenantId: T, customerId, status: { $ne: "draft" } }).lean();
  return r2(invoices.reduce((s, inv) => s + inv.totalAmount - (inv.payments || []).reduce((p: number, row: any) => p + row.amount, 0), 0));
}
async function advancesSubledger(customerId: string) {
  const payments: any[] = await Payment.find({ tenantId: T, customerId, status: "paid" }).lean();
  return r2(payments.reduce((s, p) => s + (p.unusedAmount || 0), 0));
}
async function apSubledger(partnerId: string) {
  const bills: any[] = await Invoice.find({ tenantId: T, partnerId, moveType: "in_invoice", state: "posted" }).lean();
  return r2(bills.reduce((s, b) => s + (b.amountResidual || 0), 0));
}

describe.skipIf(!run)("REC-01 customer and vendor subledgers reconcile to the General Ledger", () => {
  let custA: string, custB: string, vendX: string, vendY: string;

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    expect(supportsTransactions()).toBe(true);
    await Promise.all([(SalesInvoice as any).init(), Payment.init(), JournalEntry.init(), Invoice.init(), Account.init()]);
    await ensureChartOfAccounts(T, USER);
    const byCode = async (code: string) => id(((await Account.findOne({ tenantId: T, code }).lean()) as any)._id);
    acct = {
      ar: id(((await Account.findOne({ tenantId: T, account_type: "asset_receivable" }).lean()) as any)._id),
      adv: await byCode("2150"),
      cash: id(((await Account.findOne({ tenantId: T, account_type: "asset_cash" }).lean()) as any)._id),
      ap: id(((await Account.findOne({ tenantId: T, account_type: "liability_payable" }).lean()) as any)._id),
      revenue: await byCode("4100"),
    };
    expect(acct.ar).toBe(await byCode("1200")); // invoices post to code 1200; payments to the asset_receivable account
    const party = async (name: string) => id((await Customer.create({ tenantId: T, header: { name, displayName: name, is_company: true }, createdBy: new mongoose.Types.ObjectId() }))._id);
    [custA, custB, vendX, vendY] = [await party("Cust A"), await party("Cust B"), await party("Vendor X"), await party("Vendor Y")];
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "admin" } } as any);
  }, 60_000);

  it("customers: invoices, partial / split / unapplied payments, an edit and a void all reconcile, per customer", async () => {
    const a1 = await createInvoice(custA, 10000);
    const a2 = await createInvoice(custA, 5000, { lineItems: [{ name: "Taxed", qty: 1, unitPrice: 5000, discount: 0, discountMode: "percent", taxRate: 18 }] });
    const b1 = await createInvoice(custB, 8000);
    await createInvoice(custA, 3000, { status: "draft" }); // a draft posts nothing and is not receivable
    const a2Total = ((await (SalesInvoice as any).findById(a2).lean()) as any).totalAmount;
    expect(a2Total).toBe(5900);

    const p1 = await pay(custA, 4000, [{ invoiceId: a1, amount: 4000 }]); // partial
    await pay(custA, 7000, [{ invoiceId: a1, amount: 3000 }, { invoiceId: a2, amount: 2000 }]); // split, 2000 unused
    const p3 = await pay(custB, 8000, [{ invoiceId: b1, amount: 8000 }]); // full
    await pay(custB, 1500, []); // unapplied advance
    expect((await patchPayment(p1, { status: "paid", amountReceived: 3500, allocations: [{ invoiceId: a1, amount: 3500 }] })).status).toBe(200);
    expect((await patchPayment(p3, { action: "void" })).status).toBe(200);

    // Expected, by hand: A = (10000 − 3500 − 3000) + (5900 − 2000) = 7400; B = 8000 (payment voided).
    expect(await arSubledger(custA)).toBe(7400);
    expect(await arSubledger(custB)).toBe(8000);
    expect(await gl(acct.ar, custA)).toBe(7400);
    expect(await gl(acct.ar, custB)).toBe(8000);
    expect(await advancesSubledger(custA)).toBe(2000);
    expect(await advancesSubledger(custB)).toBe(1500);
    expect(await gl(acct.adv, custA)).toBe(-2000);
    expect(await gl(acct.adv, custB)).toBe(-1500);
    expect(await gl(acct.cash)).toBe(3500 + 7000 + 1500);
    expect(await gl(acct.revenue)).toBe(-(10000 + 5000 + 8000));
    await assertJournalsBalanced();
  });

  it("customers: a payment that fails while writing the invoice leaves the ledger and subledger unchanged", async () => {
    const before = { arA: await gl(acct.ar, custA), subA: await arSubledger(custA), cash: await gl(acct.cash) };
    const invoices: any[] = await (SalesInvoice as any).find({ tenantId: T, customerId: custA, status: { $ne: "draft" } }).sort({ _id: 1 }).lean();
    const open = invoices.find((inv) => inv.totalAmount - inv.payments.reduce((s: number, r: any) => s + r.amount, 0) > 0);
    vi.spyOn((SalesInvoice as any).prototype, "save").mockRejectedValueOnce(new Error("injected invoice save failure"));
    const { POST } = await import("@/app/api/sales/payments/route");
    const r = await call(POST, "http://localhost/api/sales/payments", "POST", {
      customerId: custA, depositToAccountId: acct.cash, amountReceived: 100, mode: "Cash", status: "paid", allocations: [{ invoiceId: id(open._id), amount: 100 }],
    });
    vi.restoreAllMocks();
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "admin" } } as any);
    expect(r.status).toBe(400);
    expect({ arA: await gl(acct.ar, custA), subA: await arSubledger(custA), cash: await gl(acct.cash) }).toEqual(before);
    await assertJournalsBalanced();
  });

  it("vendors: posted bills (one with input GST), partial and full payments reconcile per vendor; unposted bills don't count", async () => {
    const x1 = await approvedBill(vendX, 1000);
    const x2 = await approvedBill(vendX, 1000, 180, { gstInputEligible: true, supplierState: "Maharashtra", placeOfSupply: "Maharashtra" });
    const y1 = await approvedBill(vendY, 500);
    await approvedBill(vendY, 700); // approved, never posted: not in payables
    for (const b of [x1, x2, y1]) await patchBill(b, { state: "posted" });
    await patchBill(x1, { paymentAmount: 400 }); // partial
    await patchBill(y1, { status: "paid", paidDate: new Date().toISOString() }); // full (payables Mark Paid)

    const cashBefore = 3500 + 7000 + 1500; // from the customer scenario
    expect(await apSubledger(vendX)).toBe(600 + 1180);
    expect(await apSubledger(vendY)).toBe(0);
    expect(await gl(acct.ap, vendX)).toBe(-(600 + 1180));
    expect(await gl(acct.ap, vendY)).toBe(0);
    expect(await gl(acct.cash)).toBe(cashBefore - 400 - 500);
    await assertJournalsBalanced();
  });

  it("a second receivable account that sorts first doesn't split AR: the payment credits 1200, where the invoice was debited", async () => {
    const T2 = "tenant-rec01-two-receivables";
    // created before the chart, so a find by account_type alone returns it first
    const other = await Account.create({ tenantId: T2, code: "1250", name: "Other Receivables", account_type: "asset_receivable" } as any);
    await ensureChartOfAccounts(T2, USER);
    const ar1200 = id(((await Account.findOne({ tenantId: T2, code: "1200" }).lean()) as any)._id);
    const cash = id(((await Account.findOne({ tenantId: T2, account_type: "asset_cash" }).lean()) as any)._id);
    const cust = id((await Customer.create({ tenantId: T2, header: { name: "C2", displayName: "C2", is_company: true }, createdBy: new mongoose.Types.ObjectId() }))._id);
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T2, role: "admin" } } as any);
    const { POST: postInvoice } = await import("@/app/api/sales/invoices/route");
    const inv = await call(postInvoice, "http://localhost/api/sales/invoices", "POST", {
      customerId: cust, invoiceDate: new Date().toISOString(), dueDate: FUTURE, status: "saved",
      lineItems: [{ name: "Service", qty: 1, unitPrice: 1000, discount: 0, discountMode: "percent", taxRate: 0 }],
    });
    const { POST: postPayment } = await import("@/app/api/sales/payments/route");
    const p = await call(postPayment, "http://localhost/api/sales/payments", "POST", {
      customerId: cust, depositToAccountId: cash, amountReceived: 1000, mode: "Cash", status: "paid", allocations: [{ invoiceId: id(inv.body.data._id), amount: 1000 }],
    });
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "admin" } } as any);
    expect(p.status).toBe(201);
    const net = async (accountId: string) => {
      let n = 0;
      for (const je of (await JournalEntry.find({ tenantId: T2, status: "posted" }).lean()) as any[]) for (const l of je.lineIds) if (id(l.accountId) === accountId) n += (l.debit || 0) - (l.credit || 0);
      return r2(n);
    };
    expect(await net(ar1200)).toBe(0); // invoice paid in full: AR 1200 is clear
    expect(await net(id(other._id))).toBe(0); // and nothing landed on the other receivable account
    await Promise.all([Account.deleteMany({ tenantId: T2 }), JournalEntry.deleteMany({ tenantId: T2 }), (SalesInvoice as any).deleteMany({ tenantId: T2 }), Payment.deleteMany({ tenantId: T2 })]);
  });

  it("whole ledger: AR, advances and AP control balances equal the subledger totals", async () => {
    const sum = async (f: (p: string) => Promise<number>, ps: string[]) => r2((await Promise.all(ps.map(f))).reduce((s, v) => s + v, 0));
    expect(await gl(acct.ar)).toBe(await sum(arSubledger, [custA, custB]));
    expect(await gl(acct.adv)).toBe(-(await sum(advancesSubledger, [custA, custB])));
    expect(await gl(acct.ap)).toBe(-(await sum(apSubledger, [vendX, vendY])));
  });
});
