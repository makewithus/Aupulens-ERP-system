/**
 * Phase 2 reliability (2026-11-15), real routes on a disposable replica set. Skipped unless QA_RUN_DB_TESTS=1.
 *   PAY-IMP: payment import and excess-payment import re-check the invoice's outstanding balance inside one
 *            transaction per row (they used to over-allocate, even sequentially, and were not atomic).
 *   NUM-10:  bills, stock transfers (and the shared nextDocumentName helper) never reuse a deleted number, give
 *            concurrent creations distinct numbers, and number transfers per tenant (the count had no tenantId).
 * No global fail point is used.
 */
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Payment from "@/models/sales/Payment";
import JournalEntry from "@/models/finance/JournalEntry";
import Invoice from "@/models/finance/Invoice";
import StockTransfer from "@/models/inventory/StockTransfer";
import StockMove from "@/models/inventory/StockMove";
import Counter from "@/models/shared/Counter";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { supportsTransactions } from "@/lib/accounting/financialTransaction";
import { nextDocumentName } from "@/lib/sales/invoiceNumbering";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-phase2-reliability";
const OTHER = "tenant-phase2-other";
const USER = new mongoose.Types.ObjectId().toString();
const FUTURE = new Date(Date.now() + 30 * 86_400_000).toISOString();
let customerId: string;
let vendorId: string;

const as = (tenantId: string, role = "admin") => vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId, role } } as any);

const json = async (res: Response) => ({ status: res.status, body: await res.json() });

const createInvoice = async (totalAmount: number) => {
  const { POST } = await import("@/app/api/sales/invoices/route");
  const res = await json(await POST(makeRequest("http://localhost/api/sales/invoices", {
    method: "POST",
    body: JSON.stringify({
      customerId, invoiceDate: new Date().toISOString(), dueDate: FUTURE, status: "saved",
      lineItems: [{ name: "Service", qty: 1, unitPrice: totalAmount, discount: 0, discountMode: "percent", taxRate: 0 }],
    }),
  })));
  expect(res.status).toBe(201);
  return res.body.data as { _id: string; number: string };
};

const csvRequest = (url: string, header: string[], rows: (string | number)[][], mapping: Record<string, string>) => {
  const fd = new FormData();
  fd.append("file", new File([[header, ...rows].map((r) => r.join(",")).join("\n")], "rows.csv", { type: "text/csv" }));
  fd.append("mapping", JSON.stringify(mapping));
  return new Request(url, { method: "POST", body: fd }) as any;
};

const importPayments = async (rows: (string | number)[][]) => {
  const { POST } = await import("@/app/api/sales/payments/import/execute/route");
  return json(await POST(csvRequest("http://localhost/api/sales/payments/import/execute", ["Customer", "Amount", "Invoice"], rows, {
    customerName: "Customer", paymentAmount: "Amount", invoiceNumber: "Invoice",
  })));
};

const importExcess = async (rows: (string | number)[][]) => {
  const { POST } = await import("@/app/api/sales/payments/import-excess/execute/route");
  return json(await POST(csvRequest("http://localhost/api/sales/payments/import-excess/execute", ["Payment", "Invoice", "Amount"], rows, {
    paymentNumber: "Payment", invoiceNumber: "Invoice", amount: "Amount",
  })));
};

/** Invoice rows = paid Payments' allocations (by paymentId, amounts equal); total paid never above the invoice total. */
async function assertInvoiceConsistent(invoiceId: string) {
  const inv: any = await (SalesInvoice as any).findById(invoiceId).lean();
  const rows: any[] = inv.payments || [];
  const paid = rows.reduce((s, r) => s + Number(r.amount), 0);
  expect(paid).toBeLessThanOrEqual(inv.totalAmount + 0.005);
  const payments: any[] = await Payment.find({ tenantId: T, status: "paid", "allocations.invoiceId": invoiceId }).lean();
  for (const p of payments) {
    const allocated = p.allocations.filter((a: any) => String(a.invoiceId) === invoiceId).reduce((s: number, a: any) => s + a.amount, 0);
    const onInvoice = rows.filter((r) => String(r.paymentId) === String(p._id)).reduce((s, r) => s + r.amount, 0);
    expect(onInvoice).toBe(allocated);
  }
  return Math.round((inv.totalAmount - paid) * 100) / 100;
}

