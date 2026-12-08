/**
 * C-46: `POST /api/sales/payments` is atomic and concurrency-safe (replica set required).
 *
 * History: Gemini's original version of this file (2026-11-14) reproduced the race and accepted either outcome
 * (`[201, 400]`). Since the C-46 fix (2026-11-15) it asserts the invariants on the persisted records:
 *   - sum of an invoice's payment rows <= invoice total;
 *   - paid Payments = invoice rows (by paymentId) = receipt journals, amounts equal, journals balanced;
 *   - a failure anywhere leaves nothing behind.
 * No global fail point is used, so this file may run alongside others. Skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import mongoose from "mongoose";
import { randomUUID } from "node:crypto";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Payment from "@/models/sales/Payment";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Counter from "@/models/shared/Counter";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { supportsTransactions } from "@/lib/accounting/financialTransaction";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { fiscalYearLabel } from "@/lib/accounting/ledgerStore";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-c46-concurrency";
const OTHER = "tenant-c46-other";
const USER = new mongoose.Types.ObjectId().toString();
const FUTURE = new Date(Date.now() + 30 * 86_400_000).toISOString();

let customerId: string;
let cashAccountId: string;

const asTenant = (tenantId: string) => vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId, role: "sales" } } as any);

const postInvoice = async (body: object) => {
  const { POST } = await import("@/app/api/sales/invoices/route");
  const res = await POST(makeRequest("http://localhost/api/sales/invoices", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, json: await res.json() };
};

const postPayment = async (body: object) => {
  const { POST } = await import("@/app/api/sales/payments/route");
  const res = await POST(makeRequest("http://localhost/api/sales/payments", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, json: await res.json() };
};

const createTestInvoice = async (totalAmount: number) => {
  const res = await postInvoice({
    customerId,
    invoiceDate: new Date().toISOString(),
    dueDate: FUTURE,
    status: "saved",
    lineItems: [{ name: "Service", qty: 1, unitPrice: totalAmount, discount: 0, discountMode: "percent", taxRate: 0 }],
  });
  expect(res.status).toBe(201);
  return String(res.json.data._id);
};

const pay = (invoiceAllocations: { invoiceId: string; amount: number }[], extra: object = {}) => ({
  customerId,
  depositToAccountId: cashAccountId,
  amountReceived: invoiceAllocations.reduce((s, a) => s + a.amount, 0),
  mode: "Bank Transfer",
  status: "paid",
  allocations: invoiceAllocations,
  paymentNumber: `PAY-C46-${randomUUID().slice(0, 8)}`,
  ...extra,
});

const receiptJournals = () => JournalEntry.find({ tenantId: T, voucherType: "receipt" }).lean();

/** The persisted-state invariants for one invoice; returns its outstanding amount. */
async function assertConsistent(invoiceId: string) {
  const inv: any = await (SalesInvoice as any).findById(invoiceId).lean();
  const rows: any[] = inv.payments || [];
  const paid = rows.reduce((s, p) => s + Number(p.amount), 0);
  expect(paid).toBeLessThanOrEqual(inv.totalAmount + 0.005);

  const payments: any[] = await Payment.find({ tenantId: T, status: "paid", "allocations.invoiceId": invoiceId }).lean();
  expect(rows.map((r) => String(r.paymentId)).sort()).toEqual(payments.map((p) => String(p._id)).sort());
  for (const p of payments) {
    const row = rows.find((r) => String(r.paymentId) === String(p._id));
    const alloc = p.allocations.find((a: any) => String(a.invoiceId) === invoiceId);
    expect(row.amount).toBe(alloc.amount);
    expect(p.journalEntryIds).toHaveLength(1);
    const je: any = await JournalEntry.findById(p.journalEntryIds[0]).lean();
    expect(je).toBeTruthy();
    const dr = je.lineIds.reduce((s: number, l: any) => s + (l.debit || 0), 0);
    const cr = je.lineIds.reduce((s: number, l: any) => s + (l.credit || 0), 0);
    expect(dr).toBeCloseTo(cr, 2);
    expect(dr).toBeCloseTo(p.amountReceived, 2);
  }
  const outstanding = Math.round((inv.totalAmount - paid) * 100) / 100;
  expect(inv.status).toBe(outstanding <= 0.005 ? "paid" : paid > 0 ? "partially_paid" : inv.status);
  return { outstanding, payments: payments.length, status: inv.status };
}

