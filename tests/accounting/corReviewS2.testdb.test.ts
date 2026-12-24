/** F47: the S2/S3 findings of the §61.14 Batch 3A/3B/4 review (GRNI, AP agent, receipts, duplicates, GSTIN, payroll, rollback). */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

let activeUser: { id: string; tenantId: string; role: string; name: string; email: string };
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: activeUser })) }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));
vi.mock("@/lib/platform/audit/emit", () => ({ emitPlatformAuditEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/tenant/masterAdminAuth", () => ({
  requireMasterAdminSession: vi.fn(async () => ({
    actor: { adminId: "ma-1", email: "ma@test.local", name: "Master", roles: ["super_admin"], ip: "127.0.0.1", userAgent: "vitest" },
  })),
}));

process.env.ENCRYPTION_KEY ??= "MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=";

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Organization from "@/models/admin/Organization";
import Vendor from "@/models/admin/Vendor";
import AiActionProposal from "@/models/ai/AiActionProposal";
import User from "@/models/auth/User";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Payroll from "@/models/hr/Payroll";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import Product from "@/models/inventory/Product";
import Warehouse from "@/models/inventory/Warehouse";
import Customer from "@/models/sales/Customer";
import GspConfig from "@/models/sales/GspConfig";
import GstinCache from "@/models/sales/GstinCache";
import ItemMaster from "@/models/shared/ItemMaster";
import Party from "@/models/shared/Party";
import { updatePolicy } from "@/lib/agents/autonomy";
import { processIncomingBill } from "@/lib/agents/apClerk";
import { recordCodingDecision } from "@/lib/agents/codingMemory";
import { runProactiveDetectors } from "@/lib/agents/proactive/detectors";
import { scoreBillPairs } from "@/lib/aiRuntime/duplicates/detect";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { GSTIN_CACHE_TTL_MS, lookupGstinCached } from "@/lib/country-packs/gsp";
import { createDocument, transition } from "@/lib/kernel";
import { upsertPartyWithRole } from "@/lib/masters/partyService";
import { runsOnKernel } from "@/components/hr/payroll/payrollSteps";
import { POST as createTransferRoute } from "@/app/api/inventory/operations/transfers/route";
import { PATCH as patchTransferRoute } from "@/app/api/inventory/operations/transfers/[id]/route";
import { POST as createLegacyPayroll } from "@/app/api/hr/payroll/route";
import { POST as runAction } from "@/app/api/v2/docs/[type]/[id]/actions/[action]/route";
import { POST as decideRoute } from "@/app/api/v2/proposals/[id]/decide/route";
import { POST as masterCreateTenant } from "@/app/api/master-admin/tenants/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const RUN = Date.now().toString(36);
const id = () => String(new mongoose.Types.ObjectId());
const PAY = "hr.payroll_run";
const GSTIN = "27AAPFU0939F1ZV";

