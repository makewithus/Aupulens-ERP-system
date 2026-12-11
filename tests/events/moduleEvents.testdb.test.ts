/**
 * EVT-02..07 + INV-5 (D32) on a real disposable replica set: each module's posting/lifecycle transition writes its
 * business event in the same transaction as the document and journal (a failure after the outbox write leaves no
 * event, no journal and no status change), and INV-5 is green for all six modules. Only auth is mocked.
 * Skipped unless QA_RUN_DB_TESTS=1.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import AiEvent from "@/models/ai/AiEvent";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Invoice from "@/models/finance/Invoice";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import StockMove from "@/models/inventory/StockMove";
import Stock from "@/models/inventory/Stock";
import Product from "@/models/inventory/Product";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import Payroll from "@/models/hr/Payroll";
import Project from "@/models/shared/Project";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { runFinancialTransaction, supportsTransactions } from "@/lib/accounting/financialTransaction";
import { postSalesInvoiceJournal } from "@/lib/accounting/salesInvoicePosting";
import { checkInv5 } from "@/lib/accounting/invariants";
import { MODULE_EVENT_KEYS } from "@/lib/events/schemas";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-evt02";
const USER = new mongoose.Types.ObjectId().toString();
const events = (eventKey?: string) => AiEvent.find({ tenantId: T, stream: "business", ...(eventKey ? { eventKey } : {}) }).lean();
const call = async (route: Promise<any>, method: string, id: unknown, body: object) => {
  const mod = await route;
  return mod[method](makeRequest(`http://localhost/x/${id}`, { method, body: JSON.stringify(body) }), { params: Promise.resolve({ id: String(id) }) }) as Promise<Response>;
};
const payrollRoute = () => import("@/app/api/hr/payroll/[id]/route");
const moveRoute = () => import("@/app/api/inventory/stock-moves/[id]/route");
const moRoute = () => import("@/app/api/inventory/operations/manufacturing/[id]/route");
const projectRoute = () => import("@/app/api/projects/[id]/route");
const billRoute = () => import("@/app/api/finance/bills/[id]/route");

/** The outbox write succeeds, then the transaction fails: what an error after the event looks like. */
function failAfterOutboxWrite() {
  const real = AiEvent.updateOne.bind(AiEvent);
  return vi.spyOn(AiEvent, "updateOne").mockImplementationOnce((async (...args: any[]) => {
    await (real as any)(...args);
    throw new Error("failure after the outbox write");
  }) as any);
}

const payroll = (status: string) => Payroll.create({
  tenantId: T, payrollCode: `PAY-${new mongoose.Types.ObjectId()}`, status,
  payrollPeriod: { month: 5, year: 2026, startDate: new Date("2026-05-01"), endDate: new Date("2026-05-31") },
  totals: { totalGross: 50000, totalNet: 45000 },
});
let partnerId: mongoose.Types.ObjectId;
let productId: string;

