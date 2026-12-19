import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import {
  sumAllocations,
  validateAllocations,
  validateAllocationAmounts,
  applyAllocationsToInvoices,
  reverseAllocationsOnInvoices,
} from "@/lib/sales/paymentAllocation";
import { parseNewPayments, applyNewSplitPayments } from "@/lib/sales/invoiceSplitPayments";
import { resolveInvoiceStatus } from "@/lib/sales/invoiceStatus";

// Mock definitions
const {
  mockAuth,
  mockPaymentCreate,
  mockPaymentFindOne,
  mockPaymentDeleteOne,
  mockCustomerExists,
  mockAccountExists,
  mockSalesInvoiceFind,
  mockSalesInvoiceFindOne,
  mockPostCustomerPaymentJournal,
  mockJournalEntryDeleteMany,
  mockJournalEntryFindOne,
  mockGeneratePaymentNumber,
  MockPaymentModel,
} = vi.hoisted(() => {
  const mockPaymentFindOne = vi.fn();
  const mockPaymentCreate = vi.fn().mockImplementation((data: any) => Promise.resolve(new MockPaymentModel(data)));
  const mockPaymentDeleteOne = vi.fn();

  class MockPaymentModel {
    [key: string]: any;
    constructor(data: any) {
      Object.assign(this, data);
      this._id = data._id || "pay-id-123";
      this.save = vi.fn().mockResolvedValue(this);
      this.toObject = vi.fn().mockReturnValue({ ...this });
    }
    static create = mockPaymentCreate;
    static findOne = mockPaymentFindOne;
    static deleteOne = mockPaymentDeleteOne;
  }

  return {
    mockAuth: vi.fn(),
    mockPaymentCreate,
    mockPaymentFindOne,
    mockPaymentDeleteOne,
    mockCustomerExists: vi.fn(),
    mockAccountExists: vi.fn(),
    mockSalesInvoiceFind: vi.fn(),
    mockSalesInvoiceFindOne: vi.fn(),
    mockPostCustomerPaymentJournal: vi.fn().mockResolvedValue("journal-pay-1"),
    mockJournalEntryDeleteMany: vi.fn().mockResolvedValue({ deletedCount: 1 }),
    mockJournalEntryFindOne: vi.fn(),
    mockGeneratePaymentNumber: vi.fn().mockResolvedValue({ number: "PAY-2026-7777" }),
    MockPaymentModel,
  };
});

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));

vi.mock("@/lib/sales/paymentNumbering", () => ({
  generatePaymentNumber: mockGeneratePaymentNumber,
}));

vi.mock("@/lib/accounting/payments", () => ({
  postCustomerPaymentJournal: mockPostCustomerPaymentJournal,
}));

vi.mock("@/models/sales/Payment", () => ({
  default: MockPaymentModel,
}));

vi.mock("@/models/sales/Customer", () => ({
  default: { exists: mockCustomerExists },
}));

vi.mock("@/models/finance/Account", () => ({
  default: { exists: mockAccountExists },
}));

vi.mock("@/models/sales/SalesInvoice", () => ({
  SalesInvoice: {
    find: mockSalesInvoiceFind,
    findOne: mockSalesInvoiceFindOne,
  },
}));

vi.mock("@/models/finance/JournalEntry", () => ({
  default: {
    deleteMany: mockJournalEntryDeleteMany,
    findOne: mockJournalEntryFindOne,
    find: vi.fn(() => ({
      session: () => ({ lean: async () => [] }),
      lean: async () => [],
    })),
  },
}));

vi.mock("@/lib/accounting/transactionLock", () => ({
  assertTransactionNotLocked: vi.fn().mockResolvedValue(undefined),
  TransactionLockError: class TransactionLockError extends Error {},
}));

vi.mock("@/lib/sales/q2cSync", () => ({
  advanceSaleOrderOnInvoicePaid: vi.fn().mockResolvedValue(undefined),
}));

// Import payment route handlers
import { POST as postPayments } from "@/app/api/sales/payments/route";
import { PATCH as patchPaymentById } from "@/app/api/sales/payments/[id]/route";

