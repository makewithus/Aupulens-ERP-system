/**
 * §61.14 review, S1 blockers (S1-1..S1-5). Real routes and services; only auth is mocked.
 * DB: disposable local replica set only (QA_DISPOSABLE_MONGO_PORT=27183 QA_RUN_DB_TESTS=1).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

let activeUser: { id: string; tenantId: string; role: string; name: string; email: string };
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: activeUser })) }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import FiscalYearClose from "@/models/finance/FiscalYearClose";
import Organization from "@/models/admin/Organization";
import AccountingSettings from "@/models/finance/AccountingSettings";
import BankAccount from "@/models/finance/BankAccount";
import CurrencyAdjustment from "@/models/finance/CurrencyAdjustment";
import TransactionLock from "@/models/finance/TransactionLock";
import Invoice from "@/models/finance/Invoice";
import Customer from "@/models/sales/Customer";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Product from "@/models/inventory/Product";
import StockMove from "@/models/inventory/StockMove";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { createPostedJournalEntry, reverseJournal } from "@/lib/accounting/posting";
import { closeFiscalYear, reopenFiscalYear } from "@/lib/accounting/yearEndClose";
import { POST as postFx } from "@/app/api/finance/accounting/currency-adjustments/route";
import { POST as createTransfer } from "@/app/api/inventory/operations/transfers/route";
import { PATCH as patchTransferRoute } from "@/app/api/inventory/operations/transfers/[id]/route";
import { createDraftBill } from "@/lib/docIntel/billCreate";
import { POST as createBill } from "@/app/api/finance/bills/route";
import { PATCH as patchBillRoute } from "@/app/api/finance/bills/[id]/route";
import { POST as createInvoice } from "@/app/api/finance/invoices/route";
import { PATCH as patchInvoiceRoute } from "@/app/api/finance/invoices/[id]/route";
import { POST as createLegacyInvoice } from "@/app/api/accounting/invoices/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const MAKER = new mongoose.Types.ObjectId().toString();
const CHECKER = new mongoose.Types.ObjectId().toString();
const RUN = Date.now().toString(36);

const as = (tenantId: string, id = MAKER, role = "finance") => {
  activeUser = { id, tenantId, role, name: "U", email: "u@example.test" };
};

/** A new company on the India starting chart, with its own tenant id. */
async function freshTenant(tag: string, packs: Parameters<typeof inStartingChart>[0] = ["ind-as"]) {
  const T = `t-s1-${tag}-${RUN}`;
  await Organization.create({ name: T, subdomain: T, ownerUserId: MAKER, settings: {} });
  await applyStartingChart({ tenantId: T, createdBy: MAKER, rows: inStartingChart(packs) });
  as(T);
  return T;
}

/** A posted journal written straight to the collection: rows that predate the open-years check. */
const legacyJournal = (tenantId: string, date: string, debit: unknown, credit: unknown, amount: number) =>
  JournalEntry.create({
    tenantId, origin: "manual", status: "posted", voucherStatus: "posted", voucherType: "journal",
    header: { name: `OLD-${new mongoose.Types.ObjectId()}`, date: new Date(date), ref: "old", journalType: "general" },
    lineIds: [{ accountId: debit, debit: amount, credit: 0 }, { accountId: credit, debit: 0, credit: amount }],
    totals: { amountUntaxed: amount, amountTax: 0, amountTotal: amount }, createdBy: MAKER,
  } as any);

const req = (body: unknown, method = "PATCH") =>
  new Request("http://localhost/api/x", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) as any;
const read = async (res: Response) => ({ status: res.status, json: await res.json() });
const patchBill = async (id: unknown, body: unknown) => read(await patchBillRoute(req(body), { params: Promise.resolve({ id: String(id) }) }));
const vendorOf = (T: string) =>
  Customer.create({ tenantId: T, header: { name: `V-${new mongoose.Types.ObjectId()}`, is_company: true }, createdBy: MAKER } as any);

