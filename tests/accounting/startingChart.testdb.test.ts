/**
 * COA-05a on a real disposable MongoDB: the loader creates a classed chart for one tenant, is safe to
 * run twice, and writes nothing when a row is invalid. Skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Customer from "@/models/sales/Customer";
import { applyStartingChart, composeChart, inStartingChart, StartingChartError, type ChartRow } from "@/lib/accounting/startingChart";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { buildStatement } from "@/lib/accounting/statements/engine";
import { buildPostedJournalReport } from "@/lib/accounting/reports";
import { makeRequest } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const USER = new mongoose.Types.ObjectId().toString();

// Codes that §67.8 and the §49A fixtures agree on.
const rows: ChartRow[] = composeChart(
  {
    id: "sample-base",
    version: 1,
    accounts: [
      { code: "110110", name: "Cash in hand", accountClass: "cash" },
      { code: "210110", name: "Trade payables", accountClass: "trade_payable" },
      { code: "410210", name: "Sale of products", accountClass: "revenue" },
      { code: "610310", name: "Rent", accountClass: "other_expense" },
    ],
  },
  [{ id: "sample-services", version: 1, inactive: ["410210"] }],
);

describe.skipIf(!run)("Starting chart loader (COA-05a)", () => {
  beforeAll(async () => {
    await connectDB();
    await Account.init(); // ensure unique { tenantId, code } index exists before concurrency test
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("creates every row with its class, registry-derived fields and status; no journals", async () => {
    const result = await applyStartingChart({ tenantId: "t-coa05-a", createdBy: USER, rows });
    expect(result).toEqual({ created: 4, skipped: 0 });

    const accounts = await Account.find({ tenantId: "t-coa05-a" }).sort({ code: 1 }).lean();
    expect(accounts.map((a) => [a.code, a.name, a.accountClass, a.status, a.isActive])).toEqual([
      ["110110", "Cash in hand", "cash", "active", true],
      ["210110", "Trade payables", "trade_payable", "active", true],
      ["410210", "Sale of products", "revenue", "inactive", false],
      ["610310", "Rent", "other_expense", "active", true],
    ]);
    expect(accounts.find((a) => a.code === "610310")).toMatchObject({
      classSource: "explicit", element: "EXPENSE", normalBalance: "DEBIT",
    });
    expect(accounts.find((a) => a.code === "210110")).toMatchObject({ controlRole: "AP", normalBalance: "CREDIT" });
    expect(await JournalEntry.countDocuments({ tenantId: "t-coa05-a" })).toBe(0);
  });

  it("marks every seeded row provenance seed, and only control or system-posted classes isSystem", async () => {
    const accounts = await Account.find({ tenantId: "t-coa05-a" }).sort({ code: 1 }).lean();
    expect(accounts.every((a) => a.provenance?.source === "seed")).toBe(true);
    // cash and rent take manual postings; trade payables is the AP control account
    expect(accounts.map((a) => [a.code, a.isSystem])).toEqual([
      ["110110", false], ["210110", true], ["410210", false], ["610310", false],
    ]);
    expect(accounts.every((a) => !a.isSystemSeeded && !a.isLocked)).toBe(true);
  });

  it("stores trimmed codes, so a padded code still counts as existing", async () => {
    const padded = [{ code: " 610310 ", name: "Rent", accountClass: "other_expense" }];
    expect(await applyStartingChart({ tenantId: "t-coa05-a", createdBy: USER, rows: padded })).toEqual({ created: 0, skipped: 1 });
    const error = await applyStartingChart({
      tenantId: "t-coa05-g", createdBy: USER, rows: [{ code: "", name: "Blank", accountClass: "other_expense" }],
    }).catch((e) => e);
    expect(error).toBeInstanceOf(StartingChartError);
    expect(await Account.countDocuments({ tenantId: "t-coa05-g" })).toBe(0);
  });

  it("running it again, or twice at once, creates nothing new", async () => {
    expect(await applyStartingChart({ tenantId: "t-coa05-a", createdBy: USER, rows })).toEqual({ created: 0, skipped: 4 });

    const [a, b] = await Promise.all([
      applyStartingChart({ tenantId: "t-coa05-b", createdBy: USER, rows }),
      applyStartingChart({ tenantId: "t-coa05-b", createdBy: USER, rows }),
    ]);
    expect(a.created + b.created).toBe(4);
    expect(await Account.countDocuments({ tenantId: "t-coa05-b" })).toBe(4);
  });

  it("the database itself refuses a second account with the same tenant and code", async () => {
    await Account.init(); // indexes built
    const indexes = await Account.collection.indexes();
    expect(indexes.some((i) => i.unique && i.key.tenantId === 1 && i.key.code === 1 && Object.keys(i.key).length === 2)).toBe(true);
    // bypasses the loader's existence check: only the unique index can stop this
    await Account.collection.insertOne({ tenantId: "t-coa05-f", code: "610310", name: "Rent" });
    const err = await Account.collection.insertOne({ tenantId: "t-coa05-f", code: "610310", name: "Rent 2" }).catch((e) => e);
    expect(err?.code).toBe(11000);
  });

  it("only touches the tenant it is given", async () => {
    await Account.create({ tenantId: "t-coa05-other", code: "610310", name: "Rent", accountClass: "other_expense" });
    expect(await applyStartingChart({ tenantId: "t-coa05-c", createdBy: USER, rows })).toEqual({ created: 4, skipped: 0 });
    expect(await Account.countDocuments({ tenantId: "t-coa05-other" })).toBe(1);
  });

  it("writes nothing when any row is invalid", async () => {
    const bad = [...rows, { code: "410999", name: "Misfiled rent", accountClass: "other_expense" }];
    const error = await applyStartingChart({ tenantId: "t-coa05-d", createdBy: USER, rows: bad }).catch((e) => e);
    expect(error).toBeInstanceOf(StartingChartError);
    expect(await Account.countDocuments({ tenantId: "t-coa05-d" })).toBe(0);
  });

  it("works inside the caller's transaction and rolls back with it", async () => {
    const session = await mongoose.startSession();
    try {
      session.startTransaction();
      await applyStartingChart({ tenantId: "t-coa05-e", createdBy: USER, rows, session });
      await session.abortTransaction();
    } finally {
      await session.endSession();
    }
    expect(await Account.countDocuments({ tenantId: "t-coa05-e" })).toBe(0);
  });

  it("CT-01 (part): an other_expense account from the India pack takes a bill and lands under expenses, no mapping", async () => {
    const T = "t-coa05-ct01";
    expect(await applyStartingChart({ tenantId: T, createdBy: USER, rows: inStartingChart(["services"]) })).toMatchObject({ created: 71 }); // 67 original + 4 split PF/ESI/PT/LWF payables (COR-02)
    const rent = await Account.findOne({ tenantId: T, code: "610310" }).lean<any>();
    const ap = await Account.findOne({ tenantId: T, code: "210110" }).lean<any>();
    expect(rent).toMatchObject({ accountClass: "other_expense", element: "EXPENSE", internal_group: "expense" });
    const vendor = await Customer.create({ tenantId: T, header: { name: "Landlord", displayName: "Landlord", is_company: true }, createdBy: USER });

    const entry = await createPostedJournalEntry({
      tenantId: T, origin: "purchase", header: { journalType: "purchase" }, voucherType: "purchase",
      lineIds: [
        { accountId: String(rent._id), debit: 25_000, credit: 0, label: "Rent, December" },
        { accountId: String(ap._id), debit: 0, credit: 25_000, label: "Landlord", partnerId: String(vendor._id) },
      ],
      createdBy: USER,
    });
    expect(entry.guard).toMatchObject({ status: "clear", rules: [] });

    const tb = await buildPostedJournalReport({ tenantId: T });
    const row = Object.values(tb.expense.accounts).find((a) => a.id === String(rent._id));
    expect(row).toMatchObject({ code: "610310", name: "Rent", debit: 25_000 });
    expect(tb.totals.debit).toBe(tb.totals.credit);
    // ACC-12: the statement engine puts it on P&L › Other expenses by its class alone. (The notes are ACC-14.)
    const pl = await buildStatement({ tenantId: T, type: "pl", from: "2000-04-01", to: "2099-03-31" });
    const other = pl.rows.find((r) => r.id === "pl.line.other_expenses");
    expect(other).toMatchObject({ label: "Other expenses", cells: [expect.objectContaining({ amountMinor: 2_500_000 })] });
    expect(pl.rows.find((r) => r.accountId === String(rent._id))).toMatchObject({ label: "610310 Rent", level: 2 });
  });

  it("CT-10: deleted seeded accounts are not reseeded when the Accounts screen loads", async () => {
    const T = "t-coa05-ct10";
    await applyStartingChart({ tenantId: T, createdBy: USER, rows: inStartingChart(["services"]) });
    const seeded = await Account.find({ tenantId: T }).sort({ code: 1 }).lean<any[]>();
    const keep = seeded.slice(0, 10);
    await Account.deleteMany({ tenantId: T, _id: { $nin: keep.map((a) => a._id) } });

    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "finance" } } as any);
    const { GET } = await import("@/app/api/finance/accounting/accounts/route");
    for (const view of ["active", "all"]) {
      const res = await GET(makeRequest(`http://localhost/api/finance/accounting/accounts?view=${view}`));
      expect(res.status).toBe(200);
    }
    expect((await Account.find({ tenantId: T }).sort({ code: 1 }).lean()).map((a) => a.code)).toEqual(keep.map((a) => a.code));
  });
});
