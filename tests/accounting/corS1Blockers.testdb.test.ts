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
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { closeFiscalYear, reopenFiscalYear } from "@/lib/accounting/yearEndClose";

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

describe.skipIf(!run)("§61.14 S1 blockers (DB)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([Organization.init(), Account.init(), JournalEntry.init(), FiscalYearClose.init()]);
  }, 120_000);
  afterAll(async () => { await mongoose.disconnect(); });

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
});
