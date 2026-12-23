/**
 * §61.14 Batch 3B:
 * 1. GSTIN lookup never silently falls back to sandbox placeholder names when no GspConfig exists.
 * 2. POST /api/master-admin/tenants initializes starting chart, ledger v2 reports, and core kernel engines (logistics off).
 * 3. Bill-before-receipt clears GRNI when the kernel receipt validates later (zero double count, INV-GL holds under enforce).
 * 4. Cross-currency duplicate-bill detection (DET-01 & scoreBillPairs) converts foreign bills to INR before comparing.
 * 5. GET /api/accounting/accounts?type=bank returns defaultBankAccountId (AccountingSettings or primary BankAccount).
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
vi.mock("@/lib/platform/audit/emit", () => ({ emitPlatformAuditEvent: vi.fn(async () => undefined) }));

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Organization from "@/models/admin/Organization";
import User from "@/models/auth/User";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import AccountingSettings from "@/models/finance/AccountingSettings";
import BankAccount from "@/models/finance/BankAccount";
import JournalEntry from "@/models/finance/JournalEntry";
import Invoice from "@/models/finance/Invoice";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Product from "@/models/inventory/Product";
import Warehouse from "@/models/inventory/Warehouse";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import GspConfig from "@/models/sales/GspConfig";
import GstinCache from "@/models/sales/GstinCache";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { checkLedgerInvariants } from "@/lib/accounting/invariants";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { lookupGstinCached } from "@/lib/country-packs/gsp";
import { createDocument, transition } from "@/lib/kernel";
import { findBillDuplicateCandidates } from "@/lib/aiRuntime/duplicates/detect";
import { runProactiveDetectors } from "@/lib/agents/proactive/detectors";
import { POST as masterCreateTenant } from "@/app/api/master-admin/tenants/route";
import { POST as createBillRoute } from "@/app/api/finance/bills/route";
import { PATCH as patchBillRoute } from "@/app/api/finance/bills/[id]/route";
import { GET as getAccountsRoute } from "@/app/api/accounting/accounts/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const RUN = Date.now().toString(36);
const VALID_GSTIN = "27AAPFU0939F1ZV";
const oid = () => new mongoose.Types.ObjectId();

const as = (tenantId: string, id: string, role = "admin", name = "User") => {
  activeUser = { id, tenantId, role, name, email: `${role}@${tenantId}.test` };
};

const jsonReq = (body: unknown, method = "POST", url = "http://localhost:3000/api/test") =>
  new NextRequest(url, {
    method,
    ...(method === "GET" || method === "HEAD" ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });

describe.skipIf(!run)("§61.14 Batch 3B", () => {
  const prevGstKey = process.env.GST_API_KEY;

  beforeAll(async () => {
    delete process.env.GST_API_KEY;
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([
      Organization.init(),
      User.init(),
      Account.init(),
      AccountRole.init(),
      AccountingSettings.init(),
      BankAccount.init(),
      JournalEntry.init(),
      Invoice.init(),
      PurchaseOrder.init(),
      Product.init(),
      GspConfig.init(),
      GstinCache.init(),
    ]);
    await ensureDefaultPostingRules();
  }, 120_000);

  afterAll(async () => {
    if (prevGstKey !== undefined) process.env.GST_API_KEY = prevGstKey;
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }, 60_000);

  it("GSTIN lookup does not fall back to sandbox placeholder names without an explicit sandbox GspConfig", async () => {
    const T = `b3b-gstin-${RUN}`;
    const res = await lookupGstinCached(T, VALID_GSTIN);
    expect(res.profile.gstin).toBe(VALID_GSTIN);
    expect(res.profile.stateCode).toBe("27");
    expect(res.profile.pan).toBe("AAPFU0939F");
    expect(res.profile.legalName).not.toMatch(/sandbox/i);
    expect(res.profile.tradeName).not.toMatch(/^Taxpayer\s/i);
    expect(await GstinCache.countDocuments({ tenantId: T, gstin: VALID_GSTIN })).toBe(0);
  });

  it("POST /api/master-admin/tenants seeds starting chart, ledger v2 reports, and core kernel engines (logistics off)", async () => {
    const sub = `b3b-ma-${RUN}`;
    const res = await masterCreateTenant(
      jsonReq({
        name: "Master Tenant",
        subdomain: sub,
        ownerEmail: "owner@b3b-ma.test",
        ownerPassword: "password123",
        coaAdditions: ["trading"],
      }),
    );
    expect(res.status).toBe(201);
    const org = await Organization.findOne({ subdomain: sub }).lean<any>();
    expect(org?.settings?.ledger?.v2?.reports).toBe(true);
    expect(org?.settings?.kernel?.inventory?.enabled).toBe(true);
    expect(org?.settings?.kernel?.procurement?.enabled).toBe(true);
    expect(org?.settings?.kernel?.sales?.enabled).toBe(true);
    expect(org?.settings?.kernel?.hr?.enabled).toBe(true);
    expect(org?.settings?.kernel?.manufacturing?.enabled).toBe(true);
    expect(org?.settings?.kernel?.crm?.enabled).toBe(true);
    expect(org?.settings?.kernel?.logistics?.enabled).not.toBe(true);
    expect(await Account.countDocuments({ tenantId: sub })).toBeGreaterThan(20);
  });

  it("bill posted BEFORE kernel receipt clears GRNI automatically when receipt validates (strict enforce, INV-GL holds)", async () => {
    const T = `b3b-bbr-${RUN}`;
    const maker = String(oid());
    const checker = String(oid());
    await Organization.create({
      name: "BBR Co",
      subdomain: T,
      ownerUserId: maker,
      settings: { ledger: { v2: { reports: true }, guardMode: "enforce" }, kernel: { inventory: { enabled: true } } },
    });
    await User.create([
      { _id: maker, tenantId: T, name: "Maker", email: "m@bbr.test", phone: "9000000011", password: "Password@123", role: "admin", status: "active" },
      { _id: checker, tenantId: T, name: "Checker", email: "c@bbr.test", phone: "9000000012", password: "Password@123", role: "finance", status: "active" },
    ]);
    await applyStartingChart({ tenantId: T, createdBy: maker, rows: inStartingChart(["trading"]) });
    const grni = await getRoleAccount(T, "grni");
    const expense = await getRoleAccount(T, "default_expense");
    const wh = await Warehouse.create({ tenantId: T, name: "Main", warehouseCode: "WHB", createdBy: maker });
    const vendor = await Vendor.create({ tenantId: T, name: "Prebill Vendor", category: "raw" });
    const partyPartner = await Customer.create({ tenantId: T, header: { name: "Prebill Vendor", is_company: true }, createdBy: maker } as any);
    const prod = await Product.create({
      tenantId: T,
      header: { name: "Copper Coil" },
      tab_general_information: { type: "consu", standard_price: 200, list_price: 300, default_code: "CC-1" },
      createdBy: maker,
    } as any);
    const po = await PurchaseOrder.create({
      tenantId: T,
      name: "PO-BBR-1",
      partnerId: vendor._id,
      status: "approved",
      orderLines: [{ productId: prod._id, name: "Copper Coil", productQty: 10, priceUnit: 200, priceSubtotal: 2000 }],
      totals: { amountUntaxed: 2000, amountTax: 0, amountTotal: 2000 },
      createdBy: maker,
    } as any);

    // 1. Bill posts BEFORE receipt -> Dr Expense 2000 / Cr AP 2000
    as(T, maker, "admin");
    const made = await createBillRoute(
      jsonReq({
        partnerId: String(partyPartner._id),
        poReference: "PO-BBR-1",
        poMatchStatus: "matched",
        invoiceLines: [{ productId: String(prod._id), name: "Copper Coil", quantity: 10, priceUnit: 200, priceSubtotal: 2000, accountId: expense._id }],
        amountUntaxed: 2000,
        amountTax: 0,
        amountTotal: 2000,
        dueDate: new Date(),
      }),
    );
    expect(made.status).toBe(200);
    const billId = (await made.json()).item._id;
    expect((await patchBillRoute(jsonReq({ state: "pending_approval" }, "PATCH"), { params: Promise.resolve({ id: billId }) })).status).toBe(200);
    as(T, checker, "finance");
    expect((await patchBillRoute(jsonReq({ state: "approved" }, "PATCH"), { params: Promise.resolve({ id: billId }) })).status).toBe(200);
    expect((await patchBillRoute(jsonReq({ state: "posted" }, "PATCH"), { params: Promise.resolve({ id: billId }) })).status).toBe(200);

    // 2. Receipt validates LATER -> Dr Inventory 2000 / Cr GRNI 2000 + auto-clear Dr GRNI 2000 / Cr Expense 2000
    const { doc: tr } = await createDocument({
      tenantId: T,
      docType: "inventory.transfer",
      data: {
        operation: "receipt",
        partyId: String(vendor._id),
        warehouseId: String(wh._id),
        source: { type: "purchase.order", id: po._id, number: "PO-BBR-1" },
        lines: [{ itemId: String(prod._id), qtyDemand: 10, qtyDone: 10, unitCostMinor: 20000 }],
      },
      actor: { kind: "user", id: maker, role: "admin" },
    });
    await transition({
      tenantId: T,
      docType: "inventory.transfer",
      docId: String(tr._id),
      action: "validate",
      actor: { kind: "user", id: maker, role: "admin" },
      idempotencyKey: `bbr-val-${RUN}`,
    });

    const billAfter: any = await Invoice.findById(billId).lean();
    expect(billAfter.invoiceLines[0].grniClearedMinor).toBe(200000);
    expect(billAfter.invoiceLines[0].grniClearedQty).toBe(10);

    // Net balance on GRNI and Expense across posted journals must both be 0
    const journals = await JournalEntry.find({ tenantId: T, status: "posted" }).lean<any[]>();
    const netOf = (accId: unknown) =>
      journals.flatMap((j) => j.lineIds).filter((l: any) => String(l.accountId) === String(accId)).reduce((s: number, l: any) => s + Number(l.debit || 0) - Number(l.credit || 0), 0);
    expect(netOf(grni._id)).toBe(0);
    expect(netOf(expense._id)).toBe(0);
    expect((await checkLedgerInvariants(T)).ok).toBe(true);
  }, 60_000);

  it("duplicate-bill detection converts foreign bills to INR before comparing amounts", async () => {
    const T = `b3b-dupfx-${RUN}`;
    const maker = String(oid());
    await Organization.create({ name: "Dup Co", subdomain: T, ownerUserId: maker, settings: {} });
    const vendor = await Customer.create({ tenantId: T, header: { name: "Global Cloud", is_company: true }, createdBy: maker } as any);
    const today = new Date("2026-12-10T06:00:00Z");

    await Invoice.create([
      {
        tenantId: T,
        name: "BILL-USD-1",
        partnerId: vendor._id,
        moveType: "in_invoice",
        state: "posted",
        currencyId: "USD",
        exchangeRate: 84,
        invoiceDate: today,
        dueDate: today,
        amountUntaxed: 100,
        amountTax: 0,
        amountTotal: 100,
        amountResidual: 100,
        paymentState: "not_paid",
        invoiceLines: [],
        createdBy: maker,
      },
      {
        tenantId: T,
        name: "BILL-INR-1",
        partnerId: vendor._id,
        moveType: "in_invoice",
        state: "posted",
        currencyId: "INR",
        exchangeRate: 1,
        invoiceDate: today,
        dueDate: today,
        amountUntaxed: 8400,
        amountTax: 0,
        amountTotal: 8400,
        amountResidual: 8400,
        paymentState: "not_paid",
        invoiceLines: [],
        createdBy: maker,
      },
    ] as any);

    const candidates = await findBillDuplicateCandidates(T);
    expect(candidates.length).toBeGreaterThanOrEqual(1);
    expect(candidates[0].matchedOn).toContain("amount");

    const sweep = await runProactiveDetectors(T, { only: ["DET-01"], asOf: today });
    expect(sweep.findings.some((f) => f.detectorId === "DET-01")).toBe(true);
  });

  it("GET /api/accounting/accounts?type=bank exposes defaultBankAccountId preferring primary BankAccount", async () => {
    const T = `b3b-bank-${RUN}`;
    const maker = String(oid());
    await Organization.create({ name: "Bank Co", subdomain: T, ownerUserId: maker, settings: {} });
    const acc1 = await Account.create({ tenantId: T, code: "110210", name: "Cash A", accountClass: "cash", isActive: true } as any);
    const acc2 = await Account.create({ tenantId: T, code: "110220", name: "HDFC Main", accountClass: "bank", isActive: true } as any);
    await BankAccount.create({
      tenantId: T,
      name: "HDFC Main",
      accountName: "HDFC Main",
      accountNumber: "1234567890",
      bankName: "HDFC",
      glAccountId: acc2._id,
      isPrimary: true,
      createdBy: maker,
    } as any);

    as(T, maker, "finance");
    const res = await getAccountsRoute(jsonReq({}, "GET", "http://localhost:3000/api/accounting/accounts?type=bank"));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.items.map((i: any) => String(i._id))).toEqual(expect.arrayContaining([String(acc1._id), String(acc2._id)]));
    expect(json.defaultBankAccountId).toBe(String(acc2._id));
  });
});

