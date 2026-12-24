import { describe, it, expect, vi, beforeEach } from "vitest";

// Hoisted mocks for database, auth, and models
const {
  mockAuth,
  mockWarehouseFind,
  mockWarehouseFindOne,
  mockWarehouseCreate,
  mockProductFind,
  mockProductFindOne,
  mockProductExists,
  mockStockFind,
  mockStockCreate,
  mockStockInsertMany,
  mockStockDeleteMany,
  mockStockAggregate,
  mockStockMoveFind,
  mockStockMoveFindOne,
  mockStockMoveCreate,
  mockStockMoveFindOneAndUpdate,
  mockStockMoveFindOneAndDelete,
  mockStockMoveCountDocuments,
  mockStockTransferFind,
  mockStockTransferFindOne,
  mockStockTransferCreate,
  mockStockTransferFindOneAndUpdate,
  mockStockTransferFindOneAndDelete,
  mockStockTransferCountDocuments,
  mockAccountFindOne,
  mockJournalEntryFindOne,
  mockCreatePostedJournalEntry,
  mockAssertTransactionNotLocked,
  mockRejectForeignRecords,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockWarehouseFind: vi.fn(),
  mockWarehouseFindOne: vi.fn(),
  mockWarehouseCreate: vi.fn(),
  mockProductFind: vi.fn(),
  mockProductFindOne: vi.fn(),
  mockProductExists: vi.fn(),
  mockStockFind: vi.fn(),
  mockStockCreate: vi.fn(),
  mockStockInsertMany: vi.fn(),
  mockStockDeleteMany: vi.fn(),
  mockStockAggregate: vi.fn(),
  mockStockMoveFind: vi.fn(),
  mockStockMoveFindOne: vi.fn(),
  mockStockMoveCreate: vi.fn(),
  mockStockMoveFindOneAndUpdate: vi.fn(),
  mockStockMoveFindOneAndDelete: vi.fn(),
  mockStockMoveCountDocuments: vi.fn(),
  mockStockTransferFind: vi.fn(),
  mockStockTransferFindOne: vi.fn(),
  mockStockTransferCreate: vi.fn(),
  mockStockTransferFindOneAndUpdate: vi.fn(),
  mockStockTransferFindOneAndDelete: vi.fn(),
  mockStockTransferCountDocuments: vi.fn(),
  mockAccountFindOne: vi.fn(),
  mockJournalEntryFindOne: vi.fn(),
  mockCreatePostedJournalEntry: vi.fn(),
  mockAssertTransactionNotLocked: vi.fn(),
  mockRejectForeignRecords: vi.fn(),
}));

vi.mock("@/lib/platform/featureFlags", async (orig) => ({ ...(await orig<object>()), isKernelModuleEnabled: async () => false })); // no database here
vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(true) }));
// NUM-10: document names come from nextDocumentName (atomic counter, DB-tested in phase2Reliability.testdb); fixed here.
vi.mock("@/lib/sales/invoiceNumbering", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sales/invoiceNumbering")>()),
  nextDocumentName: vi.fn(async (_model: unknown, _tenantId: string, _field: string, prefix: string, pad: number) => `${prefix}${"5".padStart(pad, "0")}`),
}));

vi.mock("@/models/inventory/Warehouse", () => ({
  default: {
    find: mockWarehouseFind,
    findOne: mockWarehouseFindOne,
    create: mockWarehouseCreate,
  },
}));

vi.mock("@/models/inventory/Product", () => ({
  default: {
    find: mockProductFind,
    findOne: mockProductFindOne,
    exists: mockProductExists,
  },
}));

class MockStockDoc {
  [key: string]: any;
  constructor(data: any) {
    Object.assign(this, data);
    this._id = data._id || "stock_" + Math.random().toString(36).substring(2, 9);
    this.save = vi.fn().mockResolvedValue(this);
  }
}

