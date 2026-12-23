/** Review of §61.14 Batches 3A/3B: S0-1 payroll access, S1-1..S1-3 payroll, S1-4/S1-5 GRNI, S1-6 receipt PO link, S1-7 new-company chart. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

let activeUser: { id: string; tenantId: string; role: string; name: string; email: string };
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: activeUser })) }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));
vi.mock("@/lib/platform/auth/adminRbac", () => ({ requireCapability: vi.fn(async () => undefined) }));
vi.mock("@/lib/platform/audit/emit", () => ({ emitPlatformAuditEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/platform/entitlements/assignPlan", () => ({ assignPlan: vi.fn(async () => undefined) }));
vi.mock("@/lib/tenant/masterAdminAuth", () => ({
  requireMasterAdminSession: vi.fn(async () => ({
    actor: { adminId: "ma-1", email: "ma@test.local", name: "Master", roles: ["super_admin"], ip: "127.0.0.1", userAgent: "vitest" },
  })),
}));

process.env.ENCRYPTION_KEY ??= "MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=";

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Organization from "@/models/admin/Organization";
import User from "@/models/auth/User";
import Vendor from "@/models/admin/Vendor";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Payroll from "@/models/hr/Payroll";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import Product from "@/models/inventory/Product";
import Warehouse from "@/models/inventory/Warehouse";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { checkLedgerInvariants } from "@/lib/accounting/invariants";
import { createPostedJournalEntry, reverseJournal } from "@/lib/accounting/posting";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createDocument, patchDocument, transition } from "@/lib/kernel";
import { createOrganization } from "@/lib/platform/organizations/create";
import { GET as listDocs, POST as createDoc } from "@/app/api/v2/docs/[type]/route";
import { GET as getDoc, PATCH as patchDoc } from "@/app/api/v2/docs/[type]/[id]/route";
import { GET as getActions } from "@/app/api/v2/docs/[type]/[id]/actions/route";
import { POST as runAction } from "@/app/api/v2/docs/[type]/[id]/actions/[action]/route";
import { GET as getTimeline } from "@/app/api/v2/docs/[type]/[id]/timeline/route";
import { GET as payrollBanks } from "@/app/api/v2/hr/bank-accounts/route";
import { POST as createTransferRoute } from "@/app/api/inventory/operations/transfers/route";
import { PATCH as patchTransferRoute } from "@/app/api/inventory/operations/transfers/[id]/route";
import { POST as registerRoute } from "@/app/api/auth/register/route";
import { POST as orgCreateRoute } from "@/app/api/auth/org/create/route";
import { POST as masterCreateTenant } from "@/app/api/master-admin/tenants/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const RUN = Date.now().toString(36);
const id = () => String(new mongoose.Types.ObjectId());
const PAY = "hr.payroll_run";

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

async function company(name: string) {
  const T = `s1-${name}-${RUN}`;
  const maker = id();
  await Organization.create({
    name: T,
    subdomain: T,
    ownerUserId: maker,
    settings: { ledger: { v2: { reports: true } }, kernel: { inventory: { enabled: true }, hr: { enabled: true } } },
  } as any);
  await applyStartingChart({ tenantId: T, createdBy: maker, rows: inStartingChart(["trading"]) });
  return { T, maker, admin: { kind: "user" as const, id: maker, role: "admin" } };
}

describe.skipIf(!run)("§61.14 review fixes S0-1, S1-1..S1-7", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([Organization, User, Account, AccountRole, Invoice, JournalEntry, PurchaseOrder, Payroll, Product].map((m: any) => m.init()));
    await ensureDefaultPostingRules();
  }, 120_000);

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }, 60_000);

  it("S0-1: only HR payroll roles reach payroll runs through /api/v2/docs", async () => {
    const { T, maker, admin } = await company("acl");
    const { doc } = await createDocument({ tenantId: T, docType: PAY, data: { payrollCode: "PAY-1", payrollPeriod: { month: 11, year: 2026 } }, actor: admin });
    const docId = String(doc._id);
    const calls = () => [
      listDocs(req("GET"), p({ type: PAY })),
      createDoc(req("POST", { payrollCode: `X-${id()}`, payrollPeriod: { month: 1, year: 2026 } }), p({ type: PAY })),
      getDoc(req("GET"), p({ type: PAY, id: docId })),
      patchDoc(req("PATCH", { notes: "x" }), p({ type: PAY, id: docId })),
      getActions(req("GET"), p({ type: PAY, id: docId })),
      getTimeline(req("GET"), p({ type: PAY, id: docId })),
      runAction(req("POST", {}), p({ type: PAY, id: docId, action: "cancel" })),
    ];
    for (const role of ["employee", "sales", "inventory"]) {
      as(T, id(), role);
      expect((await Promise.all(calls())).map((r) => r.status)).toEqual(Array(7).fill(403));
    }
    expect((await Payroll.findById(docId).lean<any>()).status).toBe("draft");
    as(T, maker, "hr");
    expect((await listDocs(req("GET"), p({ type: PAY }))).status).toBe(200);
    expect((await getTimeline(req("GET"), p({ type: PAY, id: docId }))).status).toBe(200);
    // HR prepares; finalising and paying stay with admin/finance.
    await Payroll.collection.updateOne({ _id: doc._id }, { $set: { status: "approved" } });
    expect((await runAction(req("POST", {}), p({ type: PAY, id: docId, action: "finalise" }))).status).toBe(403);
    await Payroll.collection.updateOne({ _id: doc._id }, { $set: { status: "finalised" } });
    expect((await runAction(req("POST", {}), p({ type: PAY, id: docId, action: "mark_paid" }))).status).toBe(403);
  });

  it("S1-1: the period is the IST calendar month, whatever dates the client sends", async () => {
    const { T, admin } = await company("ist");
    const { doc } = await createDocument({
      tenantId: T, docType: PAY, actor: admin,
      data: { payrollCode: "PAY-1", payrollPeriod: { month: 11, year: 2026, startDate: "2026-10-31", endDate: "2026-11-29" } },
    });
    expect(new Date(doc.payrollPeriod.startDate).toISOString()).toBe("2026-10-31T18:30:00.000Z");
    expect(new Date(doc.payrollPeriod.endDate).toISOString()).toBe("2026-11-30T18:29:59.999Z");
    const { doc: moved } = await patchDocument({
      tenantId: T, docType: PAY, docId: String(doc._id), actor: admin, patch: { payrollPeriod: { month: 2, year: 2027, endDate: "2027-02-10" } },
    }) as any;
    expect(new Date(moved.payrollPeriod.endDate).toISOString()).toBe("2027-02-28T18:29:59.999Z");
    await expect(createDocument({ tenantId: T, docType: PAY, actor: admin, data: { payrollCode: "PAY-2", payrollPeriod: { month: 13, year: 2026 } } }))
      .rejects.toMatchObject({ status: 422 });
  });

  it("S1-2: one active run per month and department, also under a race, a move or a reopen", async () => {
    const { T, admin } = await company("dup");
    const make = (month: number, departmentId?: string) =>
      createDocument({ tenantId: T, docType: PAY, actor: admin, data: { payrollCode: `P-${id()}`, payrollPeriod: { month, year: 2026 }, ...(departmentId ? { departmentId } : {}) } });
    const { doc: first } = await make(11);
    await expect(make(11)).rejects.toMatchObject({ status: 409 });
    const dept = id();
    await expect(make(11, dept)).rejects.toMatchObject({ status: 409 }); // F47: the whole-company run already covers it
    await make(9, dept);
    await expect(make(9, dept)).rejects.toMatchObject({ status: 409 });

    const { doc: dec } = await make(12);
    await expect(patchDocument({ tenantId: T, docType: PAY, docId: String(dec._id), actor: admin, patch: { payrollPeriod: { month: 11, year: 2026 } } }))
      .rejects.toMatchObject({ status: 409 });

    await Payroll.collection.updateOne({ _id: first._id }, { $set: { status: "rejected" } });
    await make(11);
    await expect(transition({ tenantId: T, docType: PAY, docId: String(first._id), action: "reopen", actor: admin, idempotencyKey: id() }))
      .rejects.toMatchObject({ status: 409 });

    const race = await Promise.allSettled([make(10), make(10), make(10)]);
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("S1-3: HR can list payout banks, and paying needs a real bank account of the company", async () => {
    const { T, maker, admin } = await company("bank");
    const hdfc = await Account.create({ tenantId: T, code: "112290", name: "HDFC Payroll", accountClass: "bank" } as any);
    const other = await Account.create({ tenantId: `${T}-x`, code: "112290", name: "Other", accountClass: "bank" } as any);
    as(T, maker, "hr");
    const res = await payrollBanks(req("GET"));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.items.map((i: any) => i._id)).toContain(String(hdfc._id));
    expect(json.items.map((i: any) => i._id)).toContain(json.defaultBankAccountId);
    as(T, maker, "employee");
    expect((await payrollBanks(req("GET"))).status).toBe(403);

    const { doc } = await createDocument({ tenantId: T, docType: PAY, data: { payrollCode: "PAY-1", payrollPeriod: { month: 11, year: 2026 } }, actor: admin });
    await Payroll.collection.updateOne({ _id: doc._id }, { $set: { status: "finalised", kernelTotals: { netMinor: 100_000 }, totals: { totalGross: 1000, totalNet: 1000 }, lineItems: [{ employeeId: new mongoose.Types.ObjectId(), employeeCode: "E1", employeeName: "E", grossSalary: 1000, netSalary: 1000 }] } });
    const expense = await getRoleAccount(T, "default_expense");
    const pay = (payload?: Record<string, unknown>) =>
      transition({ tenantId: T, docType: PAY, docId: String(doc._id), action: "mark_paid", payload, actor: admin, idempotencyKey: id() });
    for (const bad of [undefined, { bankAccountId: "nope" }, { bankAccountId: String(other._id) }, { bankAccountId: String(expense._id) }]) {
      await expect(pay(bad)).rejects.toMatchObject({ status: 422 });
    }
    expect((await pay({ bankAccountId: String(hdfc._id) })).doc.status).toBe("paid");
  });

  /** A company with a PO, and a bill for it posted before the goods arrive. */
  async function preBilled(name: string) {
    const c = await company(name);
    const { T, maker, admin } = c;
    const [grni, expense, ap] = await Promise.all([getRoleAccount(T, "grni"), getRoleAccount(T, "default_expense"), getRoleAccount(T, "ap_control")]);
    const wh = await Warehouse.create({ tenantId: T, name: "Main", warehouseCode: "WH", createdBy: maker } as any);
    const vendor = await Vendor.create({ tenantId: T, name: "Coil Vendor", category: "raw" } as any);
    const prod = await Product.create({ tenantId: T, header: { name: "Coil" }, tab_general_information: { type: "consu", standard_price: 1, default_code: "CC" }, createdBy: maker } as any);
    const po = await PurchaseOrder.create({
      tenantId: T, name: "PO-1", partnerId: vendor._id, status: "approved", createdBy: maker,
      orderLines: [{ productId: prod._id, name: "Coil", productQty: 10, priceUnit: 200, priceSubtotal: 2000 }],
      totals: { amountUntaxed: 2000, amountTax: 0, amountTotal: 2000 },
    } as any);
    const bill = async (number: string, line: Record<string, unknown> = {}, link = true) => {
      const je = await createPostedJournalEntry({
        tenantId: T, origin: "purchase", voucherType: "purchase", createdBy: maker,
        header: { date: new Date(), journalType: "purchase", ref: number },
        lineIds: [
          { accountId: expense._id, debit: 2000, credit: 0, label: number },
          { accountId: ap._id, partnerId: vendor._id, debit: 0, credit: 2000, label: number },
        ],
      } as any);
      const inv = await Invoice.create({
        tenantId: T, name: number, partnerId: vendor._id, moveType: "in_invoice", state: "posted", poReference: "PO-1",
        invoiceDate: new Date(), dueDate: new Date(), currencyId: "INR", amountUntaxed: 2000, amountTax: 0, amountTotal: 2000, amountResidual: 2000,
        paymentState: "not_paid", createdBy: maker, ...(link ? { journalId: je._id } : {}),
        invoiceLines: [{ productId: prod._id, name: "Coil", quantity: 10, priceUnit: 200, priceSubtotal: 2000, accountId: expense._id, ...line }],
      } as any);
      return { je, inv };
    };
    const receive = async () => {
      const { doc } = await createDocument({
        tenantId: T, docType: "inventory.transfer", actor: admin,
        data: {
          operation: "receipt", partyId: String(vendor._id), warehouseId: String(wh._id), source: { type: "purchase.order", id: po._id, number: "PO-1" },
          lines: [{ itemId: String(prod._id), qtyDemand: 10, qtyDone: 10, unitCostMinor: 20_000 }],
        },
      });
      await transition({ tenantId: T, docType: "inventory.transfer", docId: String(doc._id), action: "validate", actor: admin, idempotencyKey: id() });
    };
    const net = async (accountId: unknown) =>
      (await JournalEntry.find({ tenantId: T, status: "posted" }).lean<any[]>())
        .flatMap((j) => j.lineIds)
        .filter((l: any) => String(l.accountId) === String(accountId))
        .reduce((s: number, l: any) => s + (l.debit || 0) - (l.credit || 0), 0);
    return { ...c, grni, expense, wh, vendor, prod, po, bill, receive, net };
  }
  const reverse = (T: string, journalId: unknown) =>
    runFinancialTransaction((tx) => reverseJournal(T, journalId, { date: new Date(), ref: "Reverse bill" }, tx));

  it("S1-4: a v2 bill line that is already cleared (no grniClearedQty) is not cleared again", async () => {
    const c = await preBilled("v2");
    await c.bill("BILL-1", { grniClearedMinor: 150_000 });
    await c.receive();
    expect(await JournalEntry.countDocuments({ tenantId: c.T, "header.ref": /^GRNI-CLEAR/ })).toBe(0);
    expect(await c.net(c.grni._id)).toBe(-2000);
  });

  it("S1-5: reversing a pre-billed bill reverses its GRNI clearing; other bills keep theirs", async () => {
    const c = await preBilled("rev");
    const a = await c.bill("BILL-A", { quantity: 4 }, false); // AP-agent bills carry no journalId
    const b = await c.bill("BILL-B", { quantity: 6 });
    await c.receive();
    expect(await c.net(c.grni._id)).toBe(0);
    expect(await JournalEntry.countDocuments({ tenantId: c.T, "header.ref": /^GRNI-CLEAR/ })).toBe(2);

    await reverse(c.T, a.je._id);
    expect(await c.net(c.grni._id)).toBe(-800);
    expect(await c.net(c.expense._id)).toBe(800); // bill B 2000 less 1200 cleared
    await reverse(c.T, b.je._id);
    expect(await c.net(c.grni._id)).toBe(-2000);
    expect(await c.net(c.expense._id)).toBe(0);
    expect((await checkLedgerInvariants(c.T)).ok).toBe(true);

    // The corrected bill clears the receipt that the reversed ones released.
    const { allocateGrniToBill } = await import("@/lib/accounting/grniClearing");
    const again: any = { poReference: "PO-1", invoiceLines: [{ productId: c.prod._id, quantity: 10 }] };
    await allocateGrniToBill(again, c.T, null, { lock: false });
    expect(again.invoiceLines[0]).toMatchObject({ grniClearedMinor: 200_000, grniClearedQty: 10 });
  });

  it("S1-5: a bill reversed before the goods arrive is ignored by the receipt", async () => {
    const c = await preBilled("early");
    const { je } = await c.bill("BILL-1");
    await reverse(c.T, je._id);
    await c.receive();
    expect(await c.net(c.grni._id)).toBe(-2000);
    expect(await c.net(c.expense._id)).toBe(0);
  });

  it("S1-6: a receipt from the screen links its PO and takes the PO price", async () => {
    const c = await preBilled("po");
    as(c.T, c.maker, "admin");
    const receive = async (lines: unknown[], sourceDocument = "PO-1") => {
      const res = await createTransferRoute(req("POST", {
        header: { operationType: "incoming", partnerId: String(c.vendor._id), warehouseId: String(c.wh._id), sourceDocument }, operations_tab: lines,
      }));
      expect(res.status).toBe(201);
      return (await res.json()).transfer._id;
    };
    const transferId = await receive([{ productId: String(c.prod._id), demand: 6, done: 6 }]);
    const saved = await InventoryTransfer.findById(transferId).lean<any>();
    expect(saved.source).toMatchObject({ type: "purchase.order", number: "PO-1" });
    expect(String(saved.source.id)).toBe(String(c.po._id));
    expect(saved.lines[0].unitCostMinor).toBe(20_000);
    expect((await patchTransferRoute(req("PATCH", { status: "posted" }), p({ id: transferId }))).status).toBe(200);
    expect(await PurchaseOrder.findById(c.po._id).lean<any>()).toMatchObject({ status: "partially_received", orderLines: [{ receivedQty: 6 }] });

    const manual = await InventoryTransfer.findById(await receive([{ productId: String(c.prod._id), demand: 1, unitCostMinor: 5 }])).lean<any>();
    expect(manual.lines[0].unitCostMinor).toBe(5);
    const free = await InventoryTransfer.findById(await receive([{ productId: String(c.prod._id), demand: 1 }], "GATE-PASS-9")).lean<any>();
    expect(free.source.number).toBe("GATE-PASS-9");
    expect(free.source.id).toBeUndefined();

    await PurchaseOrder.create({
      tenantId: c.T, name: "PO-USD", partnerId: c.vendor._id, status: "approved", createdBy: c.maker, currency: "USD", fxRate: 84,
      orderLines: [{ productId: c.prod._id, name: "Coil", productQty: 10, priceUnit: 10, discountPct: 10, priceSubtotal: 90 }],
    } as any);
    const usd = await InventoryTransfer.findById(await receive([{ productId: String(c.prod._id), demand: 1 }], "PO-USD")).lean<any>();
    expect(usd.lines[0].unitCostMinor).toBe(75_600); // USD 9 net × 84
  });

  it("S1-7: every new company gets stock and GRNI accounts without asking for them", async () => {
    const [reg, org, plat, master] = ["reg", "org", "plat", "ma"].map((k) => `s17-${k}-${RUN}`);
    const owner = id();
    expect((await registerRoute(req("POST", { name: "O", email: "o1@s17.test", phone: "9999999991", password: "password123", companyName: "Reg", subdomain: reg }))).status).toBe(201);
    as(reg, String((await User.findOne({ tenantId: reg }).lean<any>())._id), "admin");
    expect((await orgCreateRoute(req("POST", { name: "Org", subdomain: org, coaAdditions: ["services"] }))).status).toBe(201);
    await createOrganization(
      { adminId: owner, email: "p@s17.test", name: "P", roles: ["super_admin"], ip: "127.0.0.1", userAgent: "t" } as any,
      { name: "Plat", subdomain: plat, organizationType: "sme", ownerName: "O3", ownerEmail: "o3@s17.test", ownerPhone: "9999999993", ownerPassword: "password123" } as any,
    );
    expect((await masterCreateTenant(req("POST", { name: "MA", subdomain: master, ownerEmail: "o4@s17.test", ownerPassword: "password123" }))).status).toBe(201);
    for (const T of [reg, org, plat, master]) {
      expect(await Account.countDocuments({ tenantId: T, code: { $in: ["114110", "212320"] } }), T).toBe(2);
      expect((await getRoleAccount(T, "grni"))?.code, T).toBe("212320");
      // The company did not say it only trades, so service revenue stays usable.
      expect((await Account.findOne({ tenantId: T, code: "410110" }).lean<any>())?.status, T).toBe("active");
    }
  });
});
