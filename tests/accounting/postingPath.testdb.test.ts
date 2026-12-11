/**
 * ACC-05: every journal writer goes through the posting guard (AT-19, AT-20, AT-22, the review flow).
 * Real disposable MongoDB; skipped unless QA_RUN_DB_TESTS=1. AT-21 (role accounts) belongs to ACC-08.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import TransactionLock from "@/models/finance/TransactionLock";
import { createPostedJournalEntry, markJournalsPosted, createJournalEntry, updateJournalEntry, PostingRuleError } from "@/lib/accounting/posting";
import { getTool } from "@/lib/aiRuntime/tools/registry";
import { registerFinanceWriteTools } from "@/lib/aiRuntime/tools/financeWriteTools";
import { makeRequest } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-acc05";
const CREATOR = new mongoose.Types.ObjectId().toString();
const REVIEWER = new mongoose.Types.ObjectId().toString();
const URL = "http://localhost/api/finance/journal-entries";

const as = (userId: string) => vi.mocked(auth).mockResolvedValue({ user: { id: userId, tenantId: T, role: "finance" } } as any);
const setMode = (mode?: string) => {
  if (mode) process.env.POSTING_GUARD_MODE = mode;
  else delete process.env.POSTING_GUARD_MODE;
};

describe.skipIf(!run)("one posting path through the guard (ACC-05)", () => {
  let cash: string, rent: string, capital: string, salary: string, payable: string, bank: string;
  let routes: typeof import("@/app/api/finance/journal-entries/route");
  let idRoutes: typeof import("@/app/api/finance/journal-entries/[id]/route");
  const patch = (id: string, body: object) =>
    idRoutes.PATCH(makeRequest(`${URL}/${id}`, { method: "PATCH", body: JSON.stringify(body) }) as any, { params: Promise.resolve({ id }) });
  const line = (accountId: string, debit: number, credit: number) => ({ accountId, debit, credit, label: "t" });

  beforeAll(async () => {
    await connectDB();
    await JournalEntry.init();
    const mk = async (accountName: string, accountClass: string) => String((await Account.create({ tenantId: T, accountName, accountClass }))._id);
    cash = await mk("Main Cash", "cash");
    rent = await mk("Rent", "other_expense");
    capital = await mk("Capital", "share_capital");
    salary = await mk("Salaries", "employee_cost");
    payable = await mk("Salary Payable", "employee_payable");
    bank = await mk("Current Account", "bank");
    routes = await import("@/app/api/finance/journal-entries/route");
    idRoutes = await import("@/app/api/finance/journal-entries/[id]/route");
    if (!getTool("draft_journal")) registerFinanceWriteTools();
  });
  afterEach(async () => {
    setMode();
    vi.mocked(auth).mockReset();
    await JournalEntry.deleteMany({ tenantId: T });
    await TransactionLock.deleteMany({ tenantId: T });
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("observe (default): a bad posting still posts, with the guard's finding and origin stored on the journal", async () => {
    const entry = await createPostedJournalEntry({
      tenantId: T, origin: "expenses", header: { journalType: "cash" }, voucherType: "payment",
      lineIds: [line(rent, 900, 0), line(cash, 0, 900)], createdBy: CREATOR,
    });
    expect(entry).toMatchObject({ status: "posted", voucherStatus: "posted", origin: "expenses" });
    expect(entry.guard).toMatchObject({ mode: "observe", status: "rejected", rules: ["H-09"] });
  });

  it("enforce: a hard violation throws the error contract and writes nothing", async () => {
    setMode("enforce");
    const err = await createPostedJournalEntry({
      tenantId: T, origin: "expenses", header: { journalType: "cash" }, voucherType: "payment",
      lineIds: [line(rent, 900, 0), line(cash, 0, 900)],
    }).catch((e) => e);
    expect(err).toBeInstanceOf(PostingRuleError);
    expect(err.body).toMatchObject({ error: "POSTING_RULE_FAILED", violations: [expect.objectContaining({ rule: "H-09", line: 2 })] });
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(0);
  });

  it("AT-19: payroll journals go through the guard (period lock checked) and end with status and voucherStatus posted", async () => {
    setMode("enforce");
    // Salary paid from the bank. (A Salary Payable line with no employee fails H-06 today: owner decision D8.)
    const salaryLines = [line(salary, 5000, 0), line(bank, 0, 5000)];
    await TransactionLock.create({ tenantId: T, module: "accountant", isLocked: true, lockedUpToDate: new Date("2026-11-30"), lockedBy: CREATOR, createdBy: CREATOR });
    const locked = await createPostedJournalEntry({ tenantId: T, origin: "payroll", header: { journalType: "general", date: new Date("2026-11-20") }, voucherType: "journal", lineIds: salaryLines }).catch((e) => e);
    expect(locked).toBeInstanceOf(PostingRuleError);
    expect(locked.body.violations.map((v: any) => v.rule)).toContain("H-08");

    const posted = await createPostedJournalEntry({ tenantId: T, origin: "payroll", header: { journalType: "general", date: new Date("2026-12-05") }, voucherType: "journal", lineIds: salaryLines });
    // the bank goes below zero: soft flag S-07, recorded; a module posting still posts
    expect(posted).toMatchObject({ status: "posted", voucherStatus: "posted", origin: "payroll", guard: { status: "needs_review", rules: ["S-07"] } });

    // "posted to GL" on a journal left as a draft posts it through the guard, both statuses
    const draft = await createJournalEntry({ tenantId: T, origin: "payroll", header: { journalType: "general", date: new Date("2026-12-05") }, lineIds: salaryLines, status: "draft", voucherStatus: "draft" });
    await markJournalsPosted(T, [draft._id, posted._id]);
    expect(await JournalEntry.findById(draft._id).lean()).toMatchObject({ status: "posted", voucherStatus: "posted" });
  });

  it("AT-20: an AI tool drafting a journal goes through the guard; in enforce a hard error goes back to the agent", async () => {
    const tool = getTool("draft_journal")!;
    const args = { tenantId: T, createdBy: CREATOR, header: { journalType: "general" as const, date: new Date("2026-12-05") }, lineIds: [line(rent, 100, 0), line(cash, 0, 100)] };
    const observed = (await tool.handler(args, {} as any)) as { journalEntryId: string; guard: string };
    expect(observed.guard).toBe("rejected"); // H-09 recorded, draft kept (observe)
    setMode("enforce");
    await expect(tool.handler({ ...args, lineIds: [line(new mongoose.Types.ObjectId().toString(), 100, 0), line(rent, 0, 100)] }, {} as any)).rejects.toBeInstanceOf(PostingRuleError);
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(1);
  });

  it("AT-22: approving your own journal is rejected; another user may approve", async () => {
    as(CREATOR);
    const created = await (await routes.POST(makeRequest(URL, {
      method: "POST",
      body: JSON.stringify({ header: { journalType: "general", date: "2026-12-05" }, lineIds: [line(salary, 100, 0), line(payable, 0, 100)], voucherStatus: "pending_approval", approvalRequired: true }),
    }) as any)).json();
    const own = await patch(String(created._id), { voucherStatus: "approved" });
    expect(own.status).toBe(403);
    expect((await own.json()).code).toBe("SOD_VIOLATION");
    as(REVIEWER);
    expect((await patch(String(created._id), { voucherStatus: "approved" })).status).toBe(200);
  });

  it("enforce: Dr Capital / Cr Salary from the journal screen waits for review, a second user clears it, then it posts", async () => {
    setMode("enforce");
    as(CREATOR);
    const res = await routes.POST(makeRequest(URL, {
      method: "POST",
      body: JSON.stringify({ header: { journalType: "general", date: "2026-12-05" }, lineIds: [line(capital, 1000, 0), line(salary, 0, 1000)], status: "posted" }),
    }) as any);
    expect(res.status).toBe(409);
    const held = await res.json();
    expect(held.error).toBe("NEEDS_REVIEW");
    expect(held.journal).toMatchObject({ status: "draft", voucherStatus: "draft" });
    const flags = held.flags.map((f: any) => ({ rule: f.rule, line: f.line, reason: "Owner withdrew capital to pay salaries" }));
    expect(flags.map((f: any) => f.rule)).toContain("S-02");
    const id = String(held.journal._id);

    // still held when posting before clearance
    expect((await patch(id, { status: "posted" })).status).toBe(409);
    expect((await patch(id, { clearFlags: flags })).status).toBe(403); // creator cannot clear
    as(REVIEWER);
    expect((await patch(id, { clearFlags: flags.map((f: any) => ({ ...f, reason: "" })) })).status).toBe(400);
    const cleared = await (await patch(id, { clearFlags: flags })).json();
    expect(cleared.ruleFlags.every((f: any) => f.clearedBy && f.reason)).toBe(true);

    as(CREATOR);
    const posted = await patch(id, { status: "posted" });
    expect(posted.status).toBe(200);
    expect(await posted.json()).toMatchObject({ status: "posted", voucherStatus: "posted", guard: { status: "clear" } });
  });

  it("enforce: a posted journal's lines cannot be changed (H-12) and client guard fields are ignored", async () => {
    as(CREATOR);
    const created = await (await routes.POST(makeRequest(URL, {
      method: "POST",
      body: JSON.stringify({ header: { journalType: "general", date: "2026-12-05" }, lineIds: [line(salary, 10, 0), line(payable, 0, 10)], guard: { status: "clear" }, ruleFlags: [{ rule: "S-02", clearedBy: CREATOR, reason: "x" }], origin: "year_end_close" }),
    }) as any)).json();
    expect(created.origin).toBe("manual");
    expect(created.ruleFlags).toEqual([]);
  });

  it("LED-03 immutability: markJournalsPosted does not mutate posted journals, updateJournalEntry refuses H-12 edits even in observe mode, and concurrent reverse yields one reversal", async () => {
    setMode("observe");
    const posted = await createPostedJournalEntry({
      tenantId: T, origin: "manual", header: { journalType: "general", date: new Date("2026-12-05") }, voucherType: "journal",
      lineIds: [line(salary, 100, 0), line(bank, 0, 100)], createdBy: CREATOR,
    });
    const beforeLedgerUpdatedAt = posted.ledgerUpdatedAt?.getTime();
    await new Promise((r) => setTimeout(r, 15));
    await markJournalsPosted(T, [posted._id]);
    const afterMark: any = await JournalEntry.findById(posted._id).lean();
    expect(new Date(afterMark.ledgerUpdatedAt).getTime()).toBe(beforeLedgerUpdatedAt);

    await expect(updateJournalEntry(T, posted._id, { lineIds: [line(salary, 200, 0), line(bank, 0, 200)] })).rejects.toBeInstanceOf(PostingRuleError);

    as(CREATOR);
    const revRoute = await import("@/app/api/finance/journal-entries/[id]/reverse/route");
    const [r1, r2] = await Promise.all([
      revRoute.POST(makeRequest(`${URL}/${posted._id}/reverse`, { method: "POST" }) as any, { params: Promise.resolve({ id: String(posted._id) }) }),
      revRoute.POST(makeRequest(`${URL}/${posted._id}/reverse`, { method: "POST" }) as any, { params: Promise.resolve({ id: String(posted._id) }) }),
    ]);
    expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([200, 400]);
    expect(await JournalEntry.countDocuments({ tenantId: T, reversedEntryId: posted._id })).toBe(1);
    expect(((await JournalEntry.findById(posted._id).lean()) as any).isReversed).toBe(true);
  });
});