describe.skipIf(!run)("module business events in-transaction (EVT-02..07) and INV-5", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(supportsTransactions()).toBe(true);
    await Promise.all([AiEvent.init(), JournalEntry.init(), Invoice.init(), SalesInvoice.init(), StockMove.init(), Stock.init(), Payroll.init(), Project.init(), ManufacturingOrder.init()]);
    await ensureChartOfAccounts(T, USER);
    // Real workspaces also run the feature chart seeder, which creates "Net Salary Payable" (salary_payable role).
    await Account.create({ tenantId: T, code: "Payroll-005", name: "Net Salary Payable", account_type: "liability_current", internal_group: "liability", createdBy: USER });
    partnerId = (await Customer.create({ tenantId: T, header: { name: "Evt Co", displayName: "Evt Co", is_company: true }, createdBy: new mongoose.Types.ObjectId() }))._id as any;
    productId = String((await Product.create({ tenantId: T, header: { name: "Lens" }, tab_general_information: { type: "consu" }, createdBy: USER } as any))._id);
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "admin" } } as any);
  }, 60_000);

  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("registers a v1 schema for every module key", () => {
    expect(Object.keys(MODULE_EVENT_KEYS)).toEqual(["sales", "purchase", "inventory", "manufacturing", "hr", "projects"]);
  });

  describe("a failure after the outbox write rolls back the event with the document", () => {
    it("HR payroll approve: no event, no journal, status unchanged", async () => {
      const p = await payroll("reviewed");
      const journals = await JournalEntry.countDocuments({ tenantId: T });
      failAfterOutboxWrite();
      await expect(call(payrollRoute(), "PATCH", p._id, { status: "approved" })).resolves.toHaveProperty("status", 500);
      expect(await events("hr.payroll.approved")).toHaveLength(0);
      expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(journals);
      expect(((await Payroll.findById(p._id).lean()) as any).status).toBe("reviewed");
    });

    it("Inventory move executed: no event, no stock rows, status unchanged", async () => {
      const m = await StockMove.create({ tenantId: T, reference: `MV-F-${Date.now()}`, moveType: "incoming", moveStatus: "destination_assigned",
        destinationLocation: { warehouseName: "WH-A" }, lines: [{ productId, productName: "Lens", demand: 3, unitCost: 10 }] } as any);
      failAfterOutboxWrite();
      await expect(call(moveRoute(), "PATCH", m._id, { moveStatus: "move_executed" })).resolves.toHaveProperty("status", 500);
      expect(await events("inventory.move.executed")).toHaveLength(0);
      expect(await Stock.countDocuments({ tenantId: T, reference: m.reference })).toBe(0);
      expect(((await StockMove.findById(m._id).lean()) as any).moveStatus).toBe("destination_assigned");
    });

    it("Projects status change: no event, status unchanged", async () => {
      const pr = await Project.create({ tenantId: T, name: "Fail project", status: "active" } as any);
      failAfterOutboxWrite();
      await expect(call(projectRoute(), "PUT", pr._id, { status: "completed" })).rejects.toThrow("failure after the outbox write");
      expect(await events("projects.project.status_changed")).toHaveLength(0);
      expect(((await Project.findById(pr._id).lean()) as any).status).toBe("active");
    });

    it("Sales invoice posting: no event, no journal", async () => {
      const inv: any = await (SalesInvoice as any).create({ tenantId: T, number: `INV-F-${Date.now()}`, customerId: partnerId, invoiceDate: new Date(), dueDate: new Date(),
        lineItems: [{ name: "Widget", qty: 1, unitPrice: 1000, discount: 0, discountMode: "percent", taxRate: 0, taxableValue: 1000, lineTotal: 1000 }],
        taxableAmount: 1000, totalDiscount: 0, totalAmount: 1000, status: "saved", payments: [], createdBy: new mongoose.Types.ObjectId() });
      const journals = await JournalEntry.countDocuments({ tenantId: T });
      failAfterOutboxWrite();
      await expect(runFinancialTransaction(async (tx) => {
        await postSalesInvoiceJournal({ invoice: inv, tenantId: T, createdBy: USER, current: { taxableAmount: 1000, totalTax: 0, tcsAmount: 0, tdsAmount: 0 }, tx });
      })).rejects.toThrow("failure after the outbox write");
      expect(await events("sales.invoice.posted")).toHaveLength(0);
      expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(journals);
    });
  });

  it("all six modules emit in their posting transitions and INV-5 is green", async () => {
    const since = new Date(Date.now() - 1000);

    // Sales: an invoice posting (the routes save the invoice in the same transaction).
    const inv: any = await (SalesInvoice as any).create({ tenantId: T, number: `INV-E-${Date.now()}`, customerId: partnerId, invoiceDate: new Date(), dueDate: new Date(),
      lineItems: [{ name: "Widget", qty: 1, unitPrice: 1000, discount: 0, discountMode: "percent", taxRate: 0, taxableValue: 1000, lineTotal: 1000 }],
      taxableAmount: 1000, totalDiscount: 0, totalAmount: 1000, status: "saved", payments: [], createdBy: new mongoose.Types.ObjectId() });
    await runFinancialTransaction(async (tx) => {
      await postSalesInvoiceJournal({ invoice: inv, tenantId: T, createdBy: USER, current: { taxableAmount: 1000, totalTax: 0, tcsAmount: 0, tdsAmount: 0 }, tx });
      await inv.save({ session: tx!.session });
    });

    // Purchase: post an approved bill, then pay it.
    const bill = await Invoice.create({ tenantId: T, name: `BILL-${new mongoose.Types.ObjectId()}`, partnerId, moveType: "in_invoice", state: "approved",
      invoiceDate: new Date(), dueDate: new Date(Date.now() + 30 * 86_400_000), poMatchStatus: "matched",
      invoiceLines: [{ name: "Service", quantity: 1, priceUnit: 500, priceSubtotal: 500 }],
      amountUntaxed: 500, amountTax: 0, amountTotal: 500, amountResidual: 500, paymentState: "not_paid" });
    expect((await call(billRoute(), "PATCH", bill._id, { state: "posted" })).status).toBe(200);
    expect((await call(billRoute(), "PATCH", bill._id, { status: "paid", paidDate: new Date().toISOString() })).status).toBe(200);

    // Inventory: execute a receipt, then create its accounting.
    const m = await StockMove.create({ tenantId: T, reference: `MV-E-${Date.now()}`, moveType: "incoming", moveStatus: "destination_assigned",
      destinationLocation: { warehouseName: "WH-A" }, lines: [{ productId, productName: "Lens", demand: 3, unitCost: 10 }] } as any);
    for (const s of ["move_executed", "valuation_updated", "accounting_created"]) {
      expect((await call(moveRoute(), "PATCH", m._id, { moveStatus: s })).status).toBe(200);
    }
    expect(await Stock.countDocuments({ tenantId: T, reference: m.reference })).toBe(1);

    // Manufacturing: finish an order that passed QC.
    const mo = await ManufacturingOrder.create({ tenantId: T, header: { name: `WH/MO/${new mongoose.Types.ObjectId()}`, productId, quantity: 2 }, components_tab: [], productionStatus: "qc_passed" } as any);
    expect((await call(moRoute(), "PATCH", mo._id, { productionStatus: "finished" })).status).toBe(200);

    // HR: approve, disburse and post a run.
    const p = await payroll("reviewed");
    for (const s of ["approved", "disbursed", "posted_to_gl"]) {
      expect((await call(payrollRoute(), "PATCH", p._id, { status: s })).status).toBe(200);
    }

    // Projects: complete a project.
    const pr = await Project.create({ tenantId: T, name: "Done project", status: "active" } as any);
    expect((await call(projectRoute(), "PUT", pr._id, { status: "completed" })).status).toBe(200);

    const keys = (await events()).map((e) => e.eventKey).sort();
    expect(keys).toEqual([
      "hr.payroll.approved", "hr.payroll.disbursed", "hr.payroll.posted",
      "inventory.move.accounted", "inventory.move.executed",
      "mfg.order.stage_changed",
      "projects.project.status_changed",
      "purchase.bill.payment_posted", "purchase.bill.posted",
      "sales.invoice.posted",
    ]);
    const approved: any = (await events("hr.payroll.approved"))[0];
    expect(approved.payload).toMatchObject({ version: 1, documentId: String(p._id), amountMinor: 5_000_000, previousStatus: "reviewed" });

    const report = await checkInv5(T, { since });
    expect(report.ok).toBe(true);
    for (const mod of Object.keys(MODULE_EVENT_KEYS)) expect(report.modules[mod].documents, mod).toBeGreaterThan(0);

    // A posted document without its event is reported.
    const orphan = await payroll("posted_to_gl");
    const after = await checkInv5(T, { since, modules: ["hr"] });
    expect(after).toMatchObject({ ok: false, modules: { hr: { missing: [String(orphan._id)] } } });
  }, 120_000);

  it("F28: concurrent payroll approve requests yield one 200 and one 409 with a single journal and event", async () => {
    const p = await payroll("reviewed");
    const journalsBefore = await JournalEntry.countDocuments({ tenantId: T });
    const [r1, r2] = await Promise.all([
      call(payrollRoute(), "PATCH", p._id, { status: "approved" }),
      call(payrollRoute(), "PATCH", p._id, { status: "approved" }),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(journalsBefore + 1);
    expect(await AiEvent.countDocuments({ tenantId: T, stream: "business", eventKey: "hr.payroll.approved", "payload.documentId": String(p._id) })).toBe(1);
    expect(((await Payroll.findById(p._id).lean()) as any).status).toBe("approved");
  });
});
