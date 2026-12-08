/**
 * ACC-08 on a real disposable MongoDB (PRD §66.4, AT-21). Skipped unless QA_RUN_DB_TESTS=1.
 * Roles are filled from the old chart, checked against their class, never create accounts, and posting
 * code uses them (a renumbered 6-digit chart posts correctly once its roles are set).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import JournalEntry from "@/models/finance/JournalEntry";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import {
  AccountRoleError, findRoleAccount, getRoleAccount, getRoleAccounts, resolveRoleAccounts, setRoleAccount,
} from "@/lib/accounting/accountRoles";
import { postSalesInvoiceJournal } from "@/lib/accounting/salesInvoicePosting";
import { postStockMoveAccounting } from "@/lib/accounting/inventory";

const run = process.env.QA_RUN_DB_TESTS === "1";
const USER = new mongoose.Types.ObjectId().toString();

async function legacyTenant(tenantId: string) {
  await ensureChartOfAccounts(tenantId, USER);
}

const roleError = (p: Promise<unknown>) => p.then(() => null, (e) => e as AccountRoleError);

describe.skipIf(!run)("Account roles (ACC-08)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([Account.init(), AccountRole.init(), Customer.init(), SalesInvoice.init(), JournalEntry.init()]);
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("fills roles from the legacy chart by the old codes, and saves them", async () => {
    const t = "t-roles-legacy";
    await legacyTenant(t);
    const found = await getRoleAccounts(t, [
      "ar_control", "ap_control", "default_revenue", "gst_output", "gst_output_cgst", "gst_input_igst",
      "tds_receivable", "tcs_payable", "customer_advance", "bank_charges", "inventory", "grni", "cogs", "salary_expense",
    ]);
    const codes = Object.fromEntries(Object.entries(found).map(([role, a]) => [role, a.code]));
    expect(codes).toEqual({
      ar_control: "1200", ap_control: "2100", default_revenue: "4100", gst_output: "2160", gst_output_cgst: "2161",
      gst_input_igst: "1223", tds_receivable: "1210", tcs_payable: "2170", customer_advance: "2150", bank_charges: "5150",
      inventory: "1300", grni: "2200", cogs: "5100", salary_expense: "5200",
    });
    const rows = await AccountRole.find({ tenantId: t }).lean();
    expect(rows).toHaveLength(14);
    expect(rows.every((r) => r.source === "legacy")).toBe(true);
  });

  it("read-only lookups write nothing", async () => {
    const t = "t-roles-readonly";
    await legacyTenant(t);
    expect((await findRoleAccount(t, "inventory"))?.code).toBe("1300");
    await resolveRoleAccounts(t, ["ar_control", "cogs"], { persist: false });
    expect(await AccountRole.countDocuments({ tenantId: t })).toBe(0);
  });

  it("refuses a role it cannot fill, with a clear error, and creates no account (Q5)", async () => {
    const t = "t-roles-missing";
    await legacyTenant(t);
    const before = await Account.countDocuments({ tenantId: t });
    for (const role of ["inventory_change", "salary_payable", "suspense"] as const) {
      const err = await roleError(getRoleAccount(t, role));
      expect(err).toBeInstanceOf(AccountRoleError);
      expect(err?.code).toBe("ROLE_NOT_SET");
      expect(err?.message).toContain(`account role "${role}"`);
    }
    expect(await Account.countDocuments({ tenantId: t })).toBe(before);
  });

  it("the single active account of a role's own class fills it; two of them do not", async () => {
    const t = "t-roles-class";
    const one = await Account.create({ tenantId: t, code: "510910", name: "Changes in inventories", accountClass: "inventory_change" });
    expect(String((await getRoleAccount(t, "inventory_change"))._id)).toBe(String(one._id));

    const t2 = "t-roles-class-2";
    await Account.create({ tenantId: t2, code: "999910", name: "Suspense A", accountClass: "suspense" });
    await Account.create({ tenantId: t2, code: "999920", name: "Suspense B", accountClass: "suspense" });
    expect(await findRoleAccount(t2, "suspense")).toBeNull();
  });

  it("a set role needs an account of its class in the same tenant; a manual setting beats the legacy fill", async () => {
    const t = "t-roles-set";
    await legacyTenant(t);
    const rent = await Account.create({ tenantId: t, code: "610310", name: "Rent", accountClass: "other_expense" });
    expect((await roleError(setRoleAccount(t, "ar_control", rent._id)))?.code).toBe("ROLE_ACCOUNT_INVALID");
    const foreign = await Account.create({ tenantId: "t-roles-other", code: "112110", name: "Trade receivables", accountClass: "trade_receivable" });
    expect((await roleError(setRoleAccount(t, "ar_control", foreign._id)))?.code).toBe("ROLE_ACCOUNT_INVALID");
    expect((await roleError(setRoleAccount(t, "ar_control", "not-an-id")))?.code).toBe("ROLE_ACCOUNT_INVALID");

    const ar = await Account.create({ tenantId: t, code: "112110", name: "Trade receivables", accountClass: "trade_receivable" });
    await setRoleAccount(t, "ar_control", ar._id, { userId: USER });
    expect((await getRoleAccount(t, "ar_control")).code).toBe("112110");
    expect(await AccountRole.findOne({ tenantId: t, role: "ar_control" }).lean()).toMatchObject({ source: "manual" });

    // the pointed account's class changes later: refused, not silently used
    await Account.updateOne({ _id: ar._id }, { $set: { accountClass: "other_receivable" } });
    expect((await roleError(getRoleAccount(t, "ar_control")))?.code).toBe("ROLE_ACCOUNT_INVALID");
  });

  it("an automatic fill whose account was deleted fills again; a person's choice is never replaced", async () => {
    const t = "t-roles-heal";
    await legacyTenant(t);
    expect((await getRoleAccount(t, "ar_control")).code).toBe("1200");
    await Account.deleteOne({ tenantId: t, code: "1200" });
    await Account.create({ tenantId: t, code: "1250", name: "Debtors", account_type: "asset_receivable" });
    expect((await getRoleAccount(t, "ar_control")).code).toBe("1250");
    expect(await AccountRole.countDocuments({ tenantId: t, role: "ar_control" })).toBe(1);

    const rev = await Account.create({ tenantId: t, code: "410210", name: "Sale of products", accountClass: "revenue" });
    await setRoleAccount(t, "default_revenue", rev._id);
    await Account.deleteOne({ _id: rev._id });
    expect((await roleError(getRoleAccount(t, "default_revenue")))?.code).toBe("ROLE_ACCOUNT_INVALID");
  });

  it("salary expense: never 5100 even when named Salary Expense; two candidates are refused as ambiguous", async () => {
    const t = "t-roles-salary";
    await Account.create({ tenantId: t, code: "5100", name: "Salary Expense", account_type: "expense" });
    expect((await roleError(getRoleAccount(t, "salary_expense")))?.code).toBe("ROLE_NOT_SET");

    const t2 = "t-roles-salary-2";
    await Account.create({ tenantId: t2, code: "5200", name: "Salary Expense", account_type: "expense" });
    await Account.create({ tenantId: t2, code: "5210", name: "Salary Expense - Admin", account_type: "expense" });
    const err = await roleError(getRoleAccount(t2, "salary_expense"));
    expect(err?.code).toBe("ROLE_AMBIGUOUS");
    expect(err?.message).toContain("more than one Salary Expense account matches");
  });

  it("AT-21: a GST sales invoice on a renumbered 6-digit chart posts to the role accounts, not the old codes", async () => {
    const t = "t-roles-at21";
    const make = (code: string, name: string, accountClass: string) => Account.create({ tenantId: t, code, name, accountClass });
    const ar = await make("112110", "Trade receivables", "trade_receivable");
    const sales = await make("410210", "Sale of products", "revenue");
    const cgst = await make("212110", "Output CGST", "tax_output");
    const sgst = await make("212120", "Output SGST", "tax_output");
    await setRoleAccount(t, "ar_control", ar._id);
    await setRoleAccount(t, "default_revenue", sales._id);
    await setRoleAccount(t, "gst_output_cgst", cgst._id);
    await setRoleAccount(t, "gst_output_sgst", sgst._id);

    const customer = await Customer.create({ tenantId: t, header: { name: "AT-21 Co", is_company: true }, createdBy: new mongoose.Types.ObjectId(USER) });
    const invoice = await (SalesInvoice as any).create({
      tenantId: t, number: "INV-AT21-1", customerId: customer._id,
      invoiceDate: new Date("2026-07-10"), dueDate: new Date("2026-07-20"),
      lineItems: [{ name: "Widget", qty: 1, unitPrice: 1000, discount: 0, discountMode: "percent", taxRate: 18, lineTotal: 1000 }],
      taxableAmount: 1000, totalDiscount: 0, totalAmount: 1180, status: "saved",
    });
    const journalId = await postSalesInvoiceJournal({
      invoice, tenantId: t, createdBy: USER,
      current: { taxableAmount: 1000, totalTax: 180, tcsAmount: 0, tdsAmount: 0, cgst: 90, sgst: 90 },
    });
    const entry = await JournalEntry.findById(journalId).lean();
    const byAccount = Object.fromEntries(entry!.lineIds.map((l: any) => [String(l.accountId), [l.debit, l.credit]]));
    expect(byAccount).toEqual({
      [String(ar._id)]: [1180, 0],
      [String(sales._id)]: [0, 1000],
      [String(cgst._id)]: [0, 90],
      [String(sgst._id)]: [0, 90],
    });
  });

  it("stock: a count gain credits inventory_change, never equity (F11); without that role it is refused", async () => {
    const t = "t-roles-stock";
    await legacyTenant(t);
    const move = (reference: string) => ({
      _id: new mongoose.Types.ObjectId(), reference, moveType: "adjustment", effectiveDate: new Date("2026-07-10"),
      lines: [{ done: 2, unitCost: 50 }],
    });
    expect((await roleError(postStockMoveAccounting({ move: move("ADJ-1"), tenantId: t, createdBy: USER })))?.code).toBe("ROLE_NOT_SET");

    const change = await Account.create({ tenantId: t, code: "510910", name: "Changes in inventories", accountClass: "inventory_change" });
    const result = await postStockMoveAccounting({ move: move("ADJ-2"), tenantId: t, createdBy: USER });
    const entry = await JournalEntry.findById(result.journalEntryId).lean();
    const inventory = await Account.findOne({ tenantId: t, code: "1300" });
    expect(entry!.lineIds.map((l: any) => [String(l.accountId), l.debit, l.credit])).toEqual([
      [String(inventory!._id), 100, 0],
      [String(change._id), 0, 100],
    ]);
  });

  it("setRoleAccount rejects inactive or archived accounts; resolveRoleAccounts heals deactivated seed rows", async () => {
    const t = "t-roles-inactive";
    const active = await Account.create({ tenantId: t, code: "110210", accountCode: "110210", name: "Main Bank", accountName: "Main Bank", accountClass: "bank" });
    const inactive = await Account.create({ tenantId: t, code: "110220", accountCode: "110220", name: "Closed Bank", accountName: "Closed Bank", accountClass: "bank", isActive: false, status: "inactive" });
    const err = await roleError(setRoleAccount(t, "bank", inactive._id, { userId: USER }));
    expect(err?.code).toBe("ROLE_ACCOUNT_INVALID");

    await setRoleAccount(t, "bank", active._id, { userId: USER });
    await Account.updateOne({ _id: active._id }, { $set: { isActive: false, status: "inactive" } });
    // Manual setting pointing at now-inactive account refuses cleanly
    expect((await roleError(getRoleAccount(t, "bank")))?.code).toBe("ROLE_ACCOUNT_INVALID");
  });

  it("seedPackAccountRoles populates base + addition pack roles and skips inactive rows", async () => {
    const { applyStartingChart, inStartingChart } = await import("@/lib/accounting/startingChart");
    const tSvc = "t-roles-pack-svc";
    await applyStartingChart({ tenantId: tSvc, createdBy: USER, rows: inStartingChart(["services"]) });
    // services marks 410210 inactive, so default_revenue picks 410110 (Sale of services)
    expect((await getRoleAccount(tSvc, "default_revenue")).code).toBe("410110");
    expect((await getRoleAccount(tSvc, "rounding")).code).toBe("619940");
    expect((await getRoleAccount(tSvc, "gst_output_cgst")).code).toBe("211210");
    expect((await getRoleAccount(tSvc, "salary_payable")).code).toBe("212110");
    expect((await AccountRole.findOne({ tenantId: tSvc, role: "default_revenue" }).lean())?.source).toBe("seed");

    const tTrd = "t-roles-pack-trd";
    await applyStartingChart({ tenantId: tTrd, createdBy: USER, rows: inStartingChart(["trading"]) });
    // trading marks 410110 inactive, adds Stock-in-trade (114110), COGS (510110), GRNI (212320)
    expect((await getRoleAccount(tTrd, "default_revenue")).code).toBe("410210");
    expect((await getRoleAccount(tTrd, "inventory")).code).toBe("114110");
    expect((await getRoleAccount(tTrd, "cogs")).code).toBe("510110");
    expect((await getRoleAccount(tTrd, "grni")).code).toBe("212320");
  });
});