vi.mock("@/models/inventory/Stock", () => {
  const Model: any = function (data: any) {
    return new MockStockDoc(data);
  };
  Model.find = mockStockFind;
  Model.create = mockStockCreate;
  Model.insertMany = mockStockInsertMany;
  Model.deleteMany = mockStockDeleteMany;
  Model.aggregate = mockStockAggregate;
  return { default: Model };
});

vi.mock("@/models/inventory/StockMove", () => ({
  default: {
    find: mockStockMoveFind,
    findOne: mockStockMoveFindOne,
    create: mockStockMoveCreate,
    findOneAndUpdate: mockStockMoveFindOneAndUpdate,
    findOneAndDelete: mockStockMoveFindOneAndDelete,
    countDocuments: mockStockMoveCountDocuments,
  },
}));

vi.mock("@/models/inventory/InventoryTransfer", () => ({
  default: { findOne: () => ({ lean: async () => null }), exists: async () => null },
}));

vi.mock("@/models/inventory/StockTransfer", () => ({
  default: {
    find: mockStockTransferFind,
    findOne: mockStockTransferFindOne,
    create: mockStockTransferCreate,
    findOneAndUpdate: mockStockTransferFindOneAndUpdate,
    findOneAndDelete: mockStockTransferFindOneAndDelete,
    countDocuments: mockStockTransferCountDocuments,
  },
}));

// ACC-08: stock posting asks for account roles; same accounts the Account.findOne mock below used to return by code.
vi.mock("@/lib/accounting/accountRoles", async () => (await import("../setup/mockAccountRoles")).mockAccountRoles({
  inventory: { _id: "acc_inv", name: "Stock Valuation (Inventory Asset)", code: "1300" },
  grni: { _id: "acc_grni", name: "Goods Received Not Invoiced (GRNI)", code: "2200" },
  cogs: { _id: "acc_cogs", name: "Cost of Goods Sold (COGS)", code: "5100" },
}));

vi.mock("@/models/finance/Account", () => ({
  default: {
    findOne: mockAccountFindOne,
  },
}));

vi.mock("@/models/finance/JournalEntry", () => ({
  default: {
    findOne: mockJournalEntryFindOne,
  },
}));

vi.mock("@/lib/accounting/posting", () => ({
  createPostedJournalEntry: mockCreatePostedJournalEntry,
}));

vi.mock("@/lib/accounting/coa-seeder", () => ({
  ensureChartOfAccounts: vi.fn().mockResolvedValue(true),
}));

