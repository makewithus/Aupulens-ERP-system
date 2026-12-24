/**
 * JRN-08, EXP-AT-029/030 (§61.12.8): approving or completing a document posts its one journal in the same transaction,
 * linked both ways; a locked period saves neither. Real routes and kernel, only auth is mocked, every agent stopped.
 * DB: disposable local replica set only (QA_DISPOSABLE_MONGO_PORT=27183 QA_RUN_DB_TESTS=1).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

let user: { id: string; tenantId: string; role: string; name: string; email: string };
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user })) }));

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import KillSwitch from "@/models/ai/KillSwitch";
import Organization from "@/models/admin/Organization";
import User from "@/models/auth/User";
import Account from "@/models/finance/Account";
import BankingRule from "@/models/finance/BankingRule";
import BankStatement from "@/models/finance/BankStatement";
import Expense from "@/models/finance/Expense";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import TransactionLock from "@/models/finance/TransactionLock";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import Product from "@/models/inventory/Product";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import Warehouse from "@/models/inventory/Warehouse";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createDocument, transition } from "@/lib/kernel";
import { POST as createBill } from "@/app/api/finance/bills/route";
import { PATCH as patchBill } from "@/app/api/finance/bills/[id]/route";
import { PATCH as patchExpense } from "@/app/api/finance/expenses/[id]/route";
import { POST as importStatement } from "@/app/api/finance/bank/import/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const RUN = Date.now().toString(36);
const [MAKER, CHECKER] = [new mongoose.Types.ObjectId().toString(), new mongoose.Types.ObjectId().toString()];
const DAY = "2026-11-10";

const as = (T: string, id: string) => (user = { id, tenantId: T, role: "finance", name: "U", email: "u@example.test" });
const req = (body: unknown, method = "PATCH") => new Request("http://localhost/x", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) as any;
const params = (id: unknown) => ({ params: Promise.resolve({ id: String(id) }) });
const read = async (res: Response) => ({ status: res.status, json: await res.json() });
const journals = (T: string) => JournalEntry.find({ tenantId: T }).sort({ createdAt: 1 }).lean<any[]>();
const lock = (T: string, module: string) => TransactionLock.create({ tenantId: T, module, isLocked: true, lockedUpToDate: new Date("2026-11-30"), createdBy: MAKER } as any);
const balanced = (j: any) => {
  expect(j.status).toBe("posted");
  expect(j.lineIds.reduce((n: number, l: any) => n + Math.round(l.debit * 100) - Math.round(l.credit * 100), 0)).toBe(0);
};

/** A new company with every agent stopped. */
async function company(tag: string) {
  const T = `t-jrn8-${tag}-${RUN}`;
  await Organization.create({ name: T, subdomain: T, ownerUserId: MAKER, settings: { kernel: { inventory: { enabled: true } } } });
  await applyStartingChart({ tenantId: T, createdBy: MAKER, rows: inStartingChart(["trading"]) });
  await KillSwitch.collection.insertOne({ tenantId: T, scope: "tenant", targetKey: "*", active: true, reason: "AI off" } as any);
  as(T, MAKER);
  return T;
}
async function pendingBill(T: string, amount = 1000) {
  as(T, MAKER);
  const partner = await Customer.create({ tenantId: T, header: { name: "Supplier", is_company: true }, createdBy: MAKER } as any);
  const made = await read(await createBill(req({
    partnerId: partner._id, poMatchStatus: "matched", invoiceDate: DAY, dueDate: DAY, amountUntaxed: amount, amountTax: 0, amountTotal: amount,
    invoiceLines: [{ name: "Service", quantity: 1, priceUnit: amount, priceSubtotal: amount, accountId: (await getRoleAccount(T, "default_expense"))._id }],
  }, "POST")));
  expect(made.status, JSON.stringify(made.json)).toBe(200);
  const id = made.json.item._id as string;
  expect((await patchBill(req({ state: "pending_approval" }), params(id))).status).toBe(200);
  as(T, CHECKER);
  return id;
}

