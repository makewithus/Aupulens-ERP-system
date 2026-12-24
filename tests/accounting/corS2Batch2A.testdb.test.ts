/**
 * §61.14 review, Batch 2A (S2 #6-#16, COR-13, COR-14, COR-16, COR-23). Real routes and services; only auth is mocked.
 * DB: disposable local replica set only (QA_DISPOSABLE_MONGO_PORT=27183 QA_RUN_DB_TESTS=1).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

let activeUser: { id: string; tenantId: string; role: string; name: string; email: string };
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: activeUser })) }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import Expense from "@/models/finance/Expense";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import User from "@/models/auth/User";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { postSalesInvoiceJournal } from "@/lib/accounting/salesInvoicePosting";
import { ageOpenItems } from "@/lib/analytics/metrics/ageing";
import { openItems } from "@/lib/export/tenantData";
import { POST as createPayment } from "@/app/api/sales/payments/route";
import { PATCH as patchExpenseRoute } from "@/app/api/finance/expenses/[id]/route";
import { POST as computeDepreciation } from "@/app/api/finance/assets/compute/route";
import { PATCH as patchPayroll } from "@/app/api/hr/payroll/[id]/route";
import { createPostedJournalEntry, reverseJournal } from "@/lib/accounting/posting";
import { buildDepreciationPeriods, sumPeriodAmounts } from "@/lib/aiRuntime/schedules/scheduleMath";
import { PayrollBatchCard } from "@/components/hr/payroll/PayrollBatchCard";
import Asset from "@/models/finance/Asset";
import Payroll from "@/models/hr/Payroll";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GET as gstReport } from "@/app/api/finance/reports/gst/route";
import { POST as createBill } from "@/app/api/finance/bills/route";
import { PATCH as patchBillRoute } from "@/app/api/finance/bills/[id]/route";
import { PATCH as patchSettings } from "@/app/api/finance/accounting/settings/route";
import { checkExtendedInvariants } from "@/lib/accounting/invariants";
import { postInvoicePayment } from "@/lib/accounting/payments";
import { approvePaymentRun, createPaymentRun, settlePaymentRunFeedback } from "@/lib/accounting/paymentRuns";
import Invoice from "@/models/finance/Invoice";

const run = process.env.QA_RUN_DB_TESTS === "1";
const MAKER = new mongoose.Types.ObjectId().toString();
const CHECKER = new mongoose.Types.ObjectId().toString();
const RUN = Date.now().toString(36);

const as = (tenantId: string, id = MAKER, role = "finance") => {
  activeUser = { id, tenantId, role, name: "U", email: "u@example.test" };
};

/** A new company on the India starting chart, with its own tenant id. */
async function freshTenant(tag: string, packs: Parameters<typeof inStartingChart>[0] = ["ind-as"]) {
  const T = `t-s2-${tag}-${RUN}`;
  await Organization.create({ name: T, subdomain: T, ownerUserId: MAKER, settings: {} });
  await applyStartingChart({ tenantId: T, createdBy: MAKER, rows: inStartingChart(packs) });
  as(T);
  return T;
}
const req = (body: unknown, method = "PATCH") =>
  new Request("http://localhost/api/x", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) as any;
const read = async (res: Response) => ({ status: res.status, json: await res.json() });
const params = (id: unknown) => ({ params: Promise.resolve({ id: String(id) }) });
const partyOf = (T: string) =>
  Customer.create({ tenantId: T, header: { name: `P-${new mongoose.Types.ObjectId()}`, is_company: true }, createdBy: MAKER } as any);
/** Net debit (rupees) of a role's account over posted journals. */
async function balance(T: string, accountId: unknown) {
  const rows = await JournalEntry.aggregate([
    { $match: { tenantId: T, status: "posted" } }, { $unwind: "$lineIds" }, { $match: { "lineIds.accountId": accountId } },
    { $group: { _id: null, n: { $sum: { $subtract: ["$lineIds.debit", "$lineIds.credit"] } } } },
  ]);
  return Number((rows[0]?.n ?? 0).toFixed(2)) + 0; // no -0
}
const roleBalance = async (T: string, role: Parameters<typeof getRoleAccount>[1]) => balance(T, (await getRoleAccount(T, role))._id);

