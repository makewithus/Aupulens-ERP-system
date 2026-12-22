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
import { GET as gstReport } from "@/app/api/finance/reports/gst/route";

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
  return Number((rows[0]?.n ?? 0).toFixed(2));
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
});
