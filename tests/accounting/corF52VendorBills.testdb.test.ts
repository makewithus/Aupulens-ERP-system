/**
 * F52: the finance AI lookup counts foreign vendor bills in rupees, with or without a status.
 * DB: disposable local replica set only (QA_DISPOSABLE_MONGO_PORT=27183 QA_RUN_DB_TESTS=1).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Invoice from "@/models/finance/Invoice";
import Customer from "@/models/sales/Customer";
import { finance } from "@/lib/ai/brain/modules/finance";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = `f52-${Date.now().toString(36)}`;
const lookup = (args: object) =>
  (finance.read as any).bill_expense_asset_lookup.run({ entity: "vendor_bill", ...args }, { tenantId: T, role: "finance", userId: new mongoose.Types.ObjectId().toString() });

describe.skipIf(!run)("F52 vendor bills in the finance AI lookup", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    const [usVendor, inVendor] = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
    await Customer.collection.insertMany([{ _id: usVendor, tenantId: T, header: { name: "US Glass" } }, { _id: inVendor, tenantId: T, header: { name: "Pune Glass" } }] as any);
    const base = { tenantId: T, moveType: "in_invoice", state: "posted", invoiceDate: new Date("2026-12-10"), dueDate: new Date("2027-12-10") };
    await Invoice.collection.insertMany([
      { ...base, name: "USD-1", partnerId: usVendor, amountTotal: 100, amountResidual: 60, paymentState: "partial", currencyId: "USD", exchangeRate: 80 },
      { ...base, name: "INR-1", partnerId: inVendor, amountTotal: 1000, amountResidual: 1000, paymentState: "not_paid", currencyId: "INR", exchangeRate: 1 },
    ] as any);
  }, 60_000);
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

  it("totals, groups and ranks in rupees when no status is given", async () => {
    expect(await lookup({ operation: "sum" })).toMatchObject({ total: 2, sum: 9000 });
    expect((await lookup({ operation: "group", groupBy: "supplierId" })).rows).toMatchObject([{ group: "US Glass", amount: 8000 }, { group: "Pune Glass", amount: 1000 }]);
    const { rows } = await lookup({ sortBy: "largest" });
    expect(rows).toMatchObject([{ number: "USD-1", total: 8000, outstanding: 4800, originalAmount: "USD 100" }, { number: "INR-1", total: 1000, outstanding: 1000 }]);
    expect(rows[1].originalAmount).toBeUndefined();
  });

  it("still totals open bills by what is owed", async () => {
    expect(await lookup({ operation: "sum", status: "open" })).toMatchObject({ total: 2, sum: 5800 });
  });
});
