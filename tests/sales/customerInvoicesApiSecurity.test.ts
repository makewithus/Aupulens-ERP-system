import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// Mock definitions
const {
  mockAuth,
  mockSalesInvoiceFindOne,
  mockSalesInvoiceFind,
  mockSalesInvoiceCountDocuments,
  mockSalesInvoiceDeleteOne,
  mockCustomerExists,
  mockBankAccountExists,
  mockProductExists,
  mockOrgFindOne,
  mockPostSalesInvoiceJournal,
  mockRunFinancialTransaction,
  mockValidateInvoiceTaxRequirements,
  mockGenerateInvoiceNumber,
  mockApplyNewSplitPayments,
  mockSettleInvoiceShortfallWithSystemPayment,
  mockAdvanceSaleOrderOnInvoicePaid,
  MockSalesInvoiceModel,
} = vi.hoisted(() => {
  const mockSalesInvoiceFindOne = vi.fn();
  const mockSalesInvoiceFind = vi.fn();
  const mockSalesInvoiceCountDocuments = vi.fn();
  const mockSalesInvoiceDeleteOne = vi.fn();

  class MockSalesInvoiceModel {
    [key: string]: any;
    constructor(data: any) {
      Object.assign(this, data);
      this._id = data._id || "mock-inv-id-123";
      this.save = vi.fn().mockResolvedValue(this);
      this.$session = vi.fn().mockReturnValue(this);
      this.toObject = vi.fn().mockReturnValue({ ...this });
    }
    static findOne = mockSalesInvoiceFindOne;
    static find = mockSalesInvoiceFind;
    static countDocuments = mockSalesInvoiceCountDocuments;
    static deleteOne = mockSalesInvoiceDeleteOne;
  }

  return {
    mockAuth: vi.fn(),
    mockSalesInvoiceFindOne,
    mockSalesInvoiceFind,
    mockSalesInvoiceCountDocuments,
    mockSalesInvoiceDeleteOne,
    mockCustomerExists: vi.fn(),
    mockBankAccountExists: vi.fn(),
    mockProductExists: vi.fn(),
    mockOrgFindOne: vi.fn(),
    mockPostSalesInvoiceJournal: vi.fn().mockResolvedValue("journal-1"),
    mockRunFinancialTransaction: vi.fn().mockImplementation(async (fn) => fn(null)),
    mockValidateInvoiceTaxRequirements: vi.fn().mockResolvedValue(null),
    mockGenerateInvoiceNumber: vi.fn().mockResolvedValue({ number: "INV-2026-8888" }),
    mockApplyNewSplitPayments: vi.fn().mockResolvedValue(undefined),
    mockSettleInvoiceShortfallWithSystemPayment: vi.fn().mockResolvedValue(undefined),
    mockAdvanceSaleOrderOnInvoicePaid: vi.fn().mockResolvedValue(undefined),
    MockSalesInvoiceModel,
  };
});

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));

vi.mock("@/lib/sales/invoiceNumbering", () => ({
  generateInvoiceNumber: mockGenerateInvoiceNumber,
}));

vi.mock("@/lib/tax/invoiceValidation", () => ({
  validateInvoiceTaxRequirements: mockValidateInvoiceTaxRequirements,
}));

vi.mock("@/lib/accounting/salesInvoicePosting", () => ({
  postSalesInvoiceJournal: mockPostSalesInvoiceJournal,
}));

vi.mock("@/lib/accounting/financialTransaction", () => ({
  runFinancialTransaction: mockRunFinancialTransaction,
  FinancialTransactionError: class FinancialTransactionError extends Error {
    status: number;
    constructor(msg: string, status = 400) {
      super(msg);
      this.status = status;
    }
  },
}));

