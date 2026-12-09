import { describe, expect, it, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import Counter from "@/models/shared/Counter";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import Organization from "@/models/admin/Organization";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { buildPostedJournalReport } from "@/lib/accounting/reports";
import { GET } from "@/app/api/finance/accounting/accounts/balances/route";
import { DOCUMENT_STATUS, VOUCHER_TYPE } from "@/lib/constants/statuses";
import { makeRequest, mockSession } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-coa06-balances";
const T_LEGACY = "tenant-coa06-legacy";
const USER = new mongoose.Types.ObjectId().toString();

async function clean() {
  await Promise.all([
    Account.deleteMany({ tenantId: { $in: [T, T_LEGACY] } }),
    Counter.deleteMany({ tenantId: { $in: [T, T_LEGACY] } }),
    JournalEntry.deleteMany({ tenantId: { $in: [T, T_LEGACY] } }),
    JournalLine.deleteMany({ tenantId: { $in: [T, T_LEGACY] } }),
    LedgerBalance.deleteMany({ tenantId: { $in: [T, T_LEGACY] } }),
    Organization.deleteMany({ subdomain: { $in: [T, T_LEGACY] } }),
  ]);
}

const toMinor = (v: number) => Math.round((Number(v) || 0) * 100);

describe.skipIf(!run)("COA-06: Accounts balances API (ledger_balances + CT-06)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([Account.init(), JournalEntry.init(), JournalLine.init(), LedgerBalance.init()]);
    await clean();
  });

  afterEach(async () => {
    vi.mocked(auth).mockReset();
    await clean();
  });

  afterAll(async () => {
    await clean();
    await mongoose.connection.close();
  });

  it("returns 401 when unauthenticated", async () => {
    vi.mocked(auth).mockResolvedValue(null as any);
    const res = await GET(makeRequest("http://localhost/api/finance/accounting/accounts/balances"));
    expect(res.status).toBe(401);
  });

  it("CT-06: FY 2026-27 opening, debits, credits, and closing match Trial Balance to the paisa", async () => {
    vi.mocked(auth).mockResolvedValue(mockSession(T, USER) as any);
    // D13: a workspace created after the cut-over reads the ledger store.
    await Organization.create({ name: "CT-06 Org", subdomain: T, ownerUserId: USER, settings: { ledger: { v2: { reports: true } } } });
    await applyStartingChart({ tenantId: T, createdBy: USER, rows: inStartingChart(["trading"]) });
    const cash = await getRoleAccount(T, "cash");
    const bank = await getRoleAccount(T, "bank");
    const ar = await getRoleAccount(T, "ar_control");
    const revenue = await getRoleAccount(T, "default_revenue");
    const rent = await Account.findOne({ tenantId: T, code: "610310" }).lean<any>();
    const capital = await Account.findOne({ tenantId: T, code: "310110" }).lean<any>();

    // Prior-FY 2025-26 entry (2026-03-20 IST) -> creates non-zero FY 2026-27 opening balance
    await createPostedJournalEntry({
      tenantId: T,
      origin: "manual",
      voucherType: "journal",
      createdBy: USER,
      header: { journalType: "general", date: new Date("2026-03-20T06:00:00.000Z") },
      lineIds: [
        { accountId: bank._id, debit: 50000.5, credit: 0 },
        { accountId: capital._id, debit: 0, credit: 50000.5 },
      ],
    }, null, { emitEvent: false });

    // FY 2026-27 postings with paise fractions (.33 / .67 / .25)
    await createPostedJournalEntry({
      tenantId: T,
      origin: "sales",
      voucherType: "sales",
      createdBy: USER,
      header: { journalType: "sale", date: new Date("2026-04-15T06:00:00.000Z") },
      lineIds: [
        { accountId: ar._id, debit: 1234.67, credit: 0 },
        { accountId: revenue._id, debit: 0, credit: 1234.67 },
      ],
    }, null, { emitEvent: false });

    await createPostedJournalEntry({
      tenantId: T,
      origin: "banking",
      voucherType: "receipt",
      createdBy: USER,
      header: { journalType: "bank", date: new Date("2026-05-10T06:00:00.000Z") },
      lineIds: [
        { accountId: bank._id, debit: 1000.33, credit: 0 },
        { accountId: ar._id, debit: 0, credit: 1000.33 },
      ],
    }, null, { emitEvent: false });

    await createPostedJournalEntry({
      tenantId: T,
      origin: "manual",
      voucherType: "journal",
      createdBy: USER,
      header: { journalType: "general", date: new Date("2027-02-28T06:00:00.000Z") },
      lineIds: [
        { accountId: rent._id, debit: 750.25, credit: 0 },
        { accountId: cash._id, debit: 0, credit: 750.25 },
      ],
    }, null, { emitEvent: false });

    // 1. Call balances API for FY 2026-27
    const res = await GET(
      makeRequest("http://localhost/api/finance/accounting/accounts/balances?fiscalYear=2026-27"),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.source).toBe("ledger_balances");
    expect(body.range).toMatchObject({ fiscalYear: "2026-27", from: "2026-04-01", to: "2027-03-31" });
    expect(body.totals.openingNetMinor).toBe(0);
    expect(body.totals.closingNetMinor).toBe(0);
    expect(body.totals.balanced).toBe(true);

    // 2. Compare FY 2026-27 movement & cumulative closing vs buildPostedJournalReport to the paisa
    const fyTb = await buildPostedJournalReport({
      tenantId: T,
      startDate: new Date("2026-03-31T18:30:00.000Z"),
      endDate: new Date("2027-03-31T00:00:00.000Z"),
      endDateTimeZone: "Asia/Kolkata",
    });
    const cumulativeTb = await buildPostedJournalReport({
      tenantId: T,
      endDate: new Date("2027-03-31T00:00:00.000Z"),
      endDateTimeZone: "Asia/Kolkata",
    });

    const collectTbById = (tb: Awaited<ReturnType<typeof buildPostedJournalReport>>) => {
      const m = new Map<string, { debitMinor: number; creditMinor: number }>();
      for (const grp of ["asset", "liability", "equity", "income", "expense", "off_balance"] as const) {
        for (const acc of Object.values(tb[grp].accounts)) {
          m.set(acc.id, { debitMinor: toMinor(acc.debit), creditMinor: toMinor(acc.credit) });
        }
      }
      return m;
    };

    const fyMap = collectTbById(fyTb);
    const cumMap = collectTbById(cumulativeTb);

    for (const row of body.accounts as Array<any>) {
      const fyRow = fyMap.get(row.id) ?? { debitMinor: 0, creditMinor: 0 };
      const cumRow = cumMap.get(row.id) ?? { debitMinor: 0, creditMinor: 0 };
      expect(row.debitMinor, `account ${row.code} period debit`).toBe(fyRow.debitMinor);
      expect(row.creditMinor, `account ${row.code} period credit`).toBe(fyRow.creditMinor);
      expect(row.closingMinor, `account ${row.code} closing`).toBe(cumRow.debitMinor - cumRow.creditMinor);
    }

    // Spot check Bank opening & closing
    const bankRow = body.accounts.find((r: any) => r.id === String(bank._id));
    expect(bankRow).toMatchObject({
      openingMinor: 5000050,
      debitMinor: 100033,
      creditMinor: 0,
      closingMinor: 5100083,
      openingSide: "Dr",
      closingSide: "Dr",
    });

    // 3. Mid-month custom slice uses journal_lines cleanly
    const sliceRes = await GET(
      makeRequest("http://localhost/api/finance/accounting/accounts/balances?from=2026-05-01&to=2026-05-15&hideZero=1"),
    );
    expect(sliceRes.status).toBe(200);
    const slice = await sliceRes.json();
    expect(slice.source).toBe("journal_lines");
    const arSlice = slice.accounts.find((r: any) => r.id === String(ar._id));
    expect(arSlice).toMatchObject({
      openingMinor: 123467,
      debitMinor: 0,
      creditMinor: 100033,
      closingMinor: 23434,
    });
  });

  it("falls back seamlessly to indexed JournalEntry.lineIds.accountId when ledger_balances is not backfilled", async () => {
    vi.mocked(auth).mockResolvedValue(mockSession(T_LEGACY, USER) as any);
    const cash = await Account.create({ tenantId: T_LEGACY, code: "111110", name: "Cash", accountClass: "cash" });
    const rent = await Account.create({ tenantId: T_LEGACY, code: "610310", name: "Rent", accountClass: "other_expense" });

    // Seed posted JournalEntry directly without ledger_balances
    await JournalEntry.create({
      tenantId: T_LEGACY,
      header: { name: "JRN/2026-27/0001", date: new Date("2026-06-15T06:00:00.000Z"), journalType: "general" },
      voucherType: VOUCHER_TYPE.JOURNAL,
      status: DOCUMENT_STATUS.POSTED,
      lineIds: [
        { accountId: rent._id, debit: 300.45, credit: 0 },
        { accountId: cash._id, debit: 0, credit: 300.45 },
      ],
    });

    expect(await LedgerBalance.countDocuments({ tenantId: T_LEGACY })).toBe(0);
    const res = await GET(
      makeRequest("http://localhost/api/finance/accounting/accounts/balances?fiscalYear=2026-27"),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.source).toBe("journal_entries_fallback");
    expect(body.totals).toMatchObject({ debitMinor: 30045, creditMinor: 30045, balanced: true });
    expect(body.accounts.find((a: any) => a.id === String(rent._id))).toMatchObject({
      debitMinor: 30045,
      creditMinor: 0,
      closingMinor: 30045,
      closingSide: "Dr",
    });
  });
});
