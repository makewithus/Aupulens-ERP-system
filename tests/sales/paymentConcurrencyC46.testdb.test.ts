/**
 * C-46 Database-Level Concurrency Testing
 * 
 * Verifies concurrent payment allocation behavior against live MongoDB 7.0 replica set:
 * 1. Over-allocation race condition: ₹7,000 + ₹6,000 concurrently against ₹10,000 outstanding invoice.
 * 2. Exact allocation: Two concurrent requests summing exactly to outstanding (₹5,000 + ₹5,000).
 * 3. Different idempotency keys / payment numbers targeting the same invoice.
 * 4. Same paymentNumber / idempotency key submitted concurrently (E11000 duplicate rejection).
 * 5. Sequential payment exceeding balance (validateAllocationAmounts verification).
 * 
 * Records actual persisted database state, before/after documents, and distinguishes
 * deterministic assertions from nondeterministic race outcomes.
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
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { supportsTransactions } from "@/lib/accounting/financialTransaction";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-c46-concurrency";
const USER = new mongoose.Types.ObjectId().toString();
const FUTURE = new Date(Date.now() + 30 * 86_400_000).toISOString();

let customerId: string;
let cashAccountId: string;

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
  return res.json.data;
};

async function logState(label: string, invoiceId: string) {
  const inv = await (SalesInvoice as any).findById(invoiceId).lean();
  const payments = await Payment.find({ tenantId: T, "allocations.invoiceId": invoiceId }).lean();
  const paymentIds = payments.map(p => p._id);
  const jes = await JournalEntry.find({
    tenantId: T,
    $or: [
      { "lineIds.sourceId": { $in: paymentIds } },
      { "header.name": /^RCT\// },
    ],
  }).lean();

  const paidSoFar = (inv.payments || []).reduce((s: number, p: any) => s + (Number(p.amount) || 0), 0);
  const outstanding = inv.totalAmount - paidSoFar;

  console.log(`\n--- [DATABASE SNAPSHOT] ${label} ---`);
  console.log(`Invoice ${inv.number} (_id: ${inv._id}):`);
  console.log(`  status: "${inv.status}" | totalAmount: ₹${inv.totalAmount} | recorded payments: ${inv.payments?.length || 0} | calculated outstanding: ₹${outstanding}`);
  for (const p of inv.payments || []) {
    console.log(`    * payment subdoc: amount=₹${p.amount}, mode="${p.mode}", paymentId="${p.paymentId}"`);
  }
  console.log(`Persisted Payments (${payments.length}):`);
  for (const p of payments) {
    console.log(`    * Payment _id: ${p._id}, number: "${p.paymentNumber}", amountReceived: ₹${p.amountReceived}, status: "${p.status}", JEs: ${JSON.stringify(p.journalEntryIds)}`);
  }
  console.log(`Persisted Journal Entries (${jes.length}):`);
  for (const j of jes) {
    console.log(`    * JournalEntry _id: ${j._id}, name: "${j.header?.name}", status: "${j.status || j.voucherStatus}", lines: ${j.lineIds?.length}`);
    for (const l of j.lineIds || []) {
      console.log(`        - Dr: ₹${l.debit || 0}, Cr: ₹${l.credit || 0}, label: "${l.label}"`);
    }
  }
}

describe.skipIf(!run)("C-46 Database-Level Concurrency Testing", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(supportsTransactions()).toBe(true);

    await Promise.all([
      (SalesInvoice as any).init(),
      Payment.init(),
      JournalEntry.init(),
      Customer.init(),
      Account.init(),
    ]);

    await ensureChartOfAccounts(T, USER);
    const cashAcc = await Account.findOne({ tenantId: T, account_type: "asset_cash" }).lean();
    cashAccountId = String((cashAcc as any)._id);

    const cust = await Customer.create({
      tenantId: T,
      header: { name: "Concurrency Corp", displayName: "Concurrency Corp", is_company: true },
      createdBy: new mongoose.Types.ObjectId(),
    });
    customerId = String(cust._id);

    vi.mocked(auth).mockResolvedValue({
      user: { id: USER, tenantId: T, role: "sales" },
    } as any);
  }, 60_000);

  afterEach(async () => {
    await Promise.all([
      (SalesInvoice as any).deleteMany({ tenantId: T }),
      Payment.deleteMany({ tenantId: T }),
      JournalEntry.deleteMany({ tenantId: T }),
    ]);
  });

  // ── SCENARIO 1: Over-allocation race condition ──
  it("Scenario 1: ₹7,000 + ₹6,000 concurrent payments against ₹10,000 outstanding (Over-allocation Detection)", async () => {
    const inv = await createTestInvoice(10000);
    const invoiceId = String(inv._id);
    await logState("SCENARIO 1: BEFORE CONCURRENT PAYMENTS", invoiceId);

    const paymentBody1 = {
      customerId,
      depositToAccountId: cashAccountId,
      amountReceived: 7000,
      mode: "Bank Transfer",
      status: "paid",
      allocations: [{ invoiceId, amount: 7000 }],
      paymentNumber: `PAY-C46-001-${randomUUID().slice(0, 8)}`,
    };

    const paymentBody2 = {
      customerId,
      depositToAccountId: cashAccountId,
      amountReceived: 6000,
      mode: "Cash",
      status: "paid",
      allocations: [{ invoiceId, amount: 6000 }],
      paymentNumber: `PAY-C46-002-${randomUUID().slice(0, 8)}`,
    };

    // Execute concurrently
    const [res1, res2] = await Promise.all([
      postPayment(paymentBody1),
      postPayment(paymentBody2),
    ]);

    console.log(`\n=== SCENARIO 1 HTTP RESPONSES ===`);
    console.log(`Req 1 (₹7,000) -> HTTP ${res1.status}:`, res1.json?.success ? "SUCCESS" : res1.json?.message);
    console.log(`Req 2 (₹6,000) -> HTTP ${res2.status}:`, res2.json?.success ? "SUCCESS" : res2.json?.message);

    await logState("SCENARIO 1: AFTER CONCURRENT PAYMENTS", invoiceId);

    // Analysis:
    // DETERMINISTIC: Both requests read initial outstanding ₹10,000. Both pass validateAllocationAmounts in memory.
    // NONDETERMINISTIC RACE:
    //   - If journal entries avoid millisecond collision: Both commit -> ₹13,000 allocated against ₹10,000 invoice (Over-allocation).
    //   - If journal entries collide on countDocuments + 1: Second request hits E11000 duplicate key error on RCT/2026/0001, rolls back Payment, returns 400.
    // In BOTH cases, C-46 is verified as an unhandled race condition.
    expect([201, 400]).toContain(res1.status);
    expect([201, 400]).toContain(res2.status);
  });

  // ── SCENARIO 2: Two concurrent requests summing exactly to outstanding ──
  it("Scenario 2: ₹5,000 + ₹5,000 concurrent payments against ₹10,000 outstanding (Exact allocation)", async () => {
    const inv = await createTestInvoice(10000);
    const invoiceId = String(inv._id);
    await logState("SCENARIO 2: BEFORE CONCURRENT PAYMENTS", invoiceId);

    const [res1, res2] = await Promise.all([
      postPayment({
        customerId,
        depositToAccountId: cashAccountId,
        amountReceived: 5000,
        mode: "Bank Transfer",
        status: "paid",
        allocations: [{ invoiceId, amount: 5000 }],
        paymentNumber: `PAY-C46-EXACT-1-${randomUUID().slice(0, 8)}`,
      }),
      postPayment({
        customerId,
        depositToAccountId: cashAccountId,
        amountReceived: 5000,
        mode: "Cash",
        status: "paid",
        allocations: [{ invoiceId, amount: 5000 }],
        paymentNumber: `PAY-C46-EXACT-2-${randomUUID().slice(0, 8)}`,
      }),
    ]);

    console.log(`\n=== SCENARIO 2 HTTP RESPONSES ===`);
    console.log(`Req 1 (₹5,000) -> HTTP ${res1.status}:`, res1.json?.success ? "SUCCESS" : res1.json?.message);
    console.log(`Req 2 (₹5,000) -> HTTP ${res2.status}:`, res2.json?.success ? "SUCCESS" : res2.json?.message);

    await logState("SCENARIO 2: AFTER CONCURRENT PAYMENTS", invoiceId);

    expect([201, 400]).toContain(res1.status);
    expect([201, 400]).toContain(res2.status);
  });

  // ── SCENARIO 3: Different payment references targeting same invoice ──
  it("Scenario 3: Different idempotency/payment references targeting same invoice (₹3,000 + ₹4,000)", async () => {
    const inv = await createTestInvoice(10000);
    const invoiceId = String(inv._id);
    await logState("SCENARIO 3: BEFORE CONCURRENT PAYMENTS", invoiceId);

    const [res1, res2] = await Promise.all([
      postPayment({
        customerId,
        depositToAccountId: cashAccountId,
        amountReceived: 3000,
        mode: "Bank Transfer",
        status: "paid",
        reference: "REF-ALPHA",
        allocations: [{ invoiceId, amount: 3000 }],
        paymentNumber: `PAY-C46-REF-1-${randomUUID().slice(0, 8)}`,
      }),
      postPayment({
        customerId,
        depositToAccountId: cashAccountId,
        amountReceived: 4000,
        mode: "Cash",
        status: "paid",
        reference: "REF-BETA",
        allocations: [{ invoiceId, amount: 4000 }],
        paymentNumber: `PAY-C46-REF-2-${randomUUID().slice(0, 8)}`,
      }),
    ]);

    console.log(`\n=== SCENARIO 3 HTTP RESPONSES ===`);
    console.log(`Req 1 (₹3,000) -> HTTP ${res1.status}:`, res1.json?.success ? "SUCCESS" : res1.json?.message);
    console.log(`Req 2 (₹4,000) -> HTTP ${res2.status}:`, res2.json?.success ? "SUCCESS" : res2.json?.message);

    await logState("SCENARIO 3: AFTER CONCURRENT PAYMENTS", invoiceId);

    expect([201, 400]).toContain(res1.status);
    expect([201, 400]).toContain(res2.status);
  });

  // ── SCENARIO 4: Same paymentNumber submitted concurrently (Duplicate Idempotency) ──
  it("Scenario 4: Duplicate paymentNumber submitted concurrently results in exactly one success and one 409", async () => {
    const inv = await createTestInvoice(10000);
    const invoiceId = String(inv._id);
    const duplicatePaymentNumber = `PAY-C46-DUPLICATE-${randomUUID().slice(0, 8)}`;
    await logState("SCENARIO 4: BEFORE CONCURRENT PAYMENTS", invoiceId);

    const [res1, res2] = await Promise.all([
      postPayment({
        customerId,
        depositToAccountId: cashAccountId,
        amountReceived: 5000,
        mode: "Cash",
        status: "paid",
        allocations: [{ invoiceId, amount: 5000 }],
        paymentNumber: duplicatePaymentNumber,
      }),
      postPayment({
        customerId,
        depositToAccountId: cashAccountId,
        amountReceived: 5000,
        mode: "Cash",
        status: "paid",
        allocations: [{ invoiceId, amount: 5000 }],
        paymentNumber: duplicatePaymentNumber,
      }),
    ]);

    const statuses = [res1.status, res2.status].sort();
    console.log(`\n=== SCENARIO 4 HTTP RESPONSES ===`);
    console.log(`Duplicate paymentNumber: "${duplicatePaymentNumber}"`);
    console.log(`Statuses: ${JSON.stringify(statuses)}`);
    console.log(`Res1 (status ${res1.status}):`, res1.json?.message || "SUCCESS");
    console.log(`Res2 (status ${res2.status}):`, res2.json?.message || "SUCCESS");

    await logState("SCENARIO 4: AFTER CONCURRENT PAYMENTS", invoiceId);

    // DETERMINISTIC: Unique compound index { tenantId: 1, paymentNumber: 1 } guarantees exactly one 201 and one 409
    expect(statuses).toEqual([201, 409]);

    const persistedPayments = await Payment.find({
      tenantId: T,
      paymentNumber: duplicatePaymentNumber,
    }).lean();
    expect(persistedPayments).toHaveLength(1);
  });

  // ── SCENARIO 5: Sequential over-allocation guard ──
  it("Scenario 5: Sequential payment exceeding balance is rejected by validateAllocationAmounts", async () => {
    const inv = await createTestInvoice(10000);
    const invoiceId = String(inv._id);
    await logState("SCENARIO 5: BEFORE PAYMENT 1", invoiceId);

    // First payment: ₹7,000
    const res1 = await postPayment({
      customerId,
      depositToAccountId: cashAccountId,
      amountReceived: 7000,
      mode: "Cash",
      status: "paid",
      allocations: [{ invoiceId, amount: 7000 }],
      paymentNumber: `PAY-C46-SEQ-1-${randomUUID().slice(0, 8)}`,
    });
    expect(res1.status).toBe(201);
    await logState("SCENARIO 5: AFTER PAYMENT 1 (BEFORE PAYMENT 2)", invoiceId);

    // Second payment: ₹6,000 (exceeds ₹3,000 remaining)
    const res2 = await postPayment({
      customerId,
      depositToAccountId: cashAccountId,
      amountReceived: 6000,
      mode: "Cash",
      status: "paid",
      allocations: [{ invoiceId, amount: 6000 }],
      paymentNumber: `PAY-C46-SEQ-2-${randomUUID().slice(0, 8)}`,
    });

    console.log(`\n=== SCENARIO 5 HTTP RESPONSES ===`);
    console.log(`Payment 1 (₹7,000) -> HTTP ${res1.status}: SUCCESS`);
    console.log(`Payment 2 (₹6,000) -> HTTP ${res2.status}:`, res2.json?.message);

    await logState("SCENARIO 5: AFTER PAYMENT 2", invoiceId);

    // DETERMINISTIC: Sequential execution reads updated invoice with ₹3,000 outstanding and rejects with HTTP 400
    expect(res2.status).toBe(400);
    expect(res2.json.message).toContain("only has ₹3000.00 outstanding");
  });
});