describe.skipIf(!run)("JRN-08 documents post their own journal", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([JournalEntry, Account, Invoice, Expense, BankStatement].map((m: any) => m.init()));
    await ensureDefaultPostingRules();
  }, 120_000);
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }, 60_000);

  it("a vendor bill: one approval posts one linked journal, even twice at once; its payment is linked; a paid bill can't be cancelled", async () => {
    const T = await company("bill");
    const id = await pendingBill(T);
    const both = await Promise.all([1, 2].map(async () => read(await patchBill(req({ state: "approved" }), params(id)))));
    expect(both.map((r) => r.status).filter((s) => s === 200).length).toBeGreaterThan(0);
    expect(both.every((r) => [200, 409].includes(r.status)), JSON.stringify(both.map((r) => r.json))).toBe(true);
    const [journal, ...more] = await journals(T);
    expect(more).toHaveLength(0);
    balanced(journal);
    const bill = await Invoice.findById(id).lean<any>();
    expect(bill).toMatchObject({ state: "posted", amountResidual: 1000 });
    expect(String(bill.approvedBy)).toBe(CHECKER);
    expect(String(bill.journalId)).toBe(String(journal._id));
    expect(journal.lineIds.every((l: any) => String(l.sourceId) === id)).toBe(true);

    const bank = await getRoleAccount(T, "bank");
    expect((await patchBill(req({ paymentAmount: 400, paidDate: DAY, paymentAccountId: String(bank._id) }), params(id))).status).toBe(200);
    const paid = await Invoice.findById(id).lean<any>();
    expect(paid.paymentJournalIds.map(String)).toEqual([String((await journals(T))[1]._id)]);
    expect((await patchBill(req({ state: "cancelled" }), params(id))).status).toBe(409);
    expect(await journals(T)).toHaveLength(2);
  }, 60_000);

  it("a vendor bill: a locked period saves neither the approval nor a journal; cancelling an unpaid bill reverses its journal once", async () => {
    const T = await company("bill2");
    const id = await pendingBill(T);
    const locked = await lock(T, "purchases");
    const refused = await read(await patchBill(req({ state: "approved" }), params(id)));
    expect(refused.status).toBe(403);
    expect(refused.json.error).toMatch(/locked/i);
    expect(await Invoice.findById(id).lean()).toMatchObject({ state: "pending_approval" });
    expect(await journals(T)).toHaveLength(0);

    await TransactionLock.deleteOne({ _id: locked._id });
    expect((await patchBill(req({ state: "approved" }), params(id))).status).toBe(200);
    const cancels = await Promise.all([1, 2].map(async () => (await patchBill(req({ state: "cancelled" }), params(id))).status));
    expect(cancels.filter((s) => s === 200).length).toBeGreaterThan(0);
    const [original, reversal, ...more] = await journals(T);
    expect(more).toHaveLength(0);
    expect(original).toMatchObject({ isReversed: true });
    expect(String(original.reversalEntryId)).toBe(String(reversal._id));
    expect(await Invoice.findById(id).lean()).toMatchObject({ state: "cancelled", amountResidual: 0 });
  }, 60_000);

  it("an expense: approving posts it, a missing GST state leaves it submitted, cancelling reverses it", async () => {
    const T = await company("exp");
    const employee = await User.create({ tenantId: T, name: "Claimant", email: `c@${T}.test`, password: "Password123!", phone: "9876543210", role: "finance" } as any);
    const claim = async (over: object = {}) => Expense.create({
      tenantId: T, description: "Hotel", category: "travel", total: 1000, taxAmount: 0, paidBy: "employee", employeeId: employee._id, expenseDate: new Date(DAY),
      accountId: (await getRoleAccount(T, "default_expense"))._id, status: "submitted", ...over,
    } as any);
    const patch = async (id: unknown, status: string) => read(await patchExpense(req({ status }), params(id)));

    const noState = await claim({ taxAmount: 100 });
    expect(await patch(noState._id, "approved")).toMatchObject({ status: 400, json: { code: "GST_STATE_REQUIRED" } });
    expect(await Expense.findById(noState._id).lean()).toMatchObject({ status: "submitted" });
    expect(await journals(T)).toHaveLength(0);

    const e = await claim();
    expect(await patch(e._id, "approved")).toMatchObject({ status: 200, json: { expense: { status: "posted" } } });
    const [journal, ...more] = await journals(T);
    expect(more).toHaveLength(0);
    balanced(journal);
    expect(journal.source).toMatchObject({ module: "expenses", docId: String(e._id) });
    expect(String((await Expense.findById(e._id).lean<any>()).journalEntryId)).toBe(String(journal._id));

    expect(await patch(e._id, "cancelled")).toMatchObject({ status: 200, json: { expense: { status: "cancelled" } } });
    expect((await journals(T)).map((j) => Boolean(j.isReversed))).toEqual([true, false]);
    expect((await patch(e._id, "cancelled")).status).toBe(400);
  }, 60_000);

  it("a goods receipt in a locked purchases period saves neither the receipt nor a journal; unlocked, it posts one linked journal", async () => {
    const T = await company("grn");
    const actor = { kind: "user" as const, id: MAKER, role: "admin" };
    const wh = await Warehouse.create({ tenantId: T, name: "Main", warehouseCode: "WH1", createdBy: MAKER } as any);
    const item = await Product.create({ tenantId: T, header: { name: "Coil" }, tab_general_information: { type: "consu", standard_price: 200, list_price: 300, default_code: "C-1" }, createdBy: MAKER } as any);
    const { doc } = await createDocument({
      tenantId: T, docType: "inventory.transfer", actor,
      data: { operation: "receipt", warehouseId: String(wh._id), lines: [{ itemId: String(item._id), qtyDemand: 5, qtyDone: 5, unitCostMinor: 20_000 }] },
    });
    const validate = (key: string) => transition({ tenantId: T, docType: "inventory.transfer", docId: String(doc._id), action: "validate", actor, payload: { doneAt: DAY }, idempotencyKey: `${key}-${RUN}` });

    const locked = await lock(T, "purchases");
    await expect(validate("a")).rejects.toMatchObject({ code: "PERIOD_CLOSED", status: 422, message: expect.stringMatching(/locked/i) });
    expect((await InventoryTransfer.findById(doc._id).lean<any>()).state).not.toBe("done");
    expect(await ValuationLayer.countDocuments({ tenantId: T })).toBe(0);
    expect(await journals(T)).toHaveLength(0);

    // The sales lock is not a receipt's lock.
    await TransactionLock.deleteOne({ _id: locked._id });
    await lock(T, "sales");
    await validate("b");
    const [journal, ...more] = await journals(T);
    expect(more).toHaveLength(0);
    balanced(journal);
    expect(journal.source.docId).toBe(String(doc._id));
    expect(await InventoryTransfer.findById(doc._id).lean()).toMatchObject({ state: "done", journalEntryId: journal._id });
  }, 60_000);

  it("a bank rule posts its line on import with agents off; a suggestion-only rule, a recorded amount and a locked period wait", async () => {
    const T = await company("bank");
    const bank = await getRoleAccount(T, "bank");
    const charges = await getRoleAccount(T, "bank_charges");
    const rule = (ruleName: string, value: string, transactionHandling: string) => BankingRule.create({
      tenantId: T, ruleName, applyTo: "withdrawals", transactionHandling, criteria: [{ field: "Description", operator: "contains", value }], recordAs: "expense", accountId: charges._id, createdBy: MAKER,
    } as any);
    await rule("Charges", "SMS CHARGES", "categorized");
    await rule("Maybe", "MISC", "recognized");
    const upload = async (name: string, lines: Array<[string, number]>) => read(await importStatement(req({
      header: { name, journalId: String(bank._id), date: DAY, balance_start: 1000, balance_end_real: 1000 + lines.reduce((n, l) => n + l[1], 0) },
      lineIds: lines.map(([payment_ref, amount]) => ({ date: DAY, payment_ref, amount, isReconciled: true })),
    }, "POST")));

    const first = await upload("NOV-1", [["SMS CHARGES NOV", -59], ["MISC DEBIT", -20]]);
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(first.json.bankRules).toEqual({ posted: 1, held: [] });
    const [journal, ...more] = await journals(T);
    expect(more).toHaveLength(0);
    balanced(journal);
    const [charged, misc] = (await BankStatement.findById(first.json._id).lean<any>()).lineIds;
    expect(journal.source).toMatchObject({ docId: first.json._id, eventId: String(charged._id) });
    expect(charged).toMatchObject({ isReconciled: true, journalEntryId: journal._id });
    expect(misc.isReconciled).toBe(false);

    // Undo the match: the same money is now recorded and unmatched, so the rule must not book it again.
    await JournalEntry.collection.updateOne({ _id: journal._id }, { $set: { "lineIds.$[].reconciled": false } });
    const second = await upload("NOV-2", [["SMS CHARGES AGAIN", -59]]);
    expect(second.json.bankRules).toMatchObject({ posted: 0, held: [{ reason: expect.stringMatching(/already posted/) }] });

    await lock(T, "banking");
    const third = await upload("NOV-3", [["SMS CHARGES LATE", -61]]);
    expect(third.json.bankRules).toMatchObject({ posted: 0, held: [{ reason: expect.stringMatching(/locked/i) }] });
    expect((await BankStatement.findById(third.json._id).lean<any>()).lineIds[0].isReconciled).toBe(false);
    expect(await journals(T)).toHaveLength(1);
  }, 60_000);

  it("the generic document actions can't mark a bill or an invoice done without its journal", async () => {
    const T = await company("bypass");
    const id = await pendingBill(T);
    const act = (docType: string, docId: string, action: string) =>
      transition({ tenantId: T, docType, docId, action, actor: { kind: "user", id: CHECKER, role: "admin" }, idempotencyKey: `${action}-${docId}` });
    await expect(act("purchase.bill", id, "approve")).rejects.toMatchObject({ code: "GUARD_FAILED", details: { subCode: "USE_POSTING_API" } });
    const { insertedId } = await SalesInvoice.collection.insertOne({ tenantId: T, number: "INV-1", status: "draft", invoiceDate: new Date(DAY) } as any);
    await expect(act("sales.invoice", String(insertedId), "save")).rejects.toMatchObject({ code: "GUARD_FAILED" });
    expect(await Invoice.findById(id).lean()).toMatchObject({ state: "pending_approval" });
    expect((await SalesInvoice.collection.findOne({ _id: insertedId }))!.status).toBe("draft");
  }, 60_000);
});
