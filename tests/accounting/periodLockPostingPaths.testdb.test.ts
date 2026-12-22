/**
 * C-20 (P1-04): the existing period lock is enforced on the posting paths that skipped it, using the existing categories:
 * Sales (sales invoices, customer payments / sales receipts, invoice payments), Purchases (bill payments, expenses),
 * Accountant (journal reversals). Every locked case asserts that nothing was written; open periods still post, and a lock
 * on another category doesn't block. Real disposable MongoDB; only auth is mocked. Skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Payment from "@/models/sales/Payment";
import Invoice from "@/models/finance/Invoice";
import Expense from "@/models/finance/Expense";
import JournalEntry from "@/models/finance/JournalEntry";
import Account from "@/models/finance/Account";
import TransactionLock from "@/models/finance/TransactionLock";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { TransactionLockError, lockModuleForMoveType } from "@/lib/accounting/transactionLock";
import { postSalesInvoiceJournal } from "@/lib/accounting/salesInvoicePosting";
import { postInvoicePayment } from "@/lib/accounting/payments";
import { settleInvoiceShortfallWithSystemPayment } from "@/lib/sales/paymentAllocation";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { postStockMoveAccounting, stockMoveLockModule } from "@/lib/accounting/inventory";
import Payroll from "@/models/hr/Payroll";
import Asset from "@/models/finance/Asset";
import { makeRequest } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-period-lock";
const USER = new mongoose.Types.ObjectId().toString();
const LOCKED = new Date("2026-03-10T10:00:00Z"); // inside a lock up to 2026-03-31
const OPEN = new Date("2026-05-10T10:00:00Z");
const lock = (module: string, upTo: Date) =>
  TransactionLock.findOneAndUpdate({ tenantId: T, module }, { $set: { isLocked: true, lockedUpToDate: upTo } }, { upsert: true });
const jeCount = () => JournalEntry.countDocuments({ tenantId: T });
const SNAPSHOT = { taxableAmount: 1000, totalTax: 0, tcsAmount: 0, tdsAmount: 0 };

async function customer() {
  return Customer.create({ tenantId: T, header: { name: "Lock Co", displayName: "Lock Co", is_company: true }, createdBy: new mongoose.Types.ObjectId() });
}
async function salesInvoice(customerId: mongoose.Types.ObjectId, invoiceDate: Date, extra: object = {}) {
  return (SalesInvoice as any).create({
    tenantId: T, number: `INV-LOCK-${new mongoose.Types.ObjectId()}`, customerId, invoiceDate, dueDate: invoiceDate,
    lineItems: [{ name: "Widget", qty: 1, unitPrice: 1000, discount: 0, discountMode: "percent", taxRate: 0, taxableValue: 1000, lineTotal: 1000 }],
    taxableAmount: 1000, totalDiscount: 0, totalAmount: 1000, status: "saved", payments: [], createdBy: new mongoose.Types.ObjectId(), ...extra,
  });
}

describe.skipIf(!run)("period locks on posting paths (C-20)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([Customer.init(), SalesInvoice.init(), Payment.init(), Invoice.init(), JournalEntry.init(), TransactionLock.init()]);
    await ensureChartOfAccounts(T, USER);
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "admin" } } as any);
  }, 60_000);

  afterEach(async () => {
    await Promise.all([
      TransactionLock.deleteMany({ tenantId: T }), JournalEntry.deleteMany({ tenantId: T }), Payment.deleteMany({ tenantId: T }),
      (SalesInvoice as any).deleteMany({ tenantId: T }), Invoice.deleteMany({ tenantId: T }), Expense.deleteMany({ tenantId: T }), Customer.deleteMany({ tenantId: T }),
      Payroll.deleteMany({ tenantId: T }), Asset.deleteMany({ tenantId: T }),
    ]);
  });

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("maps documents to the existing categories", () => {
    expect(lockModuleForMoveType("out_invoice")).toBe("sales");
    expect(lockModuleForMoveType("in_invoice")).toBe("purchases");
  });

  describe("sales invoice posting", () => {
    it("refuses a locked Sales period and writes no journal entry", async () => {
      await lock("sales", new Date("2026-03-31"));
      const inv = await salesInvoice((await customer())._id, LOCKED);
      await expect(postSalesInvoiceJournal({ invoice: inv, tenantId: T, createdBy: USER, current: SNAPSHOT })).rejects.toBeInstanceOf(TransactionLockError);
      expect(await jeCount()).toBe(0);
    });

    it("refuses an edit that moves a locked invoice into an open period (original date checked)", async () => {
      await lock("sales", new Date("2026-03-31"));
      const inv = await salesInvoice((await customer())._id, OPEN);
      await expect(postSalesInvoiceJournal({ invoice: inv, tenantId: T, createdBy: USER, current: SNAPSHOT, previousInvoiceDate: LOCKED })).rejects.toBeInstanceOf(TransactionLockError);
      expect(await jeCount()).toBe(0);
    });

    it("still posts in an open period, and a Purchases lock doesn't block it", async () => {
      await lock("purchases", new Date("2026-03-31"));
      const inv = await salesInvoice((await customer())._id, LOCKED);
      expect(await postSalesInvoiceJournal({ invoice: inv, tenantId: T, createdBy: USER, current: SNAPSHOT })).toBeTruthy();
      expect(await jeCount()).toBe(1);
    });

    it("an unchanged invoice is still a no-op in a locked period (no false refusal)", async () => {
      await lock("sales", new Date("2026-03-31"));
      const inv = await salesInvoice((await customer())._id, LOCKED, { postedSnapshot: SNAPSHOT });
      expect(await postSalesInvoiceJournal({ invoice: inv, tenantId: T, createdBy: USER, current: SNAPSHOT })).toBeNull();
    });

    it("the 'all' lock also applies (existing helper semantics)", async () => {
      await lock("all", new Date("2026-03-31"));
      const inv = await salesInvoice((await customer())._id, LOCKED);
      await expect(postSalesInvoiceJournal({ invoice: inv, tenantId: T, createdBy: USER, current: SNAPSHOT })).rejects.toBeInstanceOf(TransactionLockError);
    });
  });

  describe("customer payments (Sales: sales receipts)", () => {
    it("POST in a locked period is refused and leaves no payment, journal or invoice change", async () => {
      await lock("sales", new Date("2026-03-31"));
      const c = await customer();
      const inv = await salesInvoice(c._id, OPEN);
      const bank = await Account.findOne({ tenantId: T, code: "1120" });
      const { POST } = await import("@/app/api/sales/payments/route");
      const res = await POST(makeRequest("http://localhost/api/sales/payments", { method: "POST", body: JSON.stringify({
        customerId: String(c._id), amountReceived: 1000, depositToAccountId: String(bank!._id), mode: "Cash", status: "paid",
        paymentDate: LOCKED.toISOString(), allocations: [{ invoiceId: String(inv._id), amount: 1000 }],
      }) }));
      expect(res.status).toBe(400);
      expect(await Payment.countDocuments({ tenantId: T })).toBe(0);
      expect(await jeCount()).toBe(0);
      expect(((await (SalesInvoice as any).findById(inv._id).lean()) as any).payments).toHaveLength(0);
    });

    it("voiding a paid payment dated in a locked period is refused before invoices are touched", async () => {
      const c = await customer();
      const inv = await salesInvoice(c._id, LOCKED);
      const bank = await Account.findOne({ tenantId: T, code: "1120" });
      const { POST } = await import("@/app/api/sales/payments/route");
      const created = await (await POST(makeRequest("http://localhost/api/sales/payments", { method: "POST", body: JSON.stringify({
        customerId: String(c._id), amountReceived: 1000, depositToAccountId: String(bank!._id), mode: "Cash", status: "paid",
        paymentDate: LOCKED.toISOString(), allocations: [{ invoiceId: String(inv._id), amount: 1000 }],
      }) }))).json();
      expect(created.success).toBe(true);
      const jeBefore = await jeCount();
      await lock("sales", new Date("2026-03-31"));

      const { PATCH } = await import("@/app/api/sales/payments/[id]/route");
      const res = await PATCH(makeRequest(`http://localhost/api/sales/payments/${created.data._id}`, { method: "PATCH", body: JSON.stringify({ action: "void" }) }), { params: Promise.resolve({ id: String(created.data._id) }) });
      expect(res.status).toBe(403);
      expect(((await Payment.findById(created.data._id).lean()) as any).status).toBe("paid");
      expect(((await (SalesInvoice as any).findById(inv._id).lean()) as any).payments).toHaveLength(1); // allocation intact
      expect(await jeCount()).toBe(jeBefore);
    });

    it("'mark fully paid' system payments are refused before a payment is created", async () => {
      await lock("sales", new Date("2026-03-31"));
      const c = await customer();
      const inv = await salesInvoice(c._id, LOCKED);
      await expect(settleInvoiceShortfallWithSystemPayment({ tenantId: T, customerId: String(c._id), invoice: inv, amount: 1000, createdBy: USER, paymentDate: LOCKED })).rejects.toBeInstanceOf(TransactionLockError);
      expect(await Payment.countDocuments({ tenantId: T })).toBe(0);
    });
  });

  describe("invoice and bill payments (by document category, on the payment date)", () => {
    const bill = async (state: string) => Invoice.create({
      tenantId: T, name: `BILL-${new mongoose.Types.ObjectId()}`, partnerId: (await customer())._id, moveType: "in_invoice", state,
      invoiceDate: OPEN, amountUntaxed: 500, amountTax: 0, amountTotal: 500, amountResidual: 500, paymentState: "not_paid",
    });

    it("a bill payment dated in a locked Purchases period is refused, writing nothing", async () => {
      await lock("purchases", new Date("2026-03-31"));
      const b = await bill("posted");
      await expect(postInvoicePayment({ invoice: b as any, tenantId: T, createdBy: USER, paymentDate: LOCKED })).rejects.toBeInstanceOf(TransactionLockError);
      expect(await jeCount()).toBe(0);
    });

    it("a Sales lock doesn't block a bill payment", async () => {
      await lock("sales", new Date("2026-03-31"));
      const b = await bill("posted");
      const result = await postInvoicePayment({ invoice: b as any, tenantId: T, createdBy: USER, paymentDate: LOCKED });
      expect(result.amountApplied).toBe(500);
      expect(await jeCount()).toBe(1);
    });

    it("bills route refuses a locked payment date before posting the approved bill (no orphan bill journal)", async () => {
      await lock("purchases", new Date("2026-03-31"));
      const b = await bill("approved");
      const { PATCH } = await import("@/app/api/finance/bills/[id]/route");
      const res = await PATCH(makeRequest(`http://localhost/api/finance/bills/${b._id}`, { method: "PATCH", body: JSON.stringify({ paymentState: "paid", paidDate: LOCKED.toISOString() }) }), { params: Promise.resolve({ id: String(b._id) }) });
      expect(res.status).toBe(403);
      expect(((await Invoice.findById(b._id).lean()) as any).state).toBe("approved");
      expect(await jeCount()).toBe(0);
    });
  });

  describe("expenses (Purchases)", () => {
    const expense = async (expenseDate: Date) => Expense.create({
      tenantId: T, description: "Taxi", category: "Travel", total: 300, employeeId: new mongoose.Types.ObjectId(), expenseDate,
      accountId: (await Account.findOne({ tenantId: T, account_type: "expense" }))!._id, paidBy: "company", status: "approved",
    });

    it("posting an expense dated in a locked period is refused, with no journal and no status change", async () => {
      await lock("purchases", new Date("2026-03-31"));
      const e = await expense(LOCKED);
      const { PATCH } = await import("@/app/api/finance/expenses/[id]/route");
      const res = await PATCH(makeRequest(`http://localhost/api/finance/expenses/${e._id}`, { method: "PATCH", body: JSON.stringify({ status: "posted" }) }), { params: Promise.resolve({ id: String(e._id) }) });
      expect(res.status).toBe(403);
      expect(((await Expense.findById(e._id).lean()) as any).status).toBe("approved");
      expect(await jeCount()).toBe(0);
    });

    it("still posts an open-period expense", async () => {
      await lock("sales", new Date("2026-03-31"));
      const e = await expense(OPEN);
      const { PATCH } = await import("@/app/api/finance/expenses/[id]/route");
      const res = await PATCH(makeRequest(`http://localhost/api/finance/expenses/${e._id}`, { method: "PATCH", body: JSON.stringify({ status: "posted" }) }), { params: Promise.resolve({ id: String(e._id) }) });
      expect(res.status).toBe(200);
      expect(await jeCount()).toBe(1);
    });
  });

  describe("journal reversals (Accountant, on the reversal date)", () => {
    const postedEntry = async () => {
      const cash = await Account.findOne({ tenantId: T, account_type: "asset_cash" });
      const income = await Account.findOne({ tenantId: T, account_type: "income" });
      return createPostedJournalEntry({ tenantId: T, header: { date: LOCKED, journalType: "general" }, voucherType: "journal" as any, lineIds: [
        { accountId: cash!._id, label: "x", debit: 100, credit: 0 }, { accountId: income!._id, label: "x", debit: 0, credit: 100 },
      ], createdBy: USER } as any);
    };

    it("is refused when today's date is locked for Accountant, and the original stays unreversed", async () => {
      const entry = await postedEntry();
      const tomorrow = new Date(Date.now() + 86_400_000);
      await lock("accountant", tomorrow);
      const { POST } = await import("@/app/api/finance/journal-entries/[id]/reverse/route");
      const res = await POST(makeRequest(`http://localhost/x`, { method: "POST" }), { params: Promise.resolve({ id: String(entry._id) }) });
      expect(res.status).toBe(403);
      expect(await jeCount()).toBe(1);
      expect(((await JournalEntry.findById(entry._id).lean()) as any).isReversed).toBeFalsy();
    });

    it("still reverses a closed-period entry into the open period (the documented correction path)", async () => {
      const entry = await postedEntry();
      await lock("accountant", new Date("2026-03-31"));
      const { POST } = await import("@/app/api/finance/journal-entries/[id]/reverse/route");
      const res = await POST(makeRequest(`http://localhost/x`, { method: "POST" }), { params: Promise.resolve({ id: String(entry._id) }) });
      expect(res.status).toBe(200);
      expect(await jeCount()).toBe(2);
    });
  });

  // D-10 (owner-approved 2026-11-09): receipts → Purchases, deliveries → Sales, adjustments/payroll/depreciation → Accountant.
  describe("stock accounting (D-10)", () => {
    const move = (moveType: string) => ({
      _id: new mongoose.Types.ObjectId(), moveType, reference: `SM-${new mongoose.Types.ObjectId()}`, effectiveDate: LOCKED,
      lines: [{ productId: new mongoose.Types.ObjectId(), demand: 2, done: 2, unitCost: 50 }], valuation: { totalValue: 100 },
    });

    it("maps move types to the approved categories", () => {
      expect(stockMoveLockModule("incoming")).toBe("purchases");
      expect(stockMoveLockModule("outgoing")).toBe("sales");
      expect(stockMoveLockModule("adjustment")).toBe("accountant");
    });

    it.each([["incoming", "purchases"], ["outgoing", "sales"], ["adjustment", "accountant"]])("%s is refused under a %s lock, writing no journal", async (type, module) => {
      await lock(module, new Date("2026-03-31"));
      await expect(postStockMoveAccounting({ move: move(type), tenantId: T, createdBy: USER })).rejects.toBeInstanceOf(TransactionLockError);
      expect(await jeCount()).toBe(0);
    });

    it("a receipt still posts when only Sales is locked", async () => {
      await lock("sales", new Date("2026-03-31"));
      const result = await postStockMoveAccounting({ move: move("incoming"), tenantId: T, createdBy: USER });
      expect(result.journalEntryId).toBeTruthy();
      expect(await jeCount()).toBe(1);
    });
  });

  describe("payroll (D-10, Accountant, journal dated today)", () => {
    const TOMORROW = () => new Date(Date.now() + 86_400_000);
    const payroll = (status: string) => Payroll.create({
      tenantId: T, payrollCode: `PAY-${new mongoose.Types.ObjectId()}`, status,
      payrollPeriod: { month: 5, year: 2026, startDate: new Date("2026-05-01"), endDate: new Date("2026-05-31") },
      totals: { totalGross: 50000, totalNet: 45000 },
    });
    const patch = async (id: unknown, status: string) => {
      const { PATCH } = await import("@/app/api/hr/payroll/[id]/route");
      return PATCH(makeRequest(`http://localhost/api/hr/payroll/${id}`, { method: "PATCH", body: JSON.stringify({ status }) }), { params: Promise.resolve({ id: String(id) }) });
    };

    it("approval is refused in a locked period: status unchanged, no journal, no salary accounts created", async () => {
      await lock("accountant", TOMORROW());
      const p = await payroll("reviewed");
      const accountsBefore = await Account.countDocuments({ tenantId: T });
      const res = await patch(p._id, "approved");
      expect(res.status).toBe(403);
      expect(((await Payroll.findById(p._id).lean()) as any).status).toBe("reviewed");
      expect(await jeCount()).toBe(0);
      expect(await Account.countDocuments({ tenantId: T })).toBe(accountsBefore);
    });

    it("disbursement is refused in a locked period", async () => {
      await lock("accountant", TOMORROW());
      const p = await payroll("approved");
      const res = await patch(p._id, "disbursed");
      expect(res.status).toBe(403);
      expect(((await Payroll.findById(p._id).lean()) as any).status).toBe("approved");
      expect(await jeCount()).toBe(0);
    });

    it("C-36 / ACC-08: on the legacy chart only (no Salary Payable), approval is refused and creates no account; GRNI 2200 untouched", async () => {
      // SUPERSEDED (2026-12-06, ACC-08 owner decision Q5): payroll used to create Salary Payable (Payroll-005) here.
      const payables = { tenantId: T, name: { $regex: /salary.*payable/i } };
      await Account.deleteMany(payables);
      expect(await Account.findOne({ tenantId: T, code: "2200" })).not.toBeNull(); // seeded GRNI
      const accountsBefore = await Account.countDocuments({ tenantId: T });
      const p = await payroll("reviewed");
      const res = await patch(p._id, "approved");
      expect(res.status).toBe(422);
      const body = await res.json();
      expect(body.error).toMatch(/no Salary Payable account found \(account role "salary_payable"/);
      expect(body).toMatchObject({ code: "ROLE_NOT_SET", role: "salary_payable" });
      expect(await Account.countDocuments({ tenantId: T })).toBe(accountsBefore);
      expect(await jeCount()).toBe(0);
      expect(((await Account.findOne({ tenantId: T, code: "2200" }).lean()) as any).name).toMatch(/GRNI/);
    });

    it("approval still posts when only Sales is locked", async () => {
      // Real workspaces also run the feature chart seeder, which creates "Net Salary Payable"; this case uses that account.
      await Account.create({ tenantId: T, code: "Payroll-005", name: "Net Salary Payable", account_type: "liability_current", internal_group: "liability", createdBy: USER });
      await lock("sales", TOMORROW());
      const p = await payroll("reviewed");
      const res = await patch(p._id, "approved");
      expect(res.status).toBe(200);
      expect(await jeCount()).toBe(1);
    });
  });

  describe("asset depreciation (D-10, Accountant, journal dated today)", () => {
    const asset = async () => Asset.create({
      tenantId: T, name: `Laptop-${new mongoose.Types.ObjectId()}`, purchaseDate: new Date("2026-01-01"), originalValue: 120000, durationYears: 3, status: "posted",
      accounts: { assetAccountId: (await Account.findOne({ tenantId: T, account_type: "asset_fixed" }) ?? await Account.findOne({ tenantId: T, account_type: "asset_current" }))!._id,
        depreciationAccountId: (await Account.findOne({ tenantId: T, account_type: "expense" }))!._id },
    });
    const compute = async (assetId: unknown) => {
      const { POST } = await import("@/app/api/finance/assets/compute/route");
      return POST(makeRequest("http://localhost/api/finance/assets/compute", { method: "POST", body: JSON.stringify({ assetId: String(assetId) }) }));
    };

    it("is refused when today is locked for Accountant, writing no journal", async () => {
      await lock("accountant", new Date(Date.now() + 86_400_000));
      const res = await compute((await asset())._id);
      expect(res.status).toBe(403);
      expect(await jeCount()).toBe(0);
    });

    it("still posts in an open period", async () => {
      await lock("accountant", new Date("2026-03-31"));
      const laptop = await asset();
      // COR-14: depreciation needs the asset's cost in the books.
      await JournalEntry.create({
        tenantId: T, status: "posted", voucherStatus: "posted", header: { name: "CAP-LAPTOP", date: new Date("2026-01-01"), journalType: "general" },
        lineIds: [{ accountId: laptop.accounts.assetAccountId, label: "Cost", debit: 120000, credit: 0 }, { accountId: new mongoose.Types.ObjectId(), label: "Cost", debit: 0, credit: 120000 }],
      } as any);
      const res = await compute(laptop._id);
      expect(res.status).toBe(200);
      expect(await jeCount()).toBe(2);
    });
  });
});
