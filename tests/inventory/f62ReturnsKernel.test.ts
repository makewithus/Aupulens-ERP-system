import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const authMock = vi.fn();
const isKernelMock = vi.fn();
const createDocMock = vi.fn();
const listKernelMock = vi.fn();
const toLegacyMock = vi.fn();
const rejectForeignMock = vi.fn();
const stockCreateMock = vi.fn();
const stockFindMock = vi.fn();
const stockCountMock = vi.fn();
const invExistsMock = vi.fn();

vi.mock("@/auth", () => ({ auth: () => authMock() }));
vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/platform/featureFlags", () => ({ isKernelModuleEnabled: (...a: unknown[]) => isKernelMock(...a) }));
vi.mock("@/lib/kernel", () => ({ createDocument: (...a: unknown[]) => createDocMock(...a) }));
vi.mock("@/lib/tenant/foreignCustomer", () => ({ rejectForeignRecords: (...a: unknown[]) => rejectForeignMock(...a) }));
vi.mock("@/lib/sales/invoiceNumbering", () => ({ nextDocumentName: vi.fn().mockResolvedValue("WH/RET/00001") }));
vi.mock("@/lib/inventory/legacyTransferShape", () => ({
  listKernelTransfers: (...a: unknown[]) => listKernelMock(...a),
  toLegacyTransfers: (...a: unknown[]) => toLegacyMock(...a),
}));
vi.mock("@/models/inventory/StockTransfer", () => ({
  default: {
    create: (...a: unknown[]) => stockCreateMock(...a),
    find: (...a: unknown[]) => stockFindMock(...a),
    countDocuments: (...a: unknown[]) => stockCountMock(...a),
  },
}));
vi.mock("@/models/inventory/InventoryTransfer", () => ({ default: { exists: (...a: unknown[]) => invExistsMock(...a) } }));
vi.mock("@/models/sales/Customer", () => ({ default: { find: vi.fn(() => ({ lean: vi.fn().mockResolvedValue([]) })) } }));
vi.mock("@/models/admin/Vendor", () => ({ default: {} }));
vi.mock("@/models/shared/Party", () => ({ default: {} }));

import { GET, POST } from "@/app/api/inventory/operations/returns/route";
import { KernelError } from "@/lib/kernel/types";

const SESSION = { user: { id: "u1", tenantId: "t1", role: "inventory", name: "Ops" } };
const req = (url: string, body?: object) =>
  new NextRequest(url, body ? { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } } : undefined);

const chain = (rows: unknown[]) => ({
  populate: function () { return this; },
  sort: function () { return this; },
  limit: function () { return this; },
  skip: function () { return this; },
  lean: vi.fn().mockResolvedValue(rows),
});

beforeEach(() => {
  vi.clearAllMocks();
  authMock.mockResolvedValue(SESSION);
  rejectForeignMock.mockResolvedValue(null);
  invExistsMock.mockResolvedValue(null);
});

describe("F62 returns route kernel routing", () => {
  it("routes outgoing returns to kernel return_out when inventory kernel is enabled", async () => {
    isKernelMock.mockResolvedValue(true);
    createDocMock.mockResolvedValue({ doc: { _id: "k1", operation: "return_out" } });
    toLegacyMock.mockResolvedValue([{ _id: "k1", header: { name: "RETOUT/0001", operationType: "outgoing" }, status: "draft" }]);

    const res = await POST(req("http://localhost/api/inventory/operations/returns", {
      header: { operationType: "outgoing", sourceDocument: "WH/IN/0001" },
      operations_tab: [{ productId: "507f1f77bcf86cd799439011", demand: 2, done: 0 }],
    }));

    expect(res.status).toBe(201);
    expect(createDocMock).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: "t1",
      docType: "inventory.transfer",
      data: expect.objectContaining({
        operation: "return_out",
        source: { number: "WH/IN/0001" },
        lines: [{ itemId: "507f1f77bcf86cd799439011", qtyDemand: 2, qtyDone: 0 }],
      }),
    }));
    expect(stockCreateMock).not.toHaveBeenCalled();
    expect((await res.json()).item._id).toBe("k1");
  });

  it("maps incoming returns to return_in and returns KernelError status cleanly", async () => {
    isKernelMock.mockResolvedValue(true);
    createDocMock.mockRejectedValueOnce(new KernelError("VALIDATION_ERROR", "Pick a vendor"));

    const refused = await POST(req("http://localhost/api/inventory/operations/returns", { header: { operationType: "incoming" }, operations_tab: [] }));
    expect(refused.status).toBe(422);
    expect(createDocMock).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ operation: "return_in" }) }));
  });

  it("stays on legacy StockTransfer when inventory kernel is disabled", async () => {
    isKernelMock.mockResolvedValue(false);
    stockCreateMock.mockResolvedValue({ _id: "l1", engine: "legacy" });

    const res = await POST(req("http://localhost/api/inventory/operations/returns", { header: { operationType: "outgoing" }, operations_tab: [] }));
    expect(res.status).toBe(201);
    expect(stockCreateMock).toHaveBeenCalledWith(expect.objectContaining({ engine: "legacy", tenantId: "t1" }));
    expect(createDocMock).not.toHaveBeenCalled();
  });

  it("GET merges kernel return_in/return_out records when kernel is enabled", async () => {
    isKernelMock.mockResolvedValue(true);
    stockFindMock.mockReturnValue(chain([{ _id: "l1", createdAt: "2026-12-01T00:00:00Z" }]));
    stockCountMock.mockResolvedValue(1);
    listKernelMock.mockResolvedValue({ transfers: [{ _id: "k1", createdAt: "2026-12-20T00:00:00Z" }], total: 1 });

    const res = await GET(req("http://localhost/api/inventory/operations/returns?page=1&limit=10"));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(listKernelMock).toHaveBeenCalledWith("t1", expect.any(URLSearchParams), 10, ["return_in", "return_out"]);
    expect(body.total).toBe(2);
    expect(body.items.map((x: any) => x._id)).toEqual(["k1", "l1"]);
  });
});