async function salesInvoice(T: string, customerId: unknown, over: Record<string, unknown> = {}) {
  const inv = await SalesInvoice.create({
    tenantId: T, number: `SI-${new mongoose.Types.ObjectId()}`, customerId, status: "saved", invoiceDate: new Date(), dueDate: new Date(),
    taxableAmount: 1000, totalAmount: 1180,
    lineItems: [{ name: "Item", hsn: "4820", qty: 1, unitPrice: 1000, taxRate: 18, taxableValue: 1000, taxAmount: 180, lineTotal: 1180 }], ...over,
  } as any);
  const t = Number(over.totalAmount ?? 1180), taxable = Number(over.taxableAmount ?? 1000), half = (t - taxable) / 2;
  await postSalesInvoiceJournal({ invoice: inv as any, tenantId: T, createdBy: MAKER, current: { taxableAmount: taxable, totalTax: t - taxable, tcsAmount: 0, tdsAmount: 0, cgst: half, sgst: half } });
  await inv.save();
  return inv;
}

describe.skipIf(!run)("§61.14 Batch 2A (DB)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([Organization.init(), Account.init(), JournalEntry.init(), Expense.init()]);
  }, 120_000);
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); }, 60_000);

  it("#15: received + TDS + bank charges clears the invoice, and the bank is debited with what it received", async () => {
    const T = await freshTenant("chg");
    const customer = await partyOf(T);
    const inv = await salesInvoice(T, customer._id, { taxableAmount: 118_000, totalAmount: 118_000 });
    const bank = await getRoleAccount(T, "bank");
    const res = await read(await createPayment(req({
      customerId: customer._id, amountReceived: 107_990, bankCharges: 10, taxDeducted: true, tdsAmount: 10_000,
      depositToAccountId: bank._id, status: "paid", allocations: [{ invoiceId: inv._id, amount: 118_000 }],
    }, "POST")));
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    expect(res.json.data.unusedAmount).toBe(0);
    expect(await balance(T, bank._id)).toBe(107_990);
    expect(await roleBalance(T, "bank_charges")).toBe(10);
    expect(await roleBalance(T, "tds_receivable")).toBe(10_000);
    expect(await roleBalance(T, "ar_control")).toBe(0);
  }, 60_000);

  describe("#12, #13: expenses", () => {
    const post = async (id: unknown, body: object = { status: "posted" }) => read(await patchExpenseRoute(req(body), params(id)));
    async function claim(T: string, over: Record<string, unknown> = {}) {
      const user = await User.create({ tenantId: T, name: "Claimant", email: `c-${new mongoose.Types.ObjectId()}@example.test`, password: "Password123!", phone: "9876543210", role: "finance" } as any);
      return Expense.create({
        tenantId: T, description: "Hotel", category: "travel", total: 1180, taxAmount: 180, isTaxIncluded: true, paidBy: "employee", employeeId: user._id,
        accountId: (await getRoleAccount(T, "default_expense"))._id, expenseDate: new Date(), status: "approved", ...over,
      } as any);
    }

    it("splits GST by place of supply and keeps ineligible GST in the cost", async () => {
      const T = await freshTenant("exp");
      const inter = await claim(T, { supplierState: "Maharashtra", placeOfSupply: "Karnataka" });
      expect(await post(inter._id)).toMatchObject({ status: 200 });
      expect(await roleBalance(T, "gst_input_igst")).toBe(180);
      expect(await roleBalance(T, "gst_input_cgst")).toBe(0);
      expect(await roleBalance(T, "default_expense")).toBe(1000);

      expect(await post((await claim(T, { supplierState: "Karnataka", placeOfSupply: "Karnataka" }))._id)).toMatchObject({ status: 200 });
      expect(await roleBalance(T, "gst_input_cgst")).toBe(90);
      expect(await roleBalance(T, "gst_input_sgst")).toBe(90);

      expect(await post((await claim(T, { gstInputEligible: false }))._id)).toMatchObject({ status: 200 });
      expect(await roleBalance(T, "default_expense")).toBe(3180);

      // Eligible GST without states is never guessed.
      const unknown = await claim(T);
      expect(await post(unknown._id)).toMatchObject({ status: 400, json: { code: "GST_STATE_REQUIRED" } });
      expect((await Expense.findById(unknown._id).lean<any>()).status).toBe("approved");
    }, 60_000);

    it("refuses changed fields while posting, and a stale save can't undo a posting", async () => {
      const T = await freshTenant("exp2");
      const e = await claim(T, { taxAmount: 0, isTaxIncluded: false });
      const refused = await post(e._id, { status: "posted", total: 5000 });
      expect(refused).toMatchObject({ status: 409, json: { code: "UNSAVED_CHANGES", fields: ["total"] } });
      // The screen echoes the whole document, with populated links and ISO dates.
      const echo = JSON.parse(JSON.stringify(await Expense.findById(e._id).populate("employeeId", "name").populate("accountId", "name").lean()));

      // A save that read the approved expense before the posting, and writes after it.
      const real = Expense.findOneAndUpdate.bind(Expense);
      let posted: any;
      const spy = vi.spyOn(Expense, "findOneAndUpdate").mockImplementationOnce(((...args: any[]) => {
        const chain: any = {
          populate: (p: any) => (async () => { posted = await post(e._id, { ...echo, status: "posted" }); return (real as any)(...args).populate(p); })(),
        };
        return chain;
      }) as any);
      const stale = await post(e._id, { status: "approved", notes: "late" });
      spy.mockRestore();
      expect(posted, JSON.stringify(posted?.json)).toMatchObject({ status: 200 });
      expect(stale.status).toBe(409);
      expect((await Expense.findById(e._id).lean<any>()).status).toBe("posted");
    }, 60_000);
  });

  it("#14: a credit note reduces the GST report, ageing and exported open items", async () => {
    const T = await freshTenant("cn");
    const customer = await partyOf(T);
    await salesInvoice(T, customer._id);
    await salesInvoice(T, customer._id, {
      isCreditNote: true, taxableAmount: 200, totalAmount: 236,
      lineItems: [{ name: "Return", hsn: "4820", qty: 1, unitPrice: 200, taxRate: 18, taxableValue: 200, taxAmount: 36, lineTotal: 236 }],
    });
    const gst = await read(await gstReport(Object.assign(new Request("http://localhost/api/finance/reports/gst"), {}) as any));
    expect(gst.json.totals).toMatchObject({ taxableValue: 800, taxAmount: 144, total: 944 });
    expect((await ageOpenItems(T, "ar")).totalMinor).toBe(94_400);
    expect(await roleBalance(T, "ar_control")).toBe(944);
    expect(await openItems(T)).toHaveLength(1);
  }, 60_000);

  const bill = async (id: unknown, body: object) => read(await patchBillRoute(req(body), params(id)));
  async function draftBill(T: string, over: Record<string, unknown> = {}) {
    as(T);
    const amount = Number(over.amountTotal ?? 100);
    const made = await read(await createBill(req({
      partnerId: (await partyOf(T))._id, poMatchStatus: "matched", dueDate: new Date(), amountUntaxed: amount, amountTax: 0, amountTotal: amount,
      invoiceLines: [{ name: "Licence", quantity: 1, priceUnit: amount, priceSubtotal: amount, accountId: (await getRoleAccount(T, "default_expense"))._id }], ...over,
    }, "POST")));
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    expect(await bill(made.json.item._id, { state: "pending_approval" })).toMatchObject({ status: 200 });
    return made.json.item._id as string;
  }
  async function postedBill(T: string, over: Record<string, unknown> = {}) {
    const id = await draftBill(T, over);
    as(T, CHECKER);
    expect(await bill(id, { state: "approved" })).toMatchObject({ status: 200 });
    expect(await bill(id, { state: "posted" })).toMatchObject({ status: 200 });
    return id;
  }

  describe("#6, #7, COR-18: foreign documents settle in rupees", () => {
    const usd = { currencyId: "USD", exchangeRate: 83.337 };

    it("INV-4, ageing and exports read rupees, and part payments leave no paisa behind", async () => {
      const T = await freshTenant("fxp");
      const bank = String((await getRoleAccount(T, "bank"))._id);
      const id = await postedBill(T, usd);
      expect(await roleBalance(T, "ap_control")).toBe(-8333.7);
      expect((await ageOpenItems(T, "ap")).totalMinor).toBe(833_370);
      expect((await openItems(T)).map((r) => r.residualMinor)).toEqual([833_370]);
      expect(await checkExtendedInvariants(T)).toMatchObject({ inv4: { ok: true } });

      for (const paymentAmount of [33.33, 33.33, 33.34]) expect(await bill(id, { paymentAmount, paymentAccountId: bank })).toMatchObject({ status: 200 });
      expect(await Invoice.findById(id).lean()).toMatchObject({ paymentState: "paid", amountResidual: 0 });
      expect(await roleBalance(T, "ap_control")).toBe(0);
    }, 60_000);

    it("a payment at the bank's rate books the realised gain or loss", async () => {
      const T = await freshTenant("fxg");
      const bank = await getRoleAccount(T, "bank");
      const cost = await roleBalance(T, "default_expense");
      const id = await postedBill(T, { currencyId: "USD", exchangeRate: 80 });
      const paid = await bill(id, { paymentState: "paid", paymentAccountId: String(bank._id), paymentRate: 84 });
      expect(paid.status, JSON.stringify(paid.json)).toBe(200);
      expect(await balance(T, bank._id)).toBe(-8_400);
      expect(await roleBalance(T, "ap_control")).toBe(0);
      expect(await roleBalance(T, "default_expense")).toBe(cost + 8_000 + 400);

      const income = (await Account.findOne({ tenantId: T, accountClass: "other_income", isPosting: { $ne: false } }).lean<any>())!;
      const ar = await getRoleAccount(T, "ar_control");
      const inv: any = await Invoice.create({
        tenantId: T, name: "INV-USD", partnerId: (await partyOf(T))._id, moveType: "out_invoice", state: "posted", invoiceDate: new Date(), dueDate: new Date(),
        currencyId: "USD", exchangeRate: 80, invoiceLines: [{ name: "Work", quantity: 1, priceUnit: 100, priceSubtotal: 100 }],
        amountUntaxed: 100, amountTax: 0, amountTotal: 100, amountResidual: 100, createdBy: MAKER,
      } as any);
      await postInvoicePayment({ invoice: inv, tenantId: T, createdBy: MAKER, paymentAccountId: String(bank._id), paymentRate: 84 });
      expect(await balance(T, bank._id)).toBe(0);
      expect(await balance(T, ar._id)).toBe(-8_000);
      expect(await balance(T, income._id)).toBe(-400);

      const bad = await postedBill(T, { currencyId: "USD", exchangeRate: 80 });
      expect((await bill(bad, { paymentState: "paid", paymentAccountId: String(bank._id), paymentRate: -1 })).status).toBe(400);
      expect(await Invoice.findById(bad).lean()).toMatchObject({ paymentState: "not_paid", amountResidual: 100 });
    }, 60_000);

    it("a payment run sends rupees to the bank and clears the bill", async () => {
      vi.stubEnv("ENCRYPTION_KEY", Buffer.alloc(32, 7).toString("base64"));
      const T = await freshTenant("fxr");
      const bank = await getRoleAccount(T, "bank");
      const id = await postedBill(T, { currencyId: "USD", exchangeRate: 80 });
      const partyId = String((await Invoice.findById(id).lean<any>()).partnerId);
      const made = await createPaymentRun(T, {
        billIds: [id], bankAccountId: String(bank._id), createdBy: MAKER, fxRates: { USD: 82 },
        bankDetailsByParty: [{ partyId, accountNumber: "9988776655", ifsc: "HDFC0001234" }],
      } as any);
      expect(made.items[0]).toMatchObject({ amountMinor: 820_000, foreignAmountMinor: 10_000, currencyId: "USD" });
      const approved = await approvePaymentRun(T, String(made._id), CHECKER, { confirmBankOverrides: true });
      expect(approved.bankFileCsv).toContain(",8200.00");
      await settlePaymentRunFeedback(T, String(made._id), [{ billId: id, status: "confirmed" }] as any, CHECKER);
      expect(await Invoice.findById(id).lean()).toMatchObject({ paymentState: "paid", amountResidual: 0 });
      expect(await balance(T, bank._id)).toBe(-8_200);
      expect(await roleBalance(T, "ap_control")).toBe(0);
    }, 60_000);
  });

  describe("COR-13: who may approve a bill", () => {
    const addUser = async (T: string, id: string, role = "finance", status = "active") => {
      await User.collection.deleteOne({ _id: new mongoose.Types.ObjectId(id) }); // MAKER and CHECKER are reused across tenants
      return User.create({ _id: id, tenantId: T, name: "U", email: `u-${new mongoose.Types.ObjectId()}@example.test`, password: "Password123!", phone: "9876543210", role, status } as any);
    };
    const audits = (T: string) => mongoose.connection.collection("doc_audits").find({ tenantId: T, action: "self_approval" }).toArray();

    it("a one-person company approves and posts its own bill with a notice and an audit row; a second active user ends that", async () => {
      const T = await freshTenant("one");
      await addUser(T, MAKER);
      await addUser(T, new mongoose.Types.ObjectId().toString(), "finance", "inactive");
      const id = await draftBill(T);
      const approved = await bill(id, { state: "approved" });
      expect(approved).toMatchObject({ status: 200, json: { item: { state: "posted" }, notice: expect.stringMatching(/only active user/) } });
      expect(await audits(T)).toMatchObject([{ reasonCode: "SOLE_USER", fromState: "pending_approval", toState: "posted", actor: { id: MAKER } }]);

      const second = await draftBill(T);
      await addUser(T, CHECKER);
      expect(await bill(second, { state: "approved" })).toMatchObject({ status: 403, json: { code: "SOD_VIOLATION" } });
      expect(await audits(T)).toHaveLength(1);
    }, 60_000);

    it("with several users only a bill above the limit needs a second person, in rupees, and only an admin sets the limit", async () => {
      const T = await freshTenant("lim");
      await addUser(T, MAKER);
      await addUser(T, CHECKER, "admin");
      const setLimit = async (billApprovalMinor: unknown) => read(await patchSettings(req({ journals: { billApprovalMinor } })));
      const small = await draftBill(T, { amountTotal: 5_000 });
      expect((await bill(small, { state: "approved" })).status).toBe(403); // default 0: every bill

      as(T);
      expect((await setLimit(500_000)).status).toBe(403);
      as(T, CHECKER, "admin");
      expect((await setLimit(-1)).status).toBe(400);
      expect((await setLimit(500_000)).status).toBe(200);

      as(T);
      const ok = await bill(small, { state: "approved" });
      expect(ok.status).toBe(200);
      expect(ok.json.notice).toBeUndefined();
      expect((await bill(small, { state: "posted" })).status).toBe(200);
      const large = await draftBill(T, { amountTotal: 5_000.01 });
      expect((await bill(large, { state: "approved" })).status).toBe(403);
      const foreign = await draftBill(T, { currencyId: "USD", exchangeRate: 80 }); // USD 100 = ₹8,000
      expect((await bill(foreign, { state: "approved" })).status).toBe(403);
    }, 60_000);
  });

  describe("#10, #11, COR-14: depreciation", () => {
    const month = (n: number) => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - n, 10, 6)).toISOString();
    const compute = async (assetId: unknown, date?: string) => read(await computeDepreciation(req({ assetId, date }, "POST")));
    async function machine(T: string, over: Record<string, unknown> = {}) {
      const ppe = await Account.findOne({ tenantId: T, code: "120110" }).lean<any>();
      const expense = await Account.findOne({ tenantId: T, accountClass: "depreciation_expense" }).lean<any>();
      return Asset.create({
        tenantId: T, name: "Machine", purchaseDate: new Date(month(10)), originalValue: 12_000, salvageValue: 0, method: "linear", durationYears: 1,
        accounts: { assetAccountId: ppe._id, depreciationAccountId: expense._id }, status: "running", ...over,
      } as any);
    }
    async function book(T: string, amount: number) {
      const ppe = await Account.findOne({ tenantId: T, code: "120110" }).lean<any>();
      await createPostedJournalEntry({
        tenantId: T, origin: "purchase", voucherType: "journal", createdBy: MAKER, header: { date: new Date(month(11)), journalType: "general" },
        lineIds: [{ accountId: ppe._id, label: "Cost", debit: amount, credit: 0 }, { accountId: (await getRoleAccount(T, "bank"))._id, label: "Cost", debit: 0, credit: amount }],
      } as any);
    }

    it("refuses an asset whose cost is not booked, then posts once it is", async () => {
      const T = await freshTenant("dep-cost");
      const asset = await machine(T);
      const refused = await compute(asset._id);
      expect(refused.status, JSON.stringify(refused.json)).toBe(422);
      expect(refused.json.code).toBe("ASSET_COST_NOT_BOOKED");
      expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(0);
      await book(T, 12_000);
      expect((await compute(asset._id)).status).toBe(200);
    }, 60_000);

    it("keeps two assets with one name apart, frees a reversed month, and refuses two requests at once", async () => {
      const T = await freshTenant("dep-id");
      await book(T, 24_000);
      const [a, b] = [await machine(T), await machine(T)];
      const first = await compute(a._id, month(1));
      expect(first.status, JSON.stringify(first.json)).toBe(200);
      expect((await compute(b._id, month(1))).status).toBe(200);
      expect((await compute(a._id, month(1))).status).toBe(409);
      await reverseJournal(T, first.json.journalEntry._id, { date: new Date(), ref: "wrong", createdBy: MAKER });
      expect((await compute(a._id, month(1))).status).toBe(200);
      const both = await Promise.all([compute(a._id, month(2)), compute(a._id, month(2))]);
      expect(both.map((r) => r.status).sort(), JSON.stringify(both.map((r) => r.json))).toEqual([200, 409]);
    }, 60_000);

    it("never depreciates a straight-line asset past its cost", async () => {
      const T = await freshTenant("dep-cap");
      await book(T, 12_000);
      const asset = await machine(T, { openingAccumulatedDepreciation: 10_500 });
      expect((await compute(asset._id, month(3))).json.journalEntry.totals.amountTotal).toBe(1_000);
      expect((await compute(asset._id, month(2))).json.journalEntry.totals.amountTotal).toBe(500);
      const done = await compute(asset._id, month(1));
      expect(done.status).toBe(400);
      expect(done.json.error).toMatch(/fully depreciated/);
    }, 60_000);

    it("schedules WDV month by month to the end of the useful life", () => {
      const periods = buildDepreciationPeriods({ purchaseDate: new Date("2026-04-01"), originalValue: 120_000, salvageValue: 0, durationYears: 5, method: "degressive" });
      expect(periods).toHaveLength(60);
      expect(periods.slice(0, 3).map((p) => p.amount)).toEqual([4_000, 3_866.67, 3_737.78]);
      expect(sumPeriodAmounts(periods)).toBe(120_000);
      const flat = buildDepreciationPeriods({ purchaseDate: new Date("2026-04-01"), originalValue: 12_000, salvageValue: 0, durationYears: 1, method: "linear" });
      expect(flat.map((p) => p.amount)).toEqual(Array(12).fill(1_000));
    });
  });

  describe("#16, COR-16, COR-23: payroll", () => {
    const line = { employeeCode: "E1", employeeName: "Asha", basic: 50_000, grossSalary: 50_000, overtimeAmount: 3_000, netSalary: 48_000, daysWorked: 26,
      deductions: { pf: 3_000, esi: 0, professionalTax: 0, tds: 2_000, otherDeductions: 0, totalDeductions: 5_000 } };
    const payrun = (T: string, over: Record<string, unknown> = {}) => Payroll.create({
      tenantId: T, payrollCode: `PR-${new mongoose.Types.ObjectId()}`, status: "reviewed",
      payrollPeriod: { month: 11, year: 2026, startDate: new Date("2026-11-01"), endDate: new Date("2026-11-30") },
      lineItems: [{ ...line, employeeId: new mongoose.Types.ObjectId() }],
      totals: { totalGross: 50_000, totalDeductions: 5_000, totalNet: 48_000, totalOvertime: 3_000, totalLOP: 0, currency: "INR" }, ...over,
    } as any);

    it("books overtime in salary cost and leaves nothing payable after disbursement", async () => {
      const T = await freshTenant("pay");
      as(T, CHECKER, "admin");
      const run = await payrun(T);
      const approved = await read(await patchPayroll(req({ status: "approved" }), params(run._id)));
      expect(approved.status, JSON.stringify(approved.json)).toBe(200);
      expect(await roleBalance(T, "salary_expense")).toBe(53_000);
      expect(await roleBalance(T, "salary_payable")).toBe(-48_000);
      const paid = await read(await patchPayroll(req({ status: "disbursed" }), params(run._id)));
      expect(paid.status, JSON.stringify(paid.json)).toBe(200);
      expect(await roleBalance(T, "salary_payable")).toBe(0);
    }, 60_000);

    it("a run without a pay period is shown on the page and refused with a clear 400", async () => {
      const T = await freshTenant("pay-np");
      as(T, CHECKER, "admin");
      const run = await payrun(T, { status: "draft" });
      await Payroll.collection.updateOne({ _id: run._id }, { $unset: { payrollPeriod: "" } });
      const locked = await read(await patchPayroll(req({ status: "attendance_locked" }), params(run._id)));
      expect(locked.status, JSON.stringify(locked.json)).toBe(400);
      expect(locked.json.code).toBe("PAY_PERIOD_MISSING");
      const noop = () => {};
      const html = renderToStaticMarkup(createElement(PayrollBatchCard, {
        payroll: { _id: "1", payrollCode: "PR-1", status: "draft", lineItems: [], totals: { totalGross: 0, totalNet: 0, employeeCount: 0 } } as any,
        currentStep: 0, totalSteps: 7, statusLabel: "Draft", canContinue: false, canDelete: false, onView: noop, onContinue: noop, onDelete: noop,
      }));
      expect(html).toContain("Pay period not set");
    }, 60_000);
  });

  describe("#9: a date outside the open years is refused with 422", () => {
    const expect422 = (res: { status: number; json: any }) => {
      expect(res.status, JSON.stringify(res.json)).toBe(422);
      expect(res.json.code).toBe("DATE_OUT_OF_OPEN_YEARS");
    };
    const old = "2019-06-15";

    it("depreciation, payroll and sales receipts", async () => {
      const T = await freshTenant("yr");
      const asset = await Asset.create({
        tenantId: T, name: "Old", purchaseDate: new Date("2019-04-01"), originalValue: 0.01, salvageValue: 0, method: "linear", durationYears: 0.01, status: "running",
        accounts: { assetAccountId: (await Account.findOne({ tenantId: T, code: "120110" }))!._id, depreciationAccountId: (await Account.findOne({ tenantId: T, accountClass: "depreciation_expense" }))!._id },
      } as any);
      await JournalEntry.create({ tenantId: T, status: "posted", header: { name: "OLD-COST", date: new Date("2019-04-01"), journalType: "general" },
        lineIds: [{ accountId: asset.accounts.assetAccountId, label: "Cost", debit: 100, credit: 0 }, { accountId: new mongoose.Types.ObjectId(), label: "Cost", debit: 0, credit: 100 }] } as any);
      expect422(await read(await computeDepreciation(req({ assetId: asset._id, date: old }, "POST"))));

      const customer = await partyOf(T);
      const bank = await getRoleAccount(T, "bank");
      expect422(await read(await createPayment(req({ customerId: customer._id, amountReceived: 100, paymentDate: old, depositToAccountId: bank._id, status: "paid", allocations: [] }, "POST"))));

      as(T, CHECKER, "admin");
      const run = await Payroll.create({
        tenantId: T, payrollCode: "PR-OLD", status: "reviewed", payrollPeriod: { month: 6, year: 2019, startDate: new Date("2019-06-01"), endDate: new Date("2019-06-30") },
        lineItems: [], totals: { totalGross: 100, totalDeductions: 0, totalNet: 100, totalOvertime: 0, totalLOP: 0, currency: "INR" },
      } as any);
      expect422(await read(await patchPayroll(req({ status: "approved" }), params(run._id))));
      expect((await Payroll.findById(run._id).lean())!.status).toBe("reviewed");
    }, 60_000);
  });
});