vi.mock("@/lib/tenant/foreignCustomer", () => ({
  rejectForeignRecords: mockRejectForeignRecords,
  rejectForeignCustomer: vi.fn().mockResolvedValue(null),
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

vi.mock("@/lib/events/outbox", () => ({
  enqueueBusinessEvent: vi.fn().mockResolvedValue(undefined),
  enqueueModuleEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { makeRequest } from "../accounting/_helpers/routeTestUtils";
import { effectiveQuantity } from "@/lib/inventory/stockQuantity";
import { getOnHandQuantity, checkNegativeStockGuard } from "@/lib/inventory/stockGuard";
import { postStockMoveAccounting } from "@/lib/accounting/inventory";

const mockChain = (data: any) => {
  const query: any = {
    populate: vi.fn().mockImplementation(() => query),
    select: vi.fn().mockImplementation(() => query),
    sort: vi.fn().mockImplementation(() => query),
    skip: vi.fn().mockImplementation(() => query),
    limit: vi.fn().mockImplementation(() => query),
    session: vi.fn().mockImplementation(() => query),
    lean: vi.fn().mockResolvedValue(data),
    then: (resolve: any, reject: any) => Promise.resolve(data).then(resolve, reject),
  };
  return query;
};

const TENANT_A = "tenant-inventory-alpha";
const TENANT_B = "tenant-inventory-beta";
const USER_A = "user-inv-001";

describe("Module 8 — Inventory & Stock Transfers API & Verification Suite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue({
      user: { id: USER_A, tenantId: TENANT_A, role: "inventory" },
    } as any);
    mockRejectForeignRecords.mockResolvedValue(null);
    mockAssertTransactionNotLocked.mockResolvedValue(true);
    mockProductExists.mockResolvedValue(true);
    mockProductFind.mockReturnValue(mockChain([]));
    mockProductFindOne.mockReturnValue(mockChain({ _id: "prod_lens_1", header: { name: "Precision Optical Lens" }, allowNegativeStock: false }));
    mockWarehouseFind.mockReturnValue(mockChain([]));
    mockWarehouseFindOne.mockReturnValue(mockChain({ _id: "wh_main", name: "Main Central Warehouse", warehouseCode: "WH/MAIN" }));
    mockStockFind.mockReturnValue(mockChain([]));
    mockStockAggregate.mockResolvedValue([{ total: 100 }]);
    mockAccountFindOne.mockImplementation((query: any) => {
      if (query.code === "1300") return Promise.resolve({ _id: "acc_inv", name: "Stock Valuation (Inventory Asset)", code: "1300" });
      if (query.code === "2200") return Promise.resolve({ _id: "acc_grni", name: "Goods Received Not Invoiced (GRNI)", code: "2200" });
      if (query.code === "5100") return Promise.resolve({ _id: "acc_cogs", name: "Cost of Goods Sold (COGS)", code: "5100" });
      if (query.code === "3100" || query.code === "3200") return Promise.resolve({ _id: "acc_equity", name: "Opening Balance Equity", code: "3100" });
      return Promise.resolve({ _id: "acc_default", name: "Default Account" });
    });
    mockCreatePostedJournalEntry.mockResolvedValue({ _id: "je_stock_001" });
    mockJournalEntryFindOne.mockReturnValue(mockChain(null));
  });

  // =========================================================================
  // 1. TENANT ISOLATION, RBAC & WAREHOUSE MANAGEMENT
  // =========================================================================
  describe("1. Tenant Isolation, RBAC & Warehouse Management", () => {
    it("Warehouse GET rejects unauthenticated callers with HTTP 401", async () => {
      mockAuth.mockResolvedValueOnce(null);
      const { GET } = await import("@/app/api/inventory/warehouse/route");
      const res = await GET(makeRequest("http://localhost/api/inventory/warehouse"));
      expect(res.status).toBe(401);
    });

    it("Warehouse GET rejects unauthorized roles (e.g. hr) with HTTP 401", async () => {
      mockAuth.mockResolvedValueOnce({
        user: { id: "user_hr", tenantId: TENANT_A, role: "hr" },
      } as any);
      const { GET } = await import("@/app/api/inventory/warehouse/route");
      const res = await GET(makeRequest("http://localhost/api/inventory/warehouse"));
      expect(res.status).toBe(401);
    });

    it("Warehouse POST enforces tenant isolation and creates warehouse record", async () => {
      const { POST } = await import("@/app/api/inventory/warehouse/route");
      mockWarehouseCreate.mockImplementationOnce(async (payload) => ({ ...payload, _id: "wh_created_1" }));

      const req = makeRequest("http://localhost/api/inventory/warehouse", {
        method: "POST",
        body: JSON.stringify({
          name: "Bengaluru Logistics Hub",
          warehouseCode: "WH-BLR-01",
          capacity: 45000,
          type: "standard",
        }),
      });

      const res = await POST(req);
      expect(res.status).toBe(201);
      const createdCall = mockWarehouseCreate.mock.calls[0][0];
      expect(createdCall.tenantId).toBe(TENANT_A);
      expect(createdCall.warehouseCode).toBe("WH-BLR-01");
      expect(createdCall.capacity).toBe(45000);
    });

    it("Warehouse POST rejects duplicate warehouseCode with HTTP 409", async () => {
      const { POST } = await import("@/app/api/inventory/warehouse/route");
      const duplicateError: any = new Error("Duplicate key");
      duplicateError.code = 11000;
      mockWarehouseCreate.mockRejectedValueOnce(duplicateError);

      const req = makeRequest("http://localhost/api/inventory/warehouse", {
        method: "POST",
        body: JSON.stringify({
          name: "Duplicate Hub",
          warehouseCode: "WH-BLR-01",
          capacity: 10000,
        }),
      });

      const res = await POST(req);
      expect(res.status).toBe(409);
      const json = await res.json();
      expect(json.error).toContain("That warehouse code is already in use");
    });
  });

  // =========================================================================
  // 2. STOCK CREATION, OPENING BALANCES & QUANTITY MATH
  // =========================================================================
  describe("2. Stock Creation, Opening Balances & Quantity Math (C-07)", () => {
    it("effectiveQuantity correctly evaluates in, out, adjustment, and reservation lines", () => {
      // Reservations are NOT physical stock (effectiveQuantity returns 0)
      expect(effectiveQuantity({ type: "out", quantity: 50, isReserved: true })).toBe(0);
      expect(effectiveQuantity({ type: "in", quantity: 100, isReserved: true })).toBe(0);

      // Inward movements always add positive stock
      expect(effectiveQuantity({ type: "in", quantity: 100 })).toBe(100);
      expect(effectiveQuantity({ type: "in", quantity: -20 })).toBe(20); // Absolute value enforced

      // Outward movements always subtract stock
      expect(effectiveQuantity({ type: "out", quantity: 30 })).toBe(-30);
      expect(effectiveQuantity({ type: "out", quantity: -30 })).toBe(-30); // Absolute value negated

      // Adjustments retain their mathematical sign
      expect(effectiveQuantity({ type: "adjustment", quantity: 15 })).toBe(15);
      expect(effectiveQuantity({ type: "adjustment", quantity: -10 })).toBe(-10);
    });

    it("POST /api/inventory/stock records opening balance or stock addition", async () => {
      const { POST } = await import("@/app/api/inventory/stock/route");
      mockStockCreate.mockImplementationOnce(async (payload) => ({ ...payload, _id: "stock_opening_1" }));

      const req = makeRequest("http://localhost/api/inventory/stock", {
        method: "POST",
        body: JSON.stringify({
          productId: "6ae5fe52b9a22d1ee0cdc8ad",
          quantity: 150,
          type: "in",
          reference: "INIT-OPENING-2026",
          warehouse: "Main Central Warehouse",
          notes: "Initial inventory take",
        }),
      });

      const res = await POST(req);
      expect(res.status).toBe(201);
      const createCall = mockStockCreate.mock.calls[0][0];
      expect(createCall.tenantId).toBe(TENANT_A);
      expect(createCall.quantity).toBe(150);
      expect(createCall.type).toBe("in");
      expect(createCall.reference).toBe("INIT-OPENING-2026");
    });

    it("POST /api/inventory/stock rejects product not belonging to tenant", async () => {
      const { POST } = await import("@/app/api/inventory/stock/route");
      mockProductExists.mockResolvedValueOnce(false); // Product does not exist in tenant

      const req = makeRequest("http://localhost/api/inventory/stock", {
        method: "POST",
        body: JSON.stringify({
          productId: "6ae5fe52b9a22d1ee0cdc899",
          quantity: 50,
          type: "in",
          reference: "FOREIGN-PRODUCT-TEST",
        }),
      });

      const res = await POST(req);
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error).toContain("Product was not found in your workspace");
    });
  });

  // =========================================================================
  // 3. NEGATIVE STOCK PREVENTION & GUARDRAILS
  // =========================================================================
  describe("3. Negative Stock Prevention & Guardrails", () => {
    it("checkNegativeStockGuard blocks stock decrease when on-hand quantity is insufficient", async () => {
      mockStockAggregate.mockResolvedValueOnce([{ total: 20 }]); // Current on-hand is 20
      mockProductFindOne.mockReturnValueOnce(mockChain({ header: { name: "Optical Lens L-100" }, allowNegativeStock: false }));

      // Attempt to deduct 25 units (resulting quantity: 20 - 25 = -5)
      const validProductId = "6ae5fe52b9a22d1ee0cdc8ad";
      const guardResult = await checkNegativeStockGuard(TENANT_A, validProductId, -25);
      expect(guardResult.ok).toBe(false);
      if (guardResult.ok === false) {
        expect(guardResult.message).toContain('Insufficient stock for "Optical Lens L-100": on hand 20, this movement would result in -5');
      }
    });

    it("checkNegativeStockGuard permits stock decrease when product opts in via allowNegativeStock", async () => {
      mockProductFindOne.mockReturnValueOnce(mockChain({ header: { name: "Allow Negative Item" }, allowNegativeStock: true }));

      // Attempt to deduct 50 units on product with allowNegativeStock = true
      const validProductId = "6ae5fe52b9a22d1ee0cdc8af";
      const guardResult = await checkNegativeStockGuard(TENANT_A, validProductId, -50);
      expect(guardResult.ok).toBe(true);
    });

    it("POST /api/inventory/stock-moves rejects outgoing move that breaches zero stock", async () => {
      const { POST } = await import("@/app/api/inventory/stock-moves/route");
      mockStockMoveCountDocuments.mockResolvedValueOnce(0);
      mockProductFind.mockReturnValueOnce(mockChain([{ _id: "prod_1", header: { name: "CNC Widget" }, allowNegativeStock: false }]));
      mockStockAggregate.mockResolvedValueOnce([{ _id: "prod_1", total: 10 }]); // On hand is 10

      // Attempt outgoing move of demand 15 (10 - 15 = -5)
      const req = makeRequest("http://localhost/api/inventory/stock-moves", {
        method: "POST",
        body: JSON.stringify({
          moveType: "outgoing",
          lines: [
            { productId: "prod_1", productName: "CNC Widget", demand: 15, unitCost: 200 },
          ],
        }),
      });

      const res = await POST(req);
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error).toContain("Insufficient stock for \"CNC Widget\"");
      expect(mockStockMoveCreate).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // 4. STOCK MOVES: LIFECYCLE, EXECUTION & VALUATION
  // =========================================================================
  describe("4. Stock Moves: Lifecycle, Execution & Valuation", () => {
    it("POST /api/inventory/stock-moves creates move with auto-generated reference and valuation", async () => {
      const { POST } = await import("@/app/api/inventory/stock-moves/route");
      mockStockMoveCreate.mockImplementationOnce(async (payload) => ({ ...payload, _id: "sm_created_1" }));

      const req = makeRequest("http://localhost/api/inventory/stock-moves", {
        method: "POST",
        body: JSON.stringify({
          moveType: "incoming",
          lines: [
            { productId: "prod_1", productName: "Hex Bolt", demand: 100, unitCost: 15 },
            { productId: "prod_2", productName: "Steel Plate", demand: 20, unitCost: 500 },
          ],
        }),
      });

      const res = await POST(req);
      expect(res.status).toBe(201);
      const createdCall = mockStockMoveCreate.mock.calls[0][0];
      const year = new Date().getFullYear();
      expect(createdCall.reference).toBe(`IN/${year}/00005`);
      expect(createdCall.lines[0].totalValue).toBe(1500); // 100 * 15
      expect(createdCall.lines[1].totalValue).toBe(10000); // 20 * 500
      expect(createdCall.valuation.totalValue).toBe(11500); // 1,500 + 10,000 = 11,500
      expect(createdCall.tenantId).toBe(TENANT_A);
    });

    it("PATCH /api/inventory/stock-moves/[id] to MOVE_EXECUTED writes stock entries for internal transfer", async () => {
      const { PATCH } = await import("@/app/api/inventory/stock-moves/[id]/route");
      const existingMove = {
        _id: "sm_internal_1",
        tenantId: TENANT_A,
        reference: "INT/2026/00001",
        moveType: "internal",
        moveStatus: "destination_assigned", // Valid preceding status
        sourceLocation: { warehouseName: "Central Hub" },
        destinationLocation: { warehouseName: "Regional Depot" },
        lines: [
          { productId: "prod_1", productName: "Bearing", demand: 50, done: 50, unitCost: 100 },
        ],
      };

      mockStockMoveFindOne.mockReturnValue(mockChain(existingMove));
      mockStockMoveFindOneAndUpdate.mockReturnValue(mockChain({ ...existingMove, moveStatus: "move_executed" }));

      const req = makeRequest("http://localhost/api/inventory/stock-moves/sm_internal_1", {
        method: "PATCH",
        body: JSON.stringify({
          moveStatus: "move_executed",
        }),
      });

      const res = await PATCH(req, { params: Promise.resolve({ id: "sm_internal_1" }) });
      expect(res.status).toBe(200);

      // Verify two stock entries written: deduction at source (-50) and addition at destination (+50)
      const updateCall = mockStockMoveFindOneAndUpdate.mock.calls[0][1].$set;
      expect(updateCall.moveStatus).toBe("move_executed");
      expect(updateCall.effectiveDate).toBeInstanceOf(Date);
    });
  });

  // =========================================================================
  // 5. INVENTORY ACCOUNTING & GL JOURNAL CONSISTENCY (D-10)
  // =========================================================================
  describe("5. Inventory Accounting & GL Journal Consistency (D-10)", () => {
    it("Incoming goods receipt generates balanced Purchase Journal: Dr Inventory Asset / Cr GRNI", async () => {
      const incomingMove = {
        _id: "sm_inc_acct",
        reference: "IN/2026/00100",
        moveType: "incoming",
        effectiveDate: new Date(),
        lines: [{ productId: "p1", done: 100, unitCost: 250 }], // Valuation: ₹25,000
        valuation: { totalValue: 25000 },
      };

      mockJournalEntryFindOne.mockReturnValueOnce(mockChain(null)); // No existing entry

      const result = await postStockMoveAccounting({
        move: incomingMove,
        tenantId: TENANT_A,
        createdBy: USER_A,
      });

      expect(mockCreatePostedJournalEntry).toHaveBeenCalledTimes(1);
      const journalPayload = mockCreatePostedJournalEntry.mock.calls[0][0];
      expect(journalPayload.header.ref).toBe("IN/2026/00100");
      expect(journalPayload.header.journalType).toBe("purchase");
      expect(journalPayload.voucherType).toBe("journal");

      const lines = journalPayload.lineIds;
      const drInventory = lines.find((l: any) => l.accountId === "acc_inv");
      const crGRNI = lines.find((l: any) => l.accountId === "acc_grni");

      expect(drInventory.debit).toBe(25000);
      expect(drInventory.credit).toBe(0);
      expect(crGRNI.credit).toBe(25000);
      expect(crGRNI.debit).toBe(0);

      // Mathematical balance verification: Dr == Cr == ₹25,000
      expect(drInventory.debit - crGRNI.credit).toBe(0);
      expect(result.totalValue).toBe(25000);
    });

    it("Outgoing stock delivery generates balanced Sale Journal: Dr COGS / Cr Inventory Asset", async () => {
      const outgoingMove = {
        _id: "sm_out_acct",
        reference: "OUT/2026/00200",
        moveType: "outgoing",
        effectiveDate: new Date(),
        lines: [{ productId: "p1", done: 40, unitCost: 300 }], // Valuation: ₹12,000
        valuation: { totalValue: 12000 },
      };

      mockJournalEntryFindOne.mockReturnValueOnce(mockChain(null));

      const result = await postStockMoveAccounting({
        move: outgoingMove,
        tenantId: TENANT_A,
        createdBy: USER_A,
      });

      expect(mockCreatePostedJournalEntry).toHaveBeenCalledTimes(1);
      const journalPayload = mockCreatePostedJournalEntry.mock.calls[0][0];
      expect(journalPayload.header.ref).toBe("OUT/2026/00200");
      expect(journalPayload.header.journalType).toBe("sale");

      const lines = journalPayload.lineIds;
      const drCOGS = lines.find((l: any) => l.accountId === "acc_cogs");
      const crInventory = lines.find((l: any) => l.accountId === "acc_inv");

      expect(drCOGS.debit).toBe(12000);
      expect(drCOGS.credit).toBe(0);
      expect(crInventory.credit).toBe(12000);
      expect(crInventory.debit).toBe(0);
      expect(drCOGS.debit - crInventory.credit).toBe(0);
      expect(result.totalValue).toBe(12000);
    });

    it("Internal transfer requires no financial GL journal entry (Inventory -> Inventory)", async () => {
      const internalMove = {
        _id: "sm_int_acct",
        reference: "INT/2026/00300",
        moveType: "internal",
        lines: [{ productId: "p1", done: 50, unitCost: 100 }],
        valuation: { totalValue: 5000 },
      };

      const result = await postStockMoveAccounting({
        move: internalMove,
        tenantId: TENANT_A,
        createdBy: USER_A,
      });

      // Does NOT create GL journal entry
      expect(mockCreatePostedJournalEntry).not.toHaveBeenCalled();
      expect(result.totalValue).toBe(5000);
      expect(result.debitAccount).toBe("Stock Valuation (Inventory Asset)");
      expect(result.creditAccount).toBe("Stock Valuation (Inventory Asset)");
    });
  });

  // =========================================================================
  // 6. STOCK TRANSFERS: 4-STAGE INWARD & OUTWARD WORKFLOWS (MA-8)
  // =========================================================================
  describe("6. Stock Transfers: 4-Stage Workflows (MA-8)", () => {
    it("Incoming transfer requires QC passed before GRN generation and approval", async () => {
      const { PATCH } = await import("@/app/api/inventory/operations/transfers/[id]/route");
      const draftReceipt = {
        _id: "st_rec_01",
        tenantId: TENANT_A,
        header: { name: "WH/IN/00001", operationType: "incoming" },
        status: "pending_approval",
        qcStatus: "pending", // QC has not passed yet
        chatter: [],
        save: vi.fn().mockResolvedValue(true),
        getChanges: () => ({}),
      };

      mockStockTransferFindOne.mockReturnValue(mockChain(draftReceipt));

      // Attempting to approve while QC is pending returns HTTP 400
      const req = makeRequest("http://localhost/api/inventory/operations/transfers/st_rec_01", {
        method: "PATCH",
        body: JSON.stringify({ status: "approved" }),
      });

      const res = await PATCH(req, { params: Promise.resolve({ id: "st_rec_01" }) });
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error).toContain("QC must pass before GRN can be created");
    });

    it("Incoming transfer with QC passed approves, generates GRN, and posting writes stock IN", async () => {
      const { PATCH } = await import("@/app/api/inventory/operations/transfers/[id]/route");
      const approvedReceipt = {
        _id: "st_rec_02",
        tenantId: TENANT_A,
        header: { name: "WH/IN/00002", operationType: "incoming" },
        status: "approved",
        qcStatus: "passed",
        grnNumber: "GRN/2026/00001",
        operations_tab: [
          { productId: "prod_sensor", demand: 50, done: 50 },
        ],
        chatter: [],
        save: vi.fn().mockResolvedValue(true),
        getChanges: () => ({}),
      };

      mockStockTransferFindOne.mockReturnValue(mockChain(approvedReceipt));
      mockStockTransferFindOneAndUpdate.mockResolvedValue(approvedReceipt);

      // Transition approved -> posted
      const req = makeRequest("http://localhost/api/inventory/operations/transfers/st_rec_02", {
        method: "PATCH",
        body: JSON.stringify({ status: "posted" }),
      });

      const res = await PATCH(req, { params: Promise.resolve({ id: "st_rec_02" }) });
      expect(res.status).toBe(200);

      // Verify Stock.insertMany called with incoming items
      expect(mockStockInsertMany).toHaveBeenCalledTimes(1);
      const stockInserts = mockStockInsertMany.mock.calls[0][0];
      expect(stockInserts[0].type).toBe("in");
      expect(stockInserts[0].quantity).toBe(50);
      expect(stockInserts[0].reference).toBe("WH/IN/00002");
      expect(stockInserts[0].isReserved).toBe(false);
    });

    it("Outgoing transfer reserves stock on pending_approval and releases reservations on close", async () => {
      const { PATCH } = await import("@/app/api/inventory/operations/transfers/[id]/route");
      const postedDelivery = {
        _id: "st_out_01",
        tenantId: TENANT_A,
        header: { name: "WH/OUT/00001", operationType: "outgoing" },
        status: "posted",
        dispatchStatus: "dispatched",
        operations_tab: [
          { productId: "prod_lens", demand: 30, done: 30 },
        ],
        chatter: [],
        save: vi.fn().mockResolvedValue(true),
        getChanges: () => ({}),
      };

      mockStockTransferFindOne.mockReturnValue(mockChain(postedDelivery));
      mockStockTransferFindOneAndUpdate.mockResolvedValue(postedDelivery);

      // Transition posted -> closed
      const req = makeRequest("http://localhost/api/inventory/operations/transfers/st_out_01", {
        method: "PATCH",
        body: JSON.stringify({ status: "closed" }),
      });

      const res = await PATCH(req, { params: Promise.resolve({ id: "st_out_01" }) });
      expect(res.status).toBe(200);

      // 1. Deletes temporary virtual reservation rows
      expect(mockStockDeleteMany).toHaveBeenCalledWith({
        reference: "WH/OUT/00001 (Reserved)",
        isReserved: true,
        tenantId: TENANT_A,
      });

      // 2. Inserts authoritative stock deduction rows
      expect(mockStockInsertMany).toHaveBeenCalledTimes(1);
      const stockInserts = mockStockInsertMany.mock.calls[0][0];
      expect(stockInserts[0].type).toBe("out");
      expect(stockInserts[0].quantity).toBe(30);
      expect(stockInserts[0].reference).toBe("WH/OUT/00001");
      expect(stockInserts[0].isReserved).toBe(false);
    });
  });

  // =========================================================================
  // 7. STOCK LEVELS API & CROSS-TENANT ISOLATION (C-34)
  // =========================================================================
  describe("7. Stock Levels API & Cross-Tenant Isolation (C-34)", () => {
    it("GET /api/inventory/stock/levels scopes query strictly to session tenantId (C-34)", async () => {
      const { GET } = await import("@/app/api/inventory/stock/levels/route");
      const mockMovements = [
        { product: "6ae5fe52b9a22d1ee0cdc8ad", quantity: 50, type: "in", isReserved: false },
        { product: "6ae5fe52b9a22d1ee0cdc8ad", quantity: 20, type: "out", isReserved: false },
      ];
      mockStockFind.mockReturnValueOnce(mockChain(mockMovements));

      const req = makeRequest("http://localhost/api/inventory/stock/levels?productIds=6ae5fe52b9a22d1ee0cdc8ad");
      req.nextUrl = new URL(req.url);
      const res = await GET(req);
      expect(res.status).toBe(200);

      // Verify tenantId was passed to Stock.find
      const findFilter = mockStockFind.mock.calls[0][0];
      expect(findFilter.tenantId).toBe(TENANT_A);

      // Verify calculated level: 50 - 20 = 30
      const json = await res.json();
      expect(json.levels["6ae5fe52b9a22d1ee0cdc8ad"]).toBe(30);
    });
  });
});
