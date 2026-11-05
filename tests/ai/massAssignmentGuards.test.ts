/**
 * Fields a request must not control, and references that must stay in the workspace, across Sales, CRM, HR and Finance.
 * Models are mocked; each model knows which workspace owns which id.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const FOREIGN = "507f1f77bcf86cd799439011";
const OWN = "507f1f77bcf86cd799439022";
const ADMIN_USER = "507f1f77bcf86cd799439055";
const ID = "507f1f77bcf86cd799439033";

const h = vi.hoisted(() => {
  const owners: Record<string, string> = { "507f1f77bcf86cd799439011": "tenant-b", "507f1f77bcf86cd799439022": "tenant-a" };
  const exists = async (f: any) => (owners[String(f._id)] && !f.tenantId.$nin.includes(owners[String(f._id)]) ? { _id: f._id } : null);
  const chain = (v: any) => { const c: any = { select: () => c, lean: async () => v, populate: () => c, sort: () => c, then: (r: any) => r(v) }; return c; };
  return {
    auth: vi.fn(), exists, chain, saved: vi.fn(), created: vi.fn(), viewUpdate: vi.fn(), typeUpdate: vi.fn(), userUpdate: vi.fn(),
    employee: { current: { userId: null } as any, updated: null as any },
  };
});

vi.mock("@/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/db", () => ({ default: async () => {} }));
vi.mock("@/models/sales/Customer", () => ({ default: { exists: h.exists, findOne: async () => null } }));
vi.mock("@/models/finance/Account", () => ({ default: { exists: h.exists } }));
vi.mock("@/models/finance/BankAccount", () => ({ default: { exists: h.exists } }));
vi.mock("@/models/crm/Account", () => ({ default: { exists: h.exists, init: async () => {} } }));
vi.mock("@/models/crm/Opportunity", () => ({ default: { exists: h.exists, init: async () => {} } }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: async () => {} }));
vi.mock("@/models/sales/SalesInvoice", () => ({ SalesInvoice: { exists: h.exists, find: () => h.chain([]), findOne: async () => null } }));
vi.mock("@/models/auth/User", () => ({ default: { exists: h.exists, findOne: () => h.chain(null), findOneAndUpdate: (...a: any[]) => { h.userUpdate(...a); return h.chain({}); }, init: async () => {} } }));
vi.mock("@/models/sales/SalesView", () => ({ default: { findOneAndUpdate: (...a: any[]) => { h.viewUpdate(...a); return h.chain({ _id: ID }); } } }));
vi.mock("@/models/finance/AccountType", () => ({ default: { findOneAndUpdate: (...a: any[]) => { h.typeUpdate(...a); return h.chain({ _id: ID }); } } }));
vi.mock("@/models/hr/Employee", () => ({
  default: {
    findOne: () => h.chain(h.employee.current),
    findOneAndUpdate: () => h.chain(h.employee.updated),
  },
}));
vi.mock("@/models/crm/Quote", () => {
  class CrmQuote {
    static findOne = async () => new CrmQuote({ _id: "q1", tenantId: "tenant-a", status: "Approved", version: 1, quote_number: "Q1" });
    static init = async () => {};
    data: any;
    _id: any;
    version: any;
    quote_number: any;
    status: any;
    constructor(d: any) { this.data = d; this._id = d._id; this.version = d.version; this.quote_number = d.quote_number; this.status = d.status; h.created(d); }
    toObject() { return { ...this.data }; }
    async save() { h.saved(this.data); }
  }
  return { default: CrmQuote };
});
vi.mock("@/models/crm/CrmAuditLog", () => ({ default: { create: async () => ({}) } }));

import { rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import { POST as createSalesInvoice } from "@/app/api/sales/invoices/route";
import { PATCH as patchSalesInvoice } from "@/app/api/sales/invoices/[id]/route";
import { POST as createPayment } from "@/app/api/sales/payments/route";
import { PATCH as patchPayment } from "@/app/api/sales/payments/[id]/route";
import { POST as createCrmQuote } from "@/app/api/crm/quotes/route";
import { PUT as putCrmQuote } from "@/app/api/crm/quotes/[id]/route";
import { POST as createEmployee } from "@/app/api/hr/employees/route";
import { PATCH as patchEmployee } from "@/app/api/hr/employees/[id]/route";
import { PATCH as patchCustomerView } from "@/app/api/sales/customer-views/[id]/route";
import { PATCH as patchAccountType } from "@/app/api/finance/accounting/account-types/[id]/route";

const req = (body: object) => ({ json: async () => body, url: "http://x/", headers: new Headers(), nextUrl: new URL("http://x/") }) as any;
const params = { params: Promise.resolve({ id: ID }) };
const signIn = (role = "admin") => h.auth.mockResolvedValue({ user: { id: "507f1f77bcf86cd799439044", role, tenantId: "tenant-a", permissions: ["quote.edit", "quote.write", "*"] } });
const text = async (res: Response) => { const b = await res.json().catch(() => ({})); return b.error ?? b.message; };
const REFUSED = "A linked record was not found.";

beforeEach(() => {
  vi.clearAllMocks();
  signIn();
  h.employee.current = { userId: null };
  h.employee.updated = null;
});

describe("foreign references", () => {
  it.each([
    ["sales invoice customer", () => createSalesInvoice(req({ customerId: FOREIGN, status: "draft" }))],
    ["sales invoice bank account", () => createSalesInvoice(req({ bankAccountId: FOREIGN, status: "draft" }))],
    ["sales invoice update", () => patchSalesInvoice(req({ customerId: FOREIGN }), params)],
    ["payment customer", () => createPayment(req({ customerId: FOREIGN, amountReceived: 1, depositToAccountId: OWN }))],
    ["payment deposit account", () => createPayment(req({ customerId: OWN, amountReceived: 1, depositToAccountId: FOREIGN }))],
    ["payment update, allocation to a foreign invoice", () => patchPayment(req({ allocations: [{ invoiceId: FOREIGN, amount: 1 }] }), params)],
    ["CRM quote account", () => createCrmQuote(req({ account_id: FOREIGN }))],
    ["CRM quote opportunity", () => createCrmQuote(req({ opportunity_id: FOREIGN }))],
    ["CRM quote update, owner", () => putCrmQuote(req({ owner_id: FOREIGN }), params)],
  ])("%s is refused", async (_name, call) => {
    const res = await call();
    expect(res.status).toBe(400);
    expect(await text(res)).toBe(REFUSED);
  });

  it("a record of this workspace, or an empty or unknown id, isn't refused", async () => {
    const model = { exists: h.exists };
    expect(await rejectForeignRecords([[model, [OWN, undefined, "", "not-an-id", ID]]], "tenant-a")).toBeNull();
  });
});

describe("CRM quote versions", () => {
  it("a tenant or id in the body can't place the new version elsewhere", async () => {
    await putCrmQuote(req({ tenantId: "tenant-b", _id: FOREIGN, notes: "changed" }), params);
    const version = h.saved.mock.calls[0][0];
    expect(version.tenantId).toBe("tenant-a");
    expect(version._id).toBeUndefined();
    expect(version.notes).toBe("changed");
  });
});

describe("employee link to a login", () => {
  it("a request can't repoint an employee at another user", async () => {
    h.employee.current = { userId: OWN };
    const res = await patchEmployee(req({ userId: ADMIN_USER, email: "attacker@x.test" }), params);
    expect(res.status).toBe(400);
    expect(h.userUpdate).not.toHaveBeenCalled();
  });

  it("the form re-sending the same link is fine, id or populated object", async () => {
    h.employee.current = { userId: OWN };
    h.employee.updated = { firstName: "A", lastName: "B", email: "a@x.test", userId: { _id: OWN, role: "sales" } };
    expect((await patchEmployee(req({ userId: OWN }), params)).status).toBe(200);
    expect((await patchEmployee(req({ userId: { _id: OWN } }), params)).status).toBe(200);
  });

  it("a request can't choose the link when creating an employee", async () => {
    const res = await createEmployee(req({ userId: ADMIN_USER, firstName: "A", lastName: "B", email: "a@x.test" }));
    expect(res.status).toBe(400);
  });

  const linkedTo = (role: string) => { h.employee.updated = { firstName: "A", lastName: "B", email: "new@x.test", phone: "9876543210", userId: { _id: ADMIN_USER, role } }; };

  it("HR can't change a linked admin's login email", async () => {
    signIn("hr");
    linkedTo("admin");
    await patchEmployee(req({ email: "new@x.test", phone: "9876543210" }), params);
    expect(h.userUpdate.mock.calls[0][1].$set).not.toHaveProperty("email");
    expect(h.userUpdate.mock.calls[0][1].$set.phone).toBe("9876543210");
  });

  it("an admin can, and HR still can for ordinary staff", async () => {
    linkedTo("admin");
    await patchEmployee(req({ email: "new@x.test" }), params);
    expect(h.userUpdate.mock.calls[0][1].$set.email).toBe("new@x.test");
    vi.clearAllMocks();
    signIn("hr");
    linkedTo("sales");
    await patchEmployee(req({ email: "new@x.test" }), params);
    expect(h.userUpdate.mock.calls[0][1].$set.email).toBe("new@x.test");
  });
});

describe("system records", () => {
  it("a request can't clear isSystem, which protects them from deletion", async () => {
    expect((await patchCustomerView(req({ isSystem: false }), params)).status).toBe(400);
    expect((await patchAccountType(req({ isSystem: false }), params)).status).toBe(400);
    expect(h.viewUpdate).not.toHaveBeenCalled();
    expect(h.typeUpdate).not.toHaveBeenCalled();
  });

  it("ordinary edits still go through", async () => {
    await patchCustomerView(req({ name: "My view" }), params);
    expect(h.viewUpdate.mock.calls[0][1]).toEqual({ $set: { name: "My view" } });
  });
});