describe.skipIf(!run)("C-46 customer payments are atomic and concurrency-safe", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(supportsTransactions()).toBe(true);
    await Promise.all([(SalesInvoice as any).init(), Payment.init(), JournalEntry.init(), Customer.init(), Account.init(), Counter.init()]);

    await ensureChartOfAccounts(T, USER);
    const cashAcc = await Account.findOne({ tenantId: T, account_type: "asset_cash" }).lean();
    cashAccountId = String((cashAcc as any)._id);
    const cust = await Customer.create({
      tenantId: T,
      header: { name: "Concurrency Corp", displayName: "Concurrency Corp", is_company: true },
      createdBy: new mongoose.Types.ObjectId(),
    });
    customerId = String(cust._id);
    asTenant(T);
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    asTenant(T);
    await Promise.all([
      (SalesInvoice as any).deleteMany({ tenantId: T }),
      Payment.deleteMany({ tenantId: T }),
      JournalEntry.deleteMany({ tenantId: T }),
    ]);
  });

  it("₹7,000 + ₹6,000 concurrently against ₹10,000: exactly one succeeds, the other is refused, nothing is over-allocated", async () => {
    const invoiceId = await createTestInvoice(10000);
    const results = await Promise.all([postPayment(pay([{ invoiceId, amount: 7000 }])), postPayment(pay([{ invoiceId, amount: 6000 }]))]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
    const loser = results.find((r) => r.status === 400)!;
    expect(loser.json.message).toMatch(/outstanding/);
    const state = await assertConsistent(invoiceId);
    expect(state.payments).toBe(1);
    expect([3000, 4000]).toContain(state.outstanding);
    expect(await Payment.countDocuments({ tenantId: T })).toBe(1);
    expect(await receiptJournals()).toHaveLength(1);
  });

  it("₹5,000 + ₹5,000 concurrently against ₹10,000: both commit, invoice paid, distinct journal names", async () => {
    const invoiceId = await createTestInvoice(10000);
    const results = await Promise.all([postPayment(pay([{ invoiceId, amount: 5000 }])), postPayment(pay([{ invoiceId, amount: 5000 }]))]);
    expect(results.map((r) => r.status)).toEqual([201, 201]);
    const state = await assertConsistent(invoiceId);
    expect(state).toEqual({ outstanding: 0, payments: 2, status: "paid" });
    const names = (await receiptJournals()).map((j: any) => j.header.name);
    expect(new Set(names).size).toBe(2);
  });

  it("five concurrent ₹3,000 payments with different references against ₹10,000: at most three commit", async () => {
    const invoiceId = await createTestInvoice(10000);
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((i) => postPayment(pay([{ invoiceId, amount: 3000 }], { reference: `REF-${i}` }))),
    );
    const ok = results.filter((r) => r.status === 201).length;
    expect(ok).toBe(3);
    expect(results.filter((r) => r.status === 400)).toHaveLength(2);
    const state = await assertConsistent(invoiceId);
    expect(state).toMatchObject({ outstanding: 1000, payments: 3, status: "partially_paid" });
    expect(await receiptJournals()).toHaveLength(3);
  });

  it("the same payment number submitted twice concurrently: one 201, one 409, one payment", async () => {
    const invoiceId = await createTestInvoice(10000);
    const paymentNumber = `PAY-C46-DUP-${randomUUID().slice(0, 8)}`;
    const results = await Promise.all([
      postPayment(pay([{ invoiceId, amount: 5000 }], { paymentNumber })),
      postPayment(pay([{ invoiceId, amount: 5000 }], { paymentNumber })),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await Payment.countDocuments({ tenantId: T, paymentNumber })).toBe(1);
    expect(await receiptJournals()).toHaveLength(1);
    expect((await assertConsistent(invoiceId)).outstanding).toBe(5000);
  });

  it("a sequential payment above the remaining balance is refused and writes nothing", async () => {
    const invoiceId = await createTestInvoice(10000);
    expect((await postPayment(pay([{ invoiceId, amount: 7000 }]))).status).toBe(201);
    const res = await postPayment(pay([{ invoiceId, amount: 6000 }]));
    expect(res.status).toBe(400);
    expect(res.json.message).toContain("only has ₹3000.00 outstanding");
    expect((await assertConsistent(invoiceId)).outstanding).toBe(3000);
    expect(await Payment.countDocuments({ tenantId: T })).toBe(1);
    expect(await receiptJournals()).toHaveLength(1);
  });

  it("a failure after the first invoice was updated rolls back the payment, its journal and that invoice", async () => {
    const a = await createTestInvoice(4000);
    const b = await createTestInvoice(6000);
    const before: any[] = await (SalesInvoice as any).find({ tenantId: T }).sort({ _id: 1 }).lean();
    const journalsBefore = await JournalEntry.countDocuments({ tenantId: T });
    const original = (SalesInvoice as any).prototype.save;
    let calls = 0;
    vi.spyOn((SalesInvoice as any).prototype, "save").mockImplementation(function (this: any, ...args: any[]) {
      if (++calls === 2) return Promise.reject(new Error("injected invoice save failure"));
      return original.apply(this, args);
    });

    const res = await postPayment(pay([{ invoiceId: a, amount: 4000 }, { invoiceId: b, amount: 6000 }]));
    expect(calls).toBe(2);
    expect(res.status).toBe(400);
    expect(res.json.message).toBe("injected invoice save failure");

    expect(await Payment.countDocuments({ tenantId: T })).toBe(0);
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(journalsBefore);
    const after: any[] = await (SalesInvoice as any).find({ tenantId: T }).sort({ _id: 1 }).lean();
    for (let i = 0; i < after.length; i++) {
      expect(after[i].payments).toHaveLength(0);
      expect(after[i].status).toBe(before[i].status);
      expect(+new Date(after[i].updatedAt)).toBe(+new Date(before[i].updatedAt));
    }
  });

  it("a payment against another workspace's invoice is refused and writes nothing in either workspace", async () => {
    const invoiceId = await createTestInvoice(10000);
    asTenant(OTHER);
    const res = await postPayment({ ...pay([{ invoiceId, amount: 1000 }]), customerId: new mongoose.Types.ObjectId().toString() });
    expect(res.status).toBe(400);
    expect(await Payment.countDocuments({ tenantId: { $in: [T, OTHER] } })).toBe(0);
    expect((await assertConsistent(invoiceId)).outstanding).toBe(10000);
  });

  it("concurrent journal postings get distinct names and skip names already taken", async () => {
    const fy = fiscalYearLabel(new Date());
    const taken = `RCT/${fy}/0002`;
    await JournalEntry.collection.insertOne({ tenantId: T, header: { name: taken, journalType: "bank" }, voucherType: "receipt", lineIds: [] } as any);
    const entry = () =>
      createPostedJournalEntry({
        tenantId: T,
        header: { journalType: "bank", ref: "c46-numbering" },
        voucherType: "receipt",
        lineIds: [
          { accountId: cashAccountId, debit: 10, credit: 0, label: "c46" },
          { accountId: cashAccountId, debit: 0, credit: 10, label: "c46" },
        ],
      } as any);
    const created = await Promise.all(Array.from({ length: 12 }, entry));
    const names = created.map((e: any) => e.header.name);
    expect(new Set(names).size).toBe(12);
    expect(names).not.toContain(taken);
    expect(await JournalEntry.countDocuments({ tenantId: T, "header.ref": "c46-numbering" })).toBe(12);
  });
});

