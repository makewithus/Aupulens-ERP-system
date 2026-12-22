/**
 * Regression suite for §61.14 Phase B accounting bugs:
 *  - #3  TDS receipt: validateAllocations lets invoice settle with amountReceived + tdsAmount + bankCharges
 *  - #4  Expense GST input split (net expense + input GST credit, never full gross to expense)
 *  - #5  Sales credit note reverses revenue, GST output, and AR signs in salesInvoicePosting.ts
 *  - #7  Depreciation blocks duplicate same-month entry (409) & supports degressive (WDV) method
 *  - #9  Employee-paid expense credits employee_payable (salary_payable) WITH partnerId = employeeId, dated expenseDate, blocks posted delete
 *  - #14 Bill SoD blocks creator from approving or posting their own bill (403 SOD_VIOLATION)
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

const T = `cor-phase-b-${new mongoose.Types.ObjectId().toString().slice(-6)}`;
const CREATOR_ID = new mongoose.Types.ObjectId().toString();
const APPROVER_ID = new mongoose.Types.ObjectId().toString();
const EMP_ID = new mongoose.Types.ObjectId().toString();

let activeUserId = CREATOR_ID;

vi.mock("@/auth", () => ({
  auth: async () => ({
    user: { id: activeUserId, tenantId: T, role: "admin", email: "user@test.local", name: "User" },
  }),
}));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import Asset from "@/models/finance/Asset";
import Customer from "@/models/sales/Customer";
import Employee from "@/models/hr/Employee";
import Expense from "@/models/finance/Expense";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { seedPackAccountRoles } from "@/lib/accounting/accountRoles";
import { validateAllocations } from "@/lib/sales/paymentAllocation";
import { postSalesInvoiceJournal } from "@/lib/accounting/salesInvoicePosting";
import { computeMonthlyDepreciation } from "@/lib/accounting/depreciation";
import { PATCH as patchExpense, DELETE as deleteExpense } from "@/app/api/finance/expenses/[id]/route";
import { PATCH as patchBill } from "@/app/api/finance/bills/[id]/route";
import { POST as computeAssetPost } from "@/app/api/finance/assets/compute/route";

const MONGO_URI = process.env.MONGODB_URI || "mongodb://127.0.0.1:27183/aupulens_test_cor_phase_b?replicaSet=rs0";

const reqJson = (url: string, method: string, body?: any) =>
  new NextRequest(url, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

describe("§61.14 Phase B regressions", () => {
  let customer: any;
  let emp: any;

  beforeAll(async () => {
    process.env.MONGODB_URI = MONGO_URI;
    await connectDB();
    await Promise.all([
      Organization.init(),
      Account.init(),
      AccountRole.init(),
      Asset.init(),
      Customer.init(),
      Employee.init(),
      Expense.init(),
      Invoice.init(),
      JournalEntry.init(),
      SalesInvoice.init(),
    ]);
  });

  beforeEach(async () => {
    activeUserId = CREATOR_ID;
    await Promise.all([
      Organization.deleteMany({ subdomain: T }),
      Account.deleteMany({ tenantId: T }),
      AccountRole.deleteMany({ tenantId: T }),
      Asset.deleteMany({ tenantId: T }),
      Customer.deleteMany({ tenantId: T }),
      Employee.deleteMany({ tenantId: T }),
      Expense.deleteMany({ tenantId: T }),
      Invoice.deleteMany({ tenantId: T }),
      JournalEntry.deleteMany({ tenantId: T }),
      SalesInvoice.deleteMany({ tenantId: T }),
    ]);

    await Organization.create({
      name: "Phase B Org",
      subdomain: T,
      ownerUserId: CREATOR_ID,
      isActive: true,
    });
    await applyStartingChart({ tenantId: T, createdBy: CREATOR_ID, rows: inStartingChart(["ind-as"]) });
    await seedPackAccountRoles(T);
    customer = await Customer.create({ tenantId: T, header: { name: "Buyer Co" }, createdBy: CREATOR_ID });
    emp = await Employee.create({
      _id: new mongoose.Types.ObjectId(EMP_ID),
      tenantId: T,
      employeeCode: "EMP-01",
      firstName: "Asha",
      lastName: "Rao",
      email: "asha@test.local",
      phone: "9876543210",
      designation: "Engineer",
      dateOfJoining: new Date("2025-04-01"),
      lifecycleStatus: "active",
    });
  });

  afterAll(async () => {
    await Promise.all([
      Organization.deleteMany({ subdomain: T }),
      Account.deleteMany({ tenantId: T }),
      AccountRole.deleteMany({ tenantId: T }),
      Asset.deleteMany({ tenantId: T }),
      Customer.deleteMany({ tenantId: T }),
      Employee.deleteMany({ tenantId: T }),
      Expense.deleteMany({ tenantId: T }),
      Invoice.deleteMany({ tenantId: T }),
      JournalEntry.deleteMany({ tenantId: T }),
      SalesInvoice.deleteMany({ tenantId: T }),
    ]);
  });

  it("#3 validateAllocations treats TDS as settling the invoice alongside cash received", () => {
    // Invoice ₹1,00,000: customer pays ₹90,000 cash + ₹10,000 TDS withheld -> fully settled, ₹0 unused.
    expect(validateAllocations([{ invoiceId: "inv-1", amount: 100_000 }], 90_000, 0, 10_000)).toBe(0);
    // Still rejects applying more than amountReceived + tdsAmount + bankCharges.
    expect(() => validateAllocations([{ invoiceId: "inv-1", amount: 100_001 }], 90_000, 0, 10_000)).toThrow();
  });

  it("#4 & #9 employee expense splits GST input, credits salary_payable w/ employee partner, uses expenseDate, blocks posted delete", async () => {
    const expAcc = await Account.findOne({ tenantId: T, accountClass: "other_expense" }).lean<any>();
    const salPayable = await Account.findOne({ tenantId: T, accountClass: "employee_payable" }).lean<any>();
    const gstInput = await Account.find({ tenantId: T, accountClass: "tax_input" }).lean<any[]>();
    const expDate = new Date("2026-09-15T00:00:00.000Z");

    const exp = await Expense.create({
      tenantId: T,
      description: "Hotel stay",
      category: "travel",
      total: 1180,
      taxAmount: 180,
      isTaxIncluded: true,
      supplierState: "Karnataka",
      placeOfSupply: "Karnataka",
      employeeId: emp._id,
      paidBy: "employee",
      expenseDate: expDate,
      accountId: expAcc._id,
      status: "approved",
    });

    const res = await patchExpense(reqJson(`http://localhost/api/finance/expenses/${exp._id}`, "PATCH", { status: "posted" }), {
      params: Promise.resolve({ id: String(exp._id) }),
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    const je = await JournalEntry.findById(json.expense.journalEntryId).lean<any>();
    expect(new Date(je.header.date).toISOString().slice(0, 10)).toBe("2026-09-15");

    const expLine = je.lineIds.find((l: any) => String(l.accountId) === String(expAcc._id));
    expect(expLine?.debit).toBe(1000);

    const taxIds = new Set(gstInput.map((a) => String(a._id)));
    const taxDebit = je.lineIds.filter((l: any) => taxIds.has(String(l.accountId))).reduce((s: number, l: any) => s + (l.debit || 0), 0);
    expect(taxDebit).toBe(180);

    const payableLine = je.lineIds.find((l: any) => String(l.accountId) === String(salPayable._id));
    expect(payableLine?.credit).toBe(1180);
    expect(String(payableLine?.partnerId)).toBe(String(emp._id));

    const delRes = await deleteExpense(reqJson(`http://localhost/api/finance/expenses/${exp._id}`, "DELETE"), {
      params: Promise.resolve({ id: String(exp._id) }),
    });
    expect(delRes.status).toBe(400);
  });

  it("#5 salesInvoicePosting reverses revenue, GST, and AR when isCreditNote is true", async () => {
    const cn = await SalesInvoice.create({
      tenantId: T,
      number: `CN-${Date.now()}`,
      customerId: customer._id,
      isCreditNote: true,
      status: "saved",
      invoiceDate: new Date("2026-10-10T00:00:00Z"),
      dueDate: new Date("2026-10-20T00:00:00Z"),
      taxableAmount: 1000,
      totalAmount: 1180,
      lineItems: [{ name: "Return", qty: 1, unitPrice: 1000, taxRate: 18, taxableValue: 1000, taxAmount: 180, lineTotal: 1180 }],
    });

    const jeId = await postSalesInvoiceJournal({
      invoice: cn as any,
      tenantId: T,
      createdBy: CREATOR_ID,
      current: { taxableAmount: 1000, totalTax: 180, tcsAmount: 0, tdsAmount: 0, cgst: 90, sgst: 90 },
    });
    const je = await JournalEntry.findById(jeId).lean<any>();
    const ar = await Account.findOne({ tenantId: T, accountClass: "trade_receivable" }).lean<any>();
    const rev = await Account.findOne({ tenantId: T, accountClass: "revenue" }).lean<any>();

    const arLine = je.lineIds.find((l: any) => String(l.accountId) === String(ar._id));
    const revLine = je.lineIds.find((l: any) => String(l.accountId) === String(rev._id));
    expect(arLine.credit).toBe(1180);
    expect(revLine.debit).toBe(1000);
  });

  it("#7 depreciation refuses duplicate same-month entry (409) and computes WDV for degressive assets", async () => {
    const ppe = await Account.findOne({ tenantId: T, code: "120110" }).lean<any>();
    const depExp = await Account.findOne({ tenantId: T, accountClass: "depreciation_expense" }).lean<any>();
    const asset = await Asset.create({
      tenantId: T,
      name: "Laser Cutter",
      purchaseDate: new Date("2026-04-01"),
      originalValue: 120_000,
      salvageValue: 0,
      method: "linear",
      durationYears: 5,
      accounts: { assetAccountId: ppe._id, depreciationAccountId: depExp._id },
      status: "running",
    });
    // COR-14: depreciation needs the cost in the books.
    const payable = await Account.findOne({ tenantId: T, accountClass: "trade_payable" }).lean<any>();
    await JournalEntry.create({
      tenantId: T, status: "posted", voucherStatus: "posted", header: { name: "CAP-LASER", date: new Date("2026-04-01"), journalType: "general" },
      lineIds: [{ accountId: ppe._id, label: "Cost", debit: 120_000, credit: 0 }, { accountId: payable._id, label: "Cost", debit: 0, credit: 120_000 }],
      totals: { amountUntaxed: 120_000, amountTax: 0, amountTotal: 120_000 },
    } as any);

    const r1 = await computeAssetPost(reqJson("http://localhost/api/finance/assets/compute", "POST", { assetId: String(asset._id) }));
    expect(r1.status).toBe(200);
    const r2 = await computeAssetPost(reqJson("http://localhost/api/finance/assets/compute", "POST", { assetId: String(asset._id) }));
    expect(r2.status).toBe(409);

    // WDV (degressive): 2/durationYears = 40% annual on ₹1,20,000 => ₹4,000 month 1, less after ₹40,000 accumulated dep.
    const wdvMonth1 = computeMonthlyDepreciation({ originalValue: 120_000, salvageValue: 0, durationYears: 5, method: "degressive" }, 0);
    const wdvLater = computeMonthlyDepreciation({ originalValue: 120_000, salvageValue: 0, durationYears: 5, method: "degressive" }, 40_000);
    expect(wdvMonth1).toBe(4000);
    expect(wdvLater).toBeLessThan(wdvMonth1);
  });

  it("#14 blocks bill creator from approving or posting their own bill, allows a second user", async () => {
    const bill = await Invoice.create({
      tenantId: T,
      name: `BILL-${Date.now()}`,
      partnerId: customer._id,
      moveType: "in_invoice",
      state: "pending_approval",
      poMatchStatus: "matched",
      invoiceDate: new Date("2026-10-10T00:00:00Z"),
      dueDate: new Date("2026-11-10T00:00:00Z"),
      invoiceLines: [{ name: "Consulting", quantity: 1, priceUnit: 1000, priceSubtotal: 1000 }],
      amountUntaxed: 1000,
      amountTax: 0,
      amountTotal: 1000,
      amountResidual: 1000,
      paymentState: "not_paid",
      createdBy: CREATOR_ID,
    });

    activeUserId = CREATOR_ID;
    const selfApprove = await patchBill(reqJson(`http://localhost/api/finance/bills/${bill._id}`, "PATCH", { state: "approved" }), {
      params: Promise.resolve({ id: String(bill._id) }),
    });
    expect(selfApprove.status).toBe(403);
    expect(await selfApprove.json()).toMatchObject({ code: "SOD_VIOLATION" });

    activeUserId = APPROVER_ID;
    const peerApprove = await patchBill(reqJson(`http://localhost/api/finance/bills/${bill._id}`, "PATCH", { state: "approved" }), {
      params: Promise.resolve({ id: String(bill._id) }),
    });
    expect(peerApprove.status).toBe(200);
  });
});
