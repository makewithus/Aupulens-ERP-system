/**
 * §61.14 Batch 4 Acceptance: Brand-new trading company created via POST /api/auth/register
 * running under strict guardMode="enforce" through PO -> kernel receipt -> vendor bill (GRNI cleared)
 * -> bill payment via defaultBankAccountId -> kernel delivery -> sales invoice -> kernel payroll
 * -> ledger tie-out (buildPostedJournalReport, buildAgedPartnerReport, checkLedgerInvariants).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

let activeUser: { id: string; tenantId: string; role: string; name: string; email: string };
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: activeUser })) }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

process.env.ENCRYPTION_KEY ??= "MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=";

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Organization from "@/models/admin/Organization";
import User from "@/models/auth/User";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import BankAccount from "@/models/finance/BankAccount";
import JournalEntry from "@/models/finance/JournalEntry";
import Invoice from "@/models/finance/Invoice";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Product from "@/models/inventory/Product";
import Warehouse from "@/models/inventory/Warehouse";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import Attendance from "@/models/hr/Attendance";
import Department from "@/models/hr/Department";
import Employee from "@/models/hr/Employee";
import SalaryStructure from "@/models/hr/SalaryStructure";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { checkLedgerInvariants } from "@/lib/accounting/invariants";
import { buildAgedPartnerReport, buildPostedJournalReport } from "@/lib/accounting/reports";
import { createDocument, transition } from "@/lib/kernel";
import { POST as registerRoute } from "@/app/api/auth/register/route";
import { POST as createTransferRoute } from "@/app/api/inventory/operations/transfers/route";
import { PATCH as patchTransferRoute } from "@/app/api/inventory/operations/transfers/[id]/route";
import { POST as createBillRoute } from "@/app/api/finance/bills/route";
import { PATCH as patchBillRoute } from "@/app/api/finance/bills/[id]/route";
import { POST as createSalesInvoiceRoute } from "@/app/api/sales/invoices/route";
import { GET as getAccountsRoute } from "@/app/api/accounting/accounts/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const RUN = Date.now().toString(36);

const as = (tenantId: string, id: string, role = "admin", name = "User") => {
  activeUser = { id, tenantId, role, name, email: `${role}@${tenantId}.test` };
};

const jsonReq = (body: unknown, method = "POST", url = "http://localhost:3000/api/test") =>
  new NextRequest(url, {
    method,
    ...(method === "GET" || method === "HEAD" ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });

function buildNovWeekdays2026(): Array<{ date: Date; status: "present" }> {
  const out: Array<{ date: Date; status: "present" }> = [];
  for (let d = 1; d <= 30; d++) {
    const dt = new Date(Date.UTC(2026, 10, d, 6, 30));
    if (dt.getUTCDay() !== 0 && dt.getUTCDay() !== 6) out.push({ date: dt, status: "present" });
  }
  return out;
}

describe.skipIf(!run)("§61.14 Batch 4: new-company end-to-end tie-out", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([
      Organization.init(),
      User.init(),
      Account.init(),
      AccountRole.init(),
      BankAccount.init(),
      JournalEntry.init(),
      Invoice.init(),
      PurchaseOrder.init(),
      Product.init(),
    ]);
    await ensureDefaultPostingRules();
  }, 120_000);

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }, 60_000);

  it("ties every module journal, aged AR/AP, and INV-GL to the exact ledger on a fresh trading company under enforce", async () => {
    const T = `b4-e2e-${RUN}`;
    const reg = await registerRoute(
      jsonReq({
        name: "Owner",
        email: "owner@b4.test",
        phone: "9876543210",
        password: "password123",
        companyName: "Batch 4 Trading",
        subdomain: T,
        state: "Karnataka",
        coaAdditions: ["trading"],
      }),
    );
    expect(reg.status).toBe(201);
    const owner = await User.findOne({ tenantId: T }).lean<any>();
    const checker = await User.create({
      tenantId: T,
      name: "Checker",
      email: "checker@b4.test",
      phone: "9876543211",
      password: "Password@123",
      role: "finance",
      status: "active",
    });
    await Organization.updateOne({ subdomain: T }, { $set: { "settings.ledger.guardMode": "enforce" } });
    as(T, String(owner._id), "admin", "Owner");

    const invAcct = await getRoleAccount(T, "inventory");
    const grniAcct = await getRoleAccount(T, "grni");
    const cogsAcct = await getRoleAccount(T, "cogs");
    const revAcct = await getRoleAccount(T, "default_revenue");
    const expAcct = await getRoleAccount(T, "default_expense");
    const bankGl = await getRoleAccount(T, "bank");

    // Seed an opening bank balance (₹1,00,000) and mark it primary
    await BankAccount.create({
      tenantId: T,
      name: "Main Operating Bank",
      accountName: "Main Operating Bank",
      accountNumber: "555500001111",
      bankName: "HDFC",
      glAccountId: bankGl._id,
      isPrimary: true,
      createdBy: owner._id,
    } as any);
    const bankResp = await getAccountsRoute(jsonReq({}, "GET", "http://localhost:3000/api/accounting/accounts?type=bank"));
    const bankJson = await bankResp.json();
    expect(bankJson.defaultBankAccountId).toBe(String(bankGl._id));

    const wh = await Warehouse.create({ tenantId: T, name: "WH", warehouseCode: "WH4", createdBy: owner._id });
    const prod = await Product.create({
      tenantId: T,
      header: { name: "Valve Pro" },
      tab_general_information: { type: "consu", standard_price: 100, list_price: 200, default_code: "VP-1" },
      createdBy: owner._id,
    } as any);
    const vendor = await Vendor.create({ tenantId: T, name: "Valve Supplier", category: "stock" });
    const vendorPartner = await Customer.create({ tenantId: T, header: { name: "Valve Supplier", is_company: true }, createdBy: owner._id } as any);
    const buyer = await Customer.create({ tenantId: T, header: { name: "Valve Buyer", is_company: true }, createdBy: owner._id } as any);

    await PurchaseOrder.create({
      tenantId: T,
      name: "PO-B4-1",
      partnerId: vendor._id,
      status: "approved",
      orderLines: [{ productId: prod._id, name: "Valve Pro", productQty: 10, priceUnit: 100, priceSubtotal: 1000 }],
      totals: { amountUntaxed: 1000, amountTax: 0, amountTotal: 1000 },
      createdBy: owner._id,
    } as any);

    // 1. Kernel receipt (10 x ₹100 = ₹1,000) -> Dr Inventory 1000 / Cr GRNI 1000
    const rMake = await createTransferRoute(
      jsonReq({
        header: { operationType: "incoming", partnerId: String(vendor._id), warehouseId: String(wh._id), sourceDocument: "PO-B4-1" },
        operations_tab: [{ productId: String(prod._id), demand: 10, done: 10, unitCostMinor: 10000 }],
      }),
    );
    expect(rMake.status).toBe(201);
    const rId = (await rMake.json()).transfer._id;
    expect((await patchTransferRoute(jsonReq({ status: "posted" }, "PATCH"), { params: Promise.resolve({ id: rId }) })).status).toBe(200);

    // 2. Vendor bill (₹1,000 + ₹180 IGST eligible = ₹1,180), maker -> checker -> posted -> partial payment ₹500
    const bMake = await createBillRoute(
      jsonReq({
        partnerId: String(vendorPartner._id),
        poReference: "PO-B4-1",
        poMatchStatus: "matched",
        gstInputEligible: true,
        supplierState: "Karnataka",
        placeOfSupply: "Maharashtra",
        invoiceLines: [{ productId: String(prod._id), name: "Valve Pro", quantity: 10, priceUnit: 100, priceSubtotal: 1000, accountId: expAcct._id }],
        amountUntaxed: 1000,
        amountTax: 180,
        amountTotal: 1180,
        dueDate: new Date("2026-12-31"),
      }),
    );
    expect(bMake.status).toBe(200);
    const billId = (await bMake.json()).item._id;
    expect((await patchBillRoute(jsonReq({ state: "pending_approval" }, "PATCH"), { params: Promise.resolve({ id: billId }) })).status).toBe(200);
    as(T, String(checker._id), "finance", "Checker");
    expect((await patchBillRoute(jsonReq({ state: "approved" }, "PATCH"), { params: Promise.resolve({ id: billId }) })).status).toBe(200);
    const bPost = await patchBillRoute(jsonReq({ state: "posted" }, "PATCH"), { params: Promise.resolve({ id: billId }) });
    expect(bPost.status, await bPost.clone().text()).toBe(200);
    const bPay = await patchBillRoute(jsonReq({ paymentAmount: 500, paymentAccountId: bankJson.defaultBankAccountId }, "PATCH"), { params: Promise.resolve({ id: billId }) });
    expect(bPay.status, await bPay.clone().text()).toBe(200);

    // 3. Kernel delivery (4 x ₹100 = ₹400) -> Dr COGS 400 / Cr Inventory 400
    as(T, String(owner._id), "admin", "Owner");
    const dMake = await createTransferRoute(
      jsonReq({
        header: { operationType: "outgoing", partnerId: String(buyer._id), warehouseId: String(wh._id), sourceDocument: "SO-B4-1" },
        operations_tab: [{ productId: String(prod._id), demand: 4, done: 4 }],
      }),
    );
    expect(dMake.status).toBe(201);
    const dId = (await dMake.json()).transfer._id;
    expect((await patchTransferRoute(jsonReq({ status: "posted" }, "PATCH"), { params: Promise.resolve({ id: dId }) })).status).toBe(200);

    // 4. Sales invoice (4 x ₹200 = ₹800 + 18% IGST ₹144 = ₹944), saved & posted -> open receivable ₹944
    const invMake = await createSalesInvoiceRoute(
      jsonReq({
        customerId: String(buyer._id),
        status: "saved",
        invoiceDate: "2026-12-10",
        dueDate: "2026-12-31",
        placeOfSupply: "Maharashtra",
        lineItems: [{ productId: String(prod._id), name: "Valve Pro", qty: 4, unitPrice: 200, taxRate: 18 }],
      }),
    );
    expect(invMake.status, await invMake.clone().text()).toBe(201);

    // 5. Kernel payroll (gross ₹20,000, separate PF/ESI/TDS lines)
    const dept = await Department.create({ tenantId: T, name: "Sales", code: "SLS" });
    const struct = await SalaryStructure.create({
      tenantId: T,
      name: "Std",
      version: 1,
      components: [{ code: "BASIC", kind: "earning", formula: "2000000", inWages: true, taxable: true, prorate: true, accountRole: "salary_expense" }],
    });
    const emp = await Employee.create({
      tenantId: T,
      employeeCode: "E-B4",
      firstName: "Asha",
      lastName: "N",
      email: "asha@b4.test",
      phone: "9900000001",
      departmentId: dept._id,
      workStateCode: "KA",
      taxRegime: "new",
      structureId: struct._id,
      dateOfJoining: new Date("2026-01-01"),
      lifecycleStatus: "active",
    });
    await Attendance.insertMany(buildNovWeekdays2026().map((a) => ({ tenantId: T, employeeId: emp._id, date: a.date, status: "present" })));
    const { doc: runDoc } = await createDocument({
      tenantId: T,
      docType: "hr.payroll_run",
      data: { payrollCode: "PR-B4-11", departmentId: dept._id, payrollPeriod: { month: 11, year: 2026, startDate: new Date("2026-11-01T00:00:00+05:30"), endDate: new Date("2026-11-30T23:59:59+05:30") } },
      actor: { kind: "user", id: String(owner._id), role: "admin" },
    });
    await transition({ tenantId: T, docType: "hr.payroll_run", docId: String(runDoc._id), action: "lock_inputs", actor: { kind: "user", id: String(owner._id), role: "admin" }, idempotencyKey: `b4-l-${RUN}` });
    await transition({ tenantId: T, docType: "hr.payroll_run", docId: String(runDoc._id), action: "compute", payload: { employeeInputs: { [String(emp._id)]: { tdsOverrideMinor: 50000 } } }, actor: { kind: "user", id: String(owner._id), role: "admin" }, idempotencyKey: `b4-c-${RUN}` });
    await transition({ tenantId: T, docType: "hr.payroll_run", docId: String(runDoc._id), action: "approve", actor: { kind: "user", id: String(checker._id), role: "finance" }, idempotencyKey: `b4-a-${RUN}` });
    await transition({ tenantId: T, docType: "hr.payroll_run", docId: String(runDoc._id), action: "finalise", actor: { kind: "user", id: String(checker._id), role: "finance" }, idempotencyKey: `b4-f-${RUN}` });

    // 6. Verify ledger invariants, Trial Balance balance, exact key accounts, and Aged AR/AP tie-out
    const inv = await checkLedgerInvariants(T);
    expect(inv.ok).toBe(true);

    const report = await buildPostedJournalReport({ tenantId: T });
    expect(report.totals.balanced).toBe(true);
    expect(report.asset.accounts[invAcct.code!]?.amount).toBe(600);
    expect(report.liability.accounts[grniAcct.code!]?.amount ?? 0).toBe(0);
    expect(report.expense.accounts[cogsAcct.code!]?.amount).toBe(400);
    expect(report.income.accounts[revAcct.code!]?.amount).toBe(800);
    expect(report.expense.accounts[expAcct.code!]?.amount ?? 0).toBe(0);

    const agedAp = await buildAgedPartnerReport({ tenantId: T, type: "payable", asOfDate: new Date("2026-12-31") });
    const agedAr = await buildAgedPartnerReport({ tenantId: T, type: "receivable", asOfDate: new Date("2026-12-31") });
    expect(agedAp.totals.total).toBe(680); // 1180 bill - 500 partial payment
    expect(agedAr.totals.total).toBe(944);

    // Also verify invalid GST state returns 400 (never 500)
    const badBill = await createBillRoute(
      jsonReq({
        partnerId: String(vendorPartner._id),
        poMatchStatus: "matched",
        gstInputEligible: true,
        supplierState: "XX",
        placeOfSupply: "YY",
        invoiceLines: [{ name: "Bad state", quantity: 1, priceUnit: 100, priceSubtotal: 100, accountId: expAcct._id }],
        amountUntaxed: 100,
        amountTax: 18,
        amountTotal: 118,
        dueDate: new Date("2026-12-31"),
      }),
    );
    const badId = (await badBill.json()).item._id;
    as(T, String(owner._id), "admin", "Owner");
    await patchBillRoute(jsonReq({ state: "pending_approval" }, "PATCH"), { params: Promise.resolve({ id: badId }) });
    as(T, String(checker._id), "finance", "Checker");
    await patchBillRoute(jsonReq({ state: "approved" }, "PATCH"), { params: Promise.resolve({ id: badId }) });
    const badPost = await patchBillRoute(jsonReq({ state: "posted" }, "PATCH"), { params: Promise.resolve({ id: badId }) });
    expect(badPost.status).toBe(400);
  }, 90_000);
});