describe("Module 5: Payments and Split-Payment Integrity (Scenarios A through K; mocked, no concurrency proof)", () => {
  const tenantId = "tenant-gamma";
  const user = { id: "user-gamma-1", tenantId, role: "finance" };
  const customerId = "654321654321654321654321";
  const depositToAccountId = "654321654321654321654399";

  beforeEach(() => {
    vi.clearAllMocks();
    mockCustomerExists.mockResolvedValue(false); // not foreign
    mockAccountExists.mockResolvedValue(false); // not foreign
  });

  // Helper to generate mock invoice document
  function createMockInvoice(overrides: Partial<any> = {}) {
    const inv: any = {
      _id: "inv-11800",
      number: "INV-11800",
      tenantId,
      customerId,
      status: "saved",
      totalAmount: 11800,
      payments: [],
      save: vi.fn().mockImplementation(async function () {
        return this;
      }),
      ...overrides,
    };
    return inv;
  }

  // --- SCENARIO A: Full payment using one method ---
  it("Scenario A: Full payment using one method (₹11,800)", async () => {
    mockAuth.mockResolvedValueOnce({ user });
    const invoice = createMockInvoice();
    mockSalesInvoiceFind.mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValueOnce([
          { _id: invoice._id, number: invoice.number, status: invoice.status, totalAmount: 11800, payments: [] },
        ]),
      }),
    });
    // C-46: the route loads the invoices again inside the payment transaction.
    mockSalesInvoiceFind.mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValueOnce([
          { _id: invoice._id, number: invoice.number, status: invoice.status, totalAmount: 11800, payments: [] },
        ]),
      }),
    });
    mockSalesInvoiceFindOne.mockResolvedValue(invoice);

    const createdPayment = new MockPaymentModel({
      _id: "pay-A",
      tenantId,
      customerId,
      paymentNumber: "PAY-A-001",
      amountReceived: 11800,
      bankCharges: 0,
      tdsAmount: 0,
      mode: "Bank Transfer",
      depositToAccountId,
      status: "paid",
      allocations: [{ invoiceId: invoice._id, amount: 11800 }],
      journalEntryIds: ["journal-A-001"],
    });
    mockPaymentCreate.mockResolvedValueOnce(createdPayment);

    const req = new NextRequest("http://localhost:3000/api/sales/payments", {
      method: "POST",
      body: JSON.stringify({
        customerId,
        amountReceived: 11800,
        mode: "Bank Transfer",
        depositToAccountId,
        status: "paid",
        allocations: [{ invoiceId: invoice._id, amount: 11800 }],
      }),
    });

    const res = await postPayments(req);
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.success).toBe(true);

    // Verify invoice paid state
    expect(invoice.payments).toHaveLength(1);
    expect(invoice.payments[0].amount).toBe(11800);
    expect(invoice.status).toBe("paid");
    expect(invoice.save).toHaveBeenCalled();

    // Verify GL journal call
    expect(mockPostCustomerPaymentJournal).toHaveBeenCalledWith(
      expect.objectContaining({
        current: expect.objectContaining({ allocatedTotal: 11800, unusedAmount: 0 }),
      })
    );
  });

  // --- SCENARIO B: Full payment using two methods (Split Payment) ---
  it("Scenario B: Full payment using two methods (₹7,000 Bank + ₹4,800 Cash)", async () => {
    const invoice = createMockInvoice({ totalAmount: 11800, payments: [] });

    // Payment 1: ₹7,000 Bank Transfer
    mockSalesInvoiceFindOne.mockResolvedValueOnce(invoice);
    await applyAllocationsToInvoices({
      tenantId,
      paymentId: "pay-B1",
      paymentNumber: "PAY-B1",
      paymentDate: new Date(),
      mode: "Bank Transfer",
      allocations: [{ invoiceId: invoice._id, amount: 7000 }],
    });

    // First payment updates invoice to partially_paid
    const paidAfter1 = invoice.payments.reduce((s: number, p: any) => s + p.amount, 0);
    expect(paidAfter1).toBe(7000);
    const outstandingAfter1 = invoice.totalAmount - paidAfter1;
    expect(outstandingAfter1).toBe(4800);
    expect(resolveInvoiceStatus({ requestedStatus: "saved", totalAmount: 11800, payments: invoice.payments })).toBe("partially_paid");

    // Payment 2: ₹4,800 Cash
    mockSalesInvoiceFindOne.mockResolvedValueOnce(invoice);
    await applyAllocationsToInvoices({
      tenantId,
      paymentId: "pay-B2",
      paymentNumber: "PAY-B2",
      paymentDate: new Date(),
      mode: "Cash",
      allocations: [{ invoiceId: invoice._id, amount: 4800 }],
    });

    // Second payment updates invoice to paid
    const paidAfter2 = invoice.payments.reduce((s: number, p: any) => s + p.amount, 0);
    expect(paidAfter2).toBe(11800);
    const outstandingAfter2 = invoice.totalAmount - paidAfter2;
    expect(outstandingAfter2).toBe(0);
    expect(resolveInvoiceStatus({ requestedStatus: "saved", totalAmount: 11800, payments: invoice.payments })).toBe("paid");
    expect(invoice.payments).toHaveLength(2);
  });

  // --- SCENARIO C: Partial payment ---
  it("Scenario C: Partial payment (₹5,000 on ₹11,800 invoice)", () => {
    const invoice = createMockInvoice({ totalAmount: 11800, payments: [{ amount: 5000 }] });
    const paid = invoice.payments.reduce((s: number, p: any) => s + p.amount, 0);
    const outstanding = invoice.totalAmount - paid;
    expect(paid).toBe(5000);
    expect(outstanding).toBe(6800);
    const status = resolveInvoiceStatus({ requestedStatus: "saved", totalAmount: 11800, payments: invoice.payments });
    expect(status).toBe("partially_paid");
  });

  // --- SCENARIO D: Three-way split payment ---
  it("Scenario D: Three-way split payment (₹5,000 Bank + ₹3,000 Cash + ₹3,800 UPI)", async () => {
    const invoice = createMockInvoice({ totalAmount: 11800, payments: [] });
    const paymentsList = [
      { id: "p1", mode: "Bank", amount: 5000 },
      { id: "p2", mode: "Cash", amount: 3000 },
      { id: "p3", mode: "UPI", amount: 3800 },
    ];

    for (const p of paymentsList) {
      mockSalesInvoiceFindOne.mockResolvedValueOnce(invoice);
      await applyAllocationsToInvoices({
        tenantId,
        paymentId: p.id,
        paymentNumber: `PAY-${p.id}`,
        paymentDate: new Date(),
        mode: p.mode,
        allocations: [{ invoiceId: invoice._id, amount: p.amount }],
      });
    }

    const totalPaid = invoice.payments.reduce((s: number, p: any) => s + p.amount, 0);
    expect(totalPaid).toBe(11800);
    expect(invoice.totalAmount - totalPaid).toBe(0);
    expect(invoice.payments).toHaveLength(3);
    expect(resolveInvoiceStatus({ requestedStatus: "saved", totalAmount: 11800, payments: invoice.payments })).toBe("paid");
  });

  // --- SCENARIO E: Payment shortfall ---
  it("Scenario E: Payment shortfall (₹4,000 + ₹5,000 = ₹9,000 on ₹11,800)", () => {
    const payments = [{ amount: 4000 }, { amount: 5000 }];
    const totalPaid = sumAllocations(payments as any);
    expect(totalPaid).toBe(9000);
    const outstanding = 11800 - totalPaid;
    expect(outstanding).toBe(2800);
    expect(resolveInvoiceStatus({ requestedStatus: "saved", totalAmount: 11800, payments })).toBe("partially_paid");
  });

  // --- SCENARIO F: Overpayment rejection ---
  it("Scenario F: Overpayment (Attempting ₹12,500 on ₹11,800 invoice)", () => {
    const targetInvoices = [{ _id: "inv-11800", number: "INV-11800", totalAmount: 11800, payments: [] }];
    expect(() =>
      validateAllocationAmounts([{ invoiceId: "inv-11800", amount: 12500 }], targetInvoices)
    ).toThrow(/only has ₹11800\.00 outstanding, but ₹12500\.00 was applied/);
  });

  // --- SCENARIO G: Invalid payment inputs ---
  it("Scenario G: Invalid payment amounts and parameters", async () => {
    mockAuth.mockResolvedValue({ user });

    // Zero amount
    const reqZero = new NextRequest("http://localhost:3000/api/sales/payments", {
      method: "POST",
      body: JSON.stringify({ customerId, amountReceived: 0, depositToAccountId }),
    });
    const resZero = await postPayments(reqZero);
    expect(resZero.status).toBe(400);
    expect((await resZero.json()).message).toMatch(/Amount received must be greater than 0/i);

    // Negative amount
    const reqNeg = new NextRequest("http://localhost:3000/api/sales/payments", {
      method: "POST",
      body: JSON.stringify({ customerId, amountReceived: -500, depositToAccountId }),
    });
    const resNeg = await postPayments(reqNeg);
    expect(resNeg.status).toBe(400);
    expect((await resNeg.json()).message).toMatch(/Amount received must be greater than 0/i);

    // Missing Deposit To Account
    const reqNoAcc = new NextRequest("http://localhost:3000/api/sales/payments", {
      method: "POST",
      body: JSON.stringify({ customerId, amountReceived: 1000 }),
    });
    const resNoAcc = await postPayments(reqNoAcc);
    expect(resNoAcc.status).toBe(400);
    expect((await resNoAcc.json()).message).toMatch(/Deposit To account is required/i);

    // Foreign Bank Account
    mockAccountExists.mockResolvedValueOnce(true); // Foreign account!
    const reqForeign = new NextRequest("http://localhost:3000/api/sales/payments", {
      method: "POST",
      body: JSON.stringify({ customerId, amountReceived: 1000, depositToAccountId: "654321654321654321654388" }),
    });
    const resForeign = await postPayments(reqForeign);
    expect(resForeign.status).toBe(400);
    expect((await resForeign.json()).message).toMatch(/linked record was not found/i);
  });

  // --- SCENARIO H: Duplicate payment request (Idempotency) ---
  it("Scenario H: Duplicate payment request with identical clientRowId detects replay across two submissions", async () => {
    const clientRowId = "12345678-1234-1234-1234-123456789abc";
    const invoice = createMockInvoice({ totalAmount: 11800, payments: [] });

    // SUBMISSION 1: First attempt (no existing journal)
    mockJournalEntryFindOne.mockReturnValueOnce({
      session: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValueOnce(null),
      }),
    });

    const parsed1 = parseNewPayments([
      {
        clientRowId,
        amount: 5000,
        mode: "Bank Transfer",
        depositToAccountId,
      },
    ]);
    expect("rows" in parsed1).toBe(true);

    const result1 = await applyNewSplitPayments({
      tenantId,
      invoice,
      rows: (parsed1 as any).rows,
      createdBy: user.id,
      tx: null,
    });

    // First attempt recorded: 1 recorded, 0 replayed
    expect(result1.recorded).toBe(1);
    expect(result1.replayed).toBe(0);
    expect(invoice.payments).toHaveLength(1);

    // SUBMISSION 2: Duplicate re-submission with identical clientRowId
    mockJournalEntryFindOne.mockReturnValueOnce({
      session: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValueOnce({
          _id: "j-first-receipt",
          header: { name: `RCPT/${clientRowId}` },
          lineIds: [{ sourceId: "pay-id-123" }],
        }),
      }),
    });
    mockPaymentFindOne.mockReturnValueOnce({
      session: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValueOnce({
          _id: "pay-id-123",
          allocations: [{ invoiceId: invoice._id, amount: 5000 }],
        }),
      }),
    });

    const parsed2 = parseNewPayments([
      {
        clientRowId,
        amount: 5000,
        mode: "Bank Transfer",
        depositToAccountId,
      },
    ]);

    const result2 = await applyNewSplitPayments({
      tenantId,
      invoice,
      rows: (parsed2 as any).rows,
      createdBy: user.id,
      tx: null,
    });

    // Duplicate submission was detected as replay: 0 recorded, 1 replayed!
    expect(result2.recorded).toBe(0);
    expect(result2.replayed).toBe(1);

    // Final invoice state: exactly 1 payment recorded, balance remains ₹6,800.00
    expect(invoice.payments).toHaveLength(1);
    expect(invoice.payments[0].amount).toBe(5000);
  });

  // --- SCENARIO I: Payment reversal (Void) ---
  it("Scenario I: Payment reversal restores invoice balance and recalculates status", async () => {
    const paymentId = "pay-to-void";
    const invoice = createMockInvoice({
      totalAmount: 11800,
      payments: [{ paymentId, amount: 5000, mode: "Bank" }],
      status: "partially_paid",
    });

    mockSalesInvoiceFind.mockResolvedValueOnce([invoice]);

    // Reverse allocation
    await reverseAllocationsOnInvoices(tenantId, paymentId);

    // Payment subdoc filtered out
    expect(invoice.payments).toHaveLength(0);
    // Status updated back to saved
    expect(invoice.status).toBe("saved");
    expect(invoice.save).toHaveBeenCalled();
  });

  // --- SCENARIO J: Transaction rollback on journal posting failure ---
  it("Scenario J: Transaction rollback deletes payment and journals if posting fails", async () => {
    mockAuth.mockResolvedValueOnce({ user });
    const invoice = createMockInvoice();
    mockSalesInvoiceFind.mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValueOnce([
          { _id: invoice._id, number: invoice.number, status: "saved", totalAmount: 11800, payments: [] },
        ]),
      }),
    });
    // C-46: the route loads the invoices again inside the payment transaction.
    mockSalesInvoiceFind.mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValueOnce([
          { _id: invoice._id, number: invoice.number, status: "saved", totalAmount: 11800, payments: [] },
        ]),
      }),
    });

    const createdPayment = new MockPaymentModel({
      _id: "pay-rollback-test",
      tenantId,
      customerId,
      amountReceived: 11800,
      status: "paid",
      journalEntryIds: ["j-failed-1"],
    });
    mockPaymentCreate.mockResolvedValueOnce(createdPayment);

    // Simulate journal posting failure
    mockPostCustomerPaymentJournal.mockRejectedValueOnce(new Error("Database connection lost during GL posting"));
    mockJournalEntryFindOne.mockReturnValueOnce({ lean: async () => null });

    const req = new NextRequest("http://localhost:3000/api/sales/payments", {
      method: "POST",
      body: JSON.stringify({
        customerId,
        amountReceived: 11800,
        mode: "Bank Transfer",
        depositToAccountId,
        status: "paid",
        allocations: [{ invoiceId: invoice._id, amount: 11800 }],
      }),
    });

    const res = await postPayments(req);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.message).toMatch(/Database connection lost during GL posting/);

    // H-12: rollback uses journal reversal rather than hard deletion, and removes the uncommitted payment row.
    expect(mockJournalEntryDeleteMany).not.toHaveBeenCalled();
    expect(mockPaymentDeleteOne).toHaveBeenCalledWith({
      _id: "pay-rollback-test",
      tenantId,
    });
  });

  // --- SCENARIO K: second allocation above the remaining balance (validation only) ---
  // QA-01 (2026-11-15): this used to be titled "Concurrency balance protection ... under concurrent requests", but it
  // never called the payment route: it ran validateAllocationAmounts on an in-memory object with no await between
  // check and push, so it could not fail and proved nothing about concurrency (the real race existed: C-46).
  // Concurrency, rollback and persisted-state proof for payments is tests/sales/paymentConcurrencyC46.testdb.test.ts
  // (real routes, replica set). What this test still checks: the allocation validator refuses ₹5,500 against ₹4,800.
  it("Scenario K: allocation validator refuses a second payment above the remaining balance (no concurrency claim)", () => {
    const sharedInvoiceDoc = {
      _id: "654321654321654321654301",
      number: "INV-11800",
      totalAmount: 11800,
      payments: [] as { amount: number }[],
    };
    const apply = (requestedAmount: number) => {
      validateAllocationAmounts([{ invoiceId: sharedInvoiceDoc._id, amount: requestedAmount }], [sharedInvoiceDoc]);
      sharedInvoiceDoc.payments.push({ amount: requestedAmount });
    };

    apply(7000);
    expect(() => apply(5500)).toThrow(/Invoice INV-11800 only has ₹4800\.00 outstanding, but ₹5500\.00 was applied/);

    // Final balance is strictly preserved at ₹4,800.00 outstanding (₹7,000.00 paid)
    const totalPaid = sharedInvoiceDoc.payments.reduce((sum, p) => sum + p.amount, 0);
    expect(totalPaid).toBe(7000);
    expect(sharedInvoiceDoc.totalAmount - totalPaid).toBe(4800);
  });
});