vi.mock("@/lib/sales/invoiceSplitPayments", () => ({
  parseNewPayments: (p: any) => ({ rows: Array.isArray(p) ? p : [] }),
  depositAccountError: vi.fn().mockResolvedValue(null),
  applyNewSplitPayments: mockApplyNewSplitPayments,
  paidTotal: (payments: any[]) => (payments || []).reduce((s: number, p: any) => s + (Number(p.amount) || 0), 0),
  retryOnDuplicateJournalName: (fn: any) => fn(),
}));

vi.mock("@/lib/sales/paymentAllocation", () => ({
  settleInvoiceShortfallWithSystemPayment: mockSettleInvoiceShortfallWithSystemPayment,
}));

vi.mock("@/lib/sales/q2cSync", () => ({
  advanceSaleOrderOnInvoicePaid: mockAdvanceSaleOrderOnInvoicePaid,
}));

vi.mock("@/models/sales/SalesInvoice", () => ({
  SalesInvoice: MockSalesInvoiceModel,
}));

vi.mock("@/models/sales/Customer", () => ({
  default: {
    exists: mockCustomerExists,
  },
}));

vi.mock("@/models/finance/BankAccount", () => ({
  default: {
    exists: mockBankAccountExists,
  },
}));

vi.mock("@/models/inventory/Product", () => ({
  default: {
    exists: mockProductExists,
  },
}));

vi.mock("@/models/admin/Organization", () => ({
  default: {
    findOne: mockOrgFindOne,
  },
}));

// Import invoice route handlers
import { GET as getInvoices, POST as postInvoices } from "@/app/api/sales/invoices/route";
import { GET as getInvoiceById, PATCH as patchInvoiceById, DELETE as deleteInvoiceById } from "@/app/api/sales/invoices/[id]/route";

