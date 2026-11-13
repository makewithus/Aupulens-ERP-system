import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// Mock auth and dbConnect
const {
  mockAuth,
  mockSalesQuotationFindOne,
  mockSalesQuotationFind,
  mockSalesQuotationCountDocuments,
  mockSalesQuotationCreate,
  mockSalesQuotationFindOneAndUpdate,
  mockSalesQuotationDeleteOne,
  mockSaleOrderFindOne,
  mockSaleOrderFind,
  mockSaleOrderCountDocuments,
  mockSaleOrderCreate,
  mockSaleOrderFindOneAndUpdate,
  mockCustomerFindOne,
  mockCustomerExists,
  mockEmailSend,
  mockGenerateQuoteNumber,
  mockGenerateSaleOrderNumber,
  mockConvertQuoteToInvoice,
  mockCreateOrderFromQuote,
  mockCreateInvoiceForOrder,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockSalesQuotationFindOne: vi.fn(),
  mockSalesQuotationFind: vi.fn(),
  mockSalesQuotationCountDocuments: vi.fn(),
  mockSalesQuotationCreate: vi.fn(),
  mockSalesQuotationFindOneAndUpdate: vi.fn(),
  mockSalesQuotationDeleteOne: vi.fn(),
  mockSaleOrderFindOne: vi.fn(),
  mockSaleOrderFind: vi.fn(),
  mockSaleOrderCountDocuments: vi.fn(),
  mockSaleOrderCreate: vi.fn(),
  mockSaleOrderFindOneAndUpdate: vi.fn(),
  mockCustomerFindOne: vi.fn(),
  mockCustomerExists: vi.fn(),
  mockEmailSend: vi.fn().mockResolvedValue(true),
  mockGenerateQuoteNumber: vi.fn().mockResolvedValue({ number: "QT-2026-9999" }),
  mockGenerateSaleOrderNumber: vi.fn().mockResolvedValue({ number: "SO-2026-9999" }),
  mockConvertQuoteToInvoice: vi.fn().mockResolvedValue({ _id: "inv-999", number: "INV-999" }),
  mockCreateOrderFromQuote: vi.fn().mockResolvedValue({ _id: "order-999", header: { name: "SO-999" } }),
  mockCreateInvoiceForOrder: vi.fn().mockResolvedValue({ _id: "inv-order-999", number: "INV-ORD-999" }),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/email/sendEmail", () => ({
  getEmailService: () => ({ send: mockEmailSend }),
}));
vi.mock("@/lib/sales/quoteNumbering", () => ({
  generateQuoteNumber: mockGenerateQuoteNumber,
}));
vi.mock("@/lib/sales/saleOrderNumbering", () => ({
  generateSaleOrderNumber: mockGenerateSaleOrderNumber,
}));
vi.mock("@/lib/sales/quoteInvoice", () => ({
  convertQuoteToInvoice: mockConvertQuoteToInvoice,
  QuoteInvoiceError: class QuoteInvoiceError extends Error {
    status: number;
    constructor(msg: string, status = 400) {
      super(msg);
      this.status = status;
    }
  },
}));
vi.mock("@/lib/sales/pipelineDeals", () => ({
  createOrderFromQuote: mockCreateOrderFromQuote,
  createInvoiceForOrder: mockCreateInvoiceForOrder,
  DealError: class DealError extends Error {
    status: number;
    constructor(code: string, msg: string, status = 400) {
      super(msg);
      this.status = status;
    }
  },
}));
vi.mock("@/lib/sales/q2cSync", () => ({
  syncSaleOrderOnQuoteConverted: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/models/sales/SalesQuotation", () => {
  const mockObj: any = {
    findOne: mockSalesQuotationFindOne,
    find: mockSalesQuotationFind,
    countDocuments: mockSalesQuotationCountDocuments,
    create: mockSalesQuotationCreate,
    findOneAndUpdate: mockSalesQuotationFindOneAndUpdate,
    deleteOne: mockSalesQuotationDeleteOne,
  };
  return { default: mockObj };
});

vi.mock("@/models/sales/SaleOrder", () => {
  const mockObj: any = {
    findOne: mockSaleOrderFindOne,
    find: mockSaleOrderFind,
    countDocuments: mockSaleOrderCountDocuments,
    create: mockSaleOrderCreate,
    findOneAndUpdate: mockSaleOrderFindOneAndUpdate,
  };
  return { default: mockObj };
});

vi.mock("@/models/sales/Customer", () => ({
  default: {
    findOne: mockCustomerFindOne,
    exists: mockCustomerExists,
  },
}));

vi.mock("@/models/sales/SalesView", () => ({
  default: {
    findOne: vi.fn().mockReturnValue({
      lean: vi.fn().mockResolvedValue(null),
    }),
  },
}));

// Import route handlers
import { GET as getQuotes, POST as postQuotes } from "@/app/api/sales/quotes/route";
import { GET as getQuoteById, PATCH as patchQuoteById, DELETE as deleteQuoteById } from "@/app/api/sales/quotes/[id]/route";
import { POST as convertQuoteToInvoice } from "@/app/api/sales/quotes/[id]/convert-to-invoice/route";
import { POST as convertQuoteToOrder } from "@/app/api/sales/quotes/[id]/convert-to-order/route";
import { GET as getSalesOrders, POST as postSalesOrders } from "@/app/api/sales/sales-orders/route";
import { GET as getSalesOrderById, PATCH as patchSalesOrderById } from "@/app/api/sales/sales-orders/[id]/route";
import { POST as convertOrderToInvoice } from "@/app/api/sales/sales-orders/[id]/convert-to-invoice/route";

describe("Sales & Quotations API Security and Business Logic", () => {
  const tenantA = "tenant-alpha";
  const tenantB = "tenant-beta";
  const userA = { id: "user-alpha-1", tenantId: tenantA, role: "sales" };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("GET /api/sales/quotes", () => {
    it("returns 401 when session has no tenantId", async () => {
      mockAuth.mockResolvedValueOnce(null);
      const req = new NextRequest("http://localhost:3000/api/sales/quotes");
      const res = await getQuotes(req);
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.success).toBe(false);
    });

    it("enforces tenantId filter matching session user", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockSalesQuotationCountDocuments.mockResolvedValueOnce(2);
      mockSalesQuotationFind.mockReturnValueOnce({
        populate: vi.fn().mockReturnValue({
          sort: vi.fn().mockReturnValue({
            skip: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                lean: vi.fn().mockResolvedValueOnce([
                  { _id: "q1", quoteNumber: "QT-001", tenantId: tenantA },
                  { _id: "q2", quoteNumber: "QT-002", tenantId: tenantA },
                ]),
              }),
            }),
          }),
        }),
      });

      const req = new NextRequest("http://localhost:3000/api/sales/quotes?status=sent");
      const res = await getQuotes(req);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.data).toHaveLength(2);

      // Verify tenant isolation filter in query
      expect(mockSalesQuotationCountDocuments).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: tenantA, status: "sent" })
      );
    });
  });

  describe("POST /api/sales/quotes", () => {
    it("returns 400 when customerId is missing", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      const req = new NextRequest("http://localhost:3000/api/sales/quotes", {
        method: "POST",
        body: JSON.stringify({ lineItems: [{ name: "Widget", qty: 1, unitPrice: 100 }] }),
      });
      const res = await postQuotes(req);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.message).toMatch(/Customer is required/i);
    });

    it("returns 400 when lineItems is empty", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      const req = new NextRequest("http://localhost:3000/api/sales/quotes", {
        method: "POST",
        body: JSON.stringify({ customerId: "cust-1", lineItems: [] }),
      });
      const res = await postQuotes(req);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.message).toMatch(/At least one line item is required/i);
    });

    it("rejects creating quotation with status 'invoiced' directly (MA-6 protection)", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      const req = new NextRequest("http://localhost:3000/api/sales/quotes", {
        method: "POST",
        body: JSON.stringify({
          customerId: "cust-1",
          status: "invoiced",
          lineItems: [{ name: "Service", qty: 1, unitPrice: 100 }],
        }),
      });
      const res = await postQuotes(req);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.message).toContain("can't be created as invoiced");
    });

    it("returns 404 when customer belongs to another tenant or does not exist", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockCustomerFindOne.mockResolvedValueOnce(null); // Customer not in tenantA

      const req = new NextRequest("http://localhost:3000/api/sales/quotes", {
        method: "POST",
        body: JSON.stringify({
          customerId: "cust-foreign",
          lineItems: [{ name: "Consulting", qty: 2, unitPrice: 500, discount: 0, discountMode: "percent", taxRate: 18 }],
        }),
      });
      const res = await postQuotes(req);
      expect(res.status).toBe(404);
      expect(mockCustomerFindOne).toHaveBeenCalledWith({ tenantId: tenantA, _id: "cust-foreign" });
    });

    it("creates quotation with server-calculated financial totals and overrides client tenantId", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockCustomerFindOne.mockResolvedValueOnce({
        _id: "cust-1",
        tenantId: tenantA,
        header: { name: "Client Corp" },
      });
      mockSalesQuotationCreate.mockImplementationOnce(async (data) => ({
        _id: "quote-created-1",
        ...data,
      }));

      const req = new NextRequest("http://localhost:3000/api/sales/quotes", {
        method: "POST",
        body: JSON.stringify({
          tenantId: "ATTACKER_TENANT", // should be strictly ignored/overridden
          customerId: "cust-1",
          lineItems: [
            { name: "Design Service", qty: 10, unitPrice: 100, discount: 10, discountMode: "percent", taxRate: 18 },
          ],
        }),
      });
      const res = await postQuotes(req);
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.success).toBe(true);

      // Verify server-side override of tenantId and user
      expect(mockSalesQuotationCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: tenantA, // overridden by session tenantId!
          createdBy: userA.id,
          taxableAmount: 900, // 10 * 100 - 10% = 900
          totalAmount: 1062, // 900 + 18% (162) = 1062
        })
      );
    });
  });

  describe("GET /api/sales/quotes/[id]", () => {
    it("returns 404 when quote belongs to another tenant", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockSalesQuotationFindOne.mockReturnValueOnce({
        populate: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValueOnce(null), // Tenant mismatch filter prevents match
        }),
      });

      const req = new NextRequest("http://localhost:3000/api/sales/quotes/q-foreign");
      const res = await getQuoteById(req, { params: Promise.resolve({ id: "654321654321654321654321" }) });
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.message).toMatch(/Quote not found/i);
    });

    it("returns quote when owned by session tenant", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      const mockQuote = { _id: "654321654321654321654321", quoteNumber: "QT-101", tenantId: tenantA };
      mockSalesQuotationFindOne.mockReturnValueOnce({
        populate: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValueOnce(mockQuote),
        }),
      });

      const req = new NextRequest("http://localhost:3000/api/sales/quotes/654321654321654321654321");
      const res = await getQuoteById(req, { params: Promise.resolve({ id: "654321654321654321654321" }) });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.quoteNumber).toBe("QT-101");
    });
  });

  describe("PATCH /api/sales/quotes/[id]", () => {
    it("returns 404 if quote is not found in tenant", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockSalesQuotationFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce(null),
      });

      const req = new NextRequest("http://localhost:3000/api/sales/quotes/q1", {
        method: "PATCH",
        body: JSON.stringify({ subject: "Updated Subject" }),
      });
      const res = await patchQuoteById(req, { params: Promise.resolve({ id: "654321654321654321654321" }) });
      expect(res.status).toBe(404);
    });

    it("rejects directly changing status to 'invoiced' (MA-6)", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockSalesQuotationFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({ _id: "q1", status: "sent", tenantId: tenantA }),
      });

      const req = new NextRequest("http://localhost:3000/api/sales/quotes/q1", {
        method: "PATCH",
        body: JSON.stringify({ status: "invoiced" }),
      });
      const res = await patchQuoteById(req, { params: Promise.resolve({ id: "654321654321654321654321" }) });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.code).toBe("INVALID_STATUS");
    });

    it("returns 409 QUOTE_LOCKED when attempting to modify financial lines of an invoiced quote", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockSalesQuotationFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({ _id: "q1", status: "invoiced", tenantId: tenantA }),
      });

      const req = new NextRequest("http://localhost:3000/api/sales/quotes/q1", {
        method: "PATCH",
        body: JSON.stringify({ lineItems: [{ name: "Hacked Item", qty: 99, unitPrice: 1 }] }),
      });
      const res = await patchQuoteById(req, { params: Promise.resolve({ id: "654321654321654321654321" }) });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe("QUOTE_LOCKED");
    });
  });

  describe("DELETE /api/sales/quotes/[id]", () => {
    it("returns 409 QUOTE_LOCKED if quote is already invoiced", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockSalesQuotationFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({ _id: "q1", status: "invoiced", tenantId: tenantA }),
      });

      const req = new NextRequest("http://localhost:3000/api/sales/quotes/q1", { method: "DELETE" });
      const res = await deleteQuoteById(req, { params: Promise.resolve({ id: "654321654321654321654321" }) });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe("QUOTE_LOCKED");
    });

    it("deletes quote if draft or sent", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockSalesQuotationFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({ _id: "q1", status: "draft", tenantId: tenantA }),
      });
      mockSalesQuotationDeleteOne.mockResolvedValueOnce({ deletedCount: 1 });

      const req = new NextRequest("http://localhost:3000/api/sales/quotes/q1", { method: "DELETE" });
      const res = await deleteQuoteById(req, { params: Promise.resolve({ id: "654321654321654321654321" }) });
      expect(res.status).toBe(200);
      expect(mockSalesQuotationDeleteOne).toHaveBeenCalledWith({
        _id: "654321654321654321654321",
        tenantId: tenantA,
      });
    });
  });

  describe("POST /api/sales/quotes/[id]/convert-to-invoice", () => {
    it("returns 409 if quotation was already invoiced", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockSalesQuotationFindOne.mockResolvedValueOnce({
        _id: "q1",
        tenantId: tenantA,
        status: "invoiced",
        convertedInvoiceId: "inv-existing",
      });

      const req = new NextRequest("http://localhost:3000/api/sales/quotes/q1/convert-to-invoice", { method: "POST" });
      const res = await convertQuoteToInvoice(req, { params: Promise.resolve({ id: "q1" }) });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.message).toMatch(/already been invoiced/i);
    });

    it("successfully converts quote to invoice and returns 201", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockSalesQuotationFindOne.mockResolvedValueOnce({
        _id: "q1",
        tenantId: tenantA,
        status: "accepted",
      });

      const req = new NextRequest("http://localhost:3000/api/sales/quotes/q1/convert-to-invoice", { method: "POST" });
      const res = await convertQuoteToInvoice(req, { params: Promise.resolve({ id: "q1" }) });
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(mockConvertQuoteToInvoice).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: tenantA, userId: userA.id })
      );
    });
  });

  describe("POST /api/sales/quotes/[id]/convert-to-order", () => {
    it("returns 404 if quote not found in tenant", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockSalesQuotationFindOne.mockResolvedValueOnce(null);

      const req = new NextRequest("http://localhost:3000/api/sales/quotes/q-other/convert-to-order", { method: "POST" });
      const res = await convertQuoteToOrder(req, { params: Promise.resolve({ id: "q-other" }) });
      expect(res.status).toBe(404);
    });

    it("successfully creates sales order from quotation", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      const mockQuote = { _id: "q1", tenantId: tenantA, quoteNumber: "QT-101", totalAmount: 5000 };
      mockSalesQuotationFindOne.mockResolvedValueOnce(mockQuote);

      const req = new NextRequest("http://localhost:3000/api/sales/quotes/q1/convert-to-order", { method: "POST" });
      const res = await convertQuoteToOrder(req, { params: Promise.resolve({ id: "q1" }) });
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(mockCreateOrderFromQuote).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: tenantA, userId: userA.id, quote: mockQuote })
      );
    });
  });

  describe("Sales Orders API: Security & Lifecycle", () => {
    it("POST /api/sales/sales-orders rejects customer belonging to foreign tenant", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      // rejectForeignRecords checks Customer.exists({ _id, tenantId: { $nin: ['default', 'default-tenant'] } })
      mockCustomerExists.mockResolvedValueOnce(true); // Positively exists in a different tenant!

      const req = new NextRequest("http://localhost:3000/api/sales/sales-orders", {
        method: "POST",
        body: JSON.stringify({
          customerId: "654321654321654321654322",
          lineItems: [{ name: "Widget", qty: 1, unitPrice: 100 }],
        }),
      });
      const res = await postSalesOrders(req);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.message).toMatch(/linked record was not found/i);
    });

    it("POST /api/sales/sales-orders creates order with session tenantId", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockCustomerExists.mockResolvedValueOnce(false); // Customer not foreign
      mockSaleOrderCreate.mockImplementationOnce(async (data) => ({
        _id: "order-1",
        ...data,
      }));

      const req = new NextRequest("http://localhost:3000/api/sales/sales-orders", {
        method: "POST",
        body: JSON.stringify({
          customerId: "654321654321654321654322",
          lineItems: [{ name: "Widget", qty: 2, unitPrice: 200, discount: 0, discountMode: "percent", taxRate: 18 }],
        }),
      });
      const res = await postSalesOrders(req);
      expect(res.status).toBe(201);
      expect(mockSaleOrderCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: tenantA,
          header: expect.objectContaining({ name: "SO-2026-9999" }),
          totals: expect.objectContaining({ amountUntaxed: 400, amountTax: 72, amountTotal: 472 }),
        })
      );
    });

    it("PATCH /api/sales/sales-orders/[id] validates allowed status transitions", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockSaleOrderFindOne.mockResolvedValueOnce({ _id: "so-1", tenantId: tenantA, salesOrderStatus: "draft" });

      const req = new NextRequest("http://localhost:3000/api/sales/sales-orders/so-1", {
        method: "PATCH",
        body: JSON.stringify({ salesOrderStatus: "INVALID_STATUS" }),
      });
      const res = await patchSalesOrderById(req, { params: Promise.resolve({ id: "so-1" }) });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.message).toMatch(/Invalid status/i);
    });

    it("POST /api/sales/sales-orders/[id]/convert-to-invoice rejects already invoiced order with 409", async () => {
      mockAuth.mockResolvedValueOnce({ user: userA });
      mockSaleOrderFindOne.mockResolvedValueOnce({
        _id: "so-1",
        tenantId: tenantA,
        invoicingStatus: "invoiced",
        salesInvoiceIds: ["inv-1"],
      });

      const req = new NextRequest("http://localhost:3000/api/sales/sales-orders/so-1/convert-to-invoice", { method: "POST" });
      const res = await convertOrderToInvoice(req, { params: Promise.resolve({ id: "so-1" }) });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.message).toMatch(/already been invoiced/i);
    });
  });
});

