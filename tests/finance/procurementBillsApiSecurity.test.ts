import { describe, it, expect, vi, beforeEach } from "vitest";

// Hoisted mocks for database, auth, and models
const {
  mockAuth,
  mockPOCreate,
  mockPOFindOne,
  mockPOFind,
  mockPOCountDocuments,
  mockPOExists,
  mockPOFindOneAndUpdate,
  mockPOFindOneAndDelete,
  mockPOUpdateOne,
  mockInvoiceCreate,
  mockInvoiceFindOne,
  mockInvoiceFind,
  mockInvoiceCountDocuments,
  mockInvoiceFindOneAndUpdate,
  mockInvoiceFindOneAndDelete,
  mockInvoiceAggregate,
  mockCustomerFindOne,
  mockCustomerFind,
  mockCustomerCreate,
  mockProductFind,
  mockAccountFindOne,
  mockJournalEntryFindOne,
  mockJournalEntryCreate,
  mockCreatePostedJournalEntry,
  mockRejectForeignCustomer,
  mockRejectForeignRecords,
  mockAssertTransactionNotLocked,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockPOCreate: vi.fn(),
  mockPOFindOne: vi.fn(),
  mockPOFind: vi.fn(),
  mockPOCountDocuments: vi.fn(),
  mockPOExists: vi.fn(),
  mockPOFindOneAndUpdate: vi.fn(),
  mockPOFindOneAndDelete: vi.fn(),
  mockPOUpdateOne: vi.fn(),
  mockInvoiceCreate: vi.fn(),
  mockInvoiceFindOne: vi.fn(),
  mockInvoiceFind: vi.fn(),
  mockInvoiceCountDocuments: vi.fn(),
  mockInvoiceFindOneAndUpdate: vi.fn(),
  mockInvoiceFindOneAndDelete: vi.fn(),
  mockInvoiceAggregate: vi.fn(),
  mockCustomerFindOne: vi.fn(),
  mockCustomerFind: vi.fn(),
  mockCustomerCreate: vi.fn(),
  mockProductFind: vi.fn(),
  mockAccountFindOne: vi.fn(),
  mockJournalEntryFindOne: vi.fn(),
  mockJournalEntryCreate: vi.fn(),
  mockCreatePostedJournalEntry: vi.fn(),
  mockRejectForeignCustomer: vi.fn(),
  mockRejectForeignRecords: vi.fn(),
  mockAssertTransactionNotLocked: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(true) }));
// Party names come from real records: covered by tests/purchase/cor25_26.testdb.test.ts.
vi.mock("@/lib/accounting/journalParties", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadJournalParties: async (entries: unknown[]) => entries,
  loadDocParties: async (docs: unknown[]) => docs,
}));
// EVT-02..07: the business_events outbox write is covered by tests/events/moduleEvents.testdb.test.ts.
vi.mock("@/lib/events/outbox", () => ({ enqueueModuleEvent: vi.fn(), toMinor: (r: unknown) => Math.round((Number(r) || 0) * 100) }));
// C-12: PO numbers come from the atomic counter, seeded with the count (a fresh workspace starts at count + 1).
vi.mock("@/lib/sales/invoiceNumbering", () => ({
  getNextSequenceAtLeast: async (_tenantId: string, _key: string, floor: number) => floor + 1,
}));

vi.mock("@/models/finance/PurchaseOrder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/models/finance/PurchaseOrder")>();
  return {
    ...actual,
    default: {
      create: mockPOCreate,
      findOne: mockPOFindOne,
      find: mockPOFind,
      countDocuments: mockPOCountDocuments,
      exists: mockPOExists,
      findOneAndUpdate: mockPOFindOneAndUpdate,
      findOneAndDelete: mockPOFindOneAndDelete,
      updateOne: mockPOUpdateOne,
    },
  };
});

vi.mock("@/models/finance/Invoice", () => ({
  default: {
    create: mockInvoiceCreate,
    findOne: mockInvoiceFindOne,
    find: mockInvoiceFind,
    countDocuments: mockInvoiceCountDocuments,
    findOneAndUpdate: mockInvoiceFindOneAndUpdate,
    findOneAndDelete: mockInvoiceFindOneAndDelete,
    aggregate: mockInvoiceAggregate,
    exists: vi.fn(), // NUM-10: bill numbers skip names already taken
  },
}));

vi.mock("@/models/sales/Customer", () => ({
  default: {
    findOne: mockCustomerFindOne,
    find: mockCustomerFind,
    create: mockCustomerCreate,
  },
}));

vi.mock("@/models/inventory/Product", () => ({
  default: {
    find: mockProductFind,
  },
}));

// ACC-08: bill posting asks for account roles; same accounts the Account.findOne mock below used to return by code/type.
vi.mock("@/lib/accounting/accountRoles", async () => (await import("../setup/mockAccountRoles")).mockAccountRoles({
  gst_input_cgst: { _id: "acc_cgst", name: "Input CGST", code: "1221" },
  gst_input_sgst: { _id: "acc_sgst", name: "Input SGST", code: "1222" },
  gst_input_igst: { _id: "acc_igst", name: "Input IGST", code: "1223" },
  ap_control: { _id: "acc_payable", name: "Accounts Payable" },
  default_expense: { _id: "acc_expense", name: "Cost of Goods Sold" },
  cash: { _id: "acc_bank", name: "HDFC Bank Operating" },
}));

