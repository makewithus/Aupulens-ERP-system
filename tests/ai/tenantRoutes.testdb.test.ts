/**
 * Real routes on a real, disposable MongoDB with two workspaces. Only auth and event emission are mocked; models, lib/db
 * and the tenant ownership guard are real. Skipped unless QA_RUN_DB_TESTS=1 (see "Disposable MongoDB" in the handoff).
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import mongoose from "mongoose";

const h = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: async () => {} }));

import connectDB from "@/lib/db";
import Expense from "@/models/finance/Expense";
import StockMove from "@/models/inventory/StockMove";
import PeriodClosing from "@/models/finance/PeriodClosing";
import DeliveryChallan from "@/models/sales/DeliveryChallan";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import JournalEntry from "@/models/finance/JournalEntry";
import Customer from "@/models/sales/Customer";
import Account from "@/models/finance/Account";
import Warehouse from "@/models/inventory/Warehouse";
import Product from "@/models/inventory/Product";
import User from "@/models/auth/User";
import Employee from "@/models/hr/Employee";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { PATCH as patchExpense, DELETE as _deleteExpense } from "@/app/api/finance/expenses/[id]/route";
import { POST as createExpense } from "@/app/api/finance/expenses/route";
import { PATCH as patchMove } from "@/app/api/inventory/stock-moves/[id]/route";
import { POST as createMove } from "@/app/api/inventory/stock-moves/route";
import { PATCH as patchPeriod } from "@/app/api/finance/period-closing/[id]/route";
import { PATCH as patchChallan } from "@/app/api/sales/delivery-challans/[id]/route";
import { POST as createChallan } from "@/app/api/sales/delivery-challans/route";
import { POST as createPo } from "@/app/api/finance/purchase-orders/route";
import { PATCH as patchPo } from "@/app/api/finance/purchase-orders/[id]/route";
import { POST as createFinanceInvoice } from "@/app/api/finance/invoices/route";
import { POST as createSalesInvoice } from "@/app/api/sales/invoices/route";
import { POST as createPayment } from "@/app/api/sales/payments/route";
import { PATCH as patchEmployee } from "@/app/api/hr/employees/[id]/route";
import { PATCH as patchProfile } from "@/app/api/profile/route";
import { POST as importCustomers } from "@/app/api/sales/customers/import/execute/route";
import { triggerAutomation } from "@/lib/crm/automationEngine";
import CrmAutomationRule from "@/models/crm/AutomationRule";
import CrmLead from "@/models/crm/Lead";
import * as xlsx from "xlsx";

const run = process.env.QA_RUN_DB_TESTS === "1";
const oid = () => new mongoose.Types.ObjectId();
const ALPHA = "tenant-alpha";
const BRAVO = "tenant-bravo";
const req = (body: object) => ({ json: async () => body, url: "http://x/", headers: new Headers(), nextUrl: new URL("http://x/") }) as any;
const params = (id: unknown) => ({ params: Promise.resolve({ id: String(id) }) });
const signIn = (tenantId: string, id: unknown, role = "admin") => h.auth.mockResolvedValue({ user: { id: String(id), role, tenantId } });

const raw = <T,>(model: any, doc: T) => model.collection.insertOne(doc as any);
const fixtures: any = {};

async function seed(tenantId: string) {
  const f: any = { user: oid(), admin: oid(), expenseAccount: oid(), cash: oid(), warehouse: oid(), product: oid(), customer: oid() };
  await raw(User, { _id: f.user, tenantId, name: "Staff", email: `staff@${tenantId}.test`, role: "finance", status: "active" });
  await raw(User, { _id: f.admin, tenantId, name: "Boss", email: `boss@${tenantId}.test`, role: "admin", status: "active" });
  await raw(Account, { _id: f.expenseAccount, tenantId, name: "Rent", code: "6000", account_type: "expense", internal_group: "expense", active: true });
  await raw(Account, { _id: f.cash, tenantId, name: "Cash", code: "1000", account_type: "asset_cash", internal_group: "asset", active: true });
  await raw(Warehouse, { _id: f.warehouse, tenantId, name: "Main", warehouseCode: `WH-${tenantId}` });
  await raw(Product, { _id: f.product, tenantId, header: { name: "Widget" } });
  await raw(Customer, { _id: f.customer, tenantId, header: { name: `Customer of ${tenantId}` } });
  return f;
}

describe.skipIf(!run)("routes on a real database, two workspaces", () => {
  let a: any;
  let b: any;

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    a = fixtures.a = await seed(ALPHA);
    b = fixtures.b = await seed(BRAVO);
  }, 60_000);

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(() => signIn(ALPHA, a.user));

  const newExpense = async (status = "draft") => {
    const _id = oid();
    await raw(Expense, { _id, tenantId: ALPHA, description: "Taxi", category: "Travel", total: 100, taxAmount: 0, employeeId: a.user, paidBy: "company", accountId: a.expenseAccount, paymentAccountId: a.cash, status, chatter: [] });
    return _id;
  };

  describe("expenses", () => {
    it("runs the full workflow and posts a journal in this workspace", async () => {
      const id = await newExpense();
      for (const status of ["submitted", "approved"]) expect((await patchExpense(req({ status }), params(id))).status).toBe(200);
      const res = await patchExpense(req({ status: "posted" }), params(id));
      expect(res.status).toBe(200);
      const saved = await Expense.findById(id).lean<any>();
      expect(saved.status).toBe("posted");
      expect((await JournalEntry.findById(saved.journalEntryId).lean<any>()).tenantId).toBe(ALPHA);
    });

    it("can't skip approval", async () => {
      const id = await newExpense();
      expect((await patchExpense(req({ status: "posted" }), params(id))).status).toBe(400);
      expect((await Expense.findById(id).lean<any>()).status).toBe("draft");
    });

    it("ignores server-owned fields in the body, and tenant", async () => {
      const id = await newExpense();
      const forged = oid();
      await patchExpense(req({ description: "Edited", journalEntryId: forged, createdBy: forged, tenantId: BRAVO }), params(id));
      const saved = await Expense.findById(id).lean<any>();
      expect(saved).toMatchObject({ description: "Edited", tenantId: ALPHA });
      expect(saved.journalEntryId).toBeUndefined();
      expect(saved.createdBy).toBeUndefined();
    });

    it("a posted expense keeps its amount and status", async () => {
      const id = await newExpense("posted");
      expect((await patchExpense(req({ status: "draft" }), params(id))).status).toBe(400);
      await patchExpense(req({ total: 999, notes: "kept" }), params(id));
      expect(await Expense.findById(id).lean<any>()).toMatchObject({ total: 100, notes: "kept", status: "posted" });
    });

    it("a create can't start posted or carry a journal", async () => {
      expect((await createExpense(req({ description: "X", category: "Y", total: 1, accountId: a.expenseAccount, status: "posted" }))).status).toBe(400);
      const res = await createExpense(req({ description: "New", category: "Y", total: 1, accountId: a.expenseAccount, journalEntryId: oid() }));
      expect(res.status).toBe(200);
      expect((await Expense.findOne({ description: "New" }).lean<any>()).journalEntryId).toBeUndefined();
    });

    it("refuses the other workspace's account, and can't reach its expense", async () => {
      const id = await newExpense();
      expect((await patchExpense(req({ accountId: b.expenseAccount }), params(id))).status).toBe(400);
      signIn(BRAVO, b.user);
      expect((await patchExpense(req({ description: "Hacked" }), params(id))).status).toBe(404);
      expect((await Expense.findById(id).lean<any>()).description).toBe("Taxi");
    });
  });

  describe("stock moves", () => {
    const line = (qty: number) => ({ productId: a.product, productName: "Widget", demand: qty, done: 0, uom: "pcs", unitCost: 10, totalValue: qty * 10 });
    const newMove = async (moveStatus = "requested") => {
      const _id = oid();
      await raw(StockMove, { _id, tenantId: ALPHA, reference: `SM-${_id}`, moveType: "internal", sourceLocation: { warehouseId: a.warehouse }, destinationLocation: { warehouseId: a.warehouse }, scheduledDate: new Date(), lines: [line(5)], moveStatus, valuation: { method: "standard", totalValue: 50 }, accounting: {}, chatter: [] });
      return _id;
    };

    it("edits an open move, ignoring computed and accounting fields", async () => {
      const id = await newMove();
      const forged = oid();
      const res = await patchMove(req({ lines: [line(7)], notes: "ok", valuation: { method: "average", totalValue: 999999 }, accounting: { journalEntryId: forged }, tenantId: BRAVO }), params(id));
      expect(res.status).toBe(200);
      const saved = await StockMove.findById(id).lean<any>();
      expect(saved.lines[0].demand).toBe(7);
      expect(saved.valuation).toMatchObject({ method: "average", totalValue: 50 });
      expect(saved.accounting?.journalEntryId).toBeUndefined();
      expect(saved.tenantId).toBe(ALPHA);
    });

    it("an executed move can't have its quantities edited", async () => {
      const id = await newMove("move_executed");
      await patchMove(req({ lines: [line(500)], notes: "after" }), params(id));
      const saved = await StockMove.findById(id).lean<any>();
      expect(saved.lines[0].demand).toBe(5);
      expect(saved.notes).toBe("after");
    });

    it("a transition still runs its own logic", async () => {
      const id = await newMove();
      expect((await patchMove(req({ moveStatus: "source_validated" }), params(id))).status).toBe(200);
      expect((await StockMove.findById(id).lean<any>()).moveStatus).toBe("source_validated");
      expect((await patchMove(req({ moveStatus: "accounting_created" }), params(id))).status).toBe(400);
    });

    it("a create starts at the default status with a computed valuation", async () => {
      const res = await createMove(req({ moveType: "internal", lines: [line(2)], moveStatus: "accounting_created", accounting: { journalEntryId: oid() }, valuation: { method: "fifo", totalValue: 999999 }, sourceLocation: { warehouseId: a.warehouse }, destinationLocation: { warehouseId: a.warehouse }, scheduledDate: new Date() }));
      expect(res.status).toBe(201);
      const { item } = await res.json();
      expect(item.moveStatus).toBe("requested");
      expect(item.valuation).toMatchObject({ method: "fifo", totalValue: 20 });
      expect(item.accounting?.journalEntryId).toBeUndefined();
    });

    it("refuses the other workspace's warehouse and product, and can't reach its move", async () => {
      const id = await newMove();
      expect((await patchMove(req({ sourceLocation: { warehouseId: b.warehouse } }), params(id))).status).toBe(400);
      expect((await patchMove(req({ lines: [{ ...line(1), productId: b.product }] }), params(id))).status).toBe(400);
      signIn(BRAVO, b.user);
      expect((await patchMove(req({ notes: "Hacked" }), params(id))).status).toBe(404);
    });
  });

  describe("period closing", () => {
    let nextMonth = 0;
    const newPeriod = async () => {
      const _id = oid();
      await raw(PeriodClosing, { _id, tenantId: ALPHA, name: `P-${_id}`, fiscalYear: 2026, month: ++nextMonth, status: "open", createdBy: a.user }); // unique per tenant, year and month
      return _id;
    };

    it("stamps from the session, not the body", async () => {
      const id = await newPeriod();
      const forged = oid();
      expect((await patchPeriod(req({ status: "locked", lockedBy: forged, closedBy: forged, createdBy: forged }), params(id))).status).toBe(200);
      const saved = await PeriodClosing.findById(id).lean<any>();
      expect(saved.status).toBe("locked");
      expect(String(saved.lockedBy)).toBe(String(a.user));
      expect(saved.closedBy).toBeUndefined();
      expect(String(saved.createdBy)).toBe(String(a.user));
    });

    it("a request can't forge stamps without a status change", async () => {
      const id = await newPeriod();
      const forged = oid();
      await patchPeriod(req({ lockedBy: forged, lockedAt: new Date(), snapshot: { netIncome: 1 }, notes: "kept" }), params(id));
      const saved = await PeriodClosing.findById(id).lean<any>();
      expect(saved.lockedBy).toBeUndefined();
      expect(saved.snapshot?.netIncome).toBeUndefined();
      expect(saved.notes).toBe("kept");
    });

    it("refuses an invalid transition, and can't reach the other workspace's period", async () => {
      const id = await newPeriod();
      expect((await patchPeriod(req({ status: "closed" }), params(id))).status).toBe(400);
      signIn(BRAVO, b.user);
      expect((await patchPeriod(req({ notes: "Hacked" }), params(id))).status).toBe(404);
    });
  });

  describe("delivery challans", () => {
    const newChallan = async () => {
      const _id = oid();
      await raw(DeliveryChallan, { _id, tenantId: ALPHA, dcNumber: `DC-${_id}`, customer: "Acme", items: [{ description: "Widget", quantity: 1, unit: "pcs" }], deliveryAddress: "Road 1", status: "pending" });
      return _id;
    };

    it("updates editable fields and status, ignoring the rest", async () => {
      const id = await newChallan();
      const res = await patchChallan(req({ status: "issued", vehicleNumber: "KA01", createdBy: oid(), tenantId: BRAVO }), params(id));
      expect(res.status).toBe(200);
      const saved = await DeliveryChallan.findById(id).lean<any>();
      expect(saved).toMatchObject({ status: "issued", vehicleNumber: "KA01", tenantId: ALPHA });
      expect(saved.createdBy).toBeUndefined();
    });

    it("rejects an unknown status through the schema", async () => {
      const id = await newChallan();
      expect((await patchChallan(req({ status: "stolen" }), params(id))).status).toBeGreaterThanOrEqual(400);
      expect((await DeliveryChallan.findById(id).lean<any>()).status).toBe("pending");
    });

    it("refuses the other workspace's product on update and create", async () => {
      const id = await newChallan();
      const items = [{ productId: b.product, description: "X", quantity: 1, unit: "pcs" }];
      expect((await patchChallan(req({ items }), params(id))).status).toBe(400);
      expect((await createChallan(req({ dcNumber: "DC-NEW", customer: "Acme", deliveryAddress: "Road", items }))).status).toBe(400);
    });

    it("can't reach the other workspace's challan", async () => {
      const id = await newChallan();
      signIn(BRAVO, b.user);
      expect((await patchChallan(req({ notes: "Hacked" }), params(id))).status).toBe(404);
    });
  });

  describe("tenant ownership through real routes", () => {
    const newPo = async () => {
      const _id = oid();
      await raw(PurchaseOrder, { _id, tenantId: ALPHA, name: `PO-${_id}`, partnerId: a.customer, status: "draft", orderLines: [] });
      return _id;
    };

    it("a body naming another tenant fails and the record stays put", async () => {
      const id = await newPo();
      const res = await patchPo(req({ tenantId: BRAVO, notes: "moved" }), params(id));
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect((await PurchaseOrder.findById(id).lean<any>()).tenantId).toBe(ALPHA);
    });

    it("a screen echoing its own tenant still saves", async () => {
      const id = await newPo();
      const res = await patchPo(req({ tenantId: ALPHA, name: "PO-EDIT" }), params(id));
      expect(res.status).toBe(200);
      expect((await PurchaseOrder.findById(id).lean<any>()).name).toBe("PO-EDIT");
    });
  });

  describe("foreign references, two workspaces", () => {
    it("purchase order: own vendor saved, other workspace's refused", async () => {
      const base = { name: "PO-REF", orderLines: [{ productId: a.product, name: "W", quantity: 1, priceUnit: 1, priceSubtotal: 1 }] };
      expect((await createPo(req({ ...base, partnerId: b.customer }))).status).toBe(400);
      expect(await PurchaseOrder.countDocuments({ tenantId: ALPHA, name: "PO-REF" })).toBe(0);
      expect((await createPo(req({ ...base, partnerId: a.customer }))).status).toBeLessThan(300);
    });

    it("finance invoice, sales invoice and payment refuse the other workspace", async () => {
      expect((await createFinanceInvoice(req({ partnerId: b.customer, dueDate: "2026-12-01" }))).status).toBe(400);
      expect((await createFinanceInvoice(req({ partnerId: a.customer, dueDate: "2026-12-01", invoiceLines: [{ accountId: b.expenseAccount, name: "x", priceSubtotal: 1 }] }))).status).toBe(400);
      expect((await createSalesInvoice(req({ customerId: b.customer, status: "draft" }))).status).toBe(400);
      expect((await createPayment(req({ customerId: b.customer, amountReceived: 1, depositToAccountId: a.cash }))).status).toBe(400);
      expect((await createPayment(req({ customerId: a.customer, amountReceived: 1, depositToAccountId: b.cash }))).status).toBe(400);
      expect(await SalesInvoice.countDocuments({ tenantId: ALPHA })).toBe(0);
    });

    it("the other workspace's customer stays unchanged and isn't exposed", async () => {
      expect(((await Customer.findById(b.customer).lean<any>()).header.name)).toBe(`Customer of ${BRAVO}`);
    });
  });

  describe("writes that used to depend on an id or email alone", () => {
    it("a profile edit changes only this workspace's user, and can't grant access", async () => {
      const email = "same@person.test";
      const here = oid();
      const there = oid();
      await raw(User, { _id: here, tenantId: ALPHA, name: "Here", email, role: "sales", status: "active", permissions: [] });
      await raw(User, { _id: there, tenantId: BRAVO, name: "There", email, role: "sales", status: "active" });
      h.auth.mockResolvedValue({ user: { id: String(here), email, role: "sales", tenantId: ALPHA } });
      const res = await patchProfile(req({ name: "Renamed", permissions: ["lead.delete"], userRole: "owner", status: "inactive", tenantId: BRAVO, role: "admin" }));
      expect(res.status).toBe(200);
      expect(await User.findById(here).lean<any>()).toMatchObject({ name: "Renamed", role: "sales", status: "active", permissions: [], tenantId: ALPHA });
      expect(await User.findById(there).lean<any>()).toMatchObject({ name: "There", tenantId: BRAVO });
    });

    it("a customer re-import overwrites in place, under the guard", async () => {
      const sheet = xlsx.utils.json_to_sheet([{ Name: "Import Co", Phone: "9876543210" }]);
      const book = xlsx.utils.book_new();
      xlsx.utils.book_append_sheet(book, sheet, "S");
      const bytes: Buffer = xlsx.write(book, { type: "buffer", bookType: "xlsx" });
      const form = () => {
        const data = new FormData();
        data.set("file", new File([new Uint8Array(bytes)], "c.xlsx"));
        data.set("mapping", JSON.stringify({ displayName: "Name", phone: "Phone" }));
        data.set("duplicateHandling", "overwrite");
        return { formData: async () => data } as any;
      };
      const first = await (await importCustomers(form())).json();
      expect(first).toMatchObject({ imported: 1, errors: [] });
      const second = await importCustomers(form());
      expect(second.status).toBe(200);
      expect(await second.json()).toMatchObject({ overwritten: 1 });
      expect(await Customer.countDocuments({ tenantId: ALPHA, "header.displayName": "Import Co" })).toBe(1);
    });

    it("an automation rule only reaches a record in its own workspace", async () => {
      const lead = oid();
      await raw(CrmLead, { _id: lead, tenantId: BRAVO, lead_name: "Bravo Lead", status: "New" });
      const own = oid();
      await raw(CrmLead, { _id: own, tenantId: ALPHA, lead_name: "Alpha Lead", status: "New" });
      await raw(CrmAutomationRule, { _id: oid(), tenantId: ALPHA, name: "R", entity: "Lead", trigger: "record_created", enabled: true, conditions: [], actions: [{ type: "change_status", payload: { status: "Qualified" } }], createdBy: a.user });
      await triggerAutomation(ALPHA, "record_created", "Lead", String(lead), {});
      expect((await CrmLead.findById(lead).lean<any>()).status).toBe("New");
      await triggerAutomation(ALPHA, "record_created", "Lead", String(own), {});
      expect((await CrmLead.findById(own).lean<any>()).status).toBe("Qualified");
    });
  });

  describe("employee link", () => {
    it("HR can't repoint an employee at an admin, or change an admin's login email", async () => {
      const id = oid();
      await raw(Employee, { _id: id, tenantId: ALPHA, employeeCode: "E1", firstName: "A", lastName: "B", email: `boss@${ALPHA}.test`, phone: "9876543210", userId: a.admin, lifecycleStatus: "active" });
      const other = oid();
      await raw(Employee, { _id: other, tenantId: ALPHA, employeeCode: "E2", firstName: "C", lastName: "D", email: "c@x.test", phone: "9876543211", lifecycleStatus: "active" });
      signIn(ALPHA, a.user, "hr");
      expect((await patchEmployee(req({ userId: a.admin }), params(other))).status).toBe(400);
      expect((await patchEmployee(req({ email: "attacker@evil.test" }), params(id))).status).toBe(200);
      expect((await User.findById(a.admin).lean<any>()).email).toBe(`boss@${ALPHA}.test`);
    });
  });
});