describe.skipIf(!run)("Phase 2 reliability: payment imports and document numbering", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    expect(supportsTransactions()).toBe(true);
    await Promise.all([(SalesInvoice as any).init(), Payment.init(), JournalEntry.init(), Invoice.init(), StockTransfer.init(), StockMove.init(), Counter.init()]);
    await ensureChartOfAccounts(T, USER);
    customerId = String((await Customer.create({ tenantId: T, header: { name: "Import Corp", displayName: "Import Corp", is_company: true }, createdBy: new mongoose.Types.ObjectId() }))._id);
    vendorId = String((await Customer.create({ tenantId: T, header: { name: "Vendor Co", displayName: "Vendor Co", is_company: true }, createdBy: new mongoose.Types.ObjectId() }))._id);
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    as(T);
    await Promise.all([
      (SalesInvoice as any).deleteMany({ tenantId: T }),
      Payment.deleteMany({ tenantId: T }),
      JournalEntry.deleteMany({ tenantId: T }),
      Invoice.deleteMany({ tenantId: T }),
      StockTransfer.deleteMany({ tenantId: { $in: [T, OTHER] } }),
      StockMove.deleteMany({ tenantId: T }),
      Counter.deleteMany({ tenantId: { $in: [T, OTHER] }, key: { $regex: /^(bill:|name:)/ } }),
    ]);
  });

  describe("PAY-IMP: payment import", () => {
    it("a second row above the remaining balance is refused; the invoice is never overpaid", async () => {
      as(T);
      const inv = await createInvoice(10000);
      const res = await importPayments([["Import Corp", 7000, inv.number], ["Import Corp", 6000, inv.number]]);
      expect(res.body).toMatchObject({ imported: 1, skipped: 1 });
      expect(res.body.errors[0].message).toMatch(/outstanding/);
      expect(await assertInvoiceConsistent(inv._id)).toBe(3000);
      expect(await Payment.countDocuments({ tenantId: T })).toBe(1);
      expect(await JournalEntry.countDocuments({ tenantId: T, voucherType: "receipt" })).toBe(1);
    });

    it("the same file imported twice concurrently allocates at most the invoice total", async () => {
      as(T);
      const inv = await createInvoice(10000);
      const results = await Promise.all([importPayments([["Import Corp", 6000, inv.number]]), importPayments([["Import Corp", 6000, inv.number]])]);
      expect(results.map((r) => r.body.imported).sort()).toEqual([0, 1]);
      expect(await assertInvoiceConsistent(inv._id)).toBe(4000);
      expect(await Payment.countDocuments({ tenantId: T })).toBe(1);
      expect(await JournalEntry.countDocuments({ tenantId: T, voucherType: "receipt" })).toBe(1);
    });

    it("a failure while writing the invoice rolls back the row's payment and journal", async () => {
      as(T);
      const inv = await createInvoice(10000);
      const before: any = await (SalesInvoice as any).findById(inv._id).lean();
      vi.spyOn((SalesInvoice as any).prototype, "save").mockRejectedValueOnce(new Error("injected invoice save failure"));
      const res = await importPayments([["Import Corp", 4000, inv.number]]);
      expect(res.body).toMatchObject({ imported: 0, skipped: 1 });
      expect(res.body.errors[0].message).toBe("injected invoice save failure");
      expect(await Payment.countDocuments({ tenantId: T })).toBe(0);
      expect(await JournalEntry.countDocuments({ tenantId: T, voucherType: "receipt" })).toBe(0);
      const after: any = await (SalesInvoice as any).findById(inv._id).lean();
      expect(after.payments).toHaveLength(0);
      expect(+new Date(after.updatedAt)).toBe(+new Date(before.updatedAt));
    });
  });

  describe("PAY-IMP: excess-payment import", () => {
    it("refuses an amount above the invoice's outstanding balance and applies one that fits", async () => {
      as(T);
      const inv = await createInvoice(5000);
      expect((await importPayments([["Import Corp", 3000, inv.number]])).body.imported).toBe(1);
      expect((await importPayments([["Import Corp", 9000, ""]])).body.imported).toBe(1); // unapplied: 9000 unused
      const source: any = await Payment.findOne({ tenantId: T, unusedAmount: 9000 }).lean();

      const tooMuch = await importExcess([[source.paymentNumber, inv.number, 4000]]);
      expect(tooMuch.body).toMatchObject({ imported: 0, skipped: 1 });
      expect(tooMuch.body.errors[0].reason).toMatch(/outstanding/);
      expect(((await Payment.findById(source._id).lean()) as any).unusedAmount).toBe(9000);

      const fits = await importExcess([[source.paymentNumber, inv.number, 2000]]);
      expect(fits.body).toMatchObject({ imported: 1, skipped: 0 });
      expect(((await Payment.findById(source._id).lean()) as any).unusedAmount).toBe(7000);
      expect(await assertInvoiceConsistent(inv._id)).toBe(0);
      expect(((await (SalesInvoice as any).findById(inv._id).lean()) as any).status).toBe("paid");
    });
  });

  describe("NUM-10: document numbering", () => {
    const postBill = async () => {
      const { POST } = await import("@/app/api/finance/bills/route");
      return json(await POST(makeRequest("http://localhost/api/finance/bills", {
        method: "POST",
        body: JSON.stringify({ partnerId: vendorId, invoiceDate: new Date().toISOString(), invoiceLines: [{ name: "Service", quantity: 1, priceUnit: 100, priceSubtotal: 100 }], amountUntaxed: 100, amountTax: 0, amountTotal: 100 }),
      })));
    };
    const postTransfer = async () => {
      const { POST } = await import("@/app/api/inventory/operations/transfers/route");
      return json(await POST(makeRequest("http://localhost/api/inventory/operations/transfers", {
        method: "POST",
        body: JSON.stringify({ header: { operationType: "incoming", scheduledDate: new Date().toISOString() }, operations_tab: [{ productId: new mongoose.Types.ObjectId().toString(), demand: 1, done: 0 }] }),
      })));
    };

    it("bills: deleting a draft bill doesn't block the next one, and the deleted number is not reused", async () => {
      as(T);
      const names: string[] = [];
      for (let i = 0; i < 3; i++) {
        const r = await postBill();
        expect(r.status).toBe(200);
        names.push(r.body.item.name);
      }
      await Invoice.deleteOne({ tenantId: T, name: names[1] }); // a draft bill deleted mid-month
      const next = await postBill();
      expect(next.status).toBe(200);
      expect(names).not.toContain(next.body.item.name);
    });

    it("bills: five concurrent creations all succeed with distinct numbers", async () => {
      as(T);
      const results = await Promise.all(Array.from({ length: 5 }, postBill));
      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
      expect(new Set(results.map((r) => r.body.item.name)).size).toBe(5);
    });

    it("transfers: numbered per workspace, never reused after a delete", async () => {
      await StockTransfer.collection.insertOne({ tenantId: OTHER, header: { name: "WH/IN/00007", operationType: "incoming" } } as any);
      as(T, "inventory");
      const first = await postTransfer();
      expect(first.status).toBe(201);
      expect(first.body.transfer.header.name).toBe("WH/IN/00001"); // another workspace's transfers don't count
      const second = await postTransfer();
      const third = await postTransfer();
      await StockTransfer.deleteOne({ _id: second.body.transfer._id });
      const fourth = await postTransfer();
      expect(fourth.status).toBe(201);
      expect([first, second, third].map((r) => r.body.transfer.header.name)).not.toContain(fourth.body.transfer.header.name);
    });

    it("nextDocumentName: concurrent calls get distinct names above the highest existing one", async () => {
      await StockMove.collection.insertOne({ tenantId: T, reference: "IN/2026/00041" } as any);
      const names = await Promise.all(Array.from({ length: 8 }, () => nextDocumentName(StockMove, T, "reference", "IN/2026/", 5)));
      expect(new Set(names).size).toBe(8);
      expect(names.every((n) => Number(n.slice(-5)) > 41)).toBe(true);
    });
  });
});