vi.mock("@/models/finance/Account", () => ({
  default: {
    findOne: mockAccountFindOne,
  },
}));

vi.mock("@/models/finance/JournalEntry", () => ({
  default: {
    findOne: mockJournalEntryFindOne,
    create: mockJournalEntryCreate,
  },
}));

vi.mock("@/lib/accounting/posting", () => ({
  createPostedJournalEntry: mockCreatePostedJournalEntry,
}));

vi.mock("@/lib/accounting/coa-seeder", () => ({
  ensureChartOfAccounts: vi.fn().mockResolvedValue(true),
}));

vi.mock("@/lib/tenant/foreignCustomer", () => ({
  rejectForeignCustomer: mockRejectForeignCustomer,
  rejectForeignRecords: mockRejectForeignRecords,
}));

vi.mock("@/lib/accounting/transactionLock", () => ({
  assertTransactionNotLocked: mockAssertTransactionNotLocked,
  TransactionLockError: class TransactionLockError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = "TransactionLockError";
    }
  },
  lockModuleForMoveType: vi.fn().mockReturnValue("purchases"),
}));

vi.mock("@/lib/accounting/financialTransaction", () => ({
  runFinancialTransaction: vi.fn().mockImplementation(async (cb) => cb(null)),
  reloadUnchanged: vi.fn().mockImplementation(async (_model, _query, doc) => doc),
  supportsTransactions: vi.fn().mockReturnValue(false),
  FinancialTransactionError: class FinancialTransactionError extends Error {
    status: number;
    constructor(msg: string, status = 500) {
      super(msg);
      this.name = "FinancialTransactionError";
      this.status = status;
    }
  },
}));

import { makeRequest } from "../accounting/_helpers/routeTestUtils";
import { evaluatePOMatch, computeLineVariances, matchStockMoveToPO } from "@/lib/accounting/matching";
import StockMove from "@/models/inventory/StockMove";

vi.mock("@/models/inventory/StockMove", () => ({
  default: {
    findOne: vi.fn(),
  },
}));

// Helper to mock chainable query
const mockChain = (data: any) => {
  const query: any = {
    populate: vi.fn().mockImplementation(() => query),
    select: vi.fn().mockImplementation(() => query),
    sort: vi.fn().mockImplementation(() => query),
    skip: vi.fn().mockImplementation(() => query),
    limit: vi.fn().mockImplementation(() => query),
    lean: vi.fn().mockResolvedValue(data),
    session: vi.fn().mockImplementation(() => query),
    then: (resolve: any, reject: any) => Promise.resolve(data).then(resolve, reject),
  };
  return query;
};

const TENANT_A = "tenant-aupulens-alpha";
const USER_A = "user-auth-alpha";