/** A bill through the real route, approved by a second user. */
async function approvedBill(T: string, partnerId: unknown, body: Record<string, unknown>) {
  as(T, MAKER);
  const made = await read(await createBill(req({ partnerId, poMatchStatus: "matched", ...body }, "POST")));
  expect(made.status, JSON.stringify(made.json)).toBe(200);
  const id = made.json.item._id;
  expect(await patchBill(id, { state: "pending_approval" })).toMatchObject({ status: 200 });
  as(T, CHECKER);
  expect(await patchBill(id, { state: "approved" })).toMatchObject({ status: 200, json: { item: { state: "posted" } } });
  return id as string;
}
/** A bill approved before approval posted the journal: approved, nothing in the ledger. */
async function oldApprovedBill(T: string, partnerId: unknown, body: Record<string, unknown>) {
  as(T, MAKER);
  const made = await read(await createBill(req({ partnerId, poMatchStatus: "matched", ...body }, "POST")));
  expect(made.status, JSON.stringify(made.json)).toBe(200);
  await Invoice.updateOne({ _id: made.json.item._id }, { $set: { state: "approved", approvedBy: CHECKER, approvedAt: new Date() } });
  as(T, CHECKER);
  return made.json.item._id as string;
}

describe.skipIf(!run)("§61.14 S1 blockers (DB)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([Organization.init(), Account.init(), JournalEntry.init(), FiscalYearClose.init()]);
  }, 120_000);
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); }, 60_000);

  it("S1-1: a year older than the open-years window can be closed and reopened; ordinary postings in it stay refused", async () => {
    const T = await freshTenant("fy");
    const admin = { userId: MAKER, userName: "Admin", userEmail: "a@example.test", userRole: "admin" };
    const now = new Date();
    const start = (now.getUTCMonth() >= 3 ? now.getUTCFullYear() : now.getUTCFullYear() - 1) - 4;
    const fy = `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
    const bank = await getRoleAccount(T, "bank");
    const revenue = await getRoleAccount(T, "default_revenue");
    await legacyJournal(T, `${start}-09-10T06:00:00Z`, bank._id, revenue._id, 5_000);
    const ordinary = () => createPostedJournalEntry({
      tenantId: T, origin: "manual", voucherType: "journal", createdBy: MAKER,
      header: { journalType: "general", date: new Date(`${start}-10-10T06:00:00Z`) },
      lineIds: [{ accountId: bank._id, debit: 10, credit: 0 }, { accountId: revenue._id, debit: 0, credit: 10 }],
    } as any, null, { emitEvent: false });

    const closed = await closeFiscalYear(T, fy, admin);
    expect(closed.status).toBe("closed");
    expect(closed.profitMinor).toBe(500_000);
    await expect(ordinary()).rejects.toMatchObject({ code: "DATE_OUT_OF_OPEN_YEARS", status: 422 });
    // The closed-year check still applies to the exempt origin.
    await expect(createPostedJournalEntry({
      tenantId: T, origin: "year_end_close", voucherType: "journal", createdBy: MAKER,
      header: { journalType: "general", date: new Date(`${start}-10-10T06:00:00Z`) },
      lineIds: [{ accountId: bank._id, debit: 10, credit: 0 }, { accountId: revenue._id, debit: 0, credit: 10 }],
    } as any, null, { emitEvent: false })).rejects.toMatchObject({ code: "FISCAL_YEAR_CLOSED" });

    const reopened = await reopenFiscalYear(T, fy, admin, "Correction needed");
    expect(reopened.status).toBe("reopened");
    await expect(ordinary()).rejects.toMatchObject({ code: "DATE_OUT_OF_OPEN_YEARS" });
  }, 60_000);

  it("S1-2: a foreign-currency document never takes a hidden rate of 1 (create, edit, post, pay)", async () => {
    const T = await freshTenant("fx");
    const expense = await getRoleAccount(T, "default_expense");
    const bank = await getRoleAccount(T, "bank");
    const partnerId = (await vendorOf(T))._id;
    const lines = [{ name: "Licence", quantity: 1, priceUnit: 100, priceSubtotal: 100, accountId: expense._id }];
    const money = { invoiceLines: lines, amountUntaxed: 100, amountTax: 0, amountTotal: 100, dueDate: new Date() };

    // Create: every route refuses a missing rate, and the old default of 1.
    for (const exchangeRate of [undefined, 1]) {
      expect((await createBill(req({ partnerId, ...money, currencyId: "USD", exchangeRate }, "POST"))).status).toBe(400);
      expect((await createInvoice(req({ partnerId, ...money, currencyId: "USD", exchangeRate }, "POST"))).status).toBe(400);
      expect((await createLegacyInvoice(req({ partnerId, ...money, currencyId: "USD", exchangeRate }, "POST"))).status).toBe(400);
    }
    const extraction = { vendorName: "Doc Vendor", lineItems: [], totalAmount: 100, currency: "USD" } as any;
    await expect(createDraftBill(extraction, { tenantId: T, userId: MAKER } as any)).rejects.toThrow(/exchange rate/i);
    expect(await Invoice.countDocuments({ tenantId: T })).toBe(0);
    expect(await Customer.countDocuments({ tenantId: T, "header.name": "Doc Vendor" })).toBe(0);

    // Edit: INR -> USD keeps the stored 1 unless a rate comes with it.
    const draft = await read(await createBill(req({ partnerId, ...money, poMatchStatus: "matched" }, "POST")));
    expect(draft.json.item).toMatchObject({ currencyId: "INR", exchangeRate: 1 });
    expect((await patchBill(draft.json.item._id, { currencyId: "USD", exchangeRate: 1 })).status).toBe(400);
    expect((await patchBill(draft.json.item._id, { currencyId: "USD" })).status).toBe(400);
    expect((await patchBill(draft.json.item._id, { currencyId: "USD", exchangeRate: 84 })).json.item).toMatchObject({ currencyId: "USD", exchangeRate: 84 });

    // The company's own rate fills a missing one, for documents read by AI too.
    await AccountingSettings.create({ tenantId: T, currency: { baseCurrency: "INR", enabledCurrencies: [{ code: "USD", exchangeRate: 85 }] } } as any);
    const fromDoc = await createDraftBill(extraction, { tenantId: T, userId: MAKER } as any);
    expect(await Invoice.findById(fromDoc.invoiceId).lean()).toMatchObject({ currencyId: "USD", exchangeRate: 85 });

    // Post and pay a rate-85 bill: ₹8,500 everywhere, including the payment journal's totals.
    const id = await approvedBill(T, partnerId, { ...money, currencyId: "usd" });
    const paid = await patchBill(id, { paymentState: "paid", paymentAccountId: String(bank._id) });
    expect(paid.status, JSON.stringify(paid.json)).toBe(200);
    const journals = await JournalEntry.find({ tenantId: T }).lean<any[]>();
    expect(journals.map((j) => j.totals.amountTotal)).toEqual([8_500, 8_500]);

    // Pay: a posted customer invoice stored before the check, without a rate, is refused rather than paid at ₹100.
    const old = await Invoice.create({
      tenantId: T, name: "INV-OLD-USD", partnerId, moveType: "out_invoice", state: "posted", invoiceDate: new Date(), dueDate: new Date(),
      currencyId: "USD", ...money, amountResidual: 100, createdBy: MAKER,
    } as any);
    expect(old.exchangeRate).toBeUndefined();
    const refused = await read(await patchInvoiceRoute(req({ paymentAmount: 100, paymentAccountId: String(bank._id) }), { params: Promise.resolve({ id: String(old._id) }) }));
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatch(/exchange rate/i);
  }, 60_000);

  it("S1-3: revalues each foreign bank account from the units it held on the date, in one transaction", async () => {
    const T = await freshTenant("reval");
    const bank = await getRoleAccount(T, "bank");
    const capital = await Account.findOne({ tenantId: T, accountClass: "share_capital" }).lean<any>();
    const template = await Account.findById(bank._id).lean<any>();
    const gl = async (code: string) => {
      const { _id, createdAt, updatedAt, __v, ...copy } = template;
      return Account.create({ ...copy, code, accountCode: code, name: `USD bank ${code}`, accountName: `USD bank ${code}` } as any);
    };
    const [glA, glB] = [await gl("110298"), await gl("110299")];
    for (const [name, account] of [["USD A", glA], ["USD B", glB]] as const)
      await BankAccount.create({ tenantId: T, accountName: name, currency: "USD", glAccountId: account._id, createdBy: MAKER } as any);
    await AccountingSettings.create({ tenantId: T, currency: { baseCurrency: "INR", enabledCurrencies: [{ code: "USD", exchangeRate: 84 }] } } as any);
    const deposit = (account: any, date: string, inr: number, usd?: number) => createPostedJournalEntry({
      tenantId: T, origin: "manual", voucherType: "journal", createdBy: MAKER, header: { journalType: "general", date: new Date(date) },
      lineIds: [
        { accountId: account._id, debit: inr, credit: 0, ...(usd === undefined ? {} : { currencyId: "USD", amountCurrency: usd }) },
        { accountId: capital._id, debit: 0, credit: inr },
      ],
    } as any, null, { emitEvent: false });
    const revalue = async (exchangeRate: number, dateOfAdjustment: string, extra = {}) =>
      read(await postFx(req({ currency: "USD", exchangeRate, dateOfAdjustment, notes: "reval", ...extra }, "POST")));
    const balance = async (account: any) => {
      const rows = await JournalEntry.find({ tenantId: T, status: "posted", "lineIds.accountId": account._id }).lean<any[]>();
      return rows.flatMap((j) => j.lineIds).filter((l) => String(l.accountId) === String(account._id)).reduce((n, l) => n + l.debit - l.credit, 0);
    };

    // USD 100 bought at 90 is carried at ₹9,000: at 86 it is worth ₹8,600, a ₹400 loss, whatever the settings rate says.
    await deposit(glA, "2026-05-10", 9_000, 100);
    await deposit(glB, "2026-05-11", 16_800, 200);
    await deposit(glA, "2026-07-05", 50_000, 500); // after the date: not part of it
    const first = await revalue(86, "2026-06-30");
    expect(first.status, JSON.stringify(first.json)).toBe(201);
    expect(first.json.data.gainOrLoss).toBe(0); // -400 on A, +400 on B
    expect(first.json.data.balances.map((b: any) => [b.units, b.gainOrLoss])).toEqual([[100, -400], [200, 400]]);
    expect(first.json.data.journalEntryIds).toHaveLength(2);
    expect((await JournalEntry.find({ _id: { $in: first.json.data.journalEntryIds } }).lean<any[]>()).map((j) => j.source.docId)).toEqual([first.json.data._id, first.json.data._id]);
    expect(await balance(glB)).toBe(17_200);
    expect(await balance(glA)).toBe(58_600);

    // The same month again is refused; two at once post one set of journals.
    expect(await revalue(87, "2026-06-15")).toMatchObject({ status: 409, json: { code: "REVALUATION_ALREADY_POSTED" } });
    const both = await Promise.all([revalue(88, "2026-07-31"), revalue(88, "2026-07-31")]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await balance(glA)).toBe(52_800); // 600 × 88
    expect(await balance(glB)).toBe(17_600);

    // A reversal takes its units back out.
    const wrong = await deposit(glB, "2026-08-02", 880, 10);
    await reverseJournal(T, wrong._id, { date: new Date("2026-08-03"), ref: "undo" });
    // Money booked without a USD amount: refused, then valued from the bank statement balance, which is remembered.
    await deposit(glB, "2026-08-05", 9_300);
    const asked = await revalue(90, "2026-08-31");
    expect(asked).toMatchObject({ status: 422, json: { code: "FOREIGN_BALANCE_REQUIRED", accounts: [{ glAccountId: String(glB._id) }] } });
    expect((await revalue(90, "2026-08-31", { foreignBalances: { [String(glB._id)]: "300" } })).status).toBe(201);
    expect(await balance(glB)).toBe(27_000);
    expect((await revalue(91, "2026-09-30")).status).toBe(201);
    expect(await balance(glB)).toBe(27_300);

    // Paying a USD bill from the USD bank takes units out.
    const expense = await getRoleAccount(T, "default_expense");
    const id = await approvedBill(T, (await vendorOf(T))._id, {
      invoiceLines: [{ name: "Tool", quantity: 1, priceUnit: 100, priceSubtotal: 100, accountId: expense._id }],
      amountUntaxed: 100, amountTax: 0, amountTotal: 100, currencyId: "USD", exchangeRate: 92, invoiceDate: "2026-10-05",
    });
    expect((await patchBill(id, { paymentState: "paid", paidDate: "2026-10-10", paymentAccountId: String(glB._id) })).status).toBe(200);
    expect((await revalue(93, "2026-10-31")).status).toBe(201);
    expect(await balance(glB)).toBe(18_600); // 200 × 93

    // Locks: banking period 403, dates outside the open years 422; neither leaves anything behind.
    const count = await CurrencyAdjustment.countDocuments({ tenantId: T });
    await TransactionLock.create({ tenantId: T, module: "banking", isLocked: true, lockedUpToDate: new Date("2026-11-15"), createdBy: MAKER } as any);
    expect((await revalue(95, "2026-11-10")).status).toBe(403);
    expect(await revalue(95, "2030-11-30", {})).toMatchObject({ status: 422, json: { code: "DATE_OUT_OF_OPEN_YEARS" } });
    expect(await CurrencyAdjustment.countDocuments({ tenantId: T })).toBe(count);

    // An INR account on the same ledger account can't be told apart from the dollars.
    await BankAccount.create({ tenantId: T, accountName: "INR shared", currency: "INR", glAccountId: glA._id, createdBy: MAKER } as any);
    expect(await revalue(95, "2026-11-30")).toMatchObject({ status: 422, json: { code: "SHARED_LEDGER_ACCOUNT" } });
  }, 90_000);

  it("S1-4: the creator can't post by paying; approval is server-owned and doesn't outlive a financial edit", async () => {
    const T = await freshTenant("sod");
    const bank = await getRoleAccount(T, "bank");
    const expense = await getRoleAccount(T, "default_expense");
    const partnerId = (await vendorOf(T))._id;
    const line = { name: "Service", quantity: 1, priceUnit: 1_000, priceSubtotal: 1_000, accountId: String(expense._id) };
    const body = { invoiceLines: [line], amountUntaxed: 1_000, amountTax: 0, amountTotal: 1_000 };
    const pay = { paymentState: "paid", paymentAccountId: String(bank._id) };
    const stored = (id: unknown) => Invoice.findById(id).lean<any>();

    const id = await oldApprovedBill(T, partnerId, body);
    expect(String((await stored(id)).approvedBy)).toBe(CHECKER);
    as(T, MAKER);
    for (const attempt of [pay, { paymentAmount: 10, paymentAccountId: String(bank._id) }, { status: "paid", paymentAccountId: String(bank._id) }])
      expect(await patchBill(id, attempt)).toMatchObject({ status: 403, json: { code: "SOD_VIOLATION" } });
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(0);

    // Approval fields from the client are ignored.
    expect((await patchBill(id, { approvedBy: MAKER, approvedAt: "2020-01-01" })).status).toBe(200);
    expect(String((await stored(id)).approvedBy)).toBe(CHECKER);
    expect((await stored(id)).approvedAt.getUTCFullYear()).toBeGreaterThan(2020);

    // The form sends the whole bill back: an unchanged one stays approved.
    as(T, CHECKER);
    const { json: echo } = await patchBill(id, {});
    expect((await patchBill(id, echo.item)).json.item.state).toBe("approved");

    // A changed amount can't be posted or paid in the same request, and saving it needs a new approval.
    const edit = { invoiceLines: [{ ...line, priceUnit: 9_000, priceSubtotal: 9_000 }], amountUntaxed: 9_000, amountTotal: 9_000 };
    expect(await patchBill(id, { ...edit, state: "posted" })).toMatchObject({ status: 409, json: { code: "REAPPROVAL_REQUIRED" } });
    expect(await patchBill(id, { ...edit, ...pay })).toMatchObject({ status: 409 });
    expect(await stored(id)).toMatchObject({ state: "approved", amountTotal: 1_000 });
    expect((await patchBill(id, edit)).status).toBe(200);
    const reset = await stored(id);
    expect(reset).toMatchObject({ state: "draft", amountTotal: 9_000 });
    expect(reset.approvedBy ?? null).toBeNull();
    expect(reset.approvedAt ?? null).toBeNull();

    // Approved again, a second user pays; the creator may pay a bill that is already posted.
    await patchBill(id, { state: "pending_approval" });
    await patchBill(id, { state: "approved" });
    expect((await patchBill(id, { paymentAmount: 4_000, paymentAccountId: String(bank._id) })).status).toBe(200);
    as(T, MAKER);
    expect((await patchBill(id, pay)).status).toBe(200);
    expect(await stored(id)).toMatchObject({ state: "posted", paymentState: "paid", amountResidual: 0 });

    // A creator's edit and an approval at the same moment can't both land.
    as(T, MAKER);
    const made = await read(await createBill(req({ partnerId, poMatchStatus: "matched", ...body }, "POST")));
    await patchBill(made.json.item._id, { state: "pending_approval" });
    as(T, CHECKER);
    // The edit lands after the approval read the bill and before its transaction starts.
    const start = mongoose.startSession.bind(mongoose);
    const spy = vi.spyOn(mongoose, "startSession").mockImplementationOnce(async (...args: Parameters<typeof start>) => {
      await Invoice.collection.updateOne({ _id: new mongoose.Types.ObjectId(String(made.json.item._id)) }, { $set: { amountTotal: 9_000, updatedAt: new Date() } });
      return start(...args);
    });
    expect((await patchBill(made.json.item._id, { state: "approved" })).status).toBe(409);
    spy.mockRestore();
    expect(await stored(made.json.item._id)).toMatchObject({ state: "pending_approval", amountTotal: 9_000 });
  }, 60_000);

  it("S1-5: a bill for received goods clears GRNI, so receipt + bill + delivery book the cost once", async () => {
    const T = await freshTenant("grni", ["trading"]);
    const account = Object.fromEntries(await Promise.all((["inventory", "grni", "cogs", "ap_control", "default_expense"] as const).map(async (r) => [r, await getRoleAccount(T, r)])));
    const partnerId = (await vendorOf(T))._id;
    const balance = async (role: string) => {
      const id = String(account[role]._id);
      const rows = await JournalEntry.find({ tenantId: T, status: "posted" }).lean<any[]>();
      return Math.round(rows.flatMap((j) => j.lineIds).filter((l) => String(l.accountId) === id).reduce((n, l) => n + l.debit - l.credit, 0) * 100) / 100;
    };
    const product = (name: string, cost: number) =>
      Product.create({ tenantId: T, header: { name }, tab_general_information: { type: "consu", default_code: name, standard_price: cost }, createdBy: MAKER } as any);
    const order = (name: string, item: any, qty: number, price: number) => PurchaseOrder.create({
      tenantId: T, name, partnerId, createdBy: MAKER, state: "approved",
      orderLines: [{ productId: item._id, name: item.header.name, productQty: qty, priceUnit: price, priceSubtotal: qty * price }],
      amountUntaxed: qty * price, amountTax: 0, amountTotal: qty * price,
    } as any);
    const move = async (operationType: "incoming" | "outgoing", item: any, qty: number, sourceDocument?: string) => {
      as(T, MAKER, "admin");
      const made = await read(await createTransfer(req({
        header: { name: `WH/${new mongoose.Types.ObjectId()}`, operationType, scheduledDate: new Date().toISOString(), sourceDocument },
        operations_tab: [{ productId: String(item._id), demand: qty, done: qty }],
      }, "POST")));
      expect(made.status, JSON.stringify(made.json)).toBe(201);
      const steps = operationType === "incoming"
        ? [{ status: "pending_approval" }, { qcStatus: "passed" }, { status: "approved" }, { status: "posted" }]
        : [{ status: "pending_approval" }, { pickStatus: "picked" }, { packStatus: "packed" }, { status: "approved" }, { status: "posted" }, { status: "closed" }];
      for (const step of steps) {
        const res = await read(await patchTransferRoute(req(step), { params: Promise.resolve({ id: made.json.transfer._id }) }));
        expect(res.status, JSON.stringify(res.json)).toBe(200);
      }
    };
    const bill = (item: any, qty: number, price: number, poReference: string, extra = {}, approve = approvedBill) => approve(T, partnerId, {
      poReference, invoiceLines: [{ productId: String(item._id), name: item.header.name, quantity: qty, priceUnit: price, priceSubtotal: qty * price, accountId: String(account.default_expense._id) }],
      amountUntaxed: qty * price, amountTax: 0, amountTotal: qty * price, ...extra,
    });
    const post = async (id: string) => {
      const res = await patchBill(id, { state: "posted" });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      return Invoice.findById(id).lean<any>();
    };

    // Received at ₹100, billed in two parts at ₹99 and ₹100: GRNI ends at zero, only the price difference stays in expense.
    const steel = await product("Steel", 100);
    await order("PO-S1-1", steel, 10, 100);
    await move("incoming", steel, 10, "PO-S1-1");
    expect([await balance("inventory"), await balance("grni")]).toEqual([1_000, -1_000]);
    const one = await post(await bill(steel, 4, 99, "PO-S1-1"));
    expect(one.invoiceLines[0]).toMatchObject({ grniClearedMinor: 40_000, grniClearedQty: 4 });
    expect([await balance("grni"), await balance("default_expense")]).toEqual([-600, -4]);
    // The screen sends the whole bill back when posting: what was cleared must survive that.
    const second = await bill(steel, 6, 100, "PO-S1-1", {}, oldApprovedBill);
    const { json: echo } = await patchBill(second, {});
    expect((await patchBill(second, { ...echo.item, state: "posted" })).status).toBe(200);
    expect((await Invoice.findById(second).lean<any>()).invoiceLines[0].grniClearedMinor).toBe(60_000);
    expect([await balance("grni"), await balance("ap_control")]).toEqual([0, -996]);
    await move("outgoing", steel, 10);
    expect([await balance("inventory"), await balance("cogs"), await balance("default_expense")]).toEqual([0, 1_000, -4]);

    // More billed than received so far: only the received part clears. USD bills clear the rupee value.
    const copper = await product("Copper", 84);
    await order("PO-S1-2", copper, 10, 1);
    await move("incoming", copper, 6, "PO-S1-2");
    await post(await bill(copper, 10, 1, "PO-S1-2", { currencyId: "USD", exchangeRate: 85 }));
    expect([await balance("grni"), await balance("default_expense")]).toEqual([0, 850 - 504 - 4]);

    // Two bills posting at once on one order clear it once.
    const tin = await product("Tin", 50);
    await order("PO-S1-3", tin, 20, 50);
    await move("incoming", tin, 10, "PO-S1-3");
    const pair = [await bill(tin, 10, 50, "PO-S1-3", {}, oldApprovedBill), await bill(tin, 10, 50, "PO-S1-3", {}, oldApprovedBill)];
    await Promise.all(pair.map(post));
    expect(await balance("grni")).toBe(0);

    // A receipt without a cost books nothing (old behaviour), so its bill stays on the line's account.
    const free = await product("No cost", 0);
    await order("PO-S1-4", free, 5, 20);
    const moves = await StockMove.countDocuments({ tenantId: T });
    await move("incoming", free, 5, "PO-S1-4");
    expect(await StockMove.countDocuments({ tenantId: T })).toBe(moves);
    const before = await balance("default_expense");
    const plain = await post(await bill(free, 5, 20, "PO-S1-4"));
    expect(plain.invoiceLines[0].grniClearedMinor).toBeUndefined();
    expect([await balance("grni"), (await balance("default_expense")) - before]).toEqual([0, 100]);
  }, 120_000);
});
