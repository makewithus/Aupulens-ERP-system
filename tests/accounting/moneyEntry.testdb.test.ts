/**
 * JRN-05/07 (§61.12.7) through the real routes: one entry per payment, oldest first, the rest an advance (EXP-AT-024),
 * a journal recorded as a payment (EXP-AT-025), foreign currency, locks, rollback, roles and tenants.
 * Real disposable MongoDB (replica set); skipped unless QA_RUN_DB_TESTS=1.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

const T = `jrn05-${Date.now().toString(36)}`;
const OTHER = `${T}-other`;
const USER = new mongoose.Types.ObjectId().toString();
let user: any = null;
vi.mock("@/auth", () => ({ auth: vi.fn(async () => (user ? { user } : null)) }));

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import TransactionLock from "@/models/finance/TransactionLock";
import Customer from "@/models/sales/Customer";
import Payment from "@/models/sales/Payment";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Vendor from "@/models/admin/Vendor";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { POST as moneyRoute } from "@/app/api/finance/money-entries/route";
import { POST as createJournal } from "@/app/api/finance/journal-entries/route";
import { PATCH as patchJournal } from "@/app/api/finance/journal-entries/[id]/route";
import { makeRequest } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const finance = { id: USER, tenantId: T, role: "finance", name: "Asha" };
const oid = () => new mongoose.Types.ObjectId().toString();
const call = async (body: object, key?: string) => {
  const res = await (moneyRoute as any)(makeRequest("http://localhost/api/finance/money-entries", { method: "POST", headers: key ? { "Idempotency-Key": key } : {}, body: JSON.stringify(body) }), undefined);
  return { status: res.status as number, json: await res.json() };
};
const preview = (body: object) => call({ ...body, mode: "preview" });
const post = (body: object, key = oid()) => call({ ...body, mode: "post" }, key);

describe.skipIf(!run)("JRN-05/07 money entries", () => {
  let bank = "", bank2 = "", capital = "", payables = "";
  const byClass = async (accountClass: string) => (await Account.findOne({ tenantId: T, accountClass, isPosting: { $ne: false } }).lean<any>());
  const vendor = async (name: string) => String((await Vendor.create({ tenantId: T, createdBy: USER, name, category: "Goods" } as any))._id);
  const customer = async (name: string) => String((await Customer.create({ tenantId: T, createdBy: USER, header: { name } } as any))._id);
  const bill = (partnerId: string, name: string, day: string, total: number, extra: object = {}) =>
    Invoice.create({ tenantId: T, name, partnerId, moveType: "in_invoice", state: "posted", invoiceDate: new Date(day), dueDate: new Date(day), poMatchStatus: "matched",
      invoiceLines: [{ name: "Goods", quantity: 1, priceUnit: total, priceSubtotal: total }], amountUntaxed: total, amountTax: 0, amountTotal: total, amountResidual: total, paymentState: "not_paid", ...extra } as any);
  const left = async (doc: any) => (await Invoice.findById(doc._id).lean<any>()).amountResidual;
  const count = () => JournalEntry.countDocuments({ tenantId: T });
  /** The journal's lines as [class, debit, credit, party]. */
  const linesOf = async (id: string) => {
    const j = await JournalEntry.findById(id).lean<any>();
    const accounts = new Map((await Account.find({ tenantId: T }, "accountClass").lean<any[]>()).map((a) => [String(a._id), a.accountClass]));
    return j.lineIds.map((l: any) => [accounts.get(String(l.accountId)), l.debit, l.credit, l.partnerId ? String(l.partnerId) : ""]);
  };
  const pay = (to: string, amountMinor: number, extra: object = {}) => ({ kind: "payment_made", bankAccountId: bank, party: { type: "vendor", id: to }, amountMinor, date: "2026-12-20", ...extra });

  beforeAll(async () => {
    user = finance;
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await applyStartingChart({ tenantId: T, createdBy: USER, rows: inStartingChart(["ind-as"]) });
    await Promise.all([JournalEntry.init(), Payment.init(), Invoice.init()]);
    bank = String((await byClass("bank"))._id);
    bank2 = String((await Account.create({ tenantId: T, accountName: "Second bank", accountClass: "bank", account_type: "asset_cash" }))._id);
    capital = String((await Account.create({ tenantId: T, accountName: "Owner capital", accountClass: "share_capital", account_type: "equity" }))._id);
    payables = String((await byClass("trade_payable"))._id);
  }, 90_000);
  afterEach(() => {
    user = finance;
    vi.restoreAllMocks();
  });

  it("EXP-AT-024: ₹1,00,000 settles the older bill, leaves ₹18,000 on the next, in one entry; the rest of a later payment is an advance", async () => {
    const v = await vendor("Sharma Traders");
    const second = await bill(v, "BILL-B", "2026-12-05", 47200);
    const first = await bill(v, "BILL-A", "2026-12-01", 70800);
    const before = await count();

    const shown = await preview(pay(v, 1_00_000_00));
    expect(shown.status, JSON.stringify(shown.json)).toBe(200);
    expect(shown.json.items.map((i: any) => [i.number, i.appliedMinor])).toEqual([["BILL-A", 70_800_00], ["BILL-B", 29_200_00]]);
    expect(shown.json.balances.map((b: any) => b.afterMinor - b.beforeMinor).sort((a: number, b: number) => a - b)).toEqual([-1_00_000_00, 1_00_000_00]);
    expect(await count()).toBe(before);
    expect(await left(first)).toBe(70800);

    const key = oid();
    const done = await post(pay(v, 1_00_000_00), key);
    expect(done.status, JSON.stringify(done.json)).toBe(201);
    expect(await count()).toBe(before + 1);
    expect([await left(first), await left(second)]).toEqual([0, 18000]);
    const lines = await linesOf(done.json.journalId);
    expect(lines.filter((l: any) => l[0] === "trade_payable").reduce((s: number, l: any) => s + l[1], 0)).toBe(100000);
    expect(lines.filter((l: any) => l[0] === "bank")).toEqual([["bank", 0, 100000, v]]);

    // A repeated click returns the same entry; the same key for other money is refused.
    expect((await post(pay(v, 1_00_000_00), key)).json).toMatchObject({ journalId: done.json.journalId, replayed: true });
    expect((await post(pay(v, 5_00), key)).status).toBe(409);
    expect(await count()).toBe(before + 1);
    expect(await left(second)).toBe(18000);

    // Stale or excessive amounts are refused, not trimmed.
    expect((await post(pay(v, 50_000_00, { allocations: [{ id: String(first._id), amountMinor: 1_00 }] }))).status).toBe(409);
    expect((await post(pay(v, 1_000_00, { allocations: [{ id: String(second._id), amountMinor: 2_000_00 }] }))).status).toBe(400);

    const over = await post(pay(v, 20_000_00));
    expect(over.status, JSON.stringify(over.json)).toBe(201);
    expect(await left(second)).toBe(0);
    expect(await linesOf(over.json.journalId)).toEqual([["trade_payable", 18000, 0, v], ["advance_to_supplier", 2000, 0, v], ["bank", 0, 20000, v]]);
  });

  it("EXP-AT-025: a draft journal recorded as a payment leaves one payment against the bill and no separate journal", async () => {
    const v = await vendor("Draft Vendor");
    const b = await bill(v, "BILL-D", "2026-12-02", 5000);
    const draft = async (extra: object = {}) => (await (await createJournal(makeRequest("http://localhost/x", { method: "POST", body: JSON.stringify({
      header: { date: "2026-12-20", journalType: "general" }, status: "draft", ...extra,
      lineIds: [{ accountId: payables, partnerId: v, debit: 5000, credit: 0 }, { accountId: bank, debit: 0, credit: 5000 }],
    }) }))).json())._id;

    const waiting = await draft({ approvalRequired: true });
    const refused = await post(pay(v, 5_000_00, { replacesJournalId: waiting }));
    expect(refused.status).toBe(409);
    expect(await JournalEntry.countDocuments({ _id: waiting })).toBe(1);
    expect(await left(b)).toBe(5000);

    const id = await draft();
    const before = await count();
    const done = await post(pay(v, 5_000_00, { replacesJournalId: id }));
    expect(done.status, JSON.stringify(done.json)).toBe(201);
    expect(await JournalEntry.countDocuments({ _id: id })).toBe(0);
    expect(await count()).toBe(before);
    expect(await left(b)).toBe(0);
  });

  it("a draft may be saved unbalanced, and cannot be posted", async () => {
    const lineIds = [{ accountId: bank, debit: 100, credit: 0 }, { accountId: bank2, debit: 0, credit: 60 }];
    const send = (status: string) => createJournal(makeRequest("http://localhost/x", { method: "POST", body: JSON.stringify({ header: { date: "2026-12-20", journalType: "general" }, status, lineIds }) }));
    expect((await send("posted")).status).toBe(400);
    const saved = await send("draft");
    expect(saved.status).toBe(200);
    const id = (await saved.json())._id;
    const attempt = await patchJournal(makeRequest("http://localhost/x", { method: "PATCH", body: JSON.stringify({ status: "posted" }) }), { params: Promise.resolve({ id: String(id) }) });
    expect([400, 422]).toContain(attempt.status);
    expect((await JournalEntry.findById(id).lean<any>()).status).toBe("draft");
  });

  it("foreign bill: the rate is always typed, the exchange difference has its own line, other currencies are left alone", async () => {
    const v = await vendor("Dollar Vendor");
    const usd = await bill(v, "USD-B", "2026-12-01", 100, { currencyId: "USD", exchangeRate: 80 });
    const inr = await bill(v, "INR-B", "2026-11-01", 100);
    expect((await post(pay(v, 100_00, { currencyId: "USD" }))).status).toBe(400);
    const done = await post(pay(v, 100_00, { currencyId: "USD", exchangeRate: "85" }));
    expect(done.status, JSON.stringify(done.json)).toBe(201);
    const lines = await linesOf(done.json.journalId);
    expect(lines[0]).toEqual(["trade_payable", 8000, 0, v]);
    expect(lines.at(-1)).toEqual(["bank", 0, 8500, v]);
    expect(lines.slice(1, -1).reduce((s: number, l: any) => s + l[1] - l[2], 0)).toBe(500);
    expect([await left(usd), await left(inr)]).toEqual([0, 100]);
  });

  it("customer receipt: money plus TDS settles the invoice and the rest is an advance on the Payment record", async () => {
    const c = await customer("Acme");
    const { insertedId } = await SalesInvoice.collection.insertOne({ tenantId: T, customerId: new mongoose.Types.ObjectId(c), number: "INV-1", status: "saved", totalAmount: 1000, taxableAmount: 1000, currencyId: "INR", payments: [], invoiceDate: new Date("2026-12-01"), dueDate: new Date("2026-12-31") } as any);
    const body = { kind: "payment_received", bankAccountId: bank, party: { type: "customer", id: c }, amountMinor: 1_000_00, tdsMinor: 100_00, date: "2026-12-20" };
    const shown = await preview(body);
    expect(shown.json).toMatchObject({ advanceMinor: 100_00, items: [{ number: "INV-1", appliedMinor: 1_000_00 }] });
    const done = await post(body);
    expect(done.status, JSON.stringify(done.json)).toBe(201);
    const posted = await linesOf(done.json.journalId);
    expect(posted.map((l: any) => [l[1] * 100, l[2] * 100])).toEqual(shown.json.lines.map((l: any) => [l.debitMinor, l.creditMinor]));
    expect(posted.find((l: any) => l[0] === "bank")![1]).toBe(1000);
    expect(await Payment.findOne({ tenantId: T, customerId: c }).lean()).toMatchObject({ amountReceived: 1000, tdsAmount: 100, unusedAmount: 100, paymentNumber: done.json.paymentNumber });
    expect((await SalesInvoice.findById(insertedId).lean<any>()).payments.reduce((s: number, p: any) => s + p.amount, 0)).toBe(1000);
  });

  it("transfer posts between two own accounts; capital is sent to the journal; a transfer to the same account is refused", async () => {
    const move = { kind: "bank_transfer", bankAccountId: bank, toAccountId: bank2, amountMinor: 250_50, date: "2026-12-20" };
    const done = await post(move);
    expect(done.status, JSON.stringify(done.json)).toBe(201);
    expect(await linesOf(done.json.journalId)).toEqual([["bank", 250.5, 0, ""], ["bank", 0, 250.5, ""]]);
    expect((await post({ ...move, toAccountId: bank })).status).toBe(400);
    const owner = await post({ kind: "payment_received", bankAccountId: bank, party: { type: "account", id: capital }, amountMinor: 100, date: "2026-12-20" });
    expect(owner).toMatchObject({ status: 400, json: { error: expect.stringMatching(/as a Journal/) } });
  });

  it("a locked period refuses the preview and the post with 403 and writes nothing", async () => {
    const v = await vendor("Locked Vendor");
    const b = await bill(v, "BILL-L", "2026-10-01", 500);
    await TransactionLock.create({ tenantId: T, module: "purchases", isLocked: true, lockedUpToDate: new Date("2026-10-31"), createdBy: USER } as any);
    const before = await count();
    for (const send of [preview, post]) expect((await send(pay(v, 500_00, { date: "2026-10-15" }))).status).toBe(403);
    expect([await count(), await left(b)]).toEqual([before, 500]);
  });

  it("a failure on the second bill undoes the journal, the first bill and the replaced draft's removal", async () => {
    const v = await vendor("Rollback Vendor");
    const bills = [await bill(v, "R-1", "2026-12-01", 300), await bill(v, "R-2", "2026-12-02", 300)];
    const draft = (await (await createJournal(makeRequest("http://localhost/x", { method: "POST", body: JSON.stringify({ header: { date: "2026-12-20", journalType: "general" }, status: "draft", lineIds: [{ accountId: payables, partnerId: v, debit: 600, credit: 0 }, { accountId: bank, debit: 0, credit: 600 }] }) }))).json())._id;
    const before = await count();
    const save = Invoice.prototype.save;
    let saves = 0;
    vi.spyOn(Invoice.prototype, "save").mockImplementation(function (this: any, ...args: any[]) {
      return ++saves === 2 ? Promise.reject(new Error("simulated save failure")) : save.apply(this, args as any);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await post(pay(v, 600_00, { replacesJournalId: draft }))).status).toBe(500);
    expect(saves).toBe(2);
    expect([await count(), await left(bills[0]), await left(bills[1])]).toEqual([before, 300, 300]);
    expect(await JournalEntry.countDocuments({ _id: draft })).toBe(1);
  });

  it("two people paying the same bill at once settle it once", async () => {
    const v = await vendor("Race Vendor");
    const b = await bill(v, "RACE", "2026-12-01", 400);
    const allocations = [{ id: String(b._id), amountMinor: 400_00 }];
    const both = await Promise.all([post(pay(v, 400_00, { allocations })), post(pay(v, 400_00, { allocations }))]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await left(b)).toBe(0);
  });

  it("needs a session, a finance role, an Idempotency-Key and records of the same company", async () => {
    const v = await vendor("Own Vendor");
    const foreign = String((await Vendor.create({ tenantId: OTHER, createdBy: USER, name: "Not Ours", category: "Goods" } as any))._id);
    const foreignBank = String((await Account.create({ tenantId: OTHER, accountName: "Their bank", accountClass: "bank", account_type: "asset_cash" }))._id);
    const before = await count();
    expect((await post(pay(foreign, 100))).status).toBe(422);
    expect((await post(pay(v, 100, { bankAccountId: foreignBank }))).status).toBe(422);
    expect((await call({ ...pay(v, 100), mode: "post" })).status).toBe(400);
    for (const amountMinor of [0, -5, 1.5, "100"]) expect((await post(pay(v, amountMinor as number))).status).toBe(400);
    user = { ...finance, role: "sales" };
    expect((await post(pay(v, 100))).status).toBe(403);
    user = null;
    expect((await post(pay(v, 100))).status).toBe(401);
    expect(await count()).toBe(before);
  });
});
