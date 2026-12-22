/**
 * §61.14 Phase D (COR-20: #1 Payroll, #2 Stock & Manufacturing) regression test.
 * Real disposable local MongoDB (replica set rs0 on 27183); skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import Payroll from "@/models/hr/Payroll";
import Product from "@/models/inventory/Product";
import Stock from "@/models/inventory/Stock";
import StockMove from "@/models/inventory/StockMove";
import StockTransfer from "@/models/inventory/StockTransfer";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import { seedNewChartOfAccounts } from "@/lib/accounting/coa-feature-seeder";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { supportsTransactions } from "@/lib/accounting/financialTransaction";
import { makeRequest } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const USER = new mongoose.Types.ObjectId().toString();

let seq = 0;
async function freshTenant(prefix: string, kernelInventory = false) {
  const tenantId = `cor-phase-d-${prefix}-${++seq}-${Date.now().toString(36)}`;
  await Organization.create({
    name: `Org ${tenantId}`,
    subdomain: tenantId,
    ownerUserId: new mongoose.Types.ObjectId(USER),
    settings: { kernel: { inventory: { enabled: kernelInventory } } },
  } as any);
  await seedNewChartOfAccounts(tenantId, USER);
  vi.mocked(auth).mockResolvedValue({
    user: { id: USER, tenantId, role: "admin", name: "Admin Test" },
  } as any);
  return tenantId;
}

describe.skipIf(!run)("§61.14 Phase D (COR-20: #1 Payroll, #2 Stock & Manufacturing)", () => {
  const tenants: string[] = [];

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    expect(supportsTransactions()).toBe(true);
    await Promise.all([
      Organization.init(),
      Account.init(),
      JournalEntry.init(),
      Payroll.init(),
      Product.init(),
      Stock.init(),
      StockMove.init(),
      StockTransfer.init(),
      InventoryTransfer.init(),
      ManufacturingOrder.init(),
    ]);
  }, 60_000);

  afterAll(async () => {
    if (tenants.length > 0) {
      await Promise.all([
        Organization.deleteMany({ subdomain: { $in: tenants } }),
        Account.deleteMany({ tenantId: { $in: tenants } }),
        JournalEntry.deleteMany({ tenantId: { $in: tenants } }),
        Payroll.deleteMany({ tenantId: { $in: tenants } }),
        Product.deleteMany({ tenantId: { $in: tenants } }),
        Stock.deleteMany({ tenantId: { $in: tenants } }),
        StockMove.deleteMany({ tenantId: { $in: tenants } }),
        StockTransfer.deleteMany({ tenantId: { $in: tenants } }),
        InventoryTransfer.deleteMany({ tenantId: { $in: tenants } }),
        ManufacturingOrder.deleteMany({ tenantId: { $in: tenants } }),
      ]);
    }
  });

  it("#1 Payroll: splits PF/PT/TDS credits to statutory_payable/tds_payable and dates accrual journal at period endDate", async () => {
    const T = await freshTenant("pay");
    tenants.push(T);

    const periodEnd = new Date("2026-05-31T00:00:00.000Z");
    const payroll = await Payroll.create({
      tenantId: T,
      payrollCode: `PAY-MAY-${Date.now()}`,
      status: "reviewed",
      payrollPeriod: {
        month: 5,
        year: 2026,
        startDate: new Date("2026-05-01T00:00:00.000Z"),
        endDate: periodEnd,
      },
      lineItems: [
        {
          employeeId: new mongoose.Types.ObjectId(),
          employeeCode: "E001",
          employeeName: "Asha Rao",
          basic: 30000,
          hra: 12000,
          da: 0,
          specialAllowance: 8000,
          grossSalary: 50000,
          deductions: {
            pf: 1800,
            esi: 0,
            professionalTax: 200,
            tds: 3000,
            otherDeductions: 0,
            totalDeductions: 5000,
          },
          netSalary: 45000,
        },
      ],
      totals: {
        totalGross: 50000,
        totalDeductions: 5000,
        totalNet: 45000,
        totalOvertime: 0,
        totalLOP: 0,
        currency: "INR",
      },
    } as any);

    const { PATCH } = await import("@/app/api/hr/payroll/[id]/route");
    const res = await PATCH(
      makeRequest(`http://localhost/api/hr/payroll/${payroll._id}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "approved" }),
      }),
      { params: Promise.resolve({ id: String(payroll._id) }) },
    );
    expect(res.status).toBe(200);

    const je = await JournalEntry.findOne({ tenantId: T, "header.ref": payroll.payrollCode }).lean<any>();
    expect(je).toBeTruthy();
    expect(new Date(je.header.date).toISOString().slice(0, 10)).toBe("2026-05-31");

    const [salExp, salPay, statPay, tdsPay] = await Promise.all([
      getRoleAccount(T, "salary_expense"),
      getRoleAccount(T, "salary_payable"),
      getRoleAccount(T, "statutory_payable"),
      getRoleAccount(T, "tds_payable"),
    ]);

    const dr = je.lineIds.reduce((s: number, l: any) => s + Number(l.debit || 0), 0);
    const cr = je.lineIds.reduce((s: number, l: any) => s + Number(l.credit || 0), 0);
    expect(dr).toBe(50000);
    expect(cr).toBe(50000);
    expect(je.lineIds.find((l: any) => String(l.accountId) === String(salExp._id))?.debit).toBe(50000);
    expect(je.lineIds.find((l: any) => String(l.accountId) === String(salPay._id))?.credit).toBe(45000);
    expect(je.lineIds.find((l: any) => String(l.accountId) === String(statPay._id))?.credit).toBe(2000);
    expect(je.lineIds.find((l: any) => String(l.accountId) === String(tdsPay._id))?.credit).toBe(3000);
  });

  it("#2 Stock (kernel enabled on fresh org): POST /api/inventory/operations/transfers handles empty optional header strings and validates cleanly", async () => {
    const T = await freshTenant("kern", true);
    tenants.push(T);

    const prod = await Product.create({
      tenantId: T,
      header: { name: "Steel Widget" },
      tab_general_information: { type: "consu", default_code: "SW-1", standard_price: 100 },
      createdBy: USER,
    } as any);

    const { POST } = await import("@/app/api/inventory/operations/transfers/route");
    const { PATCH, GET } = await import("@/app/api/inventory/operations/transfers/[id]/route");

    const createRes = await POST(
      makeRequest("http://localhost/api/inventory/operations/transfers", {
        method: "POST",
        body: JSON.stringify({
          header: { operationType: "incoming", partnerId: "", warehouseId: "", scheduledDate: "" },
          operations_tab: [{ productId: String(prod._id), demand: 5, done: 5 }],
        }),
      }),
    );
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    const id = created.transfer._id;

    const getRes = await GET(
      makeRequest(`http://localhost/api/inventory/operations/transfers/${id}`),
      { params: Promise.resolve({ id: String(id) }) },
    );
    expect(getRes.status).toBe(200);

    const patchRes = await PATCH(
      makeRequest(`http://localhost/api/inventory/operations/transfers/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "posted" }),
      }),
      { params: Promise.resolve({ id: String(id) }) },
    );
    const patchJson = await patchRes.clone().json().catch(() => null);
    expect(patchRes.status, JSON.stringify(patchJson)).toBe(200);

    const je = await JournalEntry.findOne({ tenantId: T }).lean<any>();
    expect(je).toBeTruthy();
    const dr = je.lineIds.reduce((s: number, l: any) => s + Number(l.debit || 0), 0);
    const cr = je.lineIds.reduce((s: number, l: any) => s + Number(l.credit || 0), 0);
    expect(dr).toBe(500);
    expect(cr).toBe(500);
  });

  it("#2 Stock & Manufacturing (legacy path, kernel off): receipt, delivery and production finish each post one balanced journal", async () => {
    const T = await freshTenant("legacy", false);
    tenants.push(T);

    const rm = await Product.create({
      tenantId: T,
      header: { name: "Raw Steel" },
      tab_general_information: { type: "consu", default_code: "RM-1", standard_price: 100 },
      createdBy: USER,
    } as any);
    const fg = await Product.create({
      tenantId: T,
      header: { name: "Finished Frame" },
      tab_general_information: { type: "consu", default_code: "FG-1", standard_price: 0 },
      createdBy: USER,
    } as any);

    const { POST: postTransfer } = await import("@/app/api/inventory/operations/transfers/route");
    const { PATCH: patchTransfer } = await import("@/app/api/inventory/operations/transfers/[id]/route");
    const { PATCH: patchMo } = await import("@/app/api/inventory/operations/manufacturing/[id]/route");

    // 1. Incoming receipt: 10 units @ ₹100 = ₹1,000 (Dr inventory / Cr grni)
    const inRes = await postTransfer(
      makeRequest("http://localhost/api/inventory/operations/transfers", {
        method: "POST",
        body: JSON.stringify({
          header: { name: "WH/IN/COR-1", operationType: "incoming", scheduledDate: new Date().toISOString() },
          operations_tab: [{ productId: String(rm._id), demand: 10, done: 10 }],
        }),
      }),
    );
    expect(inRes.status).toBe(201);
    const inId = (await inRes.json()).transfer._id;
    expect((await patchTransfer(makeRequest(`http://localhost/x/${inId}`, { method: "PATCH", body: JSON.stringify({ status: "pending_approval" }) }), { params: Promise.resolve({ id: inId }) })).status).toBe(200);
    expect((await patchTransfer(makeRequest(`http://localhost/x/${inId}`, { method: "PATCH", body: JSON.stringify({ qcStatus: "passed" }) }), { params: Promise.resolve({ id: inId }) })).status).toBe(200);
    expect((await patchTransfer(makeRequest(`http://localhost/x/${inId}`, { method: "PATCH", body: JSON.stringify({ status: "approved" }) }), { params: Promise.resolve({ id: inId }) })).status).toBe(200);
    expect((await patchTransfer(makeRequest(`http://localhost/x/${inId}`, { method: "PATCH", body: JSON.stringify({ status: "posted" }) }), { params: Promise.resolve({ id: inId }) })).status).toBe(200);

    const inJe = await JournalEntry.findOne({ tenantId: T, "header.ref": "WH/IN/COR-1" }).lean<any>();
    expect(inJe).toBeTruthy();
    const [invAcc, grniAcc, cogsAcc, fgAcc] = await Promise.all([
      getRoleAccount(T, "inventory"),
      getRoleAccount(T, "grni"),
      getRoleAccount(T, "cogs"),
      getRoleAccount(T, "finished_goods").catch(() => getRoleAccount(T, "inventory")),
    ]);
    expect(inJe.lineIds.find((l: any) => String(l.accountId) === String(invAcc._id))?.debit).toBe(1000);
    expect(inJe.lineIds.find((l: any) => String(l.accountId) === String(grniAcc._id))?.credit).toBe(1000);

    // 2. Outgoing delivery: 4 units @ ₹100 = ₹400 (Dr cogs / Cr inventory)
    const outRes = await postTransfer(
      makeRequest("http://localhost/api/inventory/operations/transfers", {
        method: "POST",
        body: JSON.stringify({
          header: { name: "WH/OUT/COR-1", operationType: "outgoing", scheduledDate: new Date().toISOString() },
          operations_tab: [{ productId: String(rm._id), demand: 4, done: 4 }],
        }),
      }),
    );
    expect(outRes.status).toBe(201);
    const outId = (await outRes.json()).transfer._id;
    expect((await patchTransfer(makeRequest(`http://localhost/x/${outId}`, { method: "PATCH", body: JSON.stringify({ status: "pending_approval" }) }), { params: Promise.resolve({ id: outId }) })).status).toBe(200);
    expect((await patchTransfer(makeRequest(`http://localhost/x/${outId}`, { method: "PATCH", body: JSON.stringify({ pickStatus: "picked" }) }), { params: Promise.resolve({ id: outId }) })).status).toBe(200);
    expect((await patchTransfer(makeRequest(`http://localhost/x/${outId}`, { method: "PATCH", body: JSON.stringify({ packStatus: "packed" }) }), { params: Promise.resolve({ id: outId }) })).status).toBe(200);
    expect((await patchTransfer(makeRequest(`http://localhost/x/${outId}`, { method: "PATCH", body: JSON.stringify({ status: "approved" }) }), { params: Promise.resolve({ id: outId }) })).status).toBe(200);
    expect((await patchTransfer(makeRequest(`http://localhost/x/${outId}`, { method: "PATCH", body: JSON.stringify({ status: "posted" }) }), { params: Promise.resolve({ id: outId }) })).status).toBe(200);
    expect((await patchTransfer(makeRequest(`http://localhost/x/${outId}`, { method: "PATCH", body: JSON.stringify({ status: "closed" }) }), { params: Promise.resolve({ id: outId }) })).status).toBe(200);

    const outJe = await JournalEntry.findOne({ tenantId: T, "header.ref": "WH/OUT/COR-1" }).lean<any>();
    expect(outJe).toBeTruthy();
    expect(outJe.lineIds.find((l: any) => String(l.accountId) === String(cogsAcc._id))?.debit).toBe(400);
    expect(outJe.lineIds.find((l: any) => String(l.accountId) === String(invAcc._id))?.credit).toBe(400);

    // 3. Manufacturing finish: consume 2 units of RM (@ ₹100 = ₹200) -> produce 1 FG
    const mo = await ManufacturingOrder.create({
      tenantId: T,
      header: { name: "WH/MO/COR-1", productId: fg._id, quantity: 1 },
      components_tab: [{ productId: rm._id, toConsume: 2, consumed: 2 }],
      productionStatus: "qc_passed",
    } as any);
    const moRes = await patchMo(
      makeRequest(`http://localhost/x/${mo._id}`, { method: "PATCH", body: JSON.stringify({ productionStatus: "finished" }) }) as any,
      { params: Promise.resolve({ id: String(mo._id) }) },
    );
    expect(moRes.status).toBe(200);

    const moJe = await JournalEntry.findOne({ tenantId: T, "header.ref": "WH/MO/COR-1" }).lean<any>();
    expect(moJe).toBeTruthy();
    expect(moJe.lineIds.find((l: any) => String(l.accountId) === String(fgAcc._id))?.debit).toBe(200);
    expect(moJe.lineIds.find((l: any) => String(l.accountId) === String(invAcc._id))?.credit).toBe(200);
  });
});
