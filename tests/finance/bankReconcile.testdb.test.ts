/**
 * AIN-01 (§68 G5): bank match in one transaction, period lock first, amounts and dates must tie or a
 * stated difference is posted. Real disposable MongoDB (replica set); skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import BankStatement from "@/models/finance/BankStatement";
import TransactionLock from "@/models/finance/TransactionLock";
import AccountingSettings from "@/models/finance/AccountingSettings";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-ain01";
const USER = new mongoose.Types.ObjectId().toString();

describe.skipIf(!run)("bank match (AIN-01)", () => {
  let bank: string, otherBank: string, sales: string, charges: string;
  let route: typeof import("@/app/api/finance/bank/reconcile/route");

  const reconcile = (body: object) => route.PATCH(makeRequest("http://localhost/api/finance/bank/reconcile", { method: "PATCH", body: JSON.stringify(body) }) as any);

  /** A posted receipt of `book` into the bank on `bookDate`, and a statement line of `bankAmount` on `bankDate`. */
  async function pair(
    book: number,
    bankAmount: number,
    bookDate = "2026-12-03",
    bankDate = "2026-12-04",
    account = bank,
    cheques?: { book?: string; bank?: string },
  ) {
    const entry = await createPostedJournalEntry({
      tenantId: T,
      origin: "banking",
      voucherType: "receipt",
      header: { journalType: "bank", date: new Date(bookDate), ...(cheques?.book ? { chequeNumber: cheques.book } : {}) },
      lineIds: [{ accountId: account, debit: book, credit: 0, label: "receipt" }, { accountId: sales, debit: 0, credit: book, label: "receipt" }],
    });
    const statement = await BankStatement.create({
      tenantId: T,
      header: { name: "Dec", journalId: bank },
      lineIds: [{ date: new Date(bankDate), payment_ref: "NEFT 1", amount: bankAmount, ...(cheques?.bank ? { chequeNumber: cheques.bank } : {}) }],
    });
    return { statementId: String(statement._id), lineId: String((statement.lineIds[0] as any)._id), journalEntryId: String(entry._id), journalLineId: String(entry.lineIds[0]._id) };
  }
  const marks = async (ids: Awaited<ReturnType<typeof pair>>) => ({
    bank: (await BankStatement.findById(ids.statementId).lean())!.lineIds[0].isReconciled,
    book: (await JournalEntry.findById(ids.journalEntryId).lean())!.lineIds[0].reconciled,
  });

  beforeAll(async () => {
    await connectDB();
    const mk = async (accountName: string, accountClass: string) => String((await Account.create({ tenantId: T, accountName, accountClass }))._id);
    bank = await mk("Current Account", "bank");
    otherBank = await mk("Savings Account", "bank");
    sales = await mk("Sales", "revenue");
    charges = await mk("Bank Charges", "finance_cost");
    route = await import("@/app/api/finance/bank/reconcile/route");
  });
  afterEach(async () => {
    vi.mocked(auth).mockReset();
    await Promise.all([
      JournalEntry.deleteMany({ tenantId: T }),
      BankStatement.deleteMany({ tenantId: T }),
      TransactionLock.deleteMany({ tenantId: T }),
      AccountingSettings.deleteMany({ tenantId: T }),
    ]);
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });
  const signIn = () => vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "finance" } } as any);

  it("tying amounts and dates: both sides marked", async () => {
    signIn();
    const ids = await pair(1000, 1000);
    const res = await reconcile(ids);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, differenceMinor: 0, adjustmentJournalId: null });
    expect(await marks(ids)).toEqual({ bank: true, book: true });
  });

  it("G5: a locked period is refused before anything is marked", async () => {
    signIn();
    const ids = await pair(1000, 1000, "2026-11-20", "2026-11-21");
    await TransactionLock.create({ tenantId: T, module: "banking", isLocked: true, lockedUpToDate: new Date("2026-11-30"), lockedBy: USER, createdBy: USER });
    expect((await reconcile(ids)).status).toBe(403);
    expect(await marks(ids)).toEqual({ bank: false, book: false });
  });

  it("amounts that differ are refused; with an account and a reason the difference is posted and everything is marked", async () => {
    signIn();
    const ids = await pair(1000, 990); // the bank took ₹10 of charges
    const refused = await reconcile(ids);
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ code: "AMOUNT_MISMATCH", differenceMinor: -1000 });
    expect(await marks(ids)).toEqual({ bank: false, book: false });

    expect((await reconcile({ ...ids, difference: { accountId: charges, reason: "" } })).status).toBe(400);
    const res = await reconcile({ ...ids, difference: { accountId: charges, reason: "Bank charges" } });
    expect(res.status).toBe(200);
    const body = await res.json();
    const adj = (await JournalEntry.findById(body.adjustmentJournalId).lean())!;
    expect(adj).toMatchObject({ status: "posted", origin: "banking" });
    expect(adj.lineIds.map((l: any) => [String(l.accountId), l.debit, l.credit, Boolean(l.reconciled)])).toEqual([
      [bank, 0, 10, true],
      [charges, 10, 0, false],
    ]);
    expect(await marks(ids)).toEqual({ bank: true, book: true });
  });

  it("refuses a date gap, another bank account, a second match and another workspace's records", async () => {
    signIn();
    const late = await pair(500, 500, "2026-12-01", "2026-12-20");
    expect(await (await reconcile(late)).json()).toMatchObject({ code: "DATE_MISMATCH" });
    const wrong = await pair(500, 500, "2026-12-03", "2026-12-04", otherBank);
    expect(await (await reconcile(wrong)).json()).toMatchObject({ code: "ACCOUNT_MISMATCH" });

    const ids = await pair(700, 700);
    expect((await reconcile(ids)).status).toBe(200);
    expect((await reconcile(ids)).status).toBe(409);

    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: "tenant-ain01-other", role: "finance" } } as any);
    expect((await reconcile(ids)).status).toBe(404);
  });

  it("two matches of the same statement line at once: exactly one wins", async () => {
    signIn();
    const ids = await pair(300, 300);
    const second = await createPostedJournalEntry({
      tenantId: T, origin: "banking", voucherType: "receipt", header: { journalType: "bank", date: new Date("2026-12-03") },
      lineIds: [{ accountId: bank, debit: 300, credit: 0, label: "dup" }, { accountId: sales, debit: 0, credit: 300, label: "dup" }],
    });
    const statuses = (await Promise.all([
      reconcile(ids),
      reconcile({ ...ids, journalEntryId: String(second._id), journalLineId: String(second.lineIds[0]._id) }),
    ])).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409]);
  });

  it("cheque match allows up to 90 days when chequeNumber matches, refuses CHEQUE_MISMATCH and >90 days", async () => {
    signIn();
    // Same-day mismatched cheque numbers are refused
    const mismatch = await pair(500, 500, "2026-12-03", "2026-12-03", bank, { book: "004521", bank: "999999" });
    const misRes = await reconcile(mismatch);
    expect(misRes.status).toBe(422);
    expect(await misRes.json()).toMatchObject({ code: "CHEQUE_MISMATCH" });
    expect(await marks(mismatch)).toEqual({ bank: false, book: false });

    // 45 days apart with matching normalized chequeNumber ("004521" === "4521") passes under 90-day window
    const validChq = await pair(1200, 1200, "2026-10-15", "2026-11-29", bank, { book: "004521", bank: "4521" });
    expect((await reconcile(validChq)).status).toBe(200);
    expect(await marks(validChq)).toEqual({ bank: true, book: true });

    // Non-cheque 45 days apart fails under 7-day window
    const nonChq = await pair(1200, 1200, "2026-10-15", "2026-11-29", bank);
    const nonChqRes = await reconcile(nonChq);
    expect(nonChqRes.status).toBe(422);
    expect(await nonChqRes.json()).toMatchObject({ code: "DATE_MISMATCH", allowedDays: 7 });

    // Stale cheque (91 days apart) fails under 90-day window
    const staleChq = await pair(1200, 1200, "2026-09-01", "2026-12-01", bank, { book: "4522", bank: "4522" });
    const staleRes = await reconcile(staleChq);
    expect(staleRes.status).toBe(422);
    expect(await staleRes.json()).toMatchObject({ code: "DATE_MISMATCH", allowedDays: 90, isChequeMatch: true });
  });

  it("per-company banking windows in AccountingSettings override 7/90 defaults", async () => {
    signIn();
    await AccountingSettings.create({ tenantId: T, banking: { matchDateWindowDays: 14, chequeClearingWindowDays: 30 } });

    // 10 days apart non-cheque succeeds with regular window=14
    const wideRegular = await pair(800, 800, "2026-11-20", "2026-11-30");
    expect((await reconcile(wideRegular)).status).toBe(200);

    // 40 days apart cheque fails with cheque window=30
    const strictChq = await pair(800, 800, "2026-10-15", "2026-11-24", bank, { book: "8801", bank: "8801" });
    const res = await reconcile(strictChq);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "DATE_MISMATCH", allowedDays: 30 });
  });
});