describe("Customer Invoices API Security, GST Math & Lifecycle Verification", () => {
  const tenantA = "tenant-alpha";
  const userA = { id: "user-alpha-1", tenantId: tenantA, role: "sales" };

  beforeEach(() => {
    vi.clearAllMocks();
    mockOrgFindOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        settings: { state: "Maharashtra" },
      }),
    });
    mockCustomerExists.mockResolvedValue(false); // not foreign
    mockBankAccountExists.mockResolvedValue(false); // not foreign
    mockProductExists.mockResolvedValue(false); // not foreign
  });

  describe("GET /api/sales/invoices", () => {
    it("returns 401 when session has no tenantId", async () => {
      mockAuth.mockResolvedValueOnce(null);
      const req = new NextRequest("http://localhost:3000/api/sales/invoices");
      const res = await getInvoices(req);
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.success).toBe(false);
    });

    it("enforces tenantId filter and supports unpaid filter", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockSalesInvoiceCountDocuments.mockResolvedValueOnce(1);
      mockSalesInvoiceFind.mockReturnValueOnce({
        populate: vi.fn().mockReturnValue({
          sort: vi.fn().mockReturnValue({
            skip: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                lean: vi.fn().mockResolvedValueOnce([
                  {
                    _id: "inv-1",
                    number: "INV-001",
                    tenantId: tenantA,
                    status: "saved",
                    totalAmount: 5000,
                    payments: [],
                  },
                ]),
              }),
            }),
          }),
        }),
      });

      const req = new NextRequest("http://localhost:3000/api/sales/invoices?status=unpaid");
      const res = await getInvoices(req);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.data).toHaveLength(1);

      expect(mockSalesInvoiceCountDocuments).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: tenantA,
          status: { $in: ["saved", "overdue", "partially_paid"] },
        })
      );
    });
  });

  describe("POST /api/sales/invoices", () => {
    it("returns 400 when non-draft invoice is missing customerId", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      const req = new NextRequest("http://localhost:3000/api/sales/invoices", {
        method: "POST",
        body: JSON.stringify({
          status: "saved",
          lineItems: [{ name: "Widget", qty: 1, unitPrice: 100 }],
        }),
      });
      const res = await postInvoices(req);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.message).toMatch(/Customer is required/i);
    });

    it("returns 400 when non-draft invoice has empty lineItems", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      const req = new NextRequest("http://localhost:3000/api/sales/invoices", {
        method: "POST",
        body: JSON.stringify({
          customerId: "654321654321654321654321",
          status: "saved",
          lineItems: [],
        }),
      });
      const res = await postInvoices(req);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.message).toMatch(/At least one line item is required/i);
    });

    it("rejects foreign customer reference via rejectForeignRecords", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockCustomerExists.mockResolvedValueOnce(true); // Foreign customer!

      const req = new NextRequest("http://localhost:3000/api/sales/invoices", {
        method: "POST",
        body: JSON.stringify({
          customerId: "654321654321654321654322",
          status: "saved",
          lineItems: [{ name: "Widget", qty: 1, unitPrice: 100 }],
        }),
      });
      const res = await postInvoices(req);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.message).toMatch(/linked record was not found/i);
    });

    it("strips client-forged server fields and creates issued invoice with GL posting", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });

      const req = new NextRequest("http://localhost:3000/api/sales/invoices", {
        method: "POST",
        body: JSON.stringify({
          tenantId: "ATTACKER_TENANT", // should be deleted
          createdBy: "attacker-id", // should be deleted
          journalEntryIds: ["fake-journal"], // should be deleted
          customerId: "654321654321654321654321",
          status: "saved",
          placeOfSupply: "Maharashtra", // intra-state: CGST + SGST
          lineItems: [
            { name: "Consulting", qty: 10, unitPrice: 1000, discount: 10, discountMode: "percent", taxRate: 18 },
          ],
        }),
      });

      const res = await postInvoices(req);
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.data.tenantId).toBe(tenantA); // strictly tenantA
      expect(body.data.taxableAmount).toBe(9000); // 10 * 1000 - 10% = 9000
      expect(body.data.totalAmount).toBe(10620); // 9000 + 18% (1620) = 10620

      // Verified GL posting called for issued invoice
      expect(mockPostSalesInvoiceJournal).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: tenantA,
          current: expect.objectContaining({
            taxableAmount: 9000,
            totalTax: 1620,
            cgst: 810,
            sgst: 810,
            igst: 0,
          }),
        })
      );
    });

    it("computes inter-state IGST correctly when sellerState != placeOfSupply", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });

      const req = new NextRequest("http://localhost:3000/api/sales/invoices", {
        method: "POST",
        body: JSON.stringify({
          customerId: "654321654321654321654321",
          status: "saved",
          placeOfSupply: "Karnataka", // Seller is Maharashtra -> inter-state!
          lineItems: [
            { name: "Software License", qty: 1, unitPrice: 20000, discount: 0, discountMode: "percent", taxRate: 18 },
          ],
        }),
      });

      const res = await postInvoices(req);
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.success).toBe(true);

      // Verify IGST in journal posting
      expect(mockPostSalesInvoiceJournal).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: tenantA,
          current: expect.objectContaining({
            taxableAmount: 20000,
            totalTax: 3600,
            cgst: 0,
            sgst: 0,
            igst: 3600,
          }),
        })
      );
    });

    it("creates draft invoice without posting to General Ledger", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });

      const req = new NextRequest("http://localhost:3000/api/sales/invoices", {
        method: "POST",
        body: JSON.stringify({
          status: "draft",
          lineItems: [{ name: "Draft Item", qty: 1, unitPrice: 500, discount: 0, taxRate: 0 }],
        }),
      });

      const res = await postInvoices(req);
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.data.status).toBe("draft");

      // Verify NO journal posting for draft
      expect(mockPostSalesInvoiceJournal).not.toHaveBeenCalled();
    });
  });

  describe("GET /api/sales/invoices/[id]", () => {
    it("returns 404 when invoice belongs to another tenant", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockSalesInvoiceFindOne.mockReturnValueOnce({
        populate: vi.fn().mockReturnValue({
          populate: vi.fn().mockReturnValue({
            lean: vi.fn().mockResolvedValueOnce(null),
          }),
        }),
      });

      const req = new NextRequest("http://localhost:3000/api/sales/invoices/inv-other");
      const res = await getInvoiceById(req, { params: Promise.resolve({ id: "654321654321654321654321" }) });
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.message).toMatch(/Invoice not found/i);
    });

    it("returns invoice when owned by session tenant", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      const mockInv = { _id: "654321654321654321654321", number: "INV-101", tenantId: tenantA, totalAmount: 1000 };
      mockSalesInvoiceFindOne.mockReturnValueOnce({
        populate: vi.fn().mockReturnValue({
          populate: vi.fn().mockReturnValue({
            lean: vi.fn().mockResolvedValueOnce(mockInv),
          }),
        }),
      });

      const req = new NextRequest("http://localhost:3000/api/sales/invoices/654321654321654321654321");
      const res = await getInvoiceById(req, { params: Promise.resolve({ id: "654321654321654321654321" }) });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.number).toBe("INV-101");
    });
  });

  describe("PATCH /api/sales/invoices/[id]", () => {
    it("returns 404 if invoice is not found in tenant", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockSalesInvoiceFindOne.mockReturnValueOnce(null);

      const req = new NextRequest("http://localhost:3000/api/sales/invoices/inv-1", {
        method: "PATCH",
        body: JSON.stringify({ notes: "Some note" }),
      });
      const res = await patchInvoiceById(req, { params: Promise.resolve({ id: "654321654321654321654321" }) });
      expect(res.status).toBe(404);
    });

    it("returns 409 when attempting to move an invoice with payments back to draft or cancelled", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      const invoiceDoc = new MockSalesInvoiceModel({
        _id: "654321654321654321654321",
        tenantId: tenantA,
        status: "partially_paid",
        payments: [{ paymentId: "p1", amount: 500 }],
        lineItems: [{ name: "Item", qty: 1, unitPrice: 1000, discount: 0, taxRate: 0, lineTotal: 1000 }],
      });
      mockSalesInvoiceFindOne.mockReturnValueOnce(invoiceDoc);

      const req = new NextRequest("http://localhost:3000/api/sales/invoices/inv-1", {
        method: "PATCH",
        body: JSON.stringify({ status: "draft" }),
      });
      const res = await patchInvoiceById(req, { params: Promise.resolve({ id: "654321654321654321654321" }) });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.message).toMatch(/has recorded payments.*can't be moved back to draft or cancelled/i);
    });
  });

  describe("DELETE /api/sales/invoices/[id]", () => {
    it("returns 409 FINANCIAL_INTEGRITY_VIOLATION when attempting to delete issued/saved invoice", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockSalesInvoiceFindOne.mockResolvedValueOnce({
        _id: "inv-saved",
        tenantId: tenantA,
        status: "saved",
        payments: [],
      });

      const req = new NextRequest("http://localhost:3000/api/sales/invoices/inv-saved", { method: "DELETE" });
      const res = await deleteInvoiceById(req, { params: Promise.resolve({ id: "654321654321654321654321" }) });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe("FINANCIAL_INTEGRITY_VIOLATION");
    });

    it("allows deletion of draft invoice without payments", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockSalesInvoiceFindOne.mockResolvedValueOnce({
        _id: "inv-draft",
        tenantId: tenantA,
        status: "draft",
        payments: [],
      });
      mockSalesInvoiceDeleteOne.mockResolvedValueOnce({ deletedCount: 1 });

      const req = new NextRequest("http://localhost:3000/api/sales/invoices/inv-draft", { method: "DELETE" });
      const res = await deleteInvoiceById(req, { params: Promise.resolve({ id: "654321654321654321654321" }) });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.message).toMatch(/Invoice deleted/i);
    });
  });
});