// C-46b (2026-11-15): PATCH /api/sales/payments/[id] edit and void run in one transaction.
const patchPayment = async (id: string, body: object) => {
  const { PATCH } = await import("@/app/api/sales/payments/[id]/route");
  const res = await PATCH(makeRequest(`http://localhost/api/sales/payments/${id}`, { method: "PATCH", body: JSON.stringify(body) }), {
    params: Promise.resolve({ id }),
  });
  return { status: res.status, json: await res.json() };
};

/** Invoice rows match the paid Payments exactly; each payment's journals are balanced and net to its state. */
async function assertLifecycleConsistent(invoiceIds: string[]) {
  for (const invoiceId of invoiceIds) {
    const inv: any = await (SalesInvoice as any).findById(invoiceId).lean();
    const rows: any[] = inv.payments || [];
    expect(rows.reduce((s, p) => s + Number(p.amount), 0)).toBeLessThanOrEqual(inv.totalAmount + 0.005);
    const paid: any[] = await Payment.find({ tenantId: T, status: "paid", "allocations.invoiceId": invoiceId }).lean();
    expect(rows.map((r) => String(r.paymentId)).sort()).toEqual(paid.map((p) => String(p._id)).sort());
    for (const p of paid) {
      const alloc = p.allocations.find((a: any) => String(a.invoiceId) === invoiceId);
      expect(rows.find((r) => String(r.paymentId) === String(p._id)).amount).toBe(alloc.amount);
    }
  }
  for (const p of (await Payment.find({ tenantId: T }).lean()) as any[]) {
    let deposit = 0;
    for (const id of p.journalEntryIds) {
      const je: any = await JournalEntry.findById(id).lean();
      expect(je).toBeTruthy();
      const dr = je.lineIds.reduce((s: number, l: any) => s + (l.debit || 0), 0);
      const cr = je.lineIds.reduce((s: number, l: any) => s + (l.credit || 0), 0);
      expect(dr).toBeCloseTo(cr, 2);
      for (const l of je.lineIds) if (String(l.accountId) === String(p.depositToAccountId)) deposit += (l.debit || 0) - (l.credit || 0);
    }
    expect(deposit).toBeCloseTo(p.status === "paid" ? p.amountReceived : 0, 2);
  }
}

