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
import Invoice from "@/models/finance/Invoice";
import Customer from "@/models/sales/Customer";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { closeFiscalYear, reopenFiscalYear } from "@/lib/accounting/yearEndClose";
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
async function freshTenant(tag: string) {
  const T = `t-s1-${tag}-${RUN}`;
  await Organization.create({ name: T, subdomain: T, ownerUserId: MAKER, settings: {} });
  await applyStartingChart({ tenantId: T, createdBy: MAKER, rows: inStartingChart(["ind-as"]) });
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
  expect(await patchBill(id, { state: "approved" })).toMatchObject({ status: 200 });
  return id as string;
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
});
