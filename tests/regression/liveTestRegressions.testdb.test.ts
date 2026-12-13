/**
 * Stage 5.8 / REL-04 (QA-03): one regression test per live-test finding REG-01..10 (Cross-module 03 §4; evidence
 * E-1..E-6, live test 4 Dec 2026). Real routes on a disposable replica set; only auth is mocked.
 * Skipped unless QA_RUN_DB_TESTS=1.
 *
 * Findings fixed before this suite pass normally (REG-10). Findings that wait on a Stage 7 module rebuild fail on
 * HEAD and are pinned with `it.fails` (D44): CI stays green, and the day a rebuild fixes one, its `it.fails` starts
 * failing and must become a plain `it`. Run with REG_SHOW_PINNED=1 to run them as plain tests and see why they fail.
 */
import fs from "fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Employee from "@/models/hr/Employee";
import Attendance from "@/models/hr/Attendance";
import Payroll from "@/models/hr/Payroll";
import Product from "@/models/inventory/Product";
import Stock from "@/models/inventory/Stock";
import StockMove from "@/models/inventory/StockMove";
import StockTransfer from "@/models/inventory/StockTransfer";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import Customer from "@/models/sales/Customer";
import CrmAccount from "@/models/crm/Account";
import CrmOpportunity from "@/models/crm/Opportunity";
import Project from "@/models/shared/Project";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { getRoleAccounts } from "@/lib/accounting/accountRoles";
import { supportsTransactions } from "@/lib/accounting/financialTransaction";
import { getOnHandQuantity } from "@/lib/inventory/stockGuard";
import { computeSeries } from "@/lib/analytics/metrics/service";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
/** A finding still open on HEAD, fixed by the Stage 7 ticket named in its title. */
const pinned = process.env.REG_SHOW_PINNED === "1" ? it : it.fails;
const USER = new mongoose.Types.ObjectId().toString();
const as = (tenantId: string, role = "admin") => vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId, role } } as any);

const ROUTES = {
  "hr/payroll": () => import("@/app/api/hr/payroll/route"),
  "hr/payroll/[id]": () => import("@/app/api/hr/payroll/[id]/route"),
  "inventory/operations/transfers": () => import("@/app/api/inventory/operations/transfers/route"),
  "inventory/operations/transfers/[id]": () => import("@/app/api/inventory/operations/transfers/[id]/route"),
  "inventory/operations/manufacturing": () => import("@/app/api/inventory/operations/manufacturing/route"),
  "inventory/operations/manufacturing/[id]": () => import("@/app/api/inventory/operations/manufacturing/[id]/route"),
  "crm/quotes": () => import("@/app/api/crm/quotes/route"),
  "sales/quotes": () => import("@/app/api/sales/quotes/route"),
  projects: () => import("@/app/api/projects/route"),
} as const;

async function call(path: keyof typeof ROUTES, method: string, body?: object, id?: unknown) {
  const mod: any = await ROUTES[path]();
  const req = makeRequest(`http://localhost/api/${path}${id ? `/${id}` : ""}`, body ? { method, body: JSON.stringify(body) } : { method });
  const res: Response = await (id ? mod[method](req, { params: Promise.resolve({ id: String(id) }) }) : mod[method](req));
  return { status: res.status, body: await res.json() };
}
const transfers = "inventory/operations/transfers" as const;
const transfer = "inventory/operations/transfers/[id]" as const;
const product = async (T: string, name: string, standard_price = 0) =>
  String((await Product.create({ tenantId: T, header: { name }, tab_general_information: { type: "consu", standard_price }, createdBy: USER } as any))._id);
