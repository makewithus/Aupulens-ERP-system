/**
 * ACC-02 on a real disposable MongoDB: every new account gets a class; the class-derived fields are
 * written by the server. Skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Account, { ACCOUNT_CLASS_REQUIRED } from "@/models/finance/Account";
import AccountType from "@/models/finance/AccountType";
import { seedChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { seedNewChartOfAccounts } from "@/lib/accounting/coa-feature-seeder";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-acc02";
const USER = new mongoose.Types.ObjectId().toString();

describe.skipIf(!run)("Account class on the model (ACC-02)", () => {
  beforeAll(async () => {
    await connectDB();
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("rejects a new account with no class and no usable type: ACCOUNT_CLASS_REQUIRED", async () => {
    const err = await Account.create({ tenantId: T, name: "Mystery", code: "M1" }).catch((e) => e);
    expect(err).toBeInstanceOf(mongoose.Error.ValidationError);
    expect(err.errors.accountClass.message).toBe(ACCOUNT_CLASS_REQUIRED);
    expect(await Account.countDocuments({ tenantId: T, code: "M1" })).toBe(0);
  });

  it("rejects a class that is not in the registry", async () => {
    const err = await Account.create({ tenantId: T, name: "Bad", code: "B1", accountClass: "Banana" }).catch((e) => e);
    expect(err).toBeInstanceOf(mongoose.Error.ValidationError);
    expect(err.errors.accountClass).toBeDefined();
  });

  it("an explicit class wins and derived fields come from the registry, not the request", async () => {
    const a = await Account.create({
      tenantId: T, name: "Courier", code: "610410", accountClass: "other_expense",
      // spoofed derived fields are overwritten
      normalBalance: "CREDIT", manualPosting: "BLOCKED", isPosting: false, element: "EQUITY",
    });
    expect(a.toObject()).toMatchObject({
      accountClass: "other_expense", classSource: "explicit", element: "EXPENSE", normalBalance: "DEBIT",
      manualPosting: "ALLOWED", isPosting: true, internal_group: "expense", currency: "INR",
    });
  });

  it("infers the class from the AccountType picked in the new screen (no more Off Balance)", async () => {
    const type = await AccountType.create({ tenantId: T, name: "Expense", segment: "Expense", createdBy: USER });
    const a = await Account.create({ tenantId: T, accountName: "Software Subscriptions", accountCode: "X1", accountType: type._id });
    expect(a.toObject()).toMatchObject({ accountClass: "other_expense", classSource: "inferred_type", internal_group: "expense" });
  });

  it("leaves existing unclassified accounts saveable (ACC-07 classifies them)", async () => {
    const { insertedId } = await Account.collection.insertOne({ tenantId: T, name: "Legacy", code: "L1" });
    const legacy = await Account.findById(insertedId);
    legacy!.description = "edited";
    await expect(legacy!.save()).resolves.toBeTruthy();
    expect(legacy!.accountClass).toBeUndefined();
  });

  it("rejects a fractional or negative overdraft limit (integer paise)", async () => {
    for (const overdraftLimitMinor of [10.5, -1]) {
      const err = await Account.create({ tenantId: T, name: `OD ${overdraftLimitMinor}`, accountClass: "bank", overdraftLimitMinor }).catch((e) => e);
      expect(err).toBeInstanceOf(mongoose.Error.ValidationError);
    }
  });

  it("both seeders give every seeded account a class", async () => {
    const tenant = "tenant-acc02-seed";
    await seedChartOfAccounts(tenant, USER);
    await seedNewChartOfAccounts(tenant, USER);
    const total = await Account.countDocuments({ tenantId: tenant });
    expect(total).toBeGreaterThan(70);
    expect(await Account.countDocuments({ tenantId: tenant, accountClass: { $exists: false } })).toBe(0);
    const payable = await Account.findOne({ tenantId: tenant, accountName: "TDS Payable" }).lean();
    expect(payable).toMatchObject({ accountClass: "tax_output", internal_group: "liability" });
  });
});
