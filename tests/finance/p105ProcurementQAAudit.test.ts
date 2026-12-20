import { describe, expect, it, vi, beforeEach } from "vitest";

// Mock authentication and database
vi.mock("@/auth", () => ({
  auth: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  default: vi.fn().mockResolvedValue(true),
}));

vi.mock("@/models/finance/Invoice", () => ({
  default: {
    findOne: vi.fn(),
    find: vi.fn(),
    countDocuments: vi.fn(),
    create: vi.fn(),
    findOneAndUpdate: vi.fn(),
    exists: vi.fn(), // NUM-10: bill numbers skip names already taken
  },
}));

// C-12: PO numbers come from an atomic counter seeded with the count; same semantics, in memory.
const poCounters = vi.hoisted(() => new Map<string, number>());
vi.mock("@/lib/sales/invoiceNumbering", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sales/invoiceNumbering")>()),
  getNextSequenceAtLeast: async (tenantId: string, key: string, floor: number) => {
    const next = Math.max(poCounters.get(`${tenantId}:${key}`) ?? 0, floor) + 1;
    poCounters.set(`${tenantId}:${key}`, next);
    return next;
  },
}));

vi.mock("@/models/finance/PurchaseOrder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/models/finance/PurchaseOrder")>();
  return {
    ...actual,
    default: {
      findOne: vi.fn(),
      find: vi.fn(),
      countDocuments: vi.fn(),
      create: vi.fn(),
      exists: vi.fn(),
      findOneAndUpdate: vi.fn(),
    },
  };
});

vi.mock("@/models/sales/Customer", () => ({
  default: {
    findOne: vi.fn(),
    create: vi.fn(),
  },
}));

vi.mock("@/models/inventory/Product", () => ({
  default: {
    find: vi.fn(),
  },
}));

vi.mock("@/models/finance/Account", () => ({
  default: {
    findOne: vi.fn(),
  },
}));

vi.mock("@/lib/accounting/transactionLock", () => ({
  assertTransactionNotLocked: vi.fn().mockResolvedValue(true),
  TransactionLockError: class extends Error {},
}));

vi.mock("@/lib/tenant/foreignCustomer", () => ({
  rejectForeignCustomer: vi.fn().mockResolvedValue(null),
  rejectForeignRecords: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/accounting/coa-seeder", () => ({
  ensureChartOfAccounts: vi.fn().mockResolvedValue(true),
}));

vi.mock("@/lib/accounting/posting", () => ({
  createPostedJournalEntry: vi.fn().mockResolvedValue({ _id: "je1" }),
}));

vi.mock("@/lib/tax/purchaseTaxCompare", () => ({
  comparePurchaseLineTax: vi.fn().mockReturnValue({ status: "matched", differences: [] }),
}));

import { auth } from "@/auth";
import Invoice from "@/models/finance/Invoice";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Product from "@/models/inventory/Product";
import Customer from "@/models/sales/Customer";
import { evaluatePOMatch, runPOMatching, recomputePOBilledQty } from "@/lib/accounting/matching";
import { makeRequest, mockSession } from "../accounting/_helpers/routeTestUtils";

// Helper to mock mongoose query chaining (populate, select, lean, then)
const createQueryMock = (data: any) => {
  const query: any = {
    populate: vi.fn().mockImplementation(() => query),
    select: vi.fn().mockImplementation(() => query),
    lean: vi.fn().mockResolvedValue(data),
    then: (resolve: any, reject: any) => Promise.resolve(data).then(resolve, reject),
  };
  return query;
};

// Helper for other matched bills
const mockOtherMatchedBills = (bills: object[]) => {
  vi.mocked(Invoice.find).mockReturnValue({
    select: () => ({
      lean: async () => bills,
    }),
  } as any);
};

const T = "tenant-qa-p105";
const USER = "user-qa-123";

