/**
 * QA-05 (FTG pp. 6-7, CM03 p. 31 REL-07; D43): shadow mode. Legacy posted journals are replayed through
 * postEvent preview() and compared per account in paise; a daily report per tenant; the cutover gate stays
 * blocked while any difference in the 14-day window is unexplained. Real disposable MongoDB; skipped unless
 * QA_RUN_DB_TESTS=1. POSTING_GUARD_MODE is not touched.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import ShadowDiff from "@/models/finance/ShadowDiff";
import DocumentAudit from "@/models/shared/DocumentAudit";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { cutoverGate, diffLines, explainShadowDiff, runShadowDiffJob, shadowCompare, shadowDiffReport } from "@/lib/accounting/shadowDiff";
import { makeRequest } from "./_helpers/routeTestUtils";

const runDb = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-qa05";
const U = new mongoose.Types.ObjectId().toString();
const DAY = 86_400_000;

describe("QA-05 diffLines (pure)", () => {
  it("compares signed nets per account in paise and keeps only accounts that differ", () => {
    const a = new mongoose.Types.ObjectId().toString();
    const b = new mongoose.Types.ObjectId().toString();
    const c = new mongoose.Types.ObjectId().toString();
    expect(diffLines([{ accountId: a, debit: 100.1, credit: 0 }, { accountId: b, debit: 0, credit: 100.1 }], [{ accountId: b, credit: 100.1 }, { accountId: a, debit: 100.1 }])).toEqual([]);
    const d = diffLines([{ accountId: a, debit: 100, credit: 0 }, { accountId: b, credit: 100 }], [{ accountId: a, debit: 99.99 }, { accountId: c, debit: 0.01 }, { accountId: b, credit: 100 }]);
    expect(d.map((x) => [String(x.accountId), x.legacyMinor, x.shadowMinor, x.diffMinor])).toEqual(
      [[a, 10000, 9999, -1], [c, 0, 1, 1]].sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
    );
  });
});

describe.skipIf(!runDb)("QA-05 shadow diff (DB)", () => {
  let cash: string, rent: string;
  const D0 = new Date("2026-12-01T06:00:00Z");
  const legacy = (amount: number) =>
    createPostedJournalEntry({ tenantId: T, voucherType: "journal", origin: "manual", createdBy: U, header: { date: new Date("2026-12-01"), journalType: "general" }, lineIds: [{ accountId: rent, debit: amount, credit: 0, label: "Rent" }, { accountId: cash, debit: 0, credit: amount, label: "Rent" }] } as any);

  beforeAll(async () => {
    await connectDB();
    await Promise.all([JournalEntry.init(), ShadowDiff.init(), DocumentAudit.init()]);
    await ensureDefaultPostingRules();
    const mk = async (accountName: string, accountClass: string) => String((await Account.create({ tenantId: T, accountName, accountClass }))._id);
    cash = await mk("Current Account", "bank"); // a cash account would go negative: the engine refuses that (H-09)
    rent = await mk("Rent", "other_expense");
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("the daily job replays legacy manual journals through preview() and they match to the paisa; reruns skip them", async () => {
    const je = await legacy(1234.56);
    const s = await runShadowDiffJob({ tenantIds: [T], now: new Date() });
    expect(s).toMatchObject({ compared: 1, diff: 0, error: 0, errors: [] });
    expect(await ShadowDiff.findOne({ tenantId: T, legacyEntryId: je._id }).lean()).toMatchObject({ flow: "journal.manual.posted", status: "match", legacyDebitMinor: 123456, shadowDebitMinor: 123456, diffs: [] });
    expect((await runShadowDiffJob({ tenantIds: [T] })).compared).toBe(0);
    // preview() wrote nothing and the aborted replay left the journal posted.
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(1);
    expect((await JournalEntry.findById(je._id).lean())!.status).toBe("posted");
  });

  it("records differences and engine errors, reports them per day and flow, and the gate blocks until each is explained", async () => {
    await ShadowDiff.deleteMany({ tenantId: T });
    const ok = await legacy(500);
    await shadowCompare({ tenantId: T, legacyEntryId: ok._id, now: D0, event: { type: "journal.manual.posted", docId: String(ok._id), occurredAt: "2026-12-01", payload: { lines: [{ accountId: rent, debit: 500 }, { accountId: cash, credit: 500 }] } } });

    const off = await legacy(1000);
    const D10 = new Date(D0.getTime() + 10 * DAY);
    const diff = await shadowCompare({ tenantId: T, legacyEntryId: off._id, now: D10, event: { type: "journal.manual.posted", docId: String(off._id), occurredAt: "2026-12-01", payload: { lines: [{ accountId: rent, debit: 999.5 }, { accountId: cash, credit: 999.5 }] } } });
    expect(diff).toMatchObject({ status: "diff", legacyDebitMinor: 100000, shadowDebitMinor: 99950 });
    expect(diff.diffs.map((d) => d.diffMinor).sort()).toEqual([-50, 50]);

    const broken = await legacy(10);
    const err = await shadowCompare({ tenantId: T, legacyEntryId: broken._id, now: D10, event: { type: "journal.manual.posted", docId: String(broken._id), occurredAt: "2026-12-01", payload: { lines: [{ accountId: new mongoose.Types.ObjectId().toString(), debit: 10 }, { accountId: cash, credit: 10 }] } } });
    expect(err.status).toBe("error");
    expect(err.error?.code).toBe("ACCOUNT_NOT_FOUND");

    const D15 = new Date(D0.getTime() + 15 * DAY);
    expect(await shadowDiffReport(T, { now: D15 })).toEqual([
      { day: "2026-12-11", flow: "journal.manual.posted", compared: 2, match: 0, diff: 1, error: 1, unexplained: 2 },
    ]); // D0 falls outside the 14-day report window
    expect(await cutoverGate(T, { now: new Date(D0.getTime() + 5 * DAY) })).toMatchObject({ open: false, reasons: expect.arrayContaining([expect.stringMatching(/needs 14 days/)]) });
    expect(await cutoverGate(T, { now: D15 })).toMatchObject({ open: false, unexplained: 2 });

    await expect(explainShadowDiff(T, String(diff._id), { kind: "user", id: U }, "")).rejects.toMatchObject({ code: "REASON_REQUIRED" });
    await explainShadowDiff(T, String(diff._id), { kind: "user", id: U }, "Rule rounds rent to 50 paise on purpose");
    await explainShadowDiff(T, String(err._id), { kind: "user", id: U }, "Test account removed");
    expect(await cutoverGate(T, { now: D15 })).toMatchObject({ open: true, unexplained: 0, since: "2026-12-01" });
    expect(await cutoverGate(T, { now: D15, flow: "sales.invoice.issued" })).toMatchObject({ open: false, reasons: ["No shadow comparisons yet."] });
    expect(await DocumentAudit.countDocuments({ tenantId: T, docType: "shadow_diff", action: "explain" })).toBe(2);
  });

  it("the routes: report + gate for finance roles; explain needs finance.rules.edit", async () => {
    const list = await import("@/app/api/finance/shadow-diffs/route");
    const explain = await import("@/app/api/finance/shadow-diffs/[id]/explain/route");
    const row = await ShadowDiff.findOne({ tenantId: T, status: "diff" }).lean();
    vi.mocked(auth).mockResolvedValue({ user: { id: U, tenantId: T, role: "finance" } } as any);
    const res = await list.GET(new NextRequest("http://localhost/api/finance/shadow-diffs?days=30"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, gate: { open: expect.any(Boolean) }, report: expect.any(Array) });
    const ctx = { params: Promise.resolve({ id: String(row!._id) }) };
    expect((await explain.POST(makeRequest("http://x", { method: "POST", body: JSON.stringify({ reason: "ok fine" }) }) as any, ctx)).status).toBe(403);
    vi.mocked(auth).mockResolvedValue({ user: { id: U, tenantId: T, role: "admin" } } as any);
    expect((await explain.POST(makeRequest("http://x", { method: "POST", body: JSON.stringify({ reason: "ok fine" }) }) as any, ctx)).status).toBe(200);
    vi.mocked(auth).mockResolvedValue({ user: { id: U, tenantId: T, role: "sales" } } as any);
    expect((await list.GET(new NextRequest("http://localhost/api/finance/shadow-diffs"))).status).toBe(403);
  });
});
