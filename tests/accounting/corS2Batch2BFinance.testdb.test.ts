/**
 * §61.14 review, Batch 2B finance part (S3 items and the Batch 2A follow-ups). Real routes and services; only auth is mocked.
 * DB: disposable local replica set only (QA_DISPOSABLE_MONGO_PORT=27183 QA_RUN_DB_TESTS=1).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

let activeUser: { id: string; tenantId: string; role: string; name: string; email: string };
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: activeUser })) }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import Asset from "@/models/finance/Asset";
import Expense from "@/models/finance/Expense";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import Vendor from "@/models/admin/Vendor";
import Employee from "@/models/hr/Employee";
import User from "@/models/auth/User";
import Customer from "@/models/sales/Customer";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { assertFiscalYearsOpen } from "@/lib/accounting/fiscalYearLock";
import { fiscalYearStart } from "@/lib/accounting/ledgerStore";
import { inrMinor, inrMinorExpr } from "@/lib/accounting/fxRate";
import { ageOpenItems } from "@/lib/analytics/metrics/ageing";
import { runProactiveDetectors } from "@/lib/agents/proactive/detectors";
import { POST as createBill } from "@/app/api/finance/bills/route";
import { PATCH as patchBillRoute } from "@/app/api/finance/bills/[id]/route";
import { PATCH as patchExpenseRoute } from "@/app/api/finance/expenses/[id]/route";
import { POST as computeDepreciation } from "@/app/api/finance/assets/compute/route";
import { GET as visualization } from "@/app/api/finance/visualization/route";
import { POST as adminReport } from "@/app/api/admin/reports/generate/route";
import { POST as financeAi } from "@/app/api/finance/ai/route";
import { GET as listParties } from "@/app/api/finance/opening-balances/parties/route";
import { GET as listJournals, POST as createJournal } from "@/app/api/finance/journal-entries/route";
import { GET as getJournal, PATCH as patchJournal } from "@/app/api/finance/journal-entries/[id]/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const MAKER = new mongoose.Types.ObjectId().toString();
const CHECKER = new mongoose.Types.ObjectId().toString();
const RUN = Date.now().toString(36);

const as = (tenantId: string, id = MAKER, role = "finance") => {
  activeUser = { id, tenantId, role, name: "U", email: "u@example.test" };
};

/** A new company on the India starting chart, with its own tenant id. */
async function freshTenant(tag: string, packs: Parameters<typeof inStartingChart>[0] = ["ind-as"]) {
  const T = `t-s2bf-${tag}-${RUN}`;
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

const get = (query = "") => new Request(`http://localhost/api/x?${query}`) as any;

describe.skipIf(!run)("§61.14 Batch 2B finance (DB)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([Organization.init(), Account.init(), JournalEntry.init(), Expense.init(), Invoice.init()]);
  }, 120_000);
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); }, 60_000);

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

  it("S3: a journal line keeps, checks and shows a vendor or employee party, and the picker lists everyone", async () => {
    const other = await freshTenant("party-other");
    const foreignVendor = await Vendor.collection.insertOne({ tenantId: other, name: "Theirs" } as any);
    const foreignEmployee = await Employee.collection.insertOne({ tenantId: other, firstName: "Not", lastName: "Ours" } as any);
    const T = await freshTenant("party");
    const vendor = (await Vendor.collection.insertOne({ tenantId: T, name: "Mehta Traders" } as any)).insertedId;
    const employee = (await Employee.collection.insertOne({ tenantId: T, firstName: "Asha", lastName: "Rao" } as any)).insertedId;
    const customer = await partyOf(T);
    const [expense, bank] = [await getRoleAccount(T, "default_expense"), await getRoleAccount(T, "bank")];
    const body = (partnerIds: unknown[]) => ({
      header: { date: new Date(), journalType: "general", ref: "S3" }, status: "draft",
      lineIds: [...partnerIds.map((partnerId) => ({ accountId: expense._id, partnerId, label: "x", debit: 10, credit: 0 })), { accountId: bank._id, label: "x", debit: 0, credit: 10 * partnerIds.length }],
    });
    for (const id of [foreignVendor.insertedId, foreignEmployee.insertedId]) expect((await createJournal(req(body([id]), "POST"))).status).toBe(400);

    const made = await read(await createJournal(req(body([vendor, employee, customer._id]), "POST")));
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    expect((await patchJournal(req(body([foreignVendor.insertedId])), params(made.json._id))).status).toBe(400);
    const names = (entry: any) => entry.lineIds.slice(0, 3).map((l: any) => [l.partnerId.header.name, l.partnerId.partyType]);
    const wanted = [["Mehta Traders", "Vendor"], ["Asha Rao", "Employee"], [(customer as any).header.name, "Customer"]];
    expect(names((await read(await getJournal(get(), params(made.json._id)))).json)).toEqual(wanted);
    expect(names((await read(await listJournals(get()))).json.items[0])).toEqual(wanted);

    await Vendor.collection.insertMany(Array.from({ length: 60 }, (_, i) => ({ tenantId: T, name: `V${i}` })) as any);
    expect((await read(await listParties(get("type=vendor")))).json.parties).toHaveLength(50);
    expect((await read(await listParties(get("type=vendor&all=1")))).json.parties).toHaveLength(61);
  }, 60_000);

  it("S3: the open-years window starts at midnight IST on 1 April", async () => {
    const midnight = new Date(`${fiscalYearStart() - 3}-04-01T00:00:00+05:30`);
    await expect(assertFiscalYearsOpen("t-s2bf-window", [midnight])).resolves.toBeUndefined();
    await expect(assertFiscalYearsOpen("t-s2bf-window", [new Date(midnight.getTime() - 1)])).rejects.toMatchObject({ code: "DATE_OUT_OF_OPEN_YEARS" });
  });

  it("S3: after a part payment the payables account, the bill and the ageing agree to the paisa", async () => {
    const T = await freshTenant("fx1");
    const bank = String((await getRoleAccount(T, "bank"))._id);
    // Left: 10.50 x 83.25 = 874.125, an exact half paisa. MongoDB rounds that down and the ledger rounds it up.
    const id = await postedBill(T, { currencyId: "USD", exchangeRate: 83.25, amountTotal: 20.5 });
    expect(await bill(id, { paymentAmount: 10, paymentAccountId: bank })).toMatchObject({ status: 200 });
    const doc = (await Invoice.findById(id).lean<any>())!;
    expect(doc.amountResidual).toBe(10.5);
    const control = Math.round(-(await roleBalance(T, "ap_control")) * 100);
    expect(control).toBe(87_413);
    expect(inrMinor(doc, doc.amountResidual)).toBe(control);
    expect((await ageOpenItems(T, "ap")).totalMinor).toBe(control);
  }, 60_000);

  it("S3: the database and the code round every foreign amount the way the ledger does", async () => {
    const T = "t-s2bf-round";
    const amounts = [1.005, 10.5, 0.01, 1.15, 33.33, 8.345, 1234.565, 999999.99, 2.675, 100];
    const rates = [1, 83.25, 83.337, 0.55, 90.125, 1.005];
    const docs = amounts.flatMap((a) => rates.map((r) => ({ tenantId: T, name: `R-${a}-${r}`, amountResidual: a, currencyId: "USD", exchangeRate: r })));
    await Invoice.collection.insertMany(docs as any);
    const rows = await Invoice.aggregate<any>([{ $match: { tenantId: T } }, { $project: { name: 1, amountResidual: 1, exchangeRate: 1, minor: inrMinorExpr("$amountResidual") } }]);
    expect(rows).toHaveLength(docs.length);
    for (const r of rows) {
      const ledger = Math.round(Number((r.amountResidual * r.exchangeRate).toFixed(2)) * 100);
      expect([r.name, r.minor]).toEqual([r.name, ledger]);
      expect(inrMinor({ currencyId: "USD", exchangeRate: r.exchangeRate }, r.amountResidual)).toBe(ledger);
    }
  });

  describe("depreciation", () => {
    const month = (n: number) => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - n, 10, 6));
    const compute = async (assetId: unknown) => read(await computeDepreciation(req({ assetId, date: month(1).toISOString() }, "POST")));
    const classAccount = async (T: string, accountClass: string) => (await Account.findOne({ tenantId: T, accountClass }).lean<any>())!;
    const machine = (T: string, accounts: object, name = "Machine") => Asset.create({
      tenantId: T, name, purchaseDate: month(10), originalValue: 12_000, salvageValue: 0, method: "linear", durationYears: 1, accounts, status: "posted",
    } as any);
    const book = async (T: string, accountId: unknown, amount: number) => createPostedJournalEntry({
      tenantId: T, origin: "purchase", voucherType: "journal", createdBy: MAKER, header: { date: month(11), journalType: "general" },
      lineIds: [{ accountId, label: "Cost", debit: amount, credit: 0 }, { accountId: (await getRoleAccount(T, "bank"))._id, label: "Cost", debit: 0, credit: amount }],
    } as any);

    it("a migrated asset that stored the contra debits the expense account, and is refused clearly without one", async () => {
      const T = await freshTenant("dep-mig");
      const [ppe, contra, expense] = [(await Account.findOne({ tenantId: T, code: "120110" }))!, await classAccount(T, "accumulated_depreciation"), await classAccount(T, "depreciation_expense")];
      await book(T, ppe._id, 24_000);
      const [asset, second] = [await machine(T, { assetAccountId: ppe._id, depreciationAccountId: contra._id }), await machine(T, { assetAccountId: ppe._id, depreciationAccountId: contra._id }, "Second")];
      expect(await compute(asset._id)).toMatchObject({ status: 200 });
      expect(await balance(T, expense._id)).toBe(1000);
      expect(await balance(T, contra._id)).toBe(-1000);

      await Account.collection.updateMany({ tenantId: T, accountClass: "depreciation_expense" }, { $set: { isActive: false } });
      expect(await compute(second._id)).toMatchObject({ status: 422, json: { code: "DEPRECIATION_ACCOUNT_MISSING" } });
    }, 60_000);

    it("requests at the same time post once and the rest get 409, also when the contra account is created on the way", async () => {
      const T = await freshTenant("dep-race");
      const ppe = await Account.create({ tenantId: T, code: "125010", accountCode: "125010", name: "Kiln", accountName: "Kiln", accountClass: "ppe", isPosting: true, isActive: true, createdBy: MAKER } as any);
      const expense = await classAccount(T, "depreciation_expense");
      await book(T, ppe._id, 24_000);
      const accounts = { assetAccountId: ppe._id, depreciationAccountId: expense._id };
      const [a, b] = [await machine(T, accounts), await machine(T, accounts, "Other")];
      const all = await Promise.all([compute(a._id), compute(a._id), compute(a._id), compute(b._id)]);
      const said = JSON.stringify(all.map((r) => [r.status, r.json.error]));
      expect(all.slice(0, 3).map((r) => r.status).sort(), said).toEqual([200, 409, 409]);
      expect(all[3].status, said).toBe(200);
      expect(all.slice(0, 3).filter((r) => r.status === 409).every((r) => r.json.code === "DEPRECIATION_DUPLICATE")).toBe(true);
      expect(await balance(T, expense._id)).toBe(2000);
      expect(await Account.countDocuments({ tenantId: T, accountClass: "accumulated_depreciation", parentId: ppe._id })).toBe(1);
    }, 60_000);
  });

  it("an approved expense goes back to draft when a figure changes, not when a note does", async () => {
    const T = await freshTenant("exp-edit");
    const user = await User.create({ tenantId: T, name: "Claimant", email: `c-${new mongoose.Types.ObjectId()}@example.test`, password: "Password123!", phone: "9876543210", role: "finance" } as any);
    const e = await Expense.create({
      tenantId: T, description: "Hotel", category: "travel", total: 1000, taxAmount: 0, paidBy: "employee", employeeId: user._id,
      accountId: (await getRoleAccount(T, "default_expense"))._id, expenseDate: new Date(), status: "approved",
    } as any);
    const patch = async (body: object) => read(await patchExpenseRoute(req(body), params(e._id)));
    expect((await patch({ status: "approved", total: 1000, notes: "receipt attached" })).json.expense.status).toBe("approved");
    expect((await patch({ status: "approved", total: 9000 })).json.expense).toMatchObject({ status: "draft", total: 9000 });
    expect((await patch({ status: "posted" })).status).toBe(400);
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(0);
  }, 60_000);

  it("charts, admin reports, the AI summary and the detectors read foreign bills in rupees", async () => {
    const T = await freshTenant("fxread");
    await postedBill(T, { currencyId: "USD", exchangeRate: 80 }); // USD 100 = ₹8,000
    await Invoice.updateMany({ tenantId: T }, { $set: { invoiceDate: new Date(Date.now() - 100 * 86_400_000), dueDate: new Date(Date.now() - 95 * 86_400_000) } });
    const chart = async (type: string) => (await read(await visualization(get(`type=${type}&dateRange=365`)))).json.data;
    expect(await chart("receivables-payables")).toEqual([{ name: "Payables - Overdue", value: 8000 }]);
    expect(await chart("bill-status")).toEqual([{ name: "Overdue", value: 8000 }]);
    expect(await chart("bill-timeline")).toMatchObject([{ total: 8000, pending: 8000 }]);
    expect((await read(await financeAi(req({ prompt: "total payables" }, "POST")))).json.response).toContain("₹8,000");
    as(T, MAKER, "admin");
    for (const type of ["finance", "pl", "balance"]) {
      expect(JSON.stringify((await read(await adminReport(req({ type, range: "this_month" }, "POST")))).json)).toContain("₹8,000");
    }
    // The same USD amount a week apart is a likely duplicate even when the rate moved.
    const [first] = await Invoice.find({ tenantId: T }).lean<any[]>();
    await Invoice.collection.insertOne({ ...first, _id: new mongoose.Types.ObjectId(), name: "TWIN", exchangeRate: 81 } as any);
    const { findings } = await runProactiveDetectors(T, { only: ["DET-01"] });
    expect(findings.filter((f) => f.detectorId === "DET-01")).toMatchObject([{ observed: expect.stringMatching(/₹8,(0|1)00/) }]);
  }, 60_000);
});