describe("Module 7 — Procurement & Vendor Bills API & Security Suite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue({
      user: { id: USER_A, tenantId: TENANT_A, role: "admin" },
    } as any);
    mockRejectForeignCustomer.mockResolvedValue(null);
    mockRejectForeignRecords.mockResolvedValue(null);
    mockAssertTransactionNotLocked.mockResolvedValue(true);
    mockProductFind.mockReturnValue(mockChain([]));
    mockCustomerFind.mockReturnValue(mockChain([]));
    mockAccountFindOne.mockImplementation((query: any) => {
      if (query.code === "1221") return Promise.resolve({ _id: "acc_cgst", name: "Input CGST", code: "1221" });
      if (query.code === "1222") return Promise.resolve({ _id: "acc_sgst", name: "Input SGST", code: "1222" });
      if (query.code === "1223") return Promise.resolve({ _id: "acc_igst", name: "Input IGST", code: "1223" });
      if (query.account_type === "liability_payable") return Promise.resolve({ _id: "acc_payable", name: "Accounts Payable" });
      if (query.account_type === "expense") return Promise.resolve({ _id: "acc_expense", name: "Cost of Goods Sold" });
      if (query.account_type === "asset_cash") return Promise.resolve({ _id: "acc_bank", name: "HDFC Bank Operating" });
      return Promise.resolve({ _id: "acc_default", name: "Default Account" });
    });
    mockCreatePostedJournalEntry.mockResolvedValue({ _id: "je_procurement_001" });
  });

  // =========================================================================
  // 1. TENANT ISOLATION & ACCESS CONTROL
  // =========================================================================
  describe("1. Tenant Isolation & Access Control", () => {
    it("PO GET rejects unauthenticated callers with HTTP 401", async () => {
      mockAuth.mockResolvedValueOnce(null);
      const { GET } = await import("@/app/api/finance/purchase-orders/route");
      const res = await GET(makeRequest("http://localhost/api/finance/purchase-orders"));
      expect(res.status).toBe(401);
    });

    it("PO POST rejects foreign vendor belonging to another tenant", async () => {
      const { NextResponse } = await import("next/server");
      mockRejectForeignCustomer.mockResolvedValueOnce(
        NextResponse.json({ error: "Customer/Vendor does not belong to your organization" }, { status: 404 })
      );
      const { POST } = await import("@/app/api/finance/purchase-orders/route");
      const req = makeRequest("http://localhost/api/finance/purchase-orders", {
        method: "POST",
        body: JSON.stringify({
          partnerId: "foreign_vendor_999",
          orderLines: [{ productId: "prod1", name: "Hex Bolt", productQty: 10, priceUnit: 50 }],
        }),
      });
      const res = await POST(req);
      expect(res.status).toBe(404);
      expect(mockPOCreate).not.toHaveBeenCalled();
    });

    it("PO POST rejects foreign product from another tenant", async () => {
      const { NextResponse } = await import("next/server");
      mockRejectForeignRecords.mockResolvedValueOnce(
        NextResponse.json({ error: "Product does not belong to your organization" }, { status: 404 })
      );
      const { POST } = await import("@/app/api/finance/purchase-orders/route");
      const req = makeRequest("http://localhost/api/finance/purchase-orders", {
        method: "POST",
        body: JSON.stringify({
          partnerId: "vendor_1",
          orderLines: [{ productId: "foreign_product_888", name: "Alien Metal", productQty: 10, priceUnit: 50 }],
        }),
      });
      const res = await POST(req);
      expect(res.status).toBe(404);
      expect(mockPOCreate).not.toHaveBeenCalled();
    });

    it("Vendor Bill GET rejects unauthenticated caller with HTTP 401", async () => {
      mockAuth.mockResolvedValueOnce(null);
      const { GET } = await import("@/app/api/finance/bills/route");
      const res = await GET(makeRequest("http://localhost/api/finance/bills"));
      expect(res.status).toBe(401);
    });

    it("Vendor Bill POST rejects foreign vendor belonging to another tenant", async () => {
      const { NextResponse } = await import("next/server");
      mockRejectForeignCustomer.mockResolvedValueOnce(
        NextResponse.json({ error: "Vendor does not belong to your organization" }, { status: 404 })
      );
      const { POST } = await import("@/app/api/finance/bills/route");
      const req = makeRequest("http://localhost/api/finance/bills", {
        method: "POST",
        body: JSON.stringify({
          partnerId: "foreign_vendor_999",
          invoiceLines: [{ name: "Steel Sheet", quantity: 5, priceUnit: 1000 }],
        }),
      });
      const res = await POST(req);
      expect(res.status).toBe(404);
      expect(mockInvoiceCreate).not.toHaveBeenCalled();
    });

    it("Legacy Invoice PATCH rejects vendor bill with HTTP 400 redirecting to /api/finance/bills/[id]", async () => {
      const { PATCH } = await import("@/app/api/finance/invoices/[id]/route");
      mockInvoiceFindOne.mockReturnValueOnce(
        mockChain({
          _id: "bill_legacy_test",
          tenantId: TENANT_A,
          moveType: "in_invoice",
          state: "draft",
          amountTotal: 5000,
          invoiceDate: new Date(),
        })
      );
      const req = makeRequest("http://localhost/api/finance/invoices/bill_legacy_test", {
        method: "PATCH",
        body: JSON.stringify({ invoiceLines: [{ name: "Edit item", quantity: 2, priceUnit: 500 }] }),
      });
      const res = await PATCH(req, { params: Promise.resolve({ id: "bill_legacy_test" }) });
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error).toContain("Edit vendor bills through /api/finance/bills/[id]");
    });

    it("Legacy Invoice DELETE rejects vendor bill with HTTP 400 redirecting to /api/finance/bills/[id]", async () => {
      const { DELETE } = await import("@/app/api/finance/invoices/[id]/route");
      mockInvoiceFindOne.mockReturnValueOnce(
        mockChain({
          _id: "bill_legacy_del",
          tenantId: TENANT_A,
          moveType: "in_invoice",
          state: "draft",
          invoiceDate: new Date(),
        })
      );
      const req = makeRequest("http://localhost/api/finance/invoices/bill_legacy_del", { method: "DELETE" });
      const res = await DELETE(req, { params: Promise.resolve({ id: "bill_legacy_del" }) });
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error).toContain("Delete vendor bills through /api/finance/bills/[id]");
    });
  });

  // =========================================================================
  // 2. PO LIFECYCLE & QUANTITY INTEGRITY (C-22, C-12)
  // =========================================================================
  describe("2. PO Lifecycle & Quantity Integrity (C-22, C-12)", () => {
    it("POST PO auto-generates number with year and initializes receivedQty=0 and billedQty=0", async () => {
      const { POST } = await import("@/app/api/finance/purchase-orders/route");
      mockPOCountDocuments.mockResolvedValueOnce(0);
      mockPOExists.mockResolvedValueOnce(false);
      mockPOCreate.mockImplementationOnce(async (payload) => ({ ...payload, _id: "po_new_1" }));

      const req = makeRequest("http://localhost/api/finance/purchase-orders", {
        method: "POST",
        body: JSON.stringify({
          partnerId: "vendor_1",
          orderLines: [
            { productId: "p1", name: "Hex Bolt", productQty: 100, priceUnit: 25, receivedQty: 50, billedQty: 50 },
          ],
        }),
      });

      const res = await POST(req);
      expect(res.status).toBe(201);
      const createCall = mockPOCreate.mock.calls[0][0];
      const year = new Date().getFullYear();
      expect(createCall.name).toBe(`PO/${year}/0001`);
      expect(createCall.orderLines[0].receivedQty).toBe(0); // C-22 enforced!
      expect(createCall.orderLines[0].billedQty).toBe(0); // C-22 enforced!
      expect(createCall.totals.amountUntaxed).toBe(2500);
      expect(createCall.totals.amountTax).toBe(450); // 18% tax
      expect(createCall.totals.amountTotal).toBe(2950);
    });

    it("PATCH PO strips client-supplied receivedQty and billedQty to prevent quantity tampering", async () => {
      const { PATCH } = await import("@/app/api/finance/purchase-orders/[id]/route");
      const storedPO = {
        _id: "po_existing_1",
        tenantId: TENANT_A,
        status: "draft",
        orderLines: [
          { _id: "line_1", productId: "p1", name: "Hex Bolt", productQty: 100, priceUnit: 25, receivedQty: 10, billedQty: 5 },
        ],
      };
      mockPOFindOne.mockReturnValue(mockChain(storedPO));
      mockPOFindOneAndUpdate.mockReturnValue(mockChain({ ...storedPO, status: "draft" }));

      const req = makeRequest("http://localhost/api/finance/purchase-orders/po_existing_1", {
        method: "PATCH",
        body: JSON.stringify({
          orderLines: [
            { _id: "line_1", productId: "p1", productQty: 120, priceUnit: 25, receivedQty: 999, billedQty: 999 },
          ],
          "orderLines.0.receivedQty": 999,
          "orderLines.0.billedQty": 999,
        }),
      });

      const res = await PATCH(req, { params: Promise.resolve({ id: "po_existing_1" }) });
      expect(res.status).toBe(200);
      const updateCall = mockPOFindOneAndUpdate.mock.calls[0][1].$set;
      expect(updateCall.orderLines[0].receivedQty).toBe(10); // preserved stored value
      expect(updateCall.orderLines[0].billedQty).toBe(5); // preserved stored value
      expect(updateCall["orderLines.0.receivedQty"]).toBeUndefined();
    });

    it("PATCH PO rejects modifications to Approved or Posted PO with HTTP 400", async () => {
      const { PATCH } = await import("@/app/api/finance/purchase-orders/[id]/route");
      const postedPO = {
        _id: "po_posted_1",
        tenantId: TENANT_A,
        status: "posted",
        orderLines: [{ productId: "p1", name: "Hex Bolt", productQty: 100, priceUnit: 25 }],
      };
      mockPOFindOne.mockReturnValue(mockChain(postedPO));

      const req = makeRequest("http://localhost/api/finance/purchase-orders/po_posted_1", {
        method: "PATCH",
        body: JSON.stringify({ orderLines: [{ productId: "p1", productQty: 200, priceUnit: 25 }] }),
      });

      const res = await PATCH(req, { params: Promise.resolve({ id: "po_posted_1" }) });
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error).toContain("Approved or Posted Purchase Orders cannot be modified");
    });

    it("DELETE PO rejects deleting approved or posted POs with HTTP 400", async () => {
      const { DELETE } = await import("@/app/api/finance/purchase-orders/[id]/route");
      mockPOFindOne.mockReturnValue(mockChain({ _id: "po_app_1", tenantId: TENANT_A, status: "approved" }));
      const req = makeRequest("http://localhost/api/finance/purchase-orders/po_app_1", { method: "DELETE" });
      const res = await DELETE(req, { params: Promise.resolve({ id: "po_app_1" }) });
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error).toContain("Only draft or cancelled purchase orders can be deleted");
      expect(mockPOFindOneAndDelete).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // 3. VENDOR BILL CREATION & TAX INTEGRITY (C-37, MA-3)
  // =========================================================================
  describe("3. Vendor Bill Creation & Tax Integrity (C-37, MA-3)", () => {
    it("POST /api/finance/bills refuses creating a bill directly in approved or posted states (C-37)", async () => {
      const { POST } = await import("@/app/api/finance/bills/route");
      for (const forbiddenState of ["approved", "posted", "paid"]) {
        const req = makeRequest("http://localhost/api/finance/bills", {
          method: "POST",
          body: JSON.stringify({
            partnerId: "vendor_1",
            state: forbiddenState,
            invoiceLines: [{ name: "Items", quantity: 1, priceUnit: 1000 }],
          }),
        });
        const res = await POST(req);
        expect(res.status).toBe(400);
        const json = await res.json();
        expect(json.error).toContain("New bills are created as drafts");
      }
      expect(mockInvoiceCreate).not.toHaveBeenCalled();
    });

    it("POST /api/finance/bills initializes amountResidual = amountTotal and paymentState = not_paid (MA-3)", async () => {
      const { POST } = await import("@/app/api/finance/bills/route");
      mockInvoiceCountDocuments.mockResolvedValueOnce(0);
      mockInvoiceCreate.mockImplementationOnce(async (payload) => ({ ...payload, _id: "bill_created_1" }));
      mockInvoiceFindOne.mockReturnValue(
        mockChain({
          _id: "bill_created_1",
          state: "draft",
          amountTotal: 11800,
          amountResidual: 11800,
          paymentState: "not_paid",
        })
      );

      const req = makeRequest("http://localhost/api/finance/bills", {
        method: "POST",
        body: JSON.stringify({
          partnerId: "vendor_1",
          amountUntaxed: 10000,
          amountTax: 1800,
          amountTotal: 11800,
          amountResidual: 0, // Client tries to mark residual 0
          paymentState: "paid", // Client tries to bypass payment
          invoiceLines: [{ name: "CNC Machining", quantity: 10, priceUnit: 1000 }],
        }),
      });

      const res = await POST(req);
      expect(res.status).toBe(200);
      const createCall = mockInvoiceCreate.mock.calls[0][0];
      expect(createCall.state).toBe("draft");
      expect(createCall.amountResidual).toBe(11800); // Enforced to full total!
      expect(createCall.paymentState).toBe("not_paid"); // Enforced to not_paid!
    });

    it("POST /api/finance/bills detects tax rate mismatch against Product Master", async () => {
      const { POST } = await import("@/app/api/finance/bills/route");
      mockInvoiceCountDocuments.mockResolvedValueOnce(0);
      mockProductFind.mockReturnValue(
        mockChain([
          {
            _id: "p_lens",
            tab_general_information: { hsnSacCode: "9001", gstRate: 18, gstTreatment: "taxable" },
          },
        ])
      );
      mockInvoiceCreate.mockImplementationOnce(async (payload) => ({ ...payload, _id: "bill_tax_mismatch" }));
      mockInvoiceFindOne.mockReturnValue(mockChain({ _id: "bill_tax_mismatch" }));

      const req = makeRequest("http://localhost/api/finance/bills", {
        method: "POST",
        body: JSON.stringify({
          partnerId: "vendor_1",
          invoiceLines: [
            {
              productId: "p_lens",
              name: "Optical Lens",
              quantity: 5,
              priceUnit: 1000,
              hsnSacCode: "9001",
              taxRate: 12, // Supplier billed 12%, product master is 18%
              gstTreatment: "taxable",
            },
          ],
        }),
      });

      const res = await POST(req);
      expect(res.status).toBe(200);
      const createCall = mockInvoiceCreate.mock.calls[0][0];
      expect(createCall.taxMismatchStatus).toBe("mismatch");
      expect(createCall.manualReviewRequired).toBe(true);
      expect(createCall.discrepancyNotes).toContain("Supplier bill tax details differ from product master");
    });
  });

  // =========================================================================
  // 4. 2-WAY AND 3-WAY PO MATCHING ENGINE
  // =========================================================================
  describe("4. 2-Way and 3-Way PO Matching Engine", () => {
    it("2-Way match succeeds when quantity and price match PO exactly", async () => {
      const poDoc = {
        _id: "po_match_ok",
        name: "PO/2026/0010",
        orderLines: [{ productId: "p1", name: "Bearing", productQty: 20, priceUnit: 500, receivedQty: 0, billedQty: 0 }],
      };
      mockPOFindOne.mockResolvedValue(poDoc);
      mockInvoiceFind.mockReturnValue({ select: () => ({ lean: async () => [] }) } as any);

      const bill = {
        _id: "bill_match_1",
        poMatchType: "2_way" as const,
        invoiceLines: [{ productId: "p1", name: "Bearing", quantity: 20, priceUnit: 500 } as any],
      };

      const result = await evaluatePOMatch(bill, "PO/2026/0010", TENANT_A);
      expect(result.isMatch).toBe(true);
      expect(result.discrepancies).toHaveLength(0);
    });

    it("2-Way match fails when billed price exceeds PO price", async () => {
      const poDoc = {
        _id: "po_price_fail",
        name: "PO/2026/0011",
        orderLines: [{ productId: "p1", name: "Bearing", productQty: 20, priceUnit: 500, receivedQty: 0, billedQty: 0 }],
      };
      mockPOFindOne.mockResolvedValue(poDoc);
      mockInvoiceFind.mockReturnValue({ select: () => ({ lean: async () => [] }) } as any);

      const bill = {
        _id: "bill_price_fail",
        poMatchType: "2_way" as const,
        invoiceLines: [{ productId: "p1", name: "Bearing", quantity: 20, priceUnit: 550 } as any], // 550 > 500
      };

      const result = await evaluatePOMatch(bill, "PO/2026/0011", TENANT_A);
      expect(result.isMatch).toBe(false);
      expect(result.discrepancies[0]).toContain('Billed price (550) exceeds PO price (500)');
    });

    it("3-Way match fails when billed quantity exceeds received goods quantity", async () => {
      const poDoc = {
        _id: "po_3way_fail",
        name: "PO/2026/0012",
        orderLines: [{ productId: "p1", name: "Bearing", productQty: 50, priceUnit: 500, receivedQty: 15, billedQty: 0 }], // Only 15 received
      };
      mockPOFindOne.mockResolvedValue(poDoc);
      mockInvoiceFind.mockReturnValue({ select: () => ({ lean: async () => [] }) } as any);

      const bill = {
        _id: "bill_3way_fail",
        poMatchType: "3_way" as const,
        invoiceLines: [{ productId: "p1", name: "Bearing", quantity: 25, priceUnit: 500 } as any], // Billed 25 > 15 received
      };

      const result = await evaluatePOMatch(bill, "PO/2026/0012", TENANT_A);
      expect(result.isMatch).toBe(false);
      expect(result.discrepancies[0]).toContain('3-Way Matching failure');
      expect(result.discrepancies[0]).toContain('exceeds received quantity (15) from Goods Receipts');
    });

    it("computeLineVariances returns structured variances per leg (quantity, price, receipt)", () => {
      const invLines = [
        { productId: "p1", name: "Titanium Pin", quantity: 10, priceUnit: 100 } as any,
        { productId: "p2", name: "Alien Bolt", quantity: 5, priceUnit: 50 } as any,
      ];
      const poLines = [
        { productId: "p1" as any, name: "Titanium Pin", productQty: 10, priceUnit: 100, receivedQty: 10, billedQty: 0, taxIds: [], priceSubtotal: 1000 },
      ];

      const variances = computeLineVariances(invLines, poLines, "3_way");
      expect(variances).toHaveLength(2);
      expect(variances[0].verdict).toBe("match");
      if (variances[0].verdict === "match") {
        expect(variances[0].quantity.withinTolerance).toBe(true);
        expect(variances[0].price.withinTolerance).toBe(true);
        expect(variances[0].receipt?.withinTolerance).toBe(true);
      }
      expect(variances[1].verdict).toBe("no_po_line");
    });
  });

  // =========================================================================
  // 5. VENDOR BILL POSTING & JOURNAL GENERATION (C-44, GST SPLIT)
  // =========================================================================
  describe("5. Vendor Bill Posting & Journal Generation (C-44, GST Split)", () => {
    it("Posting an approved bill generates balanced double-entry Purchase Journal Entry with CGST/SGST split", async () => {
      const { PATCH } = await import("@/app/api/finance/bills/[id]/route");
      const currentBill = {
        _id: "bill_to_post_intra",
        tenantId: TENANT_A,
        moveType: "in_invoice",
        name: "BILL/25-26/11/0005",
        partnerId: "vendor_intra",
        state: "approved", // Must be approved before posting
        poMatchStatus: "matched", // Must be matched
        amountUntaxed: 10000,
        amountTax: 1800,
        amountTotal: 11800,
        amountResidual: 11800,
        gstInputEligible: true,
        supplierState: "Maharashtra",
        placeOfSupply: "Maharashtra", // Intra-state -> 9% CGST (900) + 9% SGST (900)
        invoiceLines: [
          { name: "Electronic Components", quantity: 10, priceUnit: 1000, priceSubtotal: 10000, accountId: "acc_expense" },
        ],
        save: vi.fn().mockResolvedValue(true),
      };

      mockInvoiceFindOne.mockReturnValue(mockChain(currentBill));
      mockJournalEntryFindOne.mockReturnValue(mockChain(null));
      mockInvoiceFindOneAndUpdate.mockReturnValue(mockChain({ ...currentBill, state: "posted" }));

      const req = makeRequest("http://localhost/api/finance/bills/bill_to_post_intra", {
        method: "PATCH",
        body: JSON.stringify({ state: "posted" }),
      });

      const res = await PATCH(req, { params: Promise.resolve({ id: "bill_to_post_intra" }) });
      expect(res.status).toBe(200);

      // Verify journal entry lines created
      expect(mockCreatePostedJournalEntry).toHaveBeenCalledTimes(1);
      const journalPayload = mockCreatePostedJournalEntry.mock.calls[0][0];
      expect(journalPayload.voucherType).toBe("purchase");
      expect(journalPayload.header.ref).toBe("BILL/25-26/11/0005");

      const lines = journalPayload.lineIds;
      // Dr Expense: ₹10,000 | Dr CGST: ₹900 | Dr SGST: ₹900 | Cr Payable: ₹11,800
      const drExpense = lines.find((l: any) => l.accountId === "acc_expense");
      const drCgst = lines.find((l: any) => l.accountId === "acc_cgst");
      const drSgst = lines.find((l: any) => l.accountId === "acc_sgst");
      const crPayable = lines.find((l: any) => l.accountId === "acc_payable");

      expect(drExpense.debit).toBe(10000);
      expect(drExpense.credit).toBe(0);
      expect(drCgst.debit).toBe(900);
      expect(drSgst.debit).toBe(900);
      expect(crPayable.credit).toBe(11800);
      expect(crPayable.debit).toBe(0);

      // Mathematical balance verification: Sum(Dr) === Sum(Cr) === ₹11,800
      const totalDr = lines.reduce((sum: number, l: any) => sum + (l.debit || 0), 0);
      const totalCr = lines.reduce((sum: number, l: any) => sum + (l.credit || 0), 0);
      expect(totalDr).toBe(11800);
      expect(totalCr).toBe(11800);
      expect(totalDr - totalCr).toBe(0);

      // C-44: Residual is reset to full amountTotal upon posting
      expect(currentBill.amountResidual).toBe(11800);
    });

    it("Posting an approved inter-state bill generates balanced journal with 100% IGST input credit", async () => {
      const { PATCH } = await import("@/app/api/finance/bills/[id]/route");
      const currentBill = {
        _id: "bill_to_post_inter",
        tenantId: TENANT_A,
        moveType: "in_invoice",
        name: "BILL/25-26/11/0006",
        partnerId: "vendor_inter",
        state: "approved",
        poMatchStatus: "matched",
        amountUntaxed: 20000,
        amountTax: 3600,
        amountTotal: 23600,
        amountResidual: 23600,
        gstInputEligible: true,
        supplierState: "Karnataka",
        placeOfSupply: "Maharashtra", // Inter-state -> 18% IGST (3600)
        invoiceLines: [
          { name: "Silicon Wafers", quantity: 20, priceUnit: 1000, priceSubtotal: 20000, accountId: "acc_expense" },
        ],
        save: vi.fn().mockResolvedValue(true),
      };

      mockInvoiceFindOne.mockReturnValue(mockChain(currentBill));
      mockJournalEntryFindOne.mockReturnValue(mockChain(null));
      mockInvoiceFindOneAndUpdate.mockReturnValue(mockChain({ ...currentBill, state: "posted" }));

      const req = makeRequest("http://localhost/api/finance/bills/bill_to_post_inter", {
        method: "PATCH",
        body: JSON.stringify({ state: "posted" }),
      });

      const res = await PATCH(req, { params: Promise.resolve({ id: "bill_to_post_inter" }) });
      expect(res.status).toBe(200);

      const journalPayload = mockCreatePostedJournalEntry.mock.calls[0][0];
      const lines = journalPayload.lineIds;
      const drIgst = lines.find((l: any) => l.accountId === "acc_igst");
      expect(drIgst.debit).toBe(3600);
      expect(lines.find((l: any) => l.accountId === "acc_cgst")).toBeUndefined();
      expect(lines.find((l: any) => l.accountId === "acc_sgst")).toBeUndefined();

      const totalDr = lines.reduce((sum: number, l: any) => sum + (l.debit || 0), 0);
      const totalCr = lines.reduce((sum: number, l: any) => sum + (l.credit || 0), 0);
      expect(totalDr).toBe(23600);
      expect(totalCr).toBe(23600);
    });

    it("PATCH rejects editing financial fields or GST on a posted bill with HTTP 400", async () => {
      const { PATCH } = await import("@/app/api/finance/bills/[id]/route");
      const postedBill = {
        _id: "bill_posted_locked",
        tenantId: TENANT_A,
        moveType: "in_invoice",
        state: "posted",
        amountTotal: 11800,
        amountUntaxed: 10000,
        amountTax: 1800,
        invoiceLines: [{ name: "Items", quantity: 10, priceUnit: 1000, priceSubtotal: 10000 }],
      };
      mockInvoiceFindOne.mockReturnValue(mockChain(postedBill));

      const req = makeRequest("http://localhost/api/finance/bills/bill_posted_locked", {
        method: "PATCH",
        body: JSON.stringify({ amountTotal: 15000 }),
      });

      const res = await PATCH(req, { params: Promise.resolve({ id: "bill_posted_locked" }) });
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error).toContain("Posted bill amounts and GST cannot be edited");
    });

    it("DELETE rejects deleting a posted bill with HTTP 400", async () => {
      const { DELETE } = await import("@/app/api/finance/bills/[id]/route");
      mockInvoiceFindOne.mockReturnValue(mockChain({ _id: "bill_posted_del", tenantId: TENANT_A, state: "posted" }));
      const req = makeRequest("http://localhost/api/finance/bills/bill_posted_del", { method: "DELETE" });
      const res = await DELETE(req, { params: Promise.resolve({ id: "bill_posted_del" }) });
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error).toContain("Posted bills cannot be deleted");
      expect(mockInvoiceFindOneAndDelete).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // 6. VENDOR BILL PAYMENT ALLOCATION & RESIDUAL ARITHMETIC
  // =========================================================================
  describe("6. Vendor Bill Payment Allocation & Residual Arithmetic", () => {
    it("Partial payment on posted bill creates payment journal and recalculates residual & paymentState", async () => {
      const { PATCH } = await import("@/app/api/finance/bills/[id]/route");
      const postedBill = {
        _id: "bill_pay_partial",
        tenantId: TENANT_A,
        moveType: "in_invoice",
        name: "BILL/25-26/11/0007",
        partnerId: "vendor_1",
        state: "posted",
        amountTotal: 50000,
        amountResidual: 50000,
        paymentState: "not_paid",
        payableAccountId: "acc_payable",
        dueDate: new Date(Date.now() + 86400000 * 30),
        save: vi.fn().mockResolvedValue(true),
      };

      mockInvoiceFindOne.mockReturnValue(mockChain(postedBill));
      mockInvoiceFindOneAndUpdate.mockReturnValue(mockChain({ ...postedBill, amountResidual: 30000, paymentState: "partial" }));

      // Pay ₹20,000 against ₹50,000 bill
      const req = makeRequest("http://localhost/api/finance/bills/bill_pay_partial", {
        method: "PATCH",
        body: JSON.stringify({
          paymentAmount: 20000,
          paidDate: new Date().toISOString(),
        }),
      });

      const res = await PATCH(req, { params: Promise.resolve({ id: "bill_pay_partial" }) });
      expect(res.status).toBe(200);

      // Payment Journal verified: Dr Accounts Payable ₹20,000 | Cr Cash/Bank ₹20,000
      expect(mockCreatePostedJournalEntry).toHaveBeenCalledTimes(1);
      const payJournal = mockCreatePostedJournalEntry.mock.calls[0][0];
      expect(payJournal.voucherType).toBe("payment");
      const lines = payJournal.lineIds;
      const drPayable = lines.find((l: any) => l.accountId === "acc_payable");
      const crBank = lines.find((l: any) => l.accountId === "acc_bank");
      expect(drPayable.debit).toBe(20000);
      expect(crBank.credit).toBe(20000);

      // Residual updated: 50000 - 20000 = 30000; paymentState = partial
      expect(postedBill.amountResidual).toBe(30000);
      expect(postedBill.paymentState).toBe("partial");
    });

    it("Full payment on posted bill sets residual to 0 and paymentState to 'paid'", async () => {
      const { PATCH } = await import("@/app/api/finance/bills/[id]/route");
      const postedBill = {
        _id: "bill_pay_full",
        tenantId: TENANT_A,
        moveType: "in_invoice",
        name: "BILL/25-26/11/0008",
        partnerId: "vendor_1",
        state: "posted",
        amountTotal: 30000,
        amountResidual: 30000,
        paymentState: "partial",
        payableAccountId: "acc_payable",
        save: vi.fn().mockResolvedValue(true),
      };

      mockInvoiceFindOne.mockReturnValue(mockChain(postedBill));
      mockInvoiceFindOneAndUpdate.mockReturnValue(mockChain({ ...postedBill, amountResidual: 0, paymentState: "paid" }));

      const req = makeRequest("http://localhost/api/finance/bills/bill_pay_full", {
        method: "PATCH",
        body: JSON.stringify({
          paymentState: "paid",
          paidDate: new Date().toISOString(),
        }),
      });

      const res = await PATCH(req, { params: Promise.resolve({ id: "bill_pay_full" }) });
      expect(res.status).toBe(200);

      expect(postedBill.amountResidual).toBe(0);
      expect(postedBill.paymentState).toBe("paid");
    });

    it("Rejects bill creation or payment when accounting period is locked (HTTP 403)", async () => {
      const { TransactionLockError } = await import("@/lib/accounting/transactionLock");
      mockAssertTransactionNotLocked.mockRejectedValueOnce(
        new TransactionLockError("Transactions for Purchases in this period are locked.")
      );

      const { POST } = await import("@/app/api/finance/bills/route");
      const req = makeRequest("http://localhost/api/finance/bills", {
        method: "POST",
        body: JSON.stringify({
          partnerId: "vendor_1",
          invoiceDate: "2025-01-15",
          invoiceLines: [{ name: "Consulting", quantity: 1, priceUnit: 5000 }],
        }),
      });

      const res = await POST(req);
      expect(res.status).toBe(403);
      const json = await res.json();
      expect(json.error).toContain("Transactions for Purchases in this period are locked");
    });
  });

  // =========================================================================
  // 7. STOCK MOVE & GOODS RECEIPT (GRN) INTEGRATION
  // =========================================================================
  describe("7. Stock Move & Goods Receipt (GRN) Integration", () => {
    it("matchStockMoveToPO updates receivedQty on PO lines from incoming goods receipt", async () => {
      const poDoc = {
        _id: "po_grn_link",
        name: "PO/2026/GRN01",
        tenantId: TENANT_A,
        orderLines: [
          { productId: "p_screw", name: "Stainless Screw", productQty: 100, receivedQty: 20, billedQty: 0 },
        ],
        stockMoveIds: [] as any[],
        save: vi.fn().mockResolvedValue(true),
      };

      const stockMoveDoc = {
        _id: "sm_incoming_01",
        tenantId: TENANT_A,
        moveType: "incoming",
        sourceDocument: "PO/2026/GRN01",
        lines: [{ productId: "p_screw", done: 40 }], // 40 units received
      };

      vi.mocked(StockMove.findOne).mockResolvedValueOnce(stockMoveDoc as any);
      mockPOFindOne.mockResolvedValueOnce(poDoc);
      mockInvoiceFind.mockReturnValueOnce(mockChain([])); // No mismatched bills

      await matchStockMoveToPO("sm_incoming_01", TENANT_A);

      expect(poDoc.orderLines[0].receivedQty).toBe(60); // 20 prior + 40 newly received = 60
      expect(poDoc.stockMoveIds).toContain("sm_incoming_01");
      expect(poDoc.save).toHaveBeenCalled();
    });
  });
});
