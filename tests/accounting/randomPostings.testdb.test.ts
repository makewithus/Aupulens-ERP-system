/**
 * QA-03 (Finance guide): randomised posting tests. Seeded random sequences of postings, reversals and
 * refused (unbalanced) postings through the real posting path; after every sequence the ledger
 * invariants INV-1 (entries balance) and INV-2 (assets = liabilities + equity + profit; golden test G5)
 * must hold. INV-3 waits for ACC-10 (no projection yet). Plain vitest, seeded PRNG, no new dependency.
 * Real disposable MongoDB; skipped unless QA_RUN_DB_TESTS=1. QA03_SEQUENCES (default 1000) and
 * QA03_SEED change the run; a failure prints the seed and sequence to replay.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { checkLedgerInvariants } from "@/lib/accounting/invariants";
import { makeRequest } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const SEQUENCES = Number(process.env.QA03_SEQUENCES ?? 1000);
const SEED = Number(process.env.QA03_SEED ?? 20261205);
const T = "tenant-qa03";
const USER = new mongoose.Types.ObjectId().toString();

/** mulberry32: small deterministic PRNG, so a failing run can be replayed from its seed. */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe.skipIf(!run)("randomised posting sequences keep the books whole (QA-03)", () => {
  let accounts: string[] = [];
  const CLASSES = ["cash", "bank", "revenue", "other_income", "other_expense", "employee_cost", "finance_cost", "share_capital", "reserves", "accrued_expense", "prepaid", "ppe"];
  const makeAccounts = async (tenantId: string) => {
    const ids: string[] = [];
    for (const accountClass of CLASSES) ids.push(String((await Account.create({ tenantId, accountName: accountClass, accountClass }))._id));
    return ids;
  };
  const signIn = (tenantId: string) => vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId, role: "finance" } } as any);
  let reverse: typeof import("@/app/api/finance/journal-entries/[id]/reverse/route").POST;

  beforeAll(async () => {
    await connectDB();
    await JournalEntry.init();
    accounts = await makeAccounts(T);
    reverse = (await import("@/app/api/finance/journal-entries/[id]/reverse/route")).POST;
    vi.spyOn(console, "warn").mockImplementation(() => {}); // observe-mode guard findings are expected noise here
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await mongoose.connection.dropDatabase();
  });

  it("the invariant checks can fail: a planted unbalanced entry and a line on an unclassified account are caught", async () => {
    const other = "tenant-qa03-planted";
    const id = new mongoose.Types.ObjectId();
    await JournalEntry.collection.insertOne({
      tenantId: other, status: "posted", header: { name: "BAD-1", date: new Date(), journalType: "general" },
      lineIds: [{ accountId: id, debit: 100, credit: 0 }, { accountId: id, debit: 0, credit: 99.99 }],
    });
    const report = await checkLedgerInvariants(other);
    expect(report.inv1).toMatchObject({ ok: false, tenantDiffMinor: 1 });
    expect(report.inv2.ok).toBe(false);
    expect(report.inv2.unclassifiedAccounts).toEqual([String(id)]);
  });

  // Fixed by D9 (Step 4): validateJournalLinesForPosting enforces exact integer paise (0-paisa tolerance).
  it("a journal 1 paisa out of balance is refused (D9, fixed)", async () => {
    await expect(createPostedJournalEntry({
      tenantId: "tenant-qa03-paisa", origin: "manual", voucherType: "journal", header: { journalType: "general", date: new Date("2026-12-01") },
      lineIds: [{ accountId: accounts[0], debit: 0.02, credit: 0 }, { accountId: accounts[1], debit: 0, credit: 0.03 }],
    })).rejects.toThrow();
    await expect(createPostedJournalEntry({
      tenantId: "tenant-qa03-paisa", origin: "manual", voucherType: "journal", header: { journalType: "general", date: new Date("2026-12-01") },
      lineIds: [{ accountId: accounts[0], debit: 100, credit: 0 }, { accountId: accounts[1], debit: 0, credit: 100.01 }],
    })).rejects.toThrow();
  });

  it(`${SEQUENCES} seeded sequences of postings and reversals: INV-1 and INV-2 hold after each`, async () => {
    const rand = prng(SEED);
    const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
    const amount = () => Math.floor(rand() * 10_000_00) / 100 + 0.01; // up to ₹10,000.00, paise precision
    let reversible: string[] = [];
    let tenant = T;
    let total = 0;

    for (let seq = 0; seq < SEQUENCES; seq++) {
      // shortcut: a fresh workspace every 50 sequences, because the guard sums each account's posted history on
      // every posting until ACC-10 adds ledger_balances; keeps 1,000 sequences fast. Invariants are per tenant.
      if (seq % 50 === 0) {
        if (seq) total += await JournalEntry.countDocuments({ tenantId: tenant });
        tenant = `${T}-${seq / 50}`;
        accounts = await makeAccounts(tenant);
        reversible = [];
        signIn(tenant);
      }
      const ops = 1 + Math.floor(rand() * 5);
      for (let op = 0; op < ops; op++) {
        const roll = rand();
        if (roll < 0.15 && reversible.length) {
          const id = reversible.splice(Math.floor(rand() * reversible.length), 1)[0];
          const res = await reverse(makeRequest(`http://localhost/api/finance/journal-entries/${id}/reverse`, { method: "POST", body: "{}" }) as any, { params: Promise.resolve({ id }) });
          expect(res.status, `seed ${SEED} seq ${seq}: reversal refused`).toBe(200);
        } else if (roll < 0.25) {
          // an unbalanced journal must be refused and leave nothing behind
          const before = await JournalEntry.countDocuments({ tenantId: tenant });
          const a = amount();
          await expect(createPostedJournalEntry({
            tenantId: tenant, origin: "manual", voucherType: "journal", header: { journalType: "general", date: new Date("2026-12-01") },
            // ₹1 off; a 1-paisa difference still posts today (decision D9, test below)
            lineIds: [{ accountId: pick(accounts), debit: a, credit: 0 }, { accountId: pick(accounts), debit: 0, credit: Math.round((a + 1) * 100) / 100 }],
          })).rejects.toThrow();
          expect(await JournalEntry.countDocuments({ tenantId: tenant })).toBe(before);
        } else {
          // a balanced journal of 2 to 4 lines: random debits, one credit line for their total (in paise)
          // emitEvent off: the AI runtime's inline dispatch costs ~0.4 s a posting locally and is not ledger logic
          const debits = Array.from({ length: 1 + Math.floor(rand() * 3) }, amount);
          const totalMinor = debits.reduce((s, d) => s + Math.round(d * 100), 0);
          const lines = [
            ...debits.map((d) => ({ accountId: pick(accounts), debit: d, credit: 0, label: `s${seq}` })),
            { accountId: pick(accounts), debit: 0, credit: totalMinor / 100, label: `s${seq}` },
          ];
          const entry = await createPostedJournalEntry({ tenantId: tenant, origin: "manual", voucherType: "journal", header: { journalType: "general", date: new Date("2026-12-01") }, lineIds: lines }, null, { emitEvent: false });
          reversible.push(String(entry._id));
        }
      }
      const report = await checkLedgerInvariants(tenant);
      expect(report, `seed ${SEED} sequence ${seq}`).toMatchObject({ ok: true });
    }
    total += await JournalEntry.countDocuments({ tenantId: tenant });
    expect(total).toBeGreaterThan(SEQUENCES);
  }, 600_000);
});