describe.skipIf(!run)("C-46b payment edit and void are atomic and concurrency-safe", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(supportsTransactions()).toBe(true);
    asTenant(T);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    asTenant(T);
    await Promise.all([
      (SalesInvoice as any).deleteMany({ tenantId: T }),
      Payment.deleteMany({ tenantId: T }),
      JournalEntry.deleteMany({ tenantId: T }),
    ]);
  });

  it("two concurrent voids of one payment: both succeed, one reversal journal, invoice rows removed", async () => {
    const invoiceId = await createTestInvoice(10000);
    const created = await postPayment(pay([{ invoiceId, amount: 4000 }]));
    const id = String(created.json.data._id);
    const results = await Promise.all([patchPayment(id, { action: "void" }), patchPayment(id, { action: "void" })]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    const p: any = await Payment.findById(id).lean();
    expect(p.status).toBe("void");
    expect(p.journalEntryIds).toHaveLength(2);
    expect(((await (SalesInvoice as any).findById(invoiceId).lean()) as any).payments).toHaveLength(0);
    await assertLifecycleConsistent([invoiceId]);
  });

  it("an edit raising an allocation, concurrent with a new payment, never over-allocates the invoice", async () => {
    const invoiceId = await createTestInvoice(10000);
    const a = await postPayment(pay([{ invoiceId, amount: 4000 }]));
    const id = String(a.json.data._id);
    const results = await Promise.all([
      patchPayment(id, { status: "paid", amountReceived: 7000, allocations: [{ invoiceId, amount: 7000 }] }),
      postPayment(pay([{ invoiceId, amount: 6000 }])),
    ]);
    expect(results.filter((r) => r.status === 400)).toHaveLength(1);
    expect(results.find((r) => r.status === 400)!.json.message).toMatch(/outstanding/);
    await assertLifecycleConsistent([invoiceId]);
  });

  it("concurrent edit and void of one payment leave payment, invoice rows and journals consistent", async () => {
    const invoiceId = await createTestInvoice(10000);
    const a = await postPayment(pay([{ invoiceId, amount: 4000 }]));
    const id = String(a.json.data._id);
    const results = await Promise.all([
      patchPayment(id, { status: "paid", amountReceived: 5000, allocations: [{ invoiceId, amount: 5000 }] }),
      patchPayment(id, { action: "void" }),
    ]);
    for (const r of results) expect([200, 409]).toContain(r.status);
    expect(results.some((r) => r.status === 200)).toBe(true);
    await assertLifecycleConsistent([invoiceId]);
  });

  it("a failure after the old rows were reversed rolls back the edit: payment, invoices and journals unchanged", async () => {
    const x = await createTestInvoice(4000);
    const y = await createTestInvoice(6000);
    const a = await postPayment(pay([{ invoiceId: x, amount: 4000 }]));
    const id = String(a.json.data._id);
    const paymentBefore: any = await Payment.findById(id).lean();
    const invoicesBefore: any[] = await (SalesInvoice as any).find({ tenantId: T }).sort({ _id: 1 }).lean();
    const journalsBefore = await JournalEntry.countDocuments({ tenantId: T });
    const original = (SalesInvoice as any).prototype.save;
    let calls = 0;
    // save #1 = reversal on X, #2 = apply on X, #3 = apply on Y (fails)
    vi.spyOn((SalesInvoice as any).prototype, "save").mockImplementation(function (this: any, ...args: any[]) {
      if (++calls === 3) return Promise.reject(new Error("injected invoice save failure"));
      return original.apply(this, args);
    });
    const res = await patchPayment(id, {
      status: "paid",
      amountReceived: 9000,
      allocations: [{ invoiceId: x, amount: 3000 }, { invoiceId: y, amount: 6000 }],
    });
    expect(calls).toBe(3);
    expect(res.status).toBe(400);
    vi.restoreAllMocks();

    const paymentAfter: any = await Payment.findById(id).lean();
    expect(paymentAfter.amountReceived).toBe(4000);
    expect(paymentAfter.journalEntryIds.map(String)).toEqual(paymentBefore.journalEntryIds.map(String));
    expect(+new Date(paymentAfter.updatedAt)).toBe(+new Date(paymentBefore.updatedAt));
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(journalsBefore);
    const invoicesAfter: any[] = await (SalesInvoice as any).find({ tenantId: T }).sort({ _id: 1 }).lean();
    for (let i = 0; i < invoicesAfter.length; i++) {
      const rows = (inv: any) => inv.payments.map((p: any) => `${p.paymentId}:${p.amount}`);
      expect(rows(invoicesAfter[i])).toEqual(rows(invoicesBefore[i]));
      expect(invoicesAfter[i].status).toBe(invoicesBefore[i].status);
    }
    await assertLifecycleConsistent([x, y]);
  });

  it("another workspace cannot void or edit the payment", async () => {
    const invoiceId = await createTestInvoice(10000);
    const id = String((await postPayment(pay([{ invoiceId, amount: 4000 }]))).json.data._id);
    asTenant(OTHER);
    expect((await patchPayment(id, { action: "void" })).status).toBe(404);
    expect((await patchPayment(id, { status: "draft" })).status).toBe(404);
    asTenant(T);
    expect(((await Payment.findById(id).lean()) as any).status).toBe("paid");
    await assertLifecycleConsistent([invoiceId]);
  });
});
