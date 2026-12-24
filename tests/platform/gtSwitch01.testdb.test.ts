/**
 * GT-SWITCH-01 / I-31 (PLT-27): a document finishes on the engine it started on; a flag changes new documents only.
 * Real routes; only auth is mocked.
 * DB: disposable local replica set only (QA_DISPOSABLE_MONGO_PORT=27183 QA_RUN_DB_TESTS=1).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

let activeUser: { id: string; tenantId: string; role: string; name: string; email: string };
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: activeUser })) }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));
vi.mock("@/lib/tenant/masterAdminAuth", () => ({
  requireMasterAdminSession: vi.fn(async () => ({
    actor: { adminId: "ma-1", email: "ma@test.local", name: "Master", roles: ["super_admin"], ip: "127.0.0.1", userAgent: "vitest" },
  })),
}));
vi.mock("@/lib/platform/audit/emit", () => ({ emitPlatformAuditEvent: vi.fn() }));
vi.mock("@/lib/platform/auth/adminRbac", () => ({ requireCapability: vi.fn(async () => undefined) }));
vi.mock("@/lib/platform/entitlements/assignPlan", () => ({ assignPlan: vi.fn(async () => undefined) }));
process.env.ENCRYPTION_KEY ??= "MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=";

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Organization from "@/models/admin/Organization";
import Vendor from "@/models/admin/Vendor";
import User from "@/models/auth/User";
import JournalEntry from "@/models/finance/JournalEntry";
import Employee from "@/models/hr/Employee";
import Payroll from "@/models/hr/Payroll";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import Product from "@/models/inventory/Product";
import Stock from "@/models/inventory/Stock";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import StockTransfer from "@/models/inventory/StockTransfer";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { createOrganization } from "@/lib/platform/organizations/create";
import { POST as registerRoute } from "@/app/api/auth/register/route";
import { POST as orgCreateRoute } from "@/app/api/auth/org/create/route";
import { POST as masterCreateRoute } from "@/app/api/master-admin/tenants/route";
import { POST as createPayroll } from "@/app/api/hr/payroll/route";
import { PATCH as patchPayroll } from "@/app/api/hr/payroll/[id]/route";
import { GET as listTransfers, POST as createTransfer } from "@/app/api/inventory/operations/transfers/route";
import { PATCH as patchTransfer } from "@/app/api/inventory/operations/transfers/[id]/route";
import { POST as createOrder } from "@/app/api/inventory/operations/manufacturing/route";
import { PATCH as patchOrder } from "@/app/api/inventory/operations/manufacturing/[id]/route";
import { POST as createDoc } from "@/app/api/v2/docs/[type]/route";
import { PATCH as patchDoc } from "@/app/api/v2/docs/[type]/[id]/route";
import { POST as docAction } from "@/app/api/v2/docs/[type]/[id]/actions/[action]/route";
import { POST as issueOrder } from "@/app/api/v2/manufacturing/orders/[id]/issue/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const RUN = Date.now().toString(36);
const PAY = "hr.payroll_run";
const MISMATCH = { status: 409, json: { code: "ENGINE_MISMATCH" } };
const req = (body: unknown = {}, method = "POST") =>
  new NextRequest("http://localhost/api/x", {
    method,
    headers: { "content-type": "application/json", "idempotency-key": String(new mongoose.Types.ObjectId()) },
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
  });
const params = <P,>(value: P) => ({ params: Promise.resolve(value) });
const read = async (res: Response) => ({ status: res.status, json: await res.json() });
const act = async (type: string, id: string, action: string) => read(await docAction(req(), params({ type, id, action })));
const signup = (T: string, coaAdditions = ["trading", "manufacturing"]) =>
  registerRoute(req({ name: "Owner", email: `owner@${T}.test`, phone: "9876543210", password: "password123", companyName: T, subdomain: T, state: "Karnataka", coaAdditions }));

async function company(tag: string) {
  const T = `gts-${tag}-${RUN}`;
  expect((await signup(T)).status).toBe(201);
  const owner = await User.findOne({ tenantId: T }).lean<any>();
  activeUser = { id: String(owner._id), tenantId: T, role: "admin", name: "Owner", email: owner.email };
  const flags = (enabled: boolean, ...modules: string[]) =>
    Organization.updateOne({ subdomain: T }, { $set: Object.fromEntries(modules.map((m) => [`settings.kernel.${m}.enabled`, enabled])) });
  return { T, owner, flags };
}

async function stocked(tag: string) {
  const c = await company(tag);
  const product = (name: string) =>
    Product.create({ tenantId: c.T, header: { name }, tab_general_information: { type: "consu", standard_price: 100, default_code: name }, createdBy: c.owner._id } as any);
  const [rm, fg] = [await product("RM"), await product("FG")];
  const vendor = await Vendor.create({ tenantId: c.T, name: "Supplier", category: "stock" });
  const receipt = async () => {
    const made = await read(await createTransfer(req({
      header: { operationType: "incoming", partnerId: String(vendor._id) },
      operations_tab: [{ productId: String(rm._id), demand: 10, done: 10, unitCostMinor: 10_000 }],
    })));
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    return String(made.json.transfer._id);
  };
  const move = async (id: string, status: string) => read(await patchTransfer(req({ status }, "PATCH"), params({ id })));
  const order = async () => {
    const made = await read(await createOrder(req({
      header: { name: "", productId: String(fg._id), quantity: 1, scheduledDate: new Date(), responsibleId: String(c.owner._id) },
      components_tab: [{ productId: String(rm._id), toConsume: 2, consumed: 0 }],
      miscellaneous: {}, status: "draft", productionStatus: "demand_forecast", engine: "bogus",
    })));
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    return String(made.json.order._id);
  };
  const stage = async (id: string, productionStatus: string) => read(await patchOrder(req({ productionStatus, engine: "bogus" }, "PATCH"), params({ id })));
  return { ...c, rm, receipt, move, order, stage };
}

describe.skipIf(!run)("GT-SWITCH-01: switching a module to its new engine", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([Organization, User, JournalEntry, Payroll, Product, Stock, StockLedgerMove, StockTransfer, InventoryTransfer, ManufacturingOrder].map((m: any) => m.init()));
    await ensureDefaultPostingRules();
  }, 120_000);
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); }, 60_000);

  it("all four ways to create a company start it on the switched modules and nothing else", async () => {
    const subs = ["reg", "org", "master", "plat"].map((s) => `gts-${s}-${RUN}`);
    expect((await signup(subs[0])).status).toBe(201);
    const owner = await User.findOne({ tenantId: subs[0] }).lean<any>();
    activeUser = { id: String(owner._id), tenantId: subs[0], role: "admin", name: "Owner", email: owner.email };
    expect((await orgCreateRoute(req({ name: "Org Co", subdomain: subs[1] }))).status).toBe(201);
    const master = await masterCreateRoute(req({ name: "Master Co", subdomain: subs[2], ownerName: "O", ownerEmail: `o@${subs[2]}.test`, ownerPhone: "9876543211", ownerPassword: "password123" }));
    expect(master.status, await master.clone().text()).toBe(201);
    await createOrganization(
      { adminId: String(owner._id), email: "p@test.local", name: "Plat", roles: ["super_admin"], ip: "127.0.0.1", userAgent: "vitest" } as any,
      { name: "Plat Co", subdomain: subs[3], organizationType: "sme", ownerName: "O", ownerEmail: `o@${subs[3]}.test`, ownerPhone: "9876543212", ownerPassword: "password123" },
    );
    const on = { enabled: true };
    for (const subdomain of subs) {
      expect((await Organization.findOne({ subdomain }).lean<any>())?.settings?.kernel, subdomain)
        .toEqual({ inventory: on, procurement: on, sales: on, hr: on, manufacturing: on, crm: on });
    }
  }, 120_000);

  it("payroll: a legacy run keeps its steps and journal after the switch, and a kernel run after switching back", async () => {
    const { T, owner, flags } = await company("pay");
    await Employee.create({
      tenantId: T, employeeCode: "E1", firstName: "A", lastName: "B", email: `e1@${T}.test`, phone: "9876543210", dateOfJoining: new Date("2025-01-01"),
      lifecycleStatus: "active", createdBy: owner._id, salary: { basic: 26000, grossSalary: 26000, deductions: { professionalTax: 200, pf: 0, esi: 0, tds: 0, otherDeductions: 0 } },
    } as any);
    const legacyPost = async (month: number) => {
      const made = await read(await createPayroll(req({ month, year: 2026, engine: "bogus" })));
      expect(made.status, JSON.stringify(made.json)).toBe(201);
      return String(made.json.payroll._id);
    };
    const step = async (id: string, status: string) => read(await patchPayroll(req({ status }, "PATCH"), params({ id })));
    const stored = (id: string) => Payroll.findById(id).lean<any>();

    await flags(false, "hr");
    const old = await legacyPost(10);
    expect((await stored(old)).engine).toBe("legacy");
    await flags(true, "hr");
    for (const action of ["lock_inputs", "cancel"]) expect(await act(PAY, old, action), action).toMatchObject(MISMATCH);
    for (const status of ["attendance_locked", "computed", "reviewed"]) expect(await step(old, status), status).toMatchObject({ status: 200 });
    // The kernel used to approve such a run without a journal.
    expect(await act(PAY, old, "approve")).toMatchObject(MISMATCH);
    expect(await step(old, "approved")).toMatchObject({ status: 200 });
    expect(await JournalEntry.countDocuments({ tenantId: T, origin: "payroll" })).toBe(1);

    // New runs follow the flag, whichever route makes them, and the caller can't choose or change the engine.
    const viaOldRoute = await legacyPost(11);
    const made = await read(await createDoc(req({ payrollCode: `P-${RUN}`, engine: "legacy", kernelMode: false, assumePresent: true, payrollPeriod: { month: 12, year: 2026 } }), params({ type: PAY })));
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const viaKernel = String(made.json.doc._id);
    for (const id of [viaOldRoute, viaKernel]) expect((await stored(id)).engine).toBe("kernel");
    expect(await read(await patchDoc(req({ engine: "legacy", kernelMode: false }, "PATCH"), params({ type: PAY, id: viaKernel })))).toMatchObject({ status: 422 });

    await flags(false, "hr");
    for (const id of [viaOldRoute, viaKernel]) for (const status of ["attendance_locked", "cancelled"]) expect(await step(id, status)).toMatchObject(MISMATCH);
    expect(await act(PAY, viaKernel, "lock_inputs")).toMatchObject({ status: 200, json: { doc: { status: "inputs_locked", engine: "kernel" } } });
    expect(await act(PAY, viaOldRoute, "cancel")).toMatchObject({ status: 200 });
  }, 120_000);

  it("payroll: a run saved before the stamp is stamped by the engine that takes its first step", async () => {
    const { T, flags } = await company("old");
    const insert = async (month: number) => String((await Payroll.collection.insertOne({
      tenantId: T, payrollCode: `U-${month}`, status: "draft", kernelMode: false, lineItems: [],
      payrollPeriod: { month, year: 2026, startDate: new Date(2026, month - 1, 1), endDate: new Date(2026, month, 0) },
    } as any)).insertedId);
    const [a, b] = [await insert(8), await insert(9)];
    expect(await act(PAY, a, "lock_inputs")).toMatchObject({ status: 200, json: { doc: { engine: "kernel" } } });
    await flags(false, "hr");
    expect(await read(await patchPayroll(req({ status: "attendance_locked" }, "PATCH"), params({ id: b })))).toMatchObject({ status: 200, json: { payroll: { engine: "legacy" } } });
    await flags(true, "hr");
    expect(await act(PAY, b, "cancel")).toMatchObject(MISMATCH);
  }, 120_000);

  it("transfers: a kernel receipt is listed, posted and cancelled after switching off; an old one after switching on", async () => {
    const c = await stocked("trf");
    const [posted, cancelled] = [await c.receipt(), await c.receipt()];
    await c.flags(false, "inventory");
    const listed = (await read(await listTransfers(req({}, "GET")))).json.transfers.map((t: any) => String(t._id));
    expect(listed).toEqual(expect.arrayContaining([posted, cancelled]));
    expect(await c.move(posted, "posted")).toMatchObject({ status: 200 });
    expect(await StockLedgerMove.countDocuments({ tenantId: c.T })).toBe(1);
    expect(await act("inventory.transfer", cancelled, "cancel")).toMatchObject({ status: 200 });
    expect((await InventoryTransfer.findById(posted).lean<any>())).toMatchObject({ state: "done", engine: "kernel" });

    const old = await c.receipt();
    expect(await StockTransfer.findById(old).lean<any>()).toMatchObject({ engine: "legacy", status: "draft" });
    // Creating on the kernel is still refused while the module is off.
    expect(await read(await createDoc(req({ operation: "receipt" }), params({ type: "inventory.transfer" })))).toMatchObject({ status: 403 });
    await c.flags(true, "inventory");
    expect(await c.move(old, "pending_approval")).toMatchObject({ status: 200 });
    expect(await read(await patchTransfer(req({ qcStatus: "passed" }, "PATCH"), params({ id: old })))).toMatchObject({ status: 200 });
    for (const status of ["approved", "posted"]) expect(await c.move(old, status), status).toMatchObject({ status: 200 });
    expect(await Stock.countDocuments({ tenantId: c.T, type: "in" })).toBe(1);
    expect(await StockLedgerMove.countDocuments({ tenantId: c.T })).toBe(1);
  }, 120_000);

  it("production: an order issues and finishes on the engine it was created on, both ways", async () => {
    const c = await stocked("mfg");
    expect(await c.move(await c.receipt(), "posted")).toMatchObject({ status: 200 });
    const kernelOrder = await c.order();
    await c.flags(false, "manufacturing");
    for (const s of ["production_order", "material_reserved", "material_issued", "in_production", "qc_pending", "qc_passed", "finished"]) {
      const res = await c.stage(kernelOrder, s);
      expect(res.status, `${s}: ${JSON.stringify(res.json.error)}`).toBe(200);
    }
    expect(await ManufacturingOrder.findById(kernelOrder).lean<any>()).toMatchObject({ engine: "kernel", costing: { fgCompletedMinor: 20_000, wipBalanceMinor: 0 } });
    expect(await Stock.countDocuments({ tenantId: c.T })).toBe(0);

    const [oldOrder, oldCancelled] = [await c.order(), await c.order()];
    await c.flags(true, "manufacturing");
    expect(await read(await issueOrder(req(), params({ id: oldOrder })))).toMatchObject(MISMATCH);
    expect(await act("mfg.production_order", oldOrder, "cancel")).toMatchObject(MISMATCH);
    const kernelMoves = await StockLedgerMove.countDocuments({ tenantId: c.T });
    for (const s of ["production_order", "material_reserved", "material_issued"]) expect(await c.stage(oldOrder, s), s).toMatchObject({ status: 200 });
    expect(await ManufacturingOrder.findById(oldOrder).lean<any>()).toMatchObject({ engine: "legacy", kernelMode: false });
    expect(await Stock.countDocuments({ tenantId: c.T, type: "out" })).toBe(1);
    expect(await StockLedgerMove.countDocuments({ tenantId: c.T })).toBe(kernelMoves);
    for (const s of ["production_order", "cancelled"]) expect(await c.stage(oldCancelled, s), s).toMatchObject({ status: 200 });
  }, 120_000);
});
