/**
 * D-03 (P1-03B): the legacy /api/accounting/* routes have no middleware role gate, so each handler checks roles itself.
 * Accounts: screen roles only; POST takes an allow-listed body, a known account type and a parent from this workspace.
 * Invoices: finance only; POST forces an unpaid draft customer invoice with tenant-checked references and the period
 * lock; partners from another workspace are never populated; PATCH and from-order are retired (410); DELETE refuses
 * vendor bills and locked periods. Real disposable MongoDB (standalone is enough: no transactions); only auth is
 * mocked. Skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import Customer from "@/models/sales/Customer";
import Product from "@/models/inventory/Product";
import Invoice from "@/models/finance/Invoice";
import TransactionLock from "@/models/finance/TransactionLock";
import { makeRequest } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-d03-legacy";
const OTHER = "tenant-d03-other";
const USER = new mongoose.Types.ObjectId().toString();
const as = (role: string, tenantId = T) => vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId, role } } as any);

const json = (method: string, body?: object) => ({ method, ...(body ? { body: JSON.stringify(body) } : {}) });
const accounts = async (method: "GET" | "POST", body?: object) => {
  const mod = await import("@/app/api/accounting/accounts/route");
  const req = makeRequest("http://localhost/api/accounting/accounts", json(method, body));
  return method === "GET" ? mod.GET(Object.assign(req, { nextUrl: new URL(req.url) })) : mod.POST(req);
};
const invoices = async (method: "GET" | "POST", body?: object) => {
  const mod = await import("@/app/api/accounting/invoices/route");
  return mod[method](makeRequest("http://localhost/api/accounting/invoices", json(method, body)));
};
const invoice = async (method: "GET" | "PATCH" | "DELETE", id: unknown, body?: object) => {
  const mod = await import("@/app/api/accounting/invoices/[id]/route");
  const req = makeRequest(`http://localhost/api/accounting/invoices/${id}`, json(method, body));
  return method === "PATCH" ? mod.PATCH() : mod[method](req, { params: Promise.resolve({ id: String(id) }) });
};

let partnerId: string;
let foreignPartnerId: string;
let ownAccountId: string;
let foreignAccountId: string;
let ownGroupId: string;
let foreignGroupId: string;
let foreignProductId: string;

const account = (tenantId: string, code: string) =>
  Account.create({ tenantId, code, name: `Acc ${code}`, account_type: "income", internal_group: "income", createdBy: USER });
// ACC-03: a parent must be a group account
const group = (tenantId: string, code: string) =>
  Account.create({ tenantId, code, name: `Group ${code}`, accountClass: "group", createdBy: USER });
const doc = (extra: object = {}) =>
  Invoice.create({
    tenantId: T, name: `INV-${new mongoose.Types.ObjectId()}`, partnerId, moveType: "out_invoice", state: "draft",
    invoiceDate: new Date(), invoiceLines: [{ name: "Service", quantity: 1, priceUnit: 100, priceSubtotal: 100 }],
    amountUntaxed: 100, amountTax: 0, amountTotal: 100, amountResidual: 100, paymentState: "not_paid", ...extra,
  });
const lockSales = () =>
  TransactionLock.findOneAndUpdate({ tenantId: T, module: "sales" }, { $set: { isLocked: true, lockedUpToDate: new Date(Date.now() + 86_400_000) } }, { upsert: true });
const validInvoice = () => ({
  moveType: "out_invoice", partnerId, invoiceDate: new Date().toISOString(), dueDate: new Date().toISOString(), state: "draft",
  invoiceLines: [{ name: "Service", quantity: 2, priceUnit: 50, priceSubtotal: 100, accountId: ownAccountId }],
  currencyId: "INR", amountUntaxed: 100, amountTax: 0, amountTotal: 100, sourceDocument: "BILL/1",
});

describe.skipIf(!run)("legacy /api/accounting security (D-03)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    await Promise.all([Account.init(), Invoice.init(), TransactionLock.init()]);
    const customer = (tenantId: string) =>
      Customer.create({ tenantId, header: { name: `Party ${tenantId}`, displayName: "Party", is_company: true }, createdBy: new mongoose.Types.ObjectId() });
    partnerId = String((await customer(T))._id);
    foreignPartnerId = String((await customer(OTHER))._id);
    ownAccountId = String((await account(T, "4000"))._id);
    foreignAccountId = String((await account(OTHER, "4000"))._id);
    ownGroupId = String((await group(T, "400000"))._id);
    foreignGroupId = String((await group(OTHER, "400000"))._id);
    foreignProductId = String((await Product.create({ createdBy: USER, tenantId: OTHER, header: { name: "Other" }, tab_general_information: { type: "consu", default_code: "O-1", list_price: 1, standard_price: 1 } }))._id);
  }, 60_000);

  afterEach(async () => {
    vi.mocked(auth).mockReset();
    await Promise.all([
      Invoice.deleteMany({ tenantId: T }),
      TransactionLock.deleteMany({ tenantId: T }),
      Account.deleteMany({ tenantId: { $in: [T, "default", "default-tenant"] }, _id: { $nin: [ownAccountId, ownGroupId] } }),
    ]);
  });

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  describe("accounts (D-03a, D-03c)", () => {
    it("lets the screen roles read and create, and refuses every other role", async () => {
      for (const role of ["hr", "project", "crm", "user"]) {
        as(role);
        expect((await accounts("GET")).status).toBe(403);
        expect((await accounts("POST", { code: `X-${role}`, name: "X", account_type: "income" })).status).toBe(403);
      }
      for (const [i, role] of ["finance", "sales", "inventory", "manufacturing", "admin", "master-admin"].entries()) {
        as(role);
        expect((await accounts("GET")).status).toBe(200);
        expect((await accounts("POST", { code: `41010${i}`, name: role, account_type: "income" })).status).toBe(201);
      }
      expect(await Account.countDocuments({ tenantId: T, code: /^X-/ })).toBe(0);
    });

    it("ignores server-owned fields and saves the inline pickers' parent_id as parentId", async () => {
      as("sales");
      const res = await accounts("POST", {
        code: "410100", name: "Child", account_type: "income", reconcile: true, description: "d", parent_id: ownGroupId,
        isLocked: true, isSystemSeeded: true, status: "archived", normal_balance: "debit", is_contra_account: true, tenantId: OTHER,
      });
      expect(res.status).toBe(201);
      const saved = (await Account.findOne({ tenantId: T, code: "410100" }).lean()) as any;
      expect(String(saved.parentId)).toBe(ownGroupId);
      expect(saved).toMatchObject({ reconcile: true, description: "d", internal_group: "income", isLocked: false, isSystemSeeded: false });
      expect(saved.normal_balance).toBeUndefined();
      expect(saved.is_contra_account).toBeUndefined();
      expect(saved.status).not.toBe("archived");
    });

    it("refuses an unknown account type, including prototype keys", async () => {
      as("finance");
      for (const account_type of ["bogus", "toString", ["income"]]) {
        expect((await accounts("POST", { code: "4200", name: "Bad", account_type })).status).toBe(400);
      }
      expect(await Account.countDocuments({ tenantId: T, code: "4200" })).toBe(0);
    });

    it("refuses a parent from another workspace, a missing parent, a malformed id and a non-group parent", async () => {
      as("finance");
      for (const parentId of [foreignGroupId, String(new mongoose.Types.ObjectId()), "not-an-id", ownAccountId]) {
        const res = await accounts("POST", { code: "410300", name: "Orphan", account_type: "income", parentId });
        expect(res.status).toBe(422);
        expect((await res.json()).code).toBe("PARENT_INVALID");
      }
      expect(await Account.countDocuments({ tenantId: T, code: "410300" })).toBe(0);
    });

    it("keeps the reserved-tenant alias: a default-tenant session may use a parent stored under default", async () => {
      const parent = await group("default", "900000");
      as("finance", "default-tenant");
      expect((await accounts("POST", { code: "410901", name: "Child", account_type: "income", parent_id: String(parent._id) })).status).toBe(201);
    });
  });

  describe("invoices (D-03b, D3)", () => {
    it("restricts list, read, create and delete to finance roles", async () => {
      const existing = await doc();
      for (const role of ["sales", "inventory", "manufacturing", "hr", "crm", "user"]) {
        as(role);
        expect((await invoices("GET")).status).toBe(403);
        expect((await invoices("POST", validInvoice())).status).toBe(403);
        expect((await invoice("GET", existing._id)).status).toBe(403);
        expect((await invoice("DELETE", existing._id)).status).toBe(403);
      }
      expect(await Invoice.countDocuments({ tenantId: T })).toBe(1);
      as("master-admin");
      expect((await invoices("GET")).status).toBe(200);
    });

    it("lets finance, admin and master-admin read and delete a single invoice, and refuses other roles", async () => {
      for (const role of ["finance", "admin", "master-admin"]) {
        const draft = await doc();
        as("hr");
        expect((await invoice("GET", draft._id)).status).toBe(403);
        expect((await invoice("DELETE", draft._id)).status).toBe(403);
        as(role);
        expect((await invoice("GET", draft._id)).status).toBe(200);
        expect((await invoice("DELETE", draft._id)).status).toBe(200);
        expect(await Invoice.exists({ _id: draft._id })).toBeNull();
      }
    });

    it("creates only an unpaid draft customer invoice, whatever the client sends", async () => {
      as("finance");
      const res = await invoices("POST", {
        ...validInvoice(), state: "posted", paymentState: "paid", amountResidual: 0, moveType: "in_invoice",
        journalId: new mongoose.Types.ObjectId(), poMatchStatus: "matched", paidDate: new Date().toISOString(), tenantId: OTHER,
      });
      expect(res.status).toBe(201);
      const saved = (await Invoice.findById((await res.json())._id).lean()) as any;
      expect(saved).toMatchObject({ tenantId: T, state: "draft", paymentState: "not_paid", amountResidual: 100, amountTotal: 100, moveType: "out_invoice", sourceDocument: "BILL/1" });
      expect(saved.journalId ?? null).toBeNull();
      expect(saved.poMatchStatus).not.toBe("matched");
      expect(saved.paidDate ?? null).toBeNull();
      expect(String(saved.invoiceLines[0].accountId)).toBe(ownAccountId);
    });

    it("refuses references to another workspace's partner, accounts and products", async () => {
      as("finance");
      const line = validInvoice().invoiceLines[0];
      for (const body of [
        { ...validInvoice(), partnerId: foreignPartnerId },
        { ...validInvoice(), invoiceLines: [{ ...line, accountId: foreignAccountId }] },
        { ...validInvoice(), invoiceLines: [{ ...line, productId: foreignProductId }] },
        { ...validInvoice(), receivableAccountId: foreignAccountId },
      ]) {
        expect((await invoices("POST", body)).status).toBe(400);
      }
      expect(await Invoice.countDocuments({ tenantId: T })).toBe(0);
    });

    it("refuses an invoice dated in a locked sales period", async () => {
      await lockSales();
      as("finance");
      expect((await invoices("POST", validInvoice())).status).toBe(403);
      const undated = { ...validInvoice(), invoiceDate: undefined };
      expect((await invoices("POST", undated)).status).toBe(403); // no date means today, which is locked
      expect(await Invoice.countDocuments({ tenantId: T })).toBe(0);
    });

    it("never populates another workspace's partner", async () => {
      const mine = await doc();
      const tainted = await doc({ partnerId: foreignPartnerId });
      as("finance");
      const list = (await (await invoices("GET")).json()).items as any[];
      expect(list.find((i) => String(i._id) === String(mine._id)).partnerId.header.name).toBe(`Party ${T}`);
      expect(list.find((i) => String(i._id) === String(tainted._id)).partnerId).toBeNull();
      expect((await (await invoice("GET", tainted._id)).json()).partnerId).toBeNull();
    });

    it("retires PATCH and from-order with 410 and changes nothing", async () => {
      const existing = await doc();
      as("finance");
      const res = await invoice("PATCH", existing._id, { state: "posted", approvalRequired: false, amountTotal: 1 });
      expect(res.status).toBe(410);
      expect(await res.json()).toMatchObject({ error: expect.stringContaining("/api/finance/invoices/[id]") });
      expect(await Invoice.findById(existing._id).lean()).toMatchObject({ state: "draft", amountTotal: 100 });
      const { POST } = await import("@/app/api/accounting/invoices/from-order/route");
      expect((await POST()).status).toBe(410);
    });

    it("deletes a draft customer invoice, but not a vendor bill or a locked-period draft", async () => {
      as("finance");
      const bill = await doc({ moveType: "in_invoice" });
      const billRes = await invoice("DELETE", bill._id);
      expect(billRes.status).toBe(400);
      expect(await billRes.json()).toMatchObject({ error: expect.stringContaining("/api/finance/bills/[id]") });
      expect(await Invoice.exists({ _id: bill._id })).toBeTruthy();

      const locked = await doc();
      await lockSales();
      expect((await invoice("DELETE", locked._id)).status).toBe(403);
      expect(await Invoice.exists({ _id: locked._id })).toBeTruthy();
      await TransactionLock.deleteMany({ tenantId: T });

      expect((await invoice("DELETE", locked._id)).status).toBe(200);
      expect(await Invoice.exists({ _id: locked._id })).toBeNull();
    });
  });
});
