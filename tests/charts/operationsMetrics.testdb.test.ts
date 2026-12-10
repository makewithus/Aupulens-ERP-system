/**
 * CH-10 (PRD §63.6).
 * AC-CH-10a (disposable DB): hr.payroll_cost per month = posted payroll journals' employee-cost lines and equals
 *   Employee benefits expense on the P&L (statement engine), on both D13 paths; disbursements are not a cost.
 * WIP value = the Work-in-progress account balance; output, headcount and project on-time rate from records;
 *   budget burn stays empty (no budgets or project-dimension costs exist, F18).
 * AC-CH-10b (static): "0.0L" can no longer render: no hand-rolled lakh formatter divides a value unconditionally.
 */
import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import Counter from "@/models/shared/Counter";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import Organization from "@/models/admin/Organization";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import Employee from "@/models/hr/Employee";
import Project from "@/models/shared/Project";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { buildStatement } from "@/lib/accounting/statements/engine";
import { computeSeries } from "@/lib/analytics/metrics/service";
import { chartSeriesResponseSchema, type SeriesQuery } from "@/lib/analytics/metrics/contract";
import { formatMoney } from "@/lib/format/money";
import { POST as batchPOST } from "@/app/api/analytics/v1/batch/route";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const TF = "t-ch10-flagged";
const TU = "t-ch10-legacy";
const TENANTS = [TF, TU];
const USER = new mongoose.Types.ObjectId().toString();
const ist = (day: string, hhmm = "12:00") => new Date(`${day}T${hhmm}:00+05:30`);
const MONTHS = ["2026-10", "2026-11", "2026-12"];

async function clean() {
  const q = { tenantId: { $in: TENANTS } };
  await Promise.all([
    Account.deleteMany(q), AccountRole.deleteMany(q), Counter.deleteMany(q), JournalEntry.deleteMany(q), JournalLine.deleteMany(q),
    LedgerBalance.deleteMany(q), ManufacturingOrder.deleteMany(q), Employee.deleteMany(q), Project.deleteMany(q),
    Organization.deleteMany({ subdomain: { $in: TENANTS } }),
  ]);
}

async function post(T: string, origin: string, date: Date, dr: string, cr: string, amount: number) {
  await createPostedJournalEntry({
    tenantId: T, origin, voucherType: "journal", createdBy: USER, header: { journalType: "general", date },
    lineIds: [{ accountId: dr, debit: amount, credit: 0 }, { accountId: cr, debit: 0, credit: amount }],
  } as any, null, { emitEvent: false });
}

async function seed(T: string, flagged: boolean) {
  await Organization.create({ name: T, subdomain: T, ownerUserId: USER, settings: flagged ? { ledger: { v2: { reports: true } } } : {} });
  await applyStartingChart({ tenantId: T, createdBy: USER, rows: inStartingChart(["manufacturing"]) });
  const a = Object.fromEntries((await Account.find({ tenantId: T }).lean<any[]>()).map((x) => [x.code, String(x._id)]));
  // Payroll runs: salary expense (employee cost) against salaries payable; the disbursement is not a cost.
  await post(T, "payroll", ist("2026-10-31"), a["710110"], a["212110"], 150000.25);
  await post(T, "payroll", ist("2026-11-30", "23:59"), a["710110"], a["212110"], 162500); // last minute of November (IST)
  await post(T, "payroll", ist("2026-12-01", "00:00"), a["710110"], a["212110"], 1000); // first minute of December
  await post(T, "payroll", ist("2026-11-05"), a["212110"], a["110210"], 150000.25); // disbursement
  // WIP account: 500 in, 120 out; finished goods / raw material accounts are not WIP.
  await post(T, "manual", ist("2026-11-10"), a["114220"], a["110210"], 500);
  await post(T, "manual", ist("2026-12-03"), a["114230"], a["114220"], 120);
  await post(T, "manual", ist("2026-11-11"), a["114210"], a["110210"], 9999);
}

const q = (metric: SeriesQuery["metric"]): SeriesQuery => ({ metric, from: "2026-10-01", to: "2026-12-31", grain: "month", compare: "none" });
const minor = (v: number | null) => Math.round((v ?? 0) * 100);