describe("P1-05 Procurement Automated QA Audit (Mocked Route & Engine Verification)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(auth).mockResolvedValue(mockSession(T, USER));
    mockOtherMatchedBills([]);
    vi.mocked(Product.find).mockReturnValue({
      lean: async () => [],
    } as any);
    vi.mocked(Invoice.findOneAndUpdate).mockImplementation(((_query: any, update: any) => {
      const updated = update?.$set || update || {};
      return createQueryMock(updated);
    }) as any);
    vi.mocked(PurchaseOrder.findOneAndUpdate).mockImplementation(((_query: any, update: any) => {
      const updated = update?.$set || update || {};
      return createQueryMock(updated);
    }) as any);
  });

  // =========================================================================
  // TASK A: C-38 — Bill Save without state transition & Mark Discrepancy
  // =========================================================================
  describe("Task A: C-38 — Bill Save without state transition", () => {
    it("A1 (C-38 fixed): Ordinary Save on an existing draft bill (same-state draft -> draft) succeeds and stays draft", async () => {
      const { PATCH } = await import("@/app/api/finance/bills/[id]/route");

      const existingBill = {
        _id: "bill123",
        tenantId: T,
        state: "draft",
        poReference: "",
        invoiceLines: [{ productId: "p1", name: "Widget", quantity: 2, priceUnit: 100 }],
        amountUntaxed: 200,
        amountTax: 0,
        amountTotal: 200,
        save: vi.fn().mockResolvedValue(true),
      };

      vi.mocked(Invoice.findOne).mockImplementation((() => createQueryMock(existingBill)) as any);

      // Client sends an ordinary Save preserving its current state "draft"
      const req = makeRequest("http://localhost/api/finance/bills/bill123", {
        method: "PATCH",
        body: JSON.stringify({
          state: "draft",
          invoiceLines: [{ productId: "p1", name: "Widget", quantity: 3, priceUnit: 100 }],
        }),
      });

      const res = await PATCH(req, { params: Promise.resolve({ id: "bill123" }) });
      const json = await res.json();

      // C-38: a same-state request is treated as no state change, so the edit is saved
      expect(res.status).toBe(200);
      expect(json.success).toBe(true);
      const update = vi.mocked(Invoice.findOneAndUpdate).mock.calls[0][1] as any;
      expect(update.$set.state).toBeUndefined();
      expect(update.$set.invoiceLines[0].quantity).toBe(3);
    });

    it("A2 (C-38 fixed): Mark Discrepancy on non-PO bill in draft succeeds without a state change", async () => {
      const { PATCH } = await import("@/app/api/finance/bills/[id]/route");

      const existingBill = {
        _id: "bill123",
        tenantId: T,
        state: "draft",
        poReference: "",
        invoiceLines: [{ productId: "p1", name: "Widget", quantity: 2, priceUnit: 100 }],
        amountUntaxed: 200,
        amountTax: 0,
        amountTotal: 200,
        save: vi.fn().mockResolvedValue(true),
      };

      vi.mocked(Invoice.findOne).mockImplementation((() => createQueryMock(existingBill)) as any);

      // Client clicks "Mark Discrepancy" on a non-PO bill
      const req = makeRequest("http://localhost/api/finance/bills/bill123", {
        method: "PATCH",
        body: JSON.stringify({
          poMatchStatus: "mismatch",
        }),
      });

      const res = await PATCH(req, { params: Promise.resolve({ id: "bill123" }) });
      const json = await res.json();

      // C-38: the route's draft target equals the current state, so it is dropped and the marking is saved
      expect(res.status).toBe(200);
      expect(json.success).toBe(true);
      const update = vi.mocked(Invoice.findOneAndUpdate).mock.calls[0][1] as any;
      expect(update.$set.poMatchStatus).toBe("mismatch");
      expect(update.$set.manualReviewRequired).toBe(true);
      expect(update.$set.state).toBeUndefined();
    });

    it("A3: Mark Discrepancy on non-PO bill in pending_approval returns HTTP 400 Invalid state transition from pending_approval to draft", async () => {
      const { PATCH } = await import("@/app/api/finance/bills/[id]/route");

      const existingBill = {
        _id: "bill123",
        tenantId: T,
        state: "pending_approval",
        poReference: "",
        invoiceLines: [{ productId: "p1", name: "Widget", quantity: 2, priceUnit: 100 }],
        amountUntaxed: 200,
        amountTax: 0,
        amountTotal: 200,
        save: vi.fn().mockResolvedValue(true),
      };

      vi.mocked(Invoice.findOne).mockResolvedValue(existingBill as any);

      const req = makeRequest("http://localhost/api/finance/bills/bill123", {
        method: "PATCH",
        body: JSON.stringify({
          poMatchStatus: "mismatch",
        }),
      });

      const res = await PATCH(req, { params: Promise.resolve({ id: "bill123" }) });
      const json = await res.json();

      // Root cause: pending_approval -> draft is not a permitted transition in DOCUMENT_STATUS_TRANSITIONS
      expect(res.status).toBe(400);
      expect(json.error).toBe("Invalid state transition from pending_approval to draft");
    });
  });

  // =========================================================================
  // TASK B: C-15 — Server-side matching
  // =========================================================================
  describe("Task B: C-15 — Server-side matching", () => {
    it("B1: Server ignores client-supplied poMatchStatus: 'matched' and rejects price mismatch with HTTP 400", async () => {
      const { PATCH } = await import("@/app/api/finance/bills/[id]/route");

      const mockPO = {
        _id: "po123",
        name: "PO/2026/0001",
        orderLines: [{ productId: "p1", name: "Widget", productQty: 5, priceUnit: 100, receivedQty: 5, billedQty: 0 }],
      };

      const existingBill = {
        _id: "bill123",
        tenantId: T,
        state: "draft",
        poReference: "PO/2026/0001",
        poMatchStatus: "pending",
        invoiceLines: [{ productId: "p1", name: "Widget", quantity: 2, priceUnit: 150 }], // Overpriced (150 > 100)
        save: vi.fn().mockResolvedValue(true),
      };

      vi.mocked(Invoice.findOne).mockResolvedValue(existingBill as any);
      vi.mocked(PurchaseOrder.findOne).mockResolvedValue(mockPO as any);

      // Client maliciously sends poMatchStatus: "matched" and state: "pending_approval"
      const req = makeRequest("http://localhost/api/finance/bills/bill123", {
        method: "PATCH",
        body: JSON.stringify({
          poMatchStatus: "matched", // Manipulated
          state: "pending_approval",
        }),
      });

      const res = await PATCH(req, { params: Promise.resolve({ id: "bill123" }) });
      const json = await res.json();

      expect(res.status).toBe(400);
      expect(json.error).toContain("PO matching is required before AP invoice approval and posting");
      expect(json.error).toContain("Price mismatch for \"Widget\": Billed price (150) exceeds PO price (100)");
    });

    it("B2: Server validates clean 2-way match and allows transition to pending_approval", async () => {
      const { PATCH } = await import("@/app/api/finance/bills/[id]/route");

      const mockPO = {
        _id: "po123",
        name: "PO/2026/0001",
        orderLines: [{ productId: "p1", name: "Widget", productQty: 5, priceUnit: 100, receivedQty: 0, billedQty: 0 }],
      };

      const existingBill = {
        _id: "bill123",
        tenantId: T,
        state: "draft",
        poReference: "PO/2026/0001",
        poMatchType: "2_way",
        poMatchStatus: "pending",
        invoiceLines: [{ productId: "p1", name: "Widget", quantity: 2, priceUnit: 100 }],
        save: vi.fn().mockResolvedValue(true),
      };

      vi.mocked(Invoice.findOne).mockImplementation(() => createQueryMock(existingBill) as any);
      vi.mocked(PurchaseOrder.findOne).mockImplementation(() => createQueryMock(mockPO) as any);

      const req = makeRequest("http://localhost/api/finance/bills/bill123", {
        method: "PATCH",
        body: JSON.stringify({
          state: "pending_approval",
        }),
      });

      const res = await PATCH(req, { params: Promise.resolve({ id: "bill123" }) });
      expect(res.status).toBe(200);
    });
  });

  // =========================================================================
  // TASK C: C-14 — Cumulative matching
  // =========================================================================
  describe("Task C: C-14 — Cumulative matching", () => {
    it("C1: Multiple bills against one PO are counted cumulatively and reject over-billing", async () => {
      const mockPO = {
        _id: "po123",
        name: "PO/2026/0001",
        orderLines: [{ productId: "p1", name: "Widget", productQty: 5, priceUnit: 100, receivedQty: 5, billedQty: 3 }],
      };
      vi.mocked(PurchaseOrder.findOne).mockResolvedValue(mockPO as any);

      // Other matched bills already billed 3 units
      mockOtherMatchedBills([{ invoiceLines: [{ productId: "p1", quantity: 3 }] }]);

      // Current bill attempts to bill 3 units (3 already + 3 current = 6 > 5)
      const currentBill = {
        _id: "bill456",
        invoiceLines: [{ productId: "p1", name: "Widget", quantity: 3, priceUnit: 100 }],
        poMatchType: "2_way" as const,
      };

      const result = await evaluatePOMatch(currentBill as any, "PO/2026/0001", T);
      expect(result.isMatch).toBe(false);
      expect(result.discrepancies[0]).toContain("Billed quantity (3) plus 3 already billed on other bills exceeds PO quantity (5)");
    });

    it("C2: Multiple bill lines for the same product on the same bill are summed and reject over-billing", async () => {
      const mockPO = {
        _id: "po123",
        name: "PO/2026/0001",
        orderLines: [{ productId: "p1", name: "Widget", productQty: 5, priceUnit: 100, receivedQty: 5, billedQty: 0 }],
      };
      vi.mocked(PurchaseOrder.findOne).mockResolvedValue(mockPO as any);

      // Same bill has two lines for "p1": 3 units + 3 units = 6 units > 5
      const currentBill = {
        _id: "bill456",
        invoiceLines: [
          { productId: "p1", name: "Widget Batch A", quantity: 3, priceUnit: 100 },
          { productId: "p1", name: "Widget Batch B", quantity: 3, priceUnit: 100 },
        ],
        poMatchType: "2_way" as const,
      };

      const result = await evaluatePOMatch(currentBill as any, "PO/2026/0001", T);
      expect(result.isMatch).toBe(false);
      expect(result.discrepancies[0]).toContain("Billed quantity (6) exceeds PO quantity (5)");
    });
  });

  // =========================================================================
  // TASK D: C-22 — PO quantity protection
  // =========================================================================
  describe("Task D: C-22 — PO quantity protection", () => {
    it("D1: PATCH /api/finance/purchase-orders/[id] strips client-supplied receivedQty and billedQty", async () => {
      const { PATCH } = await import("@/app/api/finance/purchase-orders/[id]/route");

      const existingPO = {
        _id: "po123",
        tenantId: T,
        status: "draft",
        orderLines: [
          { _id: "line1", productId: "p1", name: "Widget", productQty: 5, priceUnit: 100, receivedQty: 2, billedQty: 1 },
        ],
        save: vi.fn().mockResolvedValue(true),
      };

      vi.mocked(PurchaseOrder.findOne).mockImplementation(() => createQueryMock(existingPO) as any);
      vi.mocked(PurchaseOrder.findOneAndUpdate).mockImplementation(((_query: any, update: any) => {
        const set = update?.$set || update || {};
        return createQueryMock({ ...existingPO, ...set });
      }) as any);

      // Attacker attempts to modify receivedQty and billedQty via line object and dotted paths
      const req = makeRequest("http://localhost/api/finance/purchase-orders/po123", {
        method: "PATCH",
        body: JSON.stringify({
          orderLines: [
            { _id: "line1", productId: "p1", productQty: 10, priceUnit: 100, receivedQty: 99, billedQty: 99 },
          ],
          "orderLines.0.receivedQty": 99,
          "orderLines.0.billedQty": 99,
        }),
      });

      const res = await PATCH(req, { params: Promise.resolve({ id: "po123" }) });
      expect(res.status).toBe(200);

      // Verify stored values were preserved
      const json = await res.json();
      const updatedLines = json.item.orderLines;
      expect(updatedLines[0].receivedQty).toBe(2);
      expect(updatedLines[0].billedQty).toBe(1);
      expect(json.item["orderLines.0.receivedQty"]).toBeUndefined();
    });

    it("D2: POST /api/finance/purchase-orders enforces receivedQty=0 and billedQty=0 on new orders", async () => {
      const { POST } = await import("@/app/api/finance/purchase-orders/route");

      vi.mocked(PurchaseOrder.countDocuments).mockResolvedValue(0);
      vi.mocked(PurchaseOrder.exists).mockResolvedValue(false as any);
      vi.mocked(PurchaseOrder.create).mockImplementation(async (payload: any) => payload);

      const req = makeRequest("http://localhost/api/finance/purchase-orders", {
        method: "POST",
        body: JSON.stringify({
          partnerId: "partner1",
          orderLines: [
            { productId: "p1", name: "Widget", productQty: 5, priceUnit: 100, receivedQty: 50, billedQty: 50 },
          ],
        }),
      });

      const res = await POST(req);
      expect(res.status).toBe(201);

      // Inspect payload passed to PurchaseOrder.create
      const createCalls = vi.mocked(PurchaseOrder.create).mock.calls;
      const createdPayload = createCalls[0][0] as any;
      expect(createdPayload.orderLines[0].receivedQty).toBe(0);
      expect(createdPayload.orderLines[0].billedQty).toBe(0);
    });
  });

  // =========================================================================
  // TASK E: C-13 — billedQty recalculation
  // =========================================================================
  describe("Task E: C-13 — billedQty recalculation", () => {
    it("E1: Repeated bill matching does not double-count billedQty", async () => {
      const mockPO = {
        _id: "po123",
        name: "PO/2026/0001",
        orderLines: [{ productId: "p1", name: "Widget", productQty: 5, priceUnit: 100, receivedQty: 5, billedQty: 0 }],
        save: vi.fn().mockResolvedValue(true),
      };

      const bill = {
        _id: "bill123",
        moveType: "in_invoice",
        poReference: "PO/2026/0001",
        poMatchType: "2_way",
        poMatchStatus: "pending",
        invoiceLines: [{ productId: "p1", name: "Widget", quantity: 2, priceUnit: 100 }],
        save: vi.fn().mockResolvedValue(true),
      };

      vi.mocked(Invoice.findOne).mockResolvedValue(bill as any);
      vi.mocked(PurchaseOrder.findOne).mockResolvedValue(mockPO as any);

      // First run sets billedQty to 2
      await runPOMatching("bill123", T);
      expect(mockPO.orderLines[0].billedQty).toBe(2);

      // Second run keeps billedQty at 2 (not 4)
      await runPOMatching("bill123", T);
      expect(mockPO.orderLines[0].billedQty).toBe(2);
    });

    it("E2: Cancelled bills are excluded from billedQty calculation", async () => {
      // billedOnPO has state: { $ne: "cancelled" }
      // Mock find returns only non-cancelled bills
      mockOtherMatchedBills([]); // No active matched bills

      const mockPO = {
        _id: "po123",
        name: "PO/2026/0001",
        orderLines: [{ productId: "p1", name: "Widget", productQty: 5, priceUnit: 100, billedQty: 3 }],
        save: vi.fn().mockResolvedValue(true),
      };

      vi.mocked(PurchaseOrder.findOne).mockResolvedValue(mockPO as any);

      // Recompute recalculates from eligible matched bills
      await recomputePOBilledQty("PO/2026/0001", T);
      expect(mockPO.orderLines[0].billedQty).toBe(0);
      expect(mockPO.save).toHaveBeenCalled();
    });
  });

  // =========================================================================
  // TASK F: C-12 — PO numbering
  // =========================================================================
  describe("Task F: C-12 — PO numbering", () => {
    it("F1: When an intermediate PO is deleted, the gap is NOT reused (next free sequence is selected)", async () => {
      const { POST } = await import("@/app/api/finance/purchase-orders/route");
      poCounters.clear(); // a workspace whose POs were numbered by the old count-based code

      // Total count in year is 2 (e.g. PO/2026/0001 and PO/2026/0003 exist, PO/2026/0002 was deleted)
      vi.mocked(PurchaseOrder.countDocuments).mockResolvedValue(2);

      // Exists check: PO/2026/0003 exists!
      vi.mocked(PurchaseOrder.exists).mockImplementation(((query: any) => {
        if (query.name === `PO/${new Date().getFullYear()}/0003`) return Promise.resolve(true);
        return Promise.resolve(false);
      }) as any);

      vi.mocked(PurchaseOrder.create).mockImplementation(async (payload: any) => payload);

      const req = makeRequest("http://localhost/api/finance/purchase-orders", {
        method: "POST",
        body: JSON.stringify({
          partnerId: "partner1",
          orderLines: [{ productId: "p1", name: "Widget", productQty: 1, priceUnit: 100 }],
        }),
      });

      const res = await POST(req);
      const json = await res.json();

      // Sequence starts at count + 1 = 3. Because 0003 exists, while loop increments seq to 4 -> PO/2026/0004
      expect(res.status).toBe(201);
      expect(json.order.name).toBe(`PO/${new Date().getFullYear()}/0004`);
    });

    it("F2: When the latest/tail PO is deleted, its number is NOT reused (C-12, 2026-11-15)", async () => {
      const { POST } = await import("@/app/api/finance/purchase-orders/route");
      poCounters.clear();
      poCounters.set(`${T}:po:${new Date().getFullYear()}`, 3); // 0001..0003 issued by the counter

      // 3 POs were created (0001, 0002, 0003). 0003 is deleted.
      // count is 2.
      vi.mocked(PurchaseOrder.countDocuments).mockResolvedValue(2);

      // Exists check: neither 0003 nor 0004 exists
      vi.mocked(PurchaseOrder.exists).mockResolvedValue(false as any);
      vi.mocked(PurchaseOrder.create).mockImplementation(async (payload: any) => payload);

      const req = makeRequest("http://localhost/api/finance/purchase-orders", {
        method: "POST",
        body: JSON.stringify({
          partnerId: "partner1",
          orderLines: [{ productId: "p1", name: "Widget", productQty: 1, priceUnit: 100 }],
        }),
      });

      const res = await POST(req);
      const json = await res.json();

      // The counter already issued 0003; the deleted number is not handed out again.
      expect(res.status).toBe(201);
      expect(json.order.name).toBe(`PO/${new Date().getFullYear()}/0004`);
    });
  });

  // =========================================================================
  // TASK G: C-37 — Direct approved bill creation
  // =========================================================================
  describe("Task G: C-37 — Direct approved bill creation", () => {
    // Fixed by C-37 (D-12): this test asserted the bug; it now asserts the refusal.
    it.each(["approved", "pending_approval", "posted", "paid"])("G1: POST /api/finance/bills refuses creating a bill as %s (400, nothing created)", async (state) => {
      const { POST } = await import("@/app/api/finance/bills/route");
      vi.mocked(Invoice.countDocuments).mockResolvedValue(0);
      vi.mocked(Invoice.create).mockClear();

      const req = makeRequest("http://localhost/api/finance/bills", {
        method: "POST",
        body: JSON.stringify({
          partnerId: "partner1",
          state,
          invoiceLines: [{ productId: "p1", name: "Widget", quantity: 2, priceUnit: 100 }],
        }),
      });

      const res = await POST(req);
      expect(res.status).toBe(400);
      expect(Invoice.create).not.toHaveBeenCalled();
    });

    it("G2: a draft (explicit or omitted state) is still created", async () => {
      const { POST } = await import("@/app/api/finance/bills/route");
      vi.mocked(Invoice.countDocuments).mockResolvedValue(0);
      vi.mocked(Invoice.create).mockImplementation(async (payload: any) => ({ ...payload, _id: "newBill123" }));
      vi.mocked(Invoice.findOne).mockImplementation((() => createQueryMock({ _id: "newBill123", state: "draft" })) as any);

      for (const body of [{ state: "draft" }, {}]) {
        vi.mocked(Invoice.create).mockClear();
        const res = await POST(makeRequest("http://localhost/api/finance/bills", {
          method: "POST",
          body: JSON.stringify({ partnerId: "partner1", ...body, invoiceLines: [{ productId: "p1", name: "Widget", quantity: 2, priceUnit: 100 }] }),
        }));
        expect(res.status).toBe(200);
        expect(vi.mocked(Invoice.create).mock.calls[0][0]).toMatchObject({ state: "draft" });
      }
    });
  });

  // =========================================================================
  // TASK H: Concurrent approval race
  // =========================================================================
  describe("Task H: Concurrent approval race condition", () => {
    it("H1: Two simultaneous approvals against the same PO both pass matching due to lack of lock (race condition)", async () => {
      const mockPO = {
        _id: "po123",
        name: "PO/2026/0001",
        orderLines: [{ productId: "p1", name: "Widget", productQty: 5, priceUnit: 100, receivedQty: 5, billedQty: 0 }],
      };
      vi.mocked(PurchaseOrder.findOne).mockResolvedValue(mockPO as any);

      // Initially no other matched bills
      mockOtherMatchedBills([]);

      const billA = {
        _id: "billA",
        invoiceLines: [{ productId: "p1", name: "Widget", quantity: 3, priceUnit: 100 }],
        poMatchType: "2_way" as const,
      };

      const billB = {
        _id: "billB",
        invoiceLines: [{ productId: "p1", name: "Widget", quantity: 3, priceUnit: 100 }],
        poMatchType: "2_way" as const,
      };

      // Both requests call evaluatePOMatch concurrently before either has saved poMatchStatus: "matched"
      const [resultA, resultB] = await Promise.all([
        evaluatePOMatch(billA as any, "PO/2026/0001", T),
        evaluatePOMatch(billB as any, "PO/2026/0001", T),
      ]);

      // Both evaluate to true because neither saw the other bill!
      expect(resultA.isMatch).toBe(true);
      expect(resultB.isMatch).toBe(true);
      // Result: total approved billed quantity will be 3 + 3 = 6 > PO quantity 5!
    });
  });
});