const as = (tenantId: string, userId: string, role: string) => {
  activeUser = { id: userId, tenantId, role, name: role, email: `${role}@${tenantId}.test` };
};
const req = (method: string, body?: unknown) =>
  new NextRequest("http://localhost:3000/api/test", {
    method,
    headers: { "content-type": "application/json", "idempotency-key": id() },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const p = <T,>(params: T) => ({ params: Promise.resolve(params) });
const read = async (res: Response) => ({ status: res.status, json: await res.json() });

async function company(name: string) {
  const T = `s2-${name}-${RUN}`;
  const maker = id();
  await Organization.create({
    name: T, subdomain: T, ownerUserId: maker,
    settings: { ledger: { v2: { reports: true } }, kernel: { inventory: { enabled: true }, hr: { enabled: true } } },
  } as any);
  await applyStartingChart({ tenantId: T, createdBy: maker, rows: inStartingChart(["trading"]) });
  as(T, maker, "admin");
  return { T, maker, admin: { kind: "user" as const, id: maker, role: "admin" } };
}

async function purchasing(name: string) {
  const c = await company(name);
  const { T, maker, admin } = c;
  const [grni, expense, ap] = await Promise.all([getRoleAccount(T, "grni"), getRoleAccount(T, "default_expense"), getRoleAccount(T, "ap_control")]);
  const wh = await Warehouse.create({ tenantId: T, name: "Main", warehouseCode: "WH", createdBy: maker } as any);
  const vendor = await Vendor.create({ tenantId: T, name: "Coil Vendor", category: "raw" } as any);
  const other = await Vendor.create({ tenantId: T, name: "Someone Else", category: "raw" } as any);
  const prod = await Product.create({ tenantId: T, header: { name: "Coil" }, tab_general_information: { type: "consu", standard_price: 1, default_code: "CC" }, createdBy: maker } as any);
  const makePo = (poName: string, line: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => PurchaseOrder.create({
    tenantId: T, name: poName, partnerId: vendor._id, status: "approved", createdBy: maker,
    orderLines: [{ productId: prod._id, name: "Coil", productQty: 10, priceUnit: 200, priceSubtotal: 2000, ...line }],
    totals: { amountUntaxed: 2000, amountTax: 0, amountTotal: 2000 }, ...over,
  } as any);
  const po = await makePo("PO-1");
  const validate = (docId: unknown) =>
    transition({ tenantId: T, docType: "inventory.transfer", docId: String(docId), action: "validate", actor: admin, idempotencyKey: id() });
  const receive = async (partyId: unknown = vendor._id) => {
    const { doc } = await createDocument({
      tenantId: T, docType: "inventory.transfer", actor: admin,
      data: {
        operation: "receipt", partyId: String(partyId), warehouseId: String(wh._id), source: { type: "purchase.order", id: po._id, number: "PO-1" },
        lines: [{ itemId: String(prod._id), qtyDemand: 10, qtyDone: 10, unitCostMinor: 20_000 }],
      },
    });
    return validate(doc._id);
  };
  /** The old Receipts screen's create call. */
  const screen = async (header: Record<string, unknown>, lines: unknown[]) =>
    read(await createTransferRoute(req("POST", { header: { operationType: "incoming", partnerId: String(vendor._id), warehouseId: String(wh._id), ...header }, operations_tab: lines })));
  const edit = async (docId: string, body: unknown) => read(await patchTransferRoute(req("PATCH", body), p({ id: docId })));
  const net = async (accountId: unknown) =>
    (await JournalEntry.find({ tenantId: T, status: "posted" }).lean<any[]>())
      .flatMap((j) => j.lineIds)
      .filter((l: any) => String(l.accountId) === String(accountId))
      .reduce((s: number, l: any) => s + (l.debit || 0) - (l.credit || 0), 0);
  return { ...c, grni, expense, ap, wh, vendor, other, prod, po, makePo, validate, receive, screen, edit, net };
}

describe.skipIf(!run)("F47: review S2/S3 findings", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([Organization, User, Account, AccountRole, Invoice, JournalEntry, PurchaseOrder, Payroll, Product, Party, GstinCache, AiActionProposal].map((m: any) => m.init()));
    await ensureDefaultPostingRules();
  }, 120_000);

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }, 60_000);

  it.each([
    ["cheaper", { currencyId: "INR", exchangeRate: 1 }, 1800, 1800],
    ["fx", { currencyId: "USD", exchangeRate: 80 }, 20, 1600],
    ["dearer", { currencyId: "INR", exchangeRate: 1 }, 2300, 2300],
  ])("S2 #1: a pre-billed receipt closes GRNI in full; the difference stays on the bill line's account (%s)", async (name, money, amount, inr) => {
    const c = await purchasing(`grni-${name}`);
    const je = await createPostedJournalEntry({
      tenantId: c.T, origin: "purchase", voucherType: "purchase", createdBy: c.maker,
      header: { date: new Date(), journalType: "purchase", ref: "BILL-1" },
      lineIds: [
        { accountId: c.expense._id, debit: inr, credit: 0, label: "BILL-1" },
        { accountId: c.ap._id, partnerId: c.vendor._id, debit: 0, credit: inr, label: "BILL-1" },
      ],
    } as any);
    const bill = await Invoice.create({
      tenantId: c.T, name: "BILL-1", partnerId: c.vendor._id, moveType: "in_invoice", state: "posted", poReference: "PO-1", journalId: je._id,
      invoiceDate: new Date(), dueDate: new Date(), amountUntaxed: amount, amountTax: 0, amountTotal: amount, amountResidual: amount, ...money,
      paymentState: "not_paid", createdBy: c.maker,
      invoiceLines: [{ productId: c.prod._id, name: "Coil", quantity: 10, priceUnit: amount / 10, priceSubtotal: amount, accountId: c.expense._id }],
    } as any);
    await c.receive();
    expect(await c.net(c.grni._id)).toBe(0);
    expect(await c.net(c.expense._id)).toBe(inr - 2000);
    expect((await Invoice.findById(bill._id).lean<any>()).invoiceLines[0]).toMatchObject({ grniClearedMinor: 200_000, grniClearedQty: 10 });
  });

  it("S2 #2, #3: the AP agent never guesses a quantity and never matches another vendor's PO", async () => {
    const c = await purchasing("ap");
    await updatePolicy(c.T, "ap-clerk", { killSwitchEnabled: true, maxAutonomyLevel: "execute" }, c.admin);
    for (const v of [c.vendor, c.other]) {
      await recordCodingDecision({
        tenantId: c.T, partnerKey: `vendor:${String(v._id)}`, partnerLabel: v.name, description: "Coil",
        accountId: String(c.expense._id), accountCode: c.expense.code, accountName: c.expense.name, rememberPattern: true,
      });
    }
    await c.receive();
    const bill = (billNumber: string, vendor: any, line: Record<string, unknown> = {}) => processIncomingBill(c.T, {
      billNumber, vendorName: vendor.name, vendorId: String(vendor._id), poReference: "PO-1",
      lines: [{ description: "Coil", amountUntaxedMinor: 200_000, ...line }],
    });

    const noQty = await bill("AP-NOQTY", c.vendor);
    expect(noQty).toMatchObject({ mode: "checkpoint", poMatchStatus: "matched" });
    expect(noQty.reasons!.join()).toMatch(/quantity/i);
    const stored = await AiActionProposal.findById(noQty.proposalId).lean<any>();
    expect(stored.params.data.invoiceLines[0].quantity).toBeUndefined();
    // Approving it as it stands would leave GRNI open and book the goods twice.
    const refused = await read(await decideRoute(req("POST", { decision: "approve" }), p({ id: noQty.proposalId! })));
    expect(refused.status).toBe(422);
    expect(refused.json.error).toMatch(/quantity/i);
    expect(await Invoice.countDocuments({ tenantId: c.T, name: "AP-NOQTY" })).toBe(0);

    const wrong = await bill("AP-WRONG", c.other, { quantity: 10 });
    expect(wrong).toMatchObject({ mode: "checkpoint", poMatchStatus: "mismatch" });
    expect(wrong.reasons!.join()).toMatch(/another vendor/i);
    const wrongData = (await AiActionProposal.findById(wrong.proposalId).lean<any>()).params.data;
    expect(wrongData.purchaseOrderId).toBeUndefined();
    expect(wrongData.poReference).toBeUndefined();

    const right = await bill("AP-RIGHT", c.vendor, { quantity: 10 });
    expect(right).toMatchObject({ mode: "autonomous", poMatchStatus: "matched" });
    expect(await c.net(c.grni._id)).toBe(0);
  });

  it("S2 #7: a draft kernel receipt can be edited from the old screen; later states can't", async () => {
    const c = await purchasing("edit");
    const made = await c.screen({ sourceDocument: "PO-1" }, [{ productId: String(c.prod._id), demand: 10, done: 0 }]);
    expect(made.status).toBe(201);
    const t = made.json.transfer;
    const second = await Product.create({ tenantId: c.T, header: { name: "Bolt" }, tab_general_information: { type: "consu", standard_price: 3, default_code: "BB" }, createdBy: c.maker } as any);
    // The form sends the whole record back.
    const saved = await c.edit(t._id, {
      ...t,
      header: { ...t.header, scheduledDate: "2026-12-20" },
      operations_tab: [{ ...t.operations_tab[0], demand: 6, done: 6 }, { productId: String(second._id), demand: 2, done: 2 }],
    });
    expect(saved.status).toBe(200);
    expect(saved.json.transfer).toMatchObject({ status: "draft", operations_tab: [{ demand: 6, done: 6 }, { demand: 2, done: 2 }] });
    const doc = await InventoryTransfer.findById(t._id).lean<any>();
    expect(doc.number).toBe(t.header.name);
    expect(doc.scheduledAt.toISOString().slice(0, 10)).toBe("2026-12-20");
    expect(String(doc.source.id)).toBe(String(c.po._id));
    expect(String(doc.lines[0]._id)).toBe(String(t.operations_tab[0]._id));
    expect(doc.lines[0].unitCostMinor).toBe(20_000);

    // Same vendor check as on create.
    expect(await c.edit(t._id, { header: { partnerId: String(c.other._id) } })).toMatchObject({ status: 422 });
    // Another order brings its own price.
    await c.makePo("PO-2", { priceUnit: 150, priceSubtotal: 1500 });
    expect((await c.edit(t._id, { header: { sourceDocument: "PO-2" } })).status).toBe(200);
    const moved = await InventoryTransfer.findById(t._id).lean<any>();
    expect(moved.source.number).toBe("PO-2");
    expect(moved.lines[0]).toMatchObject({ unitCostMinor: 15_000, qtyDone: 6 });

    expect((await c.edit(t._id, { status: "pending_approval" })).status).toBe(200);
    expect(await c.edit(t._id, { ...t, status: "pending_approval" })).toMatchObject({ status: 422, json: { code: "KERNEL_UPDATE_NOT_SUPPORTED" } });
    as(c.T, id(), "sales");
    const again = await InventoryTransfer.create({ ...moved, _id: undefined, number: "X-1", state: "draft" });
    expect((await c.edit(String(again._id), { header: {}, operations_tab: [{ productId: String(second._id), demand: 1 }] })).status).toBe(403);
  });

  it("R1 (c): a receipt from another vendor than its PO's is refused; the same vendor under another record is not", async () => {
    const c = await purchasing("vendor");
    const line = [{ productId: String(c.prod._id), demand: 1, done: 1 }];
    expect(await c.screen({ sourceDocument: "PO-1", partnerId: String(c.other._id) }, line)).toMatchObject({ status: 422 });
    await expect(c.receive(c.other._id)).rejects.toMatchObject({ status: 422 });
    // Old purchase orders keep the supplier as a Customer record; receipts name the Vendor record.
    const asCustomer = await Customer.create({ tenantId: c.T, header: { name: "coil  vendor" }, createdBy: c.maker } as any);
    await c.makePo("PO-OLD", {}, { partnerId: asCustomer._id });
    expect((await c.screen({ sourceDocument: "PO-OLD" }, line)).status).toBe(201);
    expect((await c.screen({ sourceDocument: "PO-1", partnerId: "" }, line)).status).toBe(201);
  });

  it("R1 (b): the PO price and received quantity are converted between units, or refused without a conversion", async () => {
    const c = await purchasing("uom");
    const item = (code: string, conversions: unknown[]) => ItemMaster.create({ tenantId: c.T, code, name: code, nameNorm: code.toLowerCase(), kind: "stock", uom: { base: "PCS", conversions }, createdBy: c.maker } as any);
    const boxed = await item("BOXED", [{ from: "BOX", to: "PCS", factor: 10 }]);
    const loose = await item("LOOSE", []);
    const line = (it: any) => ({ productId: it._id, itemId: it._id, name: it.code, uom: "BOX", productQty: 2, priceUnit: 500, priceSubtotal: 1000 });
    const po = await c.makePo("PO-BOX", line(boxed));
    await c.makePo("PO-LOOSE", line(loose));
    const made = await c.screen({ sourceDocument: "PO-BOX" }, [{ productId: String(boxed._id), demand: 20, done: 20 }]);
    expect(made.status).toBe(201);
    expect((await InventoryTransfer.findById(made.json.transfer._id).lean<any>()).lines[0].unitCostMinor).toBe(5_000);
    await c.validate(made.json.transfer._id);
    expect(await PurchaseOrder.findById(po._id).lean<any>()).toMatchObject({ status: "received", orderLines: [{ receivedQty: 2 }] });
    expect(await c.net(c.grni._id)).toBe(-1000);

    expect(await c.screen({ sourceDocument: "PO-LOOSE" }, [{ productId: String(loose._id), demand: 20 }])).toMatchObject({ status: 422 });

    // The old order screen has no unit: its lines store the default "PCS" even for a product counted in kg.
    const kg = await Product.create({ tenantId: c.T, header: { name: "Resin" }, tab_general_information: { type: "consu", standard_price: 1, uom: "kg", default_code: "RS" }, createdBy: c.maker } as any);
    await c.makePo("PO-KG", { productId: kg._id, name: "Resin" });
    const resin = await c.screen({ sourceDocument: "PO-KG" }, [{ productId: String(kg._id), demand: 10, done: 10 }]);
    expect(resin.status).toBe(201);
    expect((await InventoryTransfer.findById(resin.json.transfer._id).lean<any>()).lines[0].unitCostMinor).toBe(20_000);
  });

  it("S2 #4: bills in one currency are compared in that currency, others in INR", () => {
    const bill = (billId: string, currency: string, originalAmount: number, rate: number, day = "2026-12-10") => ({
      id: billId, vendorId: "v", vendorName: "V", docNumberNorm: billId, docNumberRaw: billId, poReference: "", currency, originalAmount,
      amount: Math.round(originalAmount * rate * 100) / 100, date: new Date(day), fileHash: null, isPaid: false,
    });
    const pairs = (...bills: any[]) => scoreBillPairs(bills, new Set());
    const usd = pairs(bill("a", "USD", 100, 84), bill("b", "USD", 100, 85));
    expect(usd).toHaveLength(1);
    expect(usd[0].sideBySide.find((f) => f.name === "amount")!.differs).toBe(false);
    expect(pairs(bill("a", "USD", 100, 84), bill("b", "USD", 105, 80))).toHaveLength(0); // both ₹8,400
    expect(pairs(bill("a", "USD", 100, 84), bill("b", "INR", 8400, 1))).toHaveLength(1);
    expect(pairs(bill("a", "USD", 40, 84), bill("b", "USD", 60, 85), bill("c", "USD", 100, 86)).map((x) => x.matchedOn)).toEqual([["split_amount"]]);
  });

  it("S3 #1: DET-01's ₹1 tolerance is only for bills in different currencies", async () => {
    const day = new Date("2026-12-10T06:00:00Z");
    const found = async (name: string, a: [string, number, number], b: [string, number, number]) => {
      const T = `s2-det-${name}-${RUN}`;
      const partnerId = id();
      await Invoice.create([a, b].map(([currencyId, amountTotal, exchangeRate], i) => ({
        tenantId: T, name: `B-${i}`, partnerId, moveType: "in_invoice", state: "posted", currencyId, exchangeRate, amountTotal, amountResidual: amountTotal,
        invoiceDate: day, dueDate: day, paymentState: "not_paid", invoiceLines: [], createdBy: id(),
      })) as any);
      return (await runProactiveDetectors(T, { only: ["DET-01"], asOf: day })).findings.length;
    };
    expect(await found("inr", ["INR", 8400, 1], ["INR", 8400.5, 1])).toBe(0);
    expect(await found("same", ["INR", 8400, 1], ["INR", 8400, 1])).toBe(1);
    expect(await found("usd", ["USD", 100, 84], ["USD", 100.01, 84])).toBe(0);
    expect(await found("cross", ["USD", 100, 84], ["INR", 8400.5, 1])).toBe(1);
  });

  it("S2 #6, S3 #2: only a live GSTIN answer verifies a party; sandbox answers are not reused once sandbox is off", async () => {
    const party = async (T: string) =>
      (await Party.findOne({ tenantId: T, "gstins.gstin": GSTIN }).lean<any>()).gstins[0];
    const make = (T: string) => upsertPartyWithRole({ tenantId: T, legalName: "Acme Traders", gstin: GSTIN, role: "vendor" });
    const cacheRow = (T: string, sourceProvider: string) => GstinCache.create({
      tenantId: T, gstin: GSTIN, stateCode: "27", pan: "AAPFU0939F", entityType: "Firm", isCompany: false, legalName: `From ${sourceProvider}`, tradeName: "",
      status: "active", address: {}, sourceProvider, fetchedAt: new Date(), expiresAt: new Date(Date.now() + GSTIN_CACHE_TTL_MS),
    } as any);
    const [off, box, live] = ["off", "box", "live"].map((k) => `s2-gst-${k}-${RUN}`);

    await make(off);
    expect((await party(off)).verifiedAt).toBeUndefined();
    await GspConfig.create({ tenantId: box, provider: "sandbox", mode: "sandbox", enabled: true } as any);
    expect((await lookupGstinCached(box, GSTIN)).live).toBe(false);
    expect(await lookupGstinCached(box, GSTIN)).toMatchObject({ cached: true, live: false });
    await make(box);
    expect((await party(box)).verifiedAt).toBeUndefined();

    await GspConfig.deleteOne({ tenantId: box });
    const after = await lookupGstinCached(box, GSTIN);
    expect(after).toMatchObject({ cached: false, live: false });
    expect(after.profile.legalName).toBe("");

    await cacheRow(live, "gst_api");
    expect(await lookupGstinCached(live, GSTIN)).toMatchObject({ cached: true, live: true });
    await make(live);
    expect((await party(live)).verifiedAt).toBeInstanceOf(Date);
  });

  const payrun = (T: string, actor: any, over: Record<string, unknown> = {}) =>
    createDocument({ tenantId: T, docType: PAY, actor, data: { payrollCode: `P-${id()}`, payrollPeriod: { month: 11, year: 2026 }, ...over } });

  it("R1 (a): a whole-company run and a department run can't both be active for a month", async () => {
    const { T, admin } = await company("overlap");
    const [d1, d2] = [id(), id()];
    const { doc: whole } = await payrun(T, admin);
    await expect(payrun(T, admin, { departmentId: d1 })).rejects.toMatchObject({ status: 409 });
    await payrun(T, admin, { departmentId: d1, payrollPeriod: { month: 12, year: 2026 } });
    await expect(payrun(T, admin, { payrollPeriod: { month: 12, year: 2026 } })).rejects.toMatchObject({ status: 409 });
    await payrun(T, admin, { departmentId: d2, payrollPeriod: { month: 12, year: 2026 } });

    // Two created at the same moment pass the create check: neither can go further until one is cancelled.
    const { insertedId } = await Payroll.collection.insertOne({ tenantId: T, payrollCode: "RACE", payrollPeriod: whole.payrollPeriod, departmentId: new mongoose.Types.ObjectId(d1), status: "draft", kernelMode: true });
    const lock = () => transition({ tenantId: T, docType: PAY, docId: String(whole._id), action: "lock_inputs", actor: admin, idempotencyKey: id() });
    await expect(lock()).rejects.toMatchObject({ status: 409 });
    await transition({ tenantId: T, docType: PAY, docId: String(insertedId), action: "cancel", actor: admin, idempotencyKey: id() });
    expect((await lock()).doc.status).toBe("inputs_locked");

    // The old payroll API follows the same rule; a cancelled whole-company run doesn't block a department.
    const legacy = async (month: number, departmentId?: string) => (await createLegacyPayroll(req("POST", { month, year: 2026, departmentId }))).status;
    expect(await legacy(11, d1)).toBe(409);
    expect(await legacy(10)).toBe(201);
    expect(await legacy(10, d1)).toBe(409);
    await Payroll.updateMany({ tenantId: T, "payrollPeriod.month": 10 }, { $set: { status: "cancelled" } });
    expect(await legacy(10, d1)).toBe(201);
  });

  it("S2 #5, S3 #4: the only active user may approve their own run, with a notice and an audit row; payroll errors keep their status", async () => {
    const { T, maker, admin } = await company("sole");
    const user = (userId: string, n: number, status = "active") => User.create({ _id: userId, tenantId: T, name: `U${n}`, email: `u${n}@${T}.test`, phone: `900000000${n}`, password: "Password@123", role: "admin", status } as any);
    await user(maker, 1);
    const colleague = id();
    await user(colleague, 2);
    const audits = () => mongoose.connection.collection("doc_audits").find({ tenantId: T, action: "self_approval" }).toArray();
    const { doc } = await payrun(T, admin);
    await Payroll.collection.updateOne({ _id: doc._id }, { $set: { status: "computed" } });
    const act = async (action: string) => read(await runAction(req("POST", {}), p({ type: PAY, id: String(doc._id), action })));

    expect(await act("approve")).toMatchObject({ status: 403, json: { code: "SOD_VIOLATION" } });
    expect(await audits()).toHaveLength(0);
    // Someone else being the only user of the company is not the same as being it.
    await User.updateOne({ _id: maker }, { $set: { status: "inactive" } });
    expect((await act("approve")).status).toBe(403);
    await User.updateOne({ _id: maker }, { $set: { status: "active" } });
    await User.updateOne({ _id: colleague }, { $set: { status: "inactive" } });
    // An admin's approval posts the journal, so without payslips nothing is approved and nothing is recorded.
    expect(await act("approve")).toMatchObject({ status: 422, json: { details: { code: "NO_PAYSLIPS" } } });
    expect((await Payroll.findById(doc._id).lean<any>()).status).toBe("computed");
    expect(await audits()).toHaveLength(0);
    // HR may approve but not post: the run waits for finance.
    as(T, maker, "hr");
    const ok = await act("approve");
    expect(ok.status).toBe(200);
    expect(ok.json.doc.status).toBe("approved");
    expect(ok.json.notice).toMatch(/only active user/i);
    expect(await audits()).toMatchObject([{ docType: PAY, reasonCode: "SOLE_USER", actor: { id: maker } }]);

    as(T, maker, "admin");
    expect(await act("finalise")).toMatchObject({ status: 422, json: { details: { code: "NO_PAYSLIPS" } } });
    expect((await Payroll.findById(doc._id).lean<any>()).status).toBe("approved");
  });

  it("S3 #5: a half-finished legacy run keeps its legacy steps after the company is switched", () => {
    for (const status of ["attendance_locked", "computed", "reviewed", "approved", "disbursed"]) {
      expect(runsOnKernel({ status }, true), status).toBe(false);
      expect(runsOnKernel({ status, kernelMode: true }, true), status).toBe(true);
    }
    expect(runsOnKernel({ status: "draft" }, true)).toBe(true);
    expect(runsOnKernel({ status: "draft" }, false)).toBe(false);
  });

  it("S3 #3: a failed chart seed leaves no accounts, roles, user or organization behind", async () => {
    const T = `s2-roll-${RUN}`;
    const original = AccountRole.bulkWrite.bind(AccountRole);
    const spy = vi.spyOn(AccountRole, "bulkWrite").mockImplementation((async (...args: any[]) => {
      if (args[0].length > 1) await (original as any)(args[0].slice(1), args[1]); // half written, and the retry fails too
      throw new Error("seed failed");
    }) as any);
    const create = () => masterCreateTenant(req("POST", { name: "Roll", subdomain: T, ownerEmail: "o@roll.test", ownerPassword: "password123" }));
    expect((await create()).status).toBe(500);
    spy.mockRestore();
    expect(await Promise.all([Account, AccountRole, User].map((m: any) => m.countDocuments({ tenantId: T })))).toEqual([0, 0, 0]);
    expect(await Organization.countDocuments({ subdomain: T })).toBe(0);
    expect((await create()).status).toBe(201);
  });
});
