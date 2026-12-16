/**
 * ACC-06: POST /api/finance/journal-entries/check, a dry run of the posting guard for the journal form.
 * Real disposable MongoDB; skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import { makeRequest } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-acc06";
const USER = new mongoose.Types.ObjectId().toString();
const URL = "http://localhost/api/finance/journal-entries/check";

describe.skipIf(!run)("journal check dry run (ACC-06)", () => {
  let cash: string, rent: string, capital: string, salary: string, foreign: string;
  let route: typeof import("@/app/api/finance/journal-entries/check/route");
  const check = async (body: unknown) => route.POST(makeRequest(URL, { method: "POST", body: JSON.stringify(body) }) as any);
  const line = (accountId: string, debit: number, credit: number) => ({ accountId, debit, credit, label: "t" });
  const blank = { accountId: "", partnerId: "", label: "", debit: 0, credit: 0 };

  beforeAll(async () => {
    await connectDB();
    const mk = async (tenantId: string, accountName: string, accountClass: string) => String((await Account.create({ tenantId, accountName, accountClass }))._id);
    cash = await mk(T, "Main Cash", "cash");
    rent = await mk(T, "Rent", "other_expense");
    capital = await mk(T, "Capital", "share_capital");
    salary = await mk(T, "Salaries", "employee_cost");
    foreign = await mk("tenant-acc06-other", "Rent", "other_expense");
    route = await import("@/app/api/finance/journal-entries/check/route");
  });
  afterEach(() => {
    delete process.env.POSTING_GUARD_MODE;
    vi.mocked(auth).mockReset();
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("reports a hard error on the form's own line number (blank rows kept) and writes nothing", async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "finance" } } as any);
    const res = await check({ header: { date: "2026-12-05" }, lineIds: [blank, line(rent, 900, 0), line(cash, 0, 900)] });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: "rejected", mode: "observe", blocking: false });
    expect(body.violations).toEqual([expect.objectContaining({ rule: "H-09", line: 3 })]);
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(0);
    expect(await mongoose.connection.collection("counters").countDocuments({ tenantId: T })).toBe(0);
  });

  it("soft flags come back as warnings; enforce says whether saving would block or wait for review", async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "finance" } } as any);
    process.env.POSTING_GUARD_MODE = "enforce";
    const soft = await (await check({ header: { date: "2026-12-05" }, lineIds: [line(capital, 100, 0), line(salary, 0, 100)] })).json();
    expect(soft).toMatchObject({ status: "needs_review", blocking: false, heldForReview: true, violations: [] });
    expect(soft.flags.map((f: any) => f.rule)).toContain("S-02");
    const hard = await (await check({ header: { date: "2026-12-05" }, lineIds: [line(rent, 900, 0), line(cash, 0, 900)] })).json();
    expect(hard).toMatchObject({ status: "rejected", blocking: true });
  });

  it("another workspace's account is unknown here (tenant scope)", async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "finance" } } as any);
    const body = await (await check({ header: { date: "2026-12-05" }, lineIds: [line(foreign, 100, 0), line(rent, 0, 100)] })).json();
    expect(body.violations).toEqual([expect.objectContaining({ rule: "H-04", line: 1 })]);
  });

  it("blocks posting to an unclassified account even in enforce mode (H-04)", async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "finance" } } as any);
    process.env.POSTING_GUARD_MODE = "enforce";
    const unclassed = await Account.collection.insertOne({ tenantId: T, code: "6000", name: "Unclassed", type: "expense", isActive: true, isPosting: true } as any);
    const res = await check({ header: { date: "2026-12-05" }, lineIds: [line(String(unclassed.insertedId), 100, 0), line(rent, 0, 100)] });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: "rejected", blocking: true });
    expect(body.violations).toEqual([expect.objectContaining({ rule: "H-04", line: 1, message: expect.stringMatching(/no account class/) })]);
  });

  it("refuses no session (401) and a body without lines or a bad id (400)", async () => {
    vi.mocked(auth).mockResolvedValue(null as any);
    expect((await check({ lineIds: [] })).status).toBe(401);
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "finance" } } as any);
    expect((await check({})).status).toBe(400);
    expect((await check({ id: "nope", lineIds: [] })).status).toBe(400);
  });
});
