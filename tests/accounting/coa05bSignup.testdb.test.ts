/**
 * COA-05b + F10 + ACC-08 route integration tests (real disposable MongoDB via connectDB()).
 * Covers:
 * - G2 (B2): fresh registration/org creation seeds §67.8 starting-chart pack (`^[1-9]\d{5}$`, no `SYS-`, zero AccountTypes) + account roles.
 * - Gate 1 (`C4`/`C6`): both `code`/`accountCode` and `name`/`accountName` synced on pack & API writes.
 * - F10: GET routes (`account-types`, `accountants`, `accounting/accounts?type=tds-receivable`) never run legacy seeders.
 * - ACC-08: `bills/[id]` and `expenses/[id]` return 422 `{ error, code, role }` on `AccountRoleError`.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import connectDB from "@/lib/db";
import { auth } from "@/auth";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import AccountType from "@/models/finance/AccountType";
import Expense from "@/models/finance/Expense";
import Invoice from "@/models/finance/Invoice";
import Customer from "@/models/sales/Customer";
import Organization from "@/models/admin/Organization";
import User from "@/models/auth/User";
import AdminRole from "@/models/platform/AdminRole";
import OrganizationType from "@/models/platform/OrganizationType";
import { ADMIN_CAPABILITY, ADMIN_ROLE, ORGANIZATION_TYPE } from "@/lib/constants/statuses";
import { POST as register } from "@/app/api/auth/register/route";
import { POST as orgCreate } from "@/app/api/auth/org/create/route";
import { GET as getAccountTypes } from "@/app/api/finance/accounting/account-types/route";
import { GET as getAccountants } from "@/app/api/finance/accounting/accountants/route";
import { GET as getLegacyAccounts } from "@/app/api/accounting/accounts/route";
import { PATCH as patchBill } from "@/app/api/finance/bills/[id]/route";
import { PATCH as patchExpense } from "@/app/api/finance/expenses/[id]/route";
import { createOrganization } from "@/lib/platform/organizations/create";
import { isLedgerV2Reports } from "@/lib/accounting/ledgerCutover";
import { invalidateAdminRoleCache } from "@/lib/platform/auth/adminRbac";

const run = process.env.QA_RUN_DB_TESTS === "1";
const jsonReq = (url: string, body: object, method = "POST") =>
  new NextRequest(url, { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

const asRole = (tenantId: string, userId: string, role = "admin") =>
  vi.mocked(auth).mockResolvedValue({ user: { id: userId, tenantId, role } } as any);

describe.skipIf(!run)("COA-05b signup pack chart, F10 read-only GETs, and ACC-08 422 routes", () => {
  const actorId = new mongoose.Types.ObjectId().toString();

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([
      Account.init(),
      AccountRole.init(),
      AccountType.init(),
      Organization.init(),
      User.init(),
      AdminRole.init(),
      OrganizationType.init(),
    ]);
    await AdminRole.updateOne(
      { role: ADMIN_ROLE.GLOBAL_SUPER_ADMIN },
      { $set: { capabilities: [ADMIN_CAPABILITY.MANAGE_ORGANIZATIONS, ADMIN_CAPABILITY.ASSIGN_PLAN], description: "" } },
      { upsert: true },
    );
    await OrganizationType.updateOne(
      { type: ORGANIZATION_TYPE.SME },
      { $set: { label: "SME", defaultConfig: { enabledModules: ["finance", "sales"], maxUsers: 10, aiCallsPerMonth: 200 } } },
      { upsert: true },
    );
    invalidateAdminRoleCache();
  }, 60_000);

  afterEach(() => {
    vi.mocked(auth).mockReset();
  });

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("G2 (B2): public register seeds §67.8 base chart + synced dual fields + account_roles, zero AccountTypes", async () => {
    const res = await register(
      jsonReq("http://localhost/api/auth/register", {
        name: "Owner G2",
        email: "g2@coa05b.test",
        phone: "9999999999",
        password: "password123",
        companyName: "G2 Co",
        subdomain: "g2-base",
      }),
    );
    expect(res.status).toBe(201);

    const accounts = await Account.find({ tenantId: "g2-base" }).lean();
    expect(accounts).toHaveLength(76); // 71 base (incl. 4 split statutory payables) + 5 stock and GRNI rows
    expect(await isLedgerV2Reports("g2-base")).toBe(true); // D13: new workspaces start cut over
    expect(await AccountType.countDocuments({ tenantId: "g2-base" })).toBe(0);

    for (const acc of accounts) {
      expect(acc.code).toMatch(/^[1-9]\d{5}$/);
      expect(acc.code).toBe(acc.accountCode);
      expect(acc.name).toBe(acc.accountName);
      expect(acc.name?.startsWith("SYS-")).toBe(false);
      expect(acc.provenance?.source).toBe("seed");
    }

    const roles = await AccountRole.find({ tenantId: "g2-base" }).lean();
    expect(roles.length).toBeGreaterThanOrEqual(20);
    expect(roles.every((r) => r.source === "seed")).toBe(true);
    const roleSet = new Set(roles.map((r) => r.role));
    for (const reqRole of ["ar_control", "ap_control", "default_revenue", "default_expense", "rounding", "suspense", "gst_output_cgst", "gst_input_cgst"]) {
      expect(roleSet.has(reqRole)).toBe(true);
    }
  });

  it("register rejects unknown coaAdditions with 422 before creating a user or org", async () => {
    const res = await register(
      jsonReq("http://localhost/api/auth/register", {
        name: "Bad",
        email: "badadd@coa05b.test",
        phone: "9999999999",
        password: "password123",
        companyName: "Bad Add Co",
        subdomain: "g2-badadd",
        coaAdditions: ["not-a-pack"],
      }),
    );
    expect(res.status).toBe(422);
    expect(await User.countDocuments({ tenantId: "g2-badadd" })).toBe(0);
    expect(await Organization.countDocuments({ subdomain: "g2-badadd" })).toBe(0);
  });

  it("createOrganization and POST /api/auth/org/create seed §67.8 packs with additions and roles", async () => {
    const resOrg = await createOrganization(
      { id: actorId, email: "super@platform.test", name: "Super", role: ADMIN_ROLE.GLOBAL_SUPER_ADMIN, sessionId: "s1" },
      {
        name: "Trading Platform Co",
        subdomain: "g2-platform-trd",
        organizationType: ORGANIZATION_TYPE.SME,
        ownerName: "Trade Owner",
        ownerEmail: "trade@platform.test",
        ownerPhone: "9888888888",
        ownerPassword: "password123",
        coaAdditions: ["trading"],
      },
    );
    expect(resOrg.subdomain).toBe("g2-platform-trd");
    expect(await isLedgerV2Reports("g2-platform-trd")).toBe(true); // D13
    const trdAccounts = await Account.find({ tenantId: "g2-platform-trd" }).lean();
    expect(trdAccounts.length).toBe(76); // 71 base + 5 trading
    expect(trdAccounts.some((a) => a.code === "114110" && a.accountCode === "114110")).toBe(true);
    expect(await AccountRole.findOne({ tenantId: "g2-platform-trd", role: "inventory" }).lean()).not.toBeNull();

    const caller = await User.findOne({ tenantId: "g2-platform-trd" }).lean();
    asRole("g2-platform-trd", String(caller!._id), "admin");
    const selfRes = await orgCreate(
      jsonReq("http://localhost/api/auth/org/create", {
        name: "Second SaaS Workspace",
        subdomain: "g2-self-saas",
        coaAdditions: ["saas"],
      }),
    );
    expect(selfRes.status).toBe(201);
    const saasAccounts = await Account.find({ tenantId: "g2-self-saas" }).lean();
    expect(saasAccounts.length).toBe(81); // 71 base + 5 saas + 5 stock and GRNI
    expect(await isLedgerV2Reports("g2-self-saas")).toBe(true); // D13
    expect(saasAccounts.some((a) => a.code === "410310" && a.accountName === "Subscription revenue")).toBe(true);
  });

  it("F10: read GET routes never auto-seed accounts or account types on an empty workspace", async () => {
    const t = "f10-empty-ws";
    const u = new mongoose.Types.ObjectId().toString();
    asRole(t, u, "finance");

    expect((await getAccountTypes()).status).toBe(200);
    expect((await getAccountants(new NextRequest("http://localhost/api/finance/accounting/accountants"))).status).toBe(200);
    expect((await getLegacyAccounts(new NextRequest("http://localhost/api/accounting/accounts?type=tds-receivable"))).status).toBe(200);

    expect(await Account.countDocuments({ tenantId: t })).toBe(0);
    expect(await AccountType.countDocuments({ tenantId: t })).toBe(0);
  });

  it("ACC-08: bills/[id] and expenses/[id] return 422 { error, code, role } when a role is missing", async () => {
    const t = "acc08-routes-422";
    const u = new mongoose.Types.ObjectId().toString();
    asRole(t, u, "admin");

    const vendor = await Customer.create({ tenantId: t, header: { name: "Vendor", displayName: "Vendor", is_company: true }, createdBy: new mongoose.Types.ObjectId(u) });
    const expAcc = await Account.create({ tenantId: t, code: "610520", accountCode: "610520", name: "Office", accountName: "Office", accountClass: "other_expense" });

    // Bill missing ap_control -> 422 ROLE_NOT_SET
    const bill = await Invoice.create({
      tenantId: t,
      name: "BILL-422-1",
      partnerId: vendor._id,
      moveType: "in_invoice",
      state: "approved",
      poMatchStatus: "matched",
      invoiceDate: new Date("2026-07-10"),
      amountUntaxed: 100,
      amountTax: 0,
      amountTotal: 100,
      amountResidual: 100,
      invoiceLines: [{ name: "Supplies", quantity: 1, priceUnit: 100, priceSubtotal: 100, accountId: expAcc._id }],
    });
    const billRes = await patchBill(
      jsonReq(`http://localhost/api/finance/bills/${bill._id}`, { state: "posted" }, "PATCH"),
      { params: Promise.resolve({ id: String(bill._id) }) },
    );
    expect(billRes.status).toBe(422);
    expect(await billRes.json()).toMatchObject({ code: "ROLE_NOT_SET", role: "ap_control" });

    // Expense missing cash -> 422 ROLE_NOT_SET
    const expense = await Expense.create({
      tenantId: t,
      description: "Tea",
      category: "Office",
      total: 50,
      employeeId: new mongoose.Types.ObjectId(u),
      expenseDate: new Date("2026-07-10"),
      accountId: expAcc._id,
      paidBy: "company",
      status: "approved",
    });
    const expRes = await patchExpense(
      jsonReq(`http://localhost/api/finance/expenses/${expense._id}`, { status: "posted" }, "PATCH"),
      { params: Promise.resolve({ id: String(expense._id) }) },
    );
    expect(expRes.status).toBe(422);
    expect(await expRes.json()).toMatchObject({ code: "ROLE_NOT_SET", role: "cash" });
  });
});

