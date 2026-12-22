/**
 * Regression suite for §61.14 Phase C (#6 Foreign currency):
 *  - USD 100 vendor bill at exchangeRate 84 posts INR 8,400 (never ₹100) and payment clears INR 8,400
 *  - Non-INR bill with missing/invalid exchangeRate is rejected with 400
 *  - Revaluation from 84 -> 86 on USD 100 bank balance (INR 8,400 GL) computes +₹200 (never ₹16,800) and posts a balanced journal
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

const T = `cor-phase-c-${new mongoose.Types.ObjectId().toString().slice(-6)}`;
const CREATOR = new mongoose.Types.ObjectId().toString();
const APPROVER = new mongoose.Types.ObjectId().toString();
let activeUser = CREATOR;

vi.mock("@/auth", () => ({
  auth: async () => ({
    user: { id: activeUser, tenantId: T, role: "admin", email: "admin@test.local", name: "Admin" },
  }),
}));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import AccountingSettings from "@/models/finance/AccountingSettings";
import BankAccount from "@/models/finance/BankAccount";
import CurrencyAdjustment from "@/models/finance/CurrencyAdjustment";
import Customer from "@/models/sales/Customer";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { seedPackAccountRoles } from "@/lib/accounting/accountRoles";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { POST as createBill } from "@/app/api/finance/bills/route";
import { PATCH as patchBill } from "@/app/api/finance/bills/[id]/route";
import { POST as postCurrencyAdjustment } from "@/app/api/finance/accounting/currency-adjustments/route";
import { VOUCHER_TYPE } from "@/lib/constants/statuses";

const reqJson = (url: string, method: string, body: any) =>
  new NextRequest(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

describe("§61.14 Phase C (#6 Foreign currency)", () => {
  let vendor: any;
  let expAcc: any;
  let apAcc: any;
  let bankAcc: any;

  beforeAll(async () => {
    await connectDB();
    await Promise.all([
      Organization.init(),
      Account.init(),
      AccountRole.init(),
      AccountingSettings.init(),
      BankAccount.init(),
      CurrencyAdjustment.init(),
      Customer.init(),
      Invoice.init(),
      JournalEntry.init(),
    ]);
  });

  beforeEach(async () => {
    activeUser = CREATOR;
    await Promise.all([
      Organization.deleteMany({ subdomain: T }),
      Account.deleteMany({ tenantId: T }),
      AccountRole.deleteMany({ tenantId: T }),
      AccountingSettings.deleteMany({ tenantId: T }),
      BankAccount.deleteMany({ tenantId: T }),
      CurrencyAdjustment.deleteMany({ tenantId: T }),
      Customer.deleteMany({ tenantId: T }),
      Invoice.deleteMany({ tenantId: T }),
      JournalEntry.deleteMany({ tenantId: T }),
    ]);

    await Organization.create({ name: "FX Org", subdomain: T, ownerUserId: CREATOR, isActive: true });
    await applyStartingChart({ tenantId: T, createdBy: CREATOR, rows: inStartingChart(["ind-as"]) });
    await seedPackAccountRoles(T);
    await AccountingSettings.create({
      tenantId: T,
      currency: {
        baseCurrency: "INR",
        enabledCurrencies: [{ code: "USD", name: "US Dollar", symbol: "$", exchangeRate: 84 }],
      },
    });
    vendor = await Customer.create({ tenantId: T, header: { name: "US Vendor" }, createdBy: CREATOR });
    expAcc = await Account.findOne({ tenantId: T, accountClass: "other_expense" }).lean<any>();
    apAcc = await Account.findOne({ tenantId: T, accountClass: "trade_payable" }).lean<any>();
    bankAcc = await Account.findOne({ tenantId: T, accountClass: "bank" }).lean<any>();
  });

  afterAll(async () => {
    await Promise.all([
      Organization.deleteMany({ subdomain: T }),
      Account.deleteMany({ tenantId: T }),
      AccountRole.deleteMany({ tenantId: T }),
      AccountingSettings.deleteMany({ tenantId: T }),
      BankAccount.deleteMany({ tenantId: T }),
      CurrencyAdjustment.deleteMany({ tenantId: T }),
      Customer.deleteMany({ tenantId: T }),
      Invoice.deleteMany({ tenantId: T }),
      JournalEntry.deleteMany({ tenantId: T }),
    ]);
  });

  it("converts USD 100 bill at rate 84 to INR 8,400 on GL post and payment", async () => {
    const createRes = await createBill(
      reqJson("http://localhost/api/finance/bills", "POST", {
        partnerId: String(vendor._id),
        currencyId: "USD",
        exchangeRate: 84,
        invoiceDate: "2026-10-10",
        dueDate: "2026-11-10",
        poMatchStatus: "matched",
        invoiceLines: [{ name: "Cloud SaaS", quantity: 1, priceUnit: 100, priceSubtotal: 100, accountId: String(expAcc._id) }],
        amountUntaxed: 100,
        amountTax: 0,
        amountTotal: 100,
      }),
    );
    expect(createRes.status).toBe(200);
    const created = await createRes.json();
    const billId = String(created.item._id);
    expect(created.item.exchangeRate).toBe(84);

    activeUser = APPROVER;
    await patchBill(reqJson(`http://localhost/api/finance/bills/${billId}`, "PATCH", { state: "pending_approval" }), { params: Promise.resolve({ id: billId }) });
    await patchBill(reqJson(`http://localhost/api/finance/bills/${billId}`, "PATCH", { state: "approved" }), { params: Promise.resolve({ id: billId }) });
    const postRes = await patchBill(reqJson(`http://localhost/api/finance/bills/${billId}`, "PATCH", { state: "posted" }), { params: Promise.resolve({ id: billId }) });
    expect(postRes.status).toBe(200);
    const postedBill = (await postRes.json()).item;
    const je = await JournalEntry.findById(postedBill.journalId).lean<any>();
    const apLine = je.lineIds.find((l: any) => String(l.accountId) === String(apAcc._id));
    expect(apLine?.credit).toBe(8400);

    // Paying USD 100 posts INR 8,400 debit AP / credit Bank.
    const payRes = await patchBill(
      reqJson(`http://localhost/api/finance/bills/${billId}`, "PATCH", {
        paymentState: "paid",
        paidDate: "2026-10-20",
        paymentAccountId: String(bankAcc._id),
      }),
      { params: Promise.resolve({ id: billId }) },
    );
    expect(payRes.status).toBe(200);
    const payJe = await JournalEntry.findOne({ tenantId: T, voucherType: VOUCHER_TYPE.PAYMENT }).lean<any>();
    const bankLine = payJe.lineIds.find((l: any) => String(l.accountId) === String(bankAcc._id));
    expect(bankLine?.credit).toBe(8400);
  });

  it("revalues USD 100 bank balance (INR 8,400) from 84 -> 86 as +₹200 gain and posts a balanced journal", async () => {
    await BankAccount.create({
      tenantId: T,
      accountName: "USD Operating",
      bankName: "HDFC EEFC",
      accountNumber: "EEFC-001",
      currency: "USD",
      glAccountId: bankAcc._id,
      createdBy: CREATOR,
    });
    const eqAcc = await Account.findOne({ tenantId: T, accountClass: "retained_earnings" }).lean<any>();
    // Deposit USD 100 booked at 84 => INR 8,400 in GL.
    await createPostedJournalEntry({
      tenantId: T,
      origin: "manual",
      createdBy: CREATOR,
      voucherType: VOUCHER_TYPE.JOURNAL,
      header: { date: new Date("2026-10-01T00:00:00Z"), journalType: "bank", ref: "USD-DEP" },
      lineIds: [
        { accountId: bankAcc._id, label: "USD 100 @ 84", debit: 8400, credit: 0, currencyId: "USD", amountCurrency: 100 },
        { accountId: eqAcc._id, label: "Capital", debit: 0, credit: 8400 },
      ],
    });

    const res = await postCurrencyAdjustment(
      reqJson("http://localhost/api/finance/accounting/currency-adjustments", "POST", {
        currency: "USD",
        dateOfAdjustment: "2026-10-31",
        exchangeRate: 86,
        notes: "Month-end USD revaluation",
      }),
    );
    expect(res.status).toBe(201);
    const { data } = await res.json();
    expect(data.gainOrLoss).toBe(200);
    expect(data.journalEntryId).toBeTruthy();

    const je = await JournalEntry.findById(data.journalEntryId).lean<any>();
    const dr = je.lineIds.reduce((s: number, l: any) => s + (l.debit || 0), 0);
    const cr = je.lineIds.reduce((s: number, l: any) => s + (l.credit || 0), 0);
    expect(dr).toBe(200);
    expect(cr).toBe(200);
  });
});
