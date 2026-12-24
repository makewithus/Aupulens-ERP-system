/**
 * A record may not point at another workspace's customer or vendor: screens populate that reference, and AI workflows read
 * it. Models are mocked with a customer in each workspace.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const FOREIGN = "507f1f77bcf86cd799439011";
const OWN = "507f1f77bcf86cd799439022";

const h = vi.hoisted(() => {
  const customers: Record<string, string> = { "507f1f77bcf86cd799439011": "tenant-b", "507f1f77bcf86cd799439022": "tenant-a" };
  return {
    auth: vi.fn(),
    exists: vi.fn(async (f: any) => (customers[String(f._id)] && !f.tenantId.$nin.includes(customers[String(f._id)]) ? { _id: f._id } : null)),
    invoiceCreate: vi.fn(async (d: any) => ({ _id: "i1", ...d })),
    orderSet: vi.fn(),
  };
});

vi.mock("@/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/db", () => ({ default: async () => {} }));
vi.mock("@/models/sales/Customer", () => ({ default: { exists: h.exists, findOne: async () => null, create: vi.fn() } }));
vi.mock("@/models/admin/Vendor", () => ({ default: { exists: async () => null, findOne: async () => null } }));
vi.mock("@/models/shared/Party", () => ({ default: { exists: async () => null, findOne: async () => null } }));
vi.mock("@/lib/accounting/journalParties", async (importOriginal) => ({ ...(await importOriginal<object>()), loadDocParties: async (docs: unknown[]) => docs }));
vi.mock("@/models/finance/Invoice", () => ({ default: { create: h.invoiceCreate, findOne: async () => null, countDocuments: async () => 0, find: () => ({}) } }));
vi.mock("@/models/finance/PurchaseOrder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/models/finance/PurchaseOrder")>();
  return {
    ...actual,
    default: {
      create: h.invoiceCreate,
      findOne: async () => ({ status: "draft" }),
      findOneAndUpdate: (_f: any, u: any) => { h.orderSet(u.$set); const c: any = { populate: () => c, then: (r: any) => r({ _id: "o1" }) }; return c; },
    },
  };
});
vi.mock("@/models/sales/SaleOrder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/models/sales/SaleOrder")>();
  return {
    ...actual,
    default: {
      create: h.invoiceCreate,
      findOne: async () => ({ status: "draft" }),
      findOneAndUpdate: async (_f: any, u: any) => { h.orderSet(u.$set); return { _id: "s1", toObject: () => ({}) }; },
    },
  };
});

import { isForeignCustomer } from "@/lib/tenant/foreignCustomer";
import { POST as createInvoice } from "@/app/api/finance/invoices/route";
import { POST as createBill } from "@/app/api/finance/bills/route";
import { POST as createPo } from "@/app/api/finance/purchase-orders/route";
import { POST as createOrder } from "@/app/api/sales/sale-orders/route";
import { PATCH as patchBill } from "@/app/api/finance/bills/[id]/route";
import { PATCH as patchPo } from "@/app/api/finance/purchase-orders/[id]/route";
import { PATCH as patchOrder } from "@/app/api/sales/sale-orders/[id]/route";

const req = (body: object) => ({ json: async () => body, url: "http://x/", headers: new Headers(), nextUrl: new URL("http://x/") }) as any;
const params = { params: Promise.resolve({ id: "507f1f77bcf86cd799439033" }) };
const message = async (res: Response) => (await res.json().catch(() => ({}))).error;
const REFUSED = "Customer or vendor not found.";

beforeEach(() => {
  vi.clearAllMocks();
  h.auth.mockResolvedValue({ user: { id: "507f1f77bcf86cd799439044", role: "admin", tenantId: "tenant-a" } });
});

describe("isForeignCustomer", () => {
  it("is true only for another workspace's customer", async () => {
    expect(await isForeignCustomer(FOREIGN, "tenant-a")).toBe(true);
    expect(await isForeignCustomer(OWN, "tenant-a")).toBe(false);
    expect(await isForeignCustomer(FOREIGN, "tenant-b")).toBe(false);
  });

  it("leaves empty, malformed and unknown ids to the route", async () => {
    for (const id of [undefined, "", "not-an-id", "507f1f77bcf86cd799439099"]) expect(await isForeignCustomer(id, "tenant-a")).toBe(false);
  });

  it("treats the two default names as one workspace", async () => {
    await isForeignCustomer(OWN, "default-tenant");
    expect(h.exists.mock.calls[0][0].tenantId.$nin).toEqual(["default", "default-tenant"]);
  });
});

describe("routes refuse another workspace's customer", () => {
  it.each([
    ["POST invoice", () => createInvoice(req({ partnerId: FOREIGN, dueDate: "2026-12-01" }))],
    ["POST bill", () => createBill(req({ partnerId: FOREIGN, dueDate: "2026-12-01" }))],
    ["POST purchase order", () => createPo(req({ partnerId: FOREIGN, name: "PO-1" }))],
    ["POST sale order", () => createOrder(req({ header: { name: "SO-1", partnerId: FOREIGN } }))],
    ["PATCH bill", () => patchBill(req({ partnerId: FOREIGN }), params)],
    ["PATCH purchase order", () => patchPo(req({ partnerId: FOREIGN }), params)],
    ["PATCH sale order", () => patchOrder(req({ header: { partnerId: FOREIGN } }), params)],
    ["PATCH sale order, dotted key", () => patchOrder(req({ "header.partnerId": FOREIGN }), params)],
  ])("%s", async (_name, call) => {
    const res = await call();
    expect(res.status).toBe(400);
    expect(await message(res)).toBe(REFUSED);
    expect(h.invoiceCreate).not.toHaveBeenCalled();
    expect(h.orderSet).not.toHaveBeenCalled();
  });

  it("their own customer is not refused", async () => {
    expect(await message(await patchPo(req({ partnerId: OWN }), params))).not.toBe(REFUSED);
    expect(await message(await createPo(req({ partnerId: OWN, name: "PO-1" })))).not.toBe(REFUSED);
  });
});