describe.skipIf(!run)("CH-10 manufacturing, HR and project metrics (disposable DB)", () => {
  beforeAll(async () => {
    await connectDB();
    await clean();
    await seed(TF, true);
    await seed(TU, false);
    const mo = (i: number, status: string, qty: number, finishedAt?: Date) => ({
      tenantId: TU, header: { name: `MO-${i}`, productId: new mongoose.Types.ObjectId(), quantity: qty }, components_tab: [], chatter: [],
      status: "draft", productionStatus: status, reworkCount: 0, ...(finishedAt ? { finishedAt } : {}), createdAt: ist("2026-10-01"), updatedAt: ist("2026-12-05"),
    });
    await ManufacturingOrder.collection.insertMany([
      mo(1, "finished", 40, ist("2026-11-30", "23:59")), mo(2, "finished", 60, ist("2026-12-01", "00:00")), mo(3, "in_production", 999),
    ]);
    const emp = (i: number, joined: string, extra: Record<string, unknown> = {}) => ({
      tenantId: TU, employeeCode: `E${i}`, firstName: "A", lastName: String(i), email: `e${i}@x.test`, phone: "1",
      dateOfJoining: ist(joined), lifecycleStatus: "active", status: "active", ...extra,
    });
    await Employee.collection.insertMany([
      emp(1, "2026-09-01"), emp(2, "2026-10-15"), emp(3, "2026-11-02"),
      emp(4, "2026-09-10", { lifecycleStatus: "exited", exitDetails: { lastWorkingDate: ist("2026-11-30") } }), // counted through Nov 30
      emp(5, "2026-11-20", { lifecycleStatus: "candidate" }), // not hired
    ]);
    const prj = (i: number, status: string, due: string | null, updated: string) => ({
      tenantId: TU, name: `P${i}`, status, progress: 0, members: [], ...(due ? { dueDate: ist(due) } : {}), createdAt: ist("2026-09-01"), updatedAt: ist(updated),
    });
    await Project.collection.insertMany([
      prj(1, "completed", "2026-11-15", "2026-11-15"), prj(2, "completed", "2026-11-10", "2026-11-20"), // Nov: 1 of 2 on time
      prj(3, "completed", "2026-12-31", "2026-12-02"), prj(4, "completed", null, "2026-12-02"), // Dec: 1 of 1 (no due date: left out)
      prj(5, "active", "2026-10-01", "2026-10-01"),
    ]);
  }, 120_000);
  afterAll(clean);

  it("AC-CH-10a: payroll cost per month = Employee benefits expense on the P&L, both D13 paths", async () => {
    const results = [];
    for (const T of [TF, TU]) {
      const [pay] = await computeSeries(T, [q("hr.payroll_cost")]);
      expect(chartSeriesResponseSchema.safeParse(pay).success).toBe(true);
      expect(pay.buckets.map((b) => b.value)).toEqual([150000.25, 162500, 1000]);
      const s = await buildStatement({ tenantId: T, type: "pl", from: "2026-10-01", to: "2026-12-31", columns: "month" });
      const line = s.rows.find((r) => r.id === "pl.line.employee_benefits_expense")!;
      expect(line.cells.map((c) => Math.abs(c.amountMinor))).toEqual(pay.buckets.map((b) => minor(b.value)));
      expect(pay.stamp.reconciles).toMatchObject({ report: "pl", line: "pl.line.employee_benefits_expense", value: 313500.25, diff: 0 });
      results.push(pay.buckets);
    }
    expect(results[0]).toEqual(results[1]);
  });

  it("WIP value is the Work-in-progress account balance, both D13 paths", async () => {
    for (const T of [TF, TU]) {
      const [wip] = await computeSeries(T, [q("mfg.wip_value")]);
      expect(wip.buckets.map((b) => b.value)).toEqual([0, 500, 380]);
      expect(wip.stamp.reconciles).toMatchObject({ report: "bs", line: "wip_account", value: 380, diff: 0 });
    }
  });

  it("output, headcount and on-time rate from records; budget burn is empty, never invented", async () => {
    const [out, head, onTime, burn] = await computeSeries(TU, [q("mfg.output_qty"), q("hr.headcount"), q("proj.on_time_rate"), q("proj.budget_burn")]);
    expect(out.buckets.map((b) => b.value)).toEqual([0, 40, 60]); // IST month edges; unfinished orders out
    expect(head.buckets.map((b) => b.value)).toEqual([3, 4, 3]); // Oct: 1,2,4; Nov: +3; Dec: 4 left after Nov 30; candidate never
    expect(onTime.buckets.map((b) => b.value)).toEqual([null, 50, 100]);
    expect(burn.buckets.every((b) => b.value === null)).toBe(true);
    expect(burn.total).toBeNull();
  });

  it("route: an HR user gets HR metrics but not manufacturing ones", async () => {
    const call = (metric: SeriesQuery["metric"]) => batchPOST(makeRequest("http://x/api/analytics/v1/batch", { method: "POST", body: JSON.stringify({ series: [q(metric)] }) }));
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: TF, role: "hr" } } as any);
    expect((await call("hr.payroll_cost")).status).toBe(200);
    expect((await call("mfg.wip_value")).status).toBe(403);
  });
});

describe("AC-CH-10b: \"0.0L\" no longer renders", () => {
  const files = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [path.join(dir, e.name)] : []));
  it("no screen divides by a lakh and prints 'L' without a ≥ 1 lakh guard; formatMoney prints small amounts in full", () => {
    // The CHD-21 shape: ₹{(x / 100000).toFixed(1)}L in JSX, which prints "0.0L" for anything under 5,000.
    const offenders = [...files("app"), ...files("components")].filter((f) => /\/\s*(100000|1e5)\)\.toFixed\(\d\)\}L/.test(fs.readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
    expect(formatMoney(0, { style: "axis" })).toBe("0");
    expect(formatMoney(4999, { style: "axis" })).toBe("4,999");
    expect(formatMoney(150000, { style: "axis" })).toBe("1.5 L");
  });
});