const receive = (T: string, productId: string, quantity: number) => Stock.create({ tenantId: T, product: productId, quantity, type: "in", reference: "OPENING" } as any);
const postedJournals = (T: string) => JournalEntry.countDocuments({ tenantId: T, status: "posted" });
async function newTransfer(T: string, operationType: "incoming" | "outgoing", productId: string, qty: number, partnerId?: unknown) {
  return call(transfers, "POST", { header: { operationType, ...(partnerId ? { partnerId: String(partnerId) } : {}) }, operations_tab: [{ productId, demand: qty, done: qty }] });
}
async function step(id: unknown, body: object) {
  const res = await call(transfer, "PATCH", body, id);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

describe.skipIf(!run)("Stage 5.8 live-test regressions REG-01..10", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    expect(supportsTransactions()).toBe(true);
    await Promise.all([JournalEntry.init(), Payroll.init(), Attendance.init(), Stock.init(), StockMove.init(), StockTransfer.init(), ManufacturingOrder.init(), Project.init()]);
  }, 60_000);

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  /** E-2: gross 50,000 with PF 3,600, PT 200, TDS 1,500 (net 44,700), run through the payroll route to `approved`. */
  async function approvedPayroll(T: string, attendanceDays: number) {
    await ensureChartOfAccounts(T, USER);
    // Real workspaces also run the feature chart seeder, which creates "Net Salary Payable" (salary_payable role).
    await Account.create({ tenantId: T, code: "Payroll-005", name: "Net Salary Payable", account_type: "liability_current", internal_group: "liability", createdBy: USER });
    const emp = await Employee.create({
      tenantId: T, employeeCode: "E-1", firstName: "Asha", lastName: "Rao", email: `asha@${T}.test`, phone: "9000000000",
      dateOfJoining: new Date("2026-01-01"), lifecycleStatus: "active",
      salary: { basic: 30000, hra: 12000, da: 0, specialAllowance: 8000, grossSalary: 50000, netSalary: 44700, deductions: { pf: 3600, esi: 0, professionalTax: 200, tds: 1500, otherDeductions: 0 } },
    } as any);
    // Noon on 2..(n+1) November: inside the run's period in any server time zone.
    if (attendanceDays) await Attendance.insertMany(Array.from({ length: attendanceDays }, (_, i) => ({ tenantId: T, employeeId: emp._id, date: new Date(Date.UTC(2026, 10, i + 2, 6, 30)), status: "present" })));
    as(T);
    const created = await call("hr/payroll", "POST", { payrollPeriod: { month: 11, year: 2026 } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.payroll._id;
    for (const status of ["attendance_locked", "computed", "reviewed", "approved"]) {
      const res = await call("hr/payroll/[id]", "PATCH", { status }, id);
      expect(res.status, `${status}: ${JSON.stringify(res.body)}`).toBe(200);
    }
    return (await Payroll.findById(id).lean()) as any;
  }

  pinned("REG-01 payroll posts PF, PT and TDS to liabilities, not only Dr Salary / Cr Net Salary Payable (Stage 7 HR-03, HR-06)", async () => {
    const T = "tenant-reg01";
    const pr = await approvedPayroll(T, 26);
    expect(pr.totals).toMatchObject({ totalGross: 50000, totalNet: 44700 });
    const je: any = await JournalEntry.findById(pr.salaryExpenseJournalId).lean();
    const { salary_payable } = await getRoleAccounts(T, ["salary_payable"]);
    const credits = je.lineIds.filter((l: any) => l.credit > 0);
    const netPayable = credits.filter((l: any) => String(l.accountId) === String(salary_payable._id)).reduce((s: number, l: any) => s + l.credit, 0);
    expect(netPayable).toBe(44700);
    const statutory = credits.filter((l: any) => String(l.accountId) !== String(salary_payable._id));
    expect(statutory.map((l: any) => l.credit).sort((a: number, b: number) => a - b)).toEqual([200, 1500, 3600]);
    const accounts = await Account.find({ _id: { $in: statutory.map((l: any) => l.accountId) } }).lean<any[]>();
    expect(accounts).toHaveLength(3);
    for (const a of accounts) expect(a.internal_group, a.name).toBe("liability");
  }, 60_000);

  pinned("REG-02 payroll cannot pay days with no attendance or leave (Stage 7 HR-04, HR-07)", async () => {
    const pr = await approvedPayroll("tenant-reg02", 0);
    expect(pr.lineItems[0].daysWorked).toBe(0);
    expect(pr.totals.totalGross).toBe(0);
  }, 60_000);

  pinned("REG-03 a validated receipt writes StockMove rows and a journal entry (Stage 7 INV-01..03, PRC-01)", async () => {
    const T = "tenant-reg03";
    await ensureChartOfAccounts(T, USER);
    as(T, "inventory");
    const p = await product(T, "Raw sheet", 100);
    const { body } = await newTransfer(T, "incoming", p, 10);
    const id = body.transfer._id;
    await step(id, { status: "pending_approval" });
    await step(id, { qcStatus: "passed" });
    await step(id, { status: "approved" });
    await step(id, { status: "posted" });
    expect(await getOnHandQuantity(T, p)).toBe(10);
    expect(await StockMove.countDocuments({ tenantId: T, "lines.productId": p })).toBeGreaterThan(0);
    expect(await postedJournals(T)).toBeGreaterThan(0);
  }, 60_000);

  pinned("REG-04 a dispatched delivery reduces stock and posts cost of goods sold (Stage 7 INV-01..03, SAL-02, SAL-03)", async () => {
    const T = "tenant-reg04";
    await ensureChartOfAccounts(T, USER);
    as(T, "inventory");
    const p = await product(T, "Finished lens", 300);
    await receive(T, p, 10);
    const { body } = await newTransfer(T, "outgoing", p, 4);
    const id = body.transfer._id;
    await step(id, { status: "pending_approval" });
    await step(id, { pickStatus: "picked" });
    await step(id, { packStatus: "packed" });
    await step(id, { status: "approved" });
    await step(id, { status: "posted" }); // dispatched
    expect(((await StockTransfer.findById(id).lean()) as any).dispatchStatus).toBe("dispatched");
    expect(await getOnHandQuantity(T, p)).toBe(6);
    expect(await postedJournals(T)).toBeGreaterThan(0);
  }, 60_000);

  pinned("REG-05 reservation is refused when nothing is on hand (Stage 7 INV-02, INV-06)", async () => {
    const T = "tenant-reg05";
    as(T, "inventory");
    const p = await product(T, "Out of stock lens");
    const { body } = await newTransfer(T, "outgoing", p, 4);
    const res = await call(transfer, "PATCH", { status: "pending_approval" }, body.transfer._id);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(await Stock.countDocuments({ tenantId: T, isReserved: true })).toBe(0);
  });

  pinned("REG-06 finished goods are valued at actual cost, not the product's standard cost (Stage 7 MFG-03, MFG-05)", async () => {
    const T = "tenant-reg06";
    await ensureChartOfAccounts(T, USER);
    as(T, "inventory");
    // Components consumed: 4 x 50 + 2 x 100 = 400 for 2 finished units, so actual cost 200 a unit against a standard of 300.
    const [c1, c2, fg] = [await product(T, "Sheet", 50), await product(T, "Frame", 100), await product(T, "Lens kit", 300)];
    await receive(T, c1, 10);
    await receive(T, c2, 10);
    const mo = await ManufacturingOrder.create({
      tenantId: T, header: { name: "WH/MO/REG06", productId: fg, quantity: 2 },
      components_tab: [{ productId: c1, toConsume: 4 }, { productId: c2, toConsume: 2 }], productionStatus: "demand_forecast",
    } as any);
    for (const productionStatus of ["production_order", "material_reserved", "material_issued", "in_production", "qc_pending", "qc_passed", "finished"]) {
      const res = await call("inventory/operations/manufacturing/[id]", "PATCH", { productionStatus }, mo._id);
      expect(res.status, `${productionStatus}: ${JSON.stringify(res.body)}`).toBe(200);
    }
    expect(await getOnHandQuantity(T, fg)).toBe(2);
    const move: any = await StockMove.findOne({ tenantId: T, "lines.productId": fg }).lean();
    expect(move).toBeTruthy();
    const line = move.lines.find((l: any) => String(l.productId) === fg);
    expect(line.unitCost).toBe(200);
    expect(line.totalValue).toBe(400);
  }, 60_000);

  pinned("REG-07 saving a production order without a responsible user returns 422, not 500 (Stage 7 MFG-02)", async () => {
    const T = "tenant-reg07";
    as(T, "inventory");
    const fg = await product(T, "Lens kit");
    const res = await call("inventory/operations/manufacturing", "POST", { header: { productId: fg, quantity: 1, responsibleId: "" } });
    expect(res.status).toBe(422);
  });

  pinned("REG-08 a receipt's partner is a vendor, never a Sales customer (Stage 7 PRC-01, INV-08)", async () => {
    // The receipt screen's picker lists /api/sales/customers; the server must refuse a customer as a receipt partner.
    const T = "tenant-reg08";
    as(T, "inventory");
    const customer = await Customer.create({ tenantId: T, header: { name: "Retail buyer", displayName: "Retail buyer" }, createdBy: new mongoose.Types.ObjectId() } as any);
    const p = await product(T, "Raw sheet");
    const res = await newTransfer(T, "incoming", p, 1, customer._id);
    expect(res.status).toBe(422);
    expect(await StockTransfer.countDocuments({ tenantId: T })).toBe(0);
  });

  pinned("REG-09 creating a quote in CRM and in Sales yields one quote (Stage 7 CRM-01, CRM-02, SAL-01)", async () => {
    const T = "tenant-reg09";
    as(T);
    const [account] = await CrmAccount.collection.insertMany([{ tenantId: T, company_name: "Northwind", createdBy: new mongoose.Types.ObjectId(USER) }] as any).then((r) => Object.values(r.insertedIds));
    const [opportunity] = await CrmOpportunity.collection.insertMany([{ tenantId: T, deal_name: "Lens order", account_id: account, owner_id: new mongoose.Types.ObjectId(USER), createdBy: new mongoose.Types.ObjectId(USER) }] as any).then((r) => Object.values(r.insertedIds));
    const crm = await call("crm/quotes", "POST", {
      account_id: String(account), opportunity_id: String(opportunity), validity_date: "2026-12-31",
      line_items: [{ item_name: "Lens", quantity: 2, unit_price: 500 }],
    });
    expect(crm.status, JSON.stringify(crm.body)).toBe(201);
    const sales = await call("sales/quotes", "GET");
    expect(sales.status).toBe(200);
    expect(sales.body.total).toBe(1);
  });

  it("REG-10 Projects dashboard figures come from data, not constants (fixed by CH-11/CH-10)", async () => {
    // The dashboard reads /api/projects and computes every KPI from it; the old constants are gone.
    const page = fs.readFileSync("app/projects/dashboard/page.tsx", "utf8");
    expect(page).toContain('cachedFetch("/api/projects")');
    expect(page).not.toMatch(/91\.8|8\.5\s*h/);

    const T = "tenant-reg10";
    as(T, "project");
    expect((await call("projects", "GET")).body).toEqual({ success: true, data: [] });
    const q = { metric: "proj.on_time_rate", from: "2026-11-01", to: "2026-11-30", grain: "month", compare: "none" } as const;
    expect((await computeSeries(T, [q]))[0].buckets.map((b) => b.value)).toEqual([null]); // nothing to measure: no figure

    const ist = (d: string) => new Date(`${d}T12:00:00+05:30`);
    await Project.collection.insertMany([
      { tenantId: T, name: "On time", status: "completed", progress: 100, members: [], dueDate: ist("2026-11-20"), createdAt: ist("2026-10-01"), updatedAt: ist("2026-11-15") },
      { tenantId: T, name: "Late", status: "completed", progress: 100, members: [], dueDate: ist("2026-11-10"), createdAt: ist("2026-10-01"), updatedAt: ist("2026-11-25") },
    ]);
    const listed = await call("projects", "GET");
    expect(listed.body.data.map((p: any) => p.name).sort()).toEqual(["Late", "On time"]);
    expect((await computeSeries(T, [q]))[0].buckets.map((b) => b.value)).toEqual([50]);
  });
});
