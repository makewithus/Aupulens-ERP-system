/**
 * CH-12 (PRD §63.6).
 * Pipeline value (open deals by stage, as at each bucket end), win rate and renewal rate from the opportunity
 * and contract registers, on the server; "--" (null) when nothing closed or came up for renewal.
 * AC-CH-12a: churn risk "High" is drawn red (or yellow), never blue.
 * AC-CH-12b: no donut sums series of different units: AupulensChart refuses mixed units and the mixed-unit
 *   SubsystemTransactionVolumeChart (CHD-13) is gone.
 */
import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Opportunity from "@/models/crm/Opportunity";
import Contract from "@/models/crm/Contract";
import { computeSeries } from "@/lib/analytics/metrics/service";
import { chartSeriesResponseSchema, type ChartSeriesResponse, type SeriesQuery } from "@/lib/analytics/metrics/contract";
import { METRIC_IDS, METRICS } from "@/lib/analytics/metrics/registry";
import { assertDonut } from "@/components/charts/AupulensChart";
import { CHURN_RISK_COLORS } from "@/components/crm/ChurnRiskChart";
import { POST as batchPOST } from "@/app/api/analytics/v1/batch/route";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-ch12";
const OTHER = "t-ch12-other";
const USER = new mongoose.Types.ObjectId();
const ist = (day: string, hhmm = "12:00") => new Date(`${day}T${hhmm}:00+05:30`);
const q = (metric: SeriesQuery["metric"]): SeriesQuery => ({ metric, from: "2026-10-01", to: "2026-12-31", grain: "month", compare: "none" });

const opp = (tenantId: string, name: string, stage: string, amount: number, created: Date, closed?: Date, history: string[] = []) => ({
  tenantId, deal_name: name, account_id: new mongoose.Types.ObjectId(), owner_id: USER, createdBy: USER, stage, amount, probability: 10,
  stage_entered_at: closed ?? created, stage_history: history.map((s) => ({ stage: s, entered_at: created })), createdAt: created, updatedAt: closed ?? created,
});
const contract = (n: number, end: Date, extra: Record<string, unknown>) => ({
  tenantId: T, contract_number: `C-${n}`, account_id: new mongoose.Types.ObjectId(), owner_id: USER, createdBy: USER,
  start_date: ist("2025-10-01"), end_date: end, contract_value: 1000, status: "Active", renewal_status: "Not Started", ...extra,
});

describe.skipIf(!run)("CH-12 CRM metrics (disposable DB)", () => {
  beforeAll(async () => {
    await connectDB();
    const clean = { tenantId: { $in: [T, OTHER] } };
    await Promise.all([Opportunity.deleteMany(clean), Contract.deleteMany(clean)]);
    await Opportunity.collection.insertMany([
      opp(T, "A", "Proposal Sent", 100000, ist("2026-10-05")),
      opp(T, "B", "Closed Won", 50000, ist("2026-10-10"), ist("2026-11-15"), ["Prospecting", "Negotiation", "Closed Won"]),
      opp(T, "C", "Closed Lost", 20000, ist("2026-11-01"), ist("2026-11-30", "23:59"), ["Discovery", "Closed Lost"]),
      opp(T, "D", "Prospecting", 5000.5, ist("2026-12-01", "00:00")),
      opp(T, "E", "Closed Won", 0, ist("2026-12-01"), ist("2026-12-02"), ["Closed Won"]),
      opp(OTHER, "X", "Negotiation", 9_999_999, ist("2026-10-01")), // another workspace
    ]);
    await Contract.collection.insertMany([
      contract(1, ist("2026-10-20"), { renewal_status: "Renewed" }),
      contract(2, ist("2026-11-05"), { renewal_status: "Lost" }),
      contract(3, ist("2026-11-25"), { status: "Expired" }),
      contract(4, ist("2026-11-28"), { renewal_status: "In Discussion" }), // undecided: not counted
      contract(5, ist("2026-12-03"), { status: "Renewed" }),
    ]);
  }, 60_000);
  afterAll(async () => {
    const clean = { tenantId: { $in: [T, OTHER] } };
    await Promise.all([Opportunity.deleteMany(clean), Contract.deleteMany(clean)]);
  });

  it("pipeline value by stage as at each month end; a closed deal leaves on its close date under its last open stage", async () => {
    const [pipe] = await computeSeries(T, [q("crm.pipeline_value")]);
    expect(chartSeriesResponseSchema.safeParse(pipe).success).toBe(true);
    expect(pipe.buckets.map((b) => b.value)).toEqual([150000, 100000, 105000.5]);
    expect(pipe.buckets[0].series).toEqual({ "Proposal Sent": 100000, Negotiation: 50000, Discovery: 0, Prospecting: 0, Unstaged: 0 });
    expect(pipe.buckets[2].series).toMatchObject({ "Proposal Sent": 100000, Prospecting: 5000.5, Negotiation: 0, Discovery: 0 });
  });

  it("win rate over deals closed in the month; renewal rate over decided renewals; null when there are none", async () => {
    const [win, ren] = await computeSeries(T, [q("crm.win_rate"), q("crm.renewal_rate")]);
    expect(win.buckets.map((b) => b.value)).toEqual([null, 50, 100]);
    expect(ren.buckets.map((b) => b.value)).toEqual([100, 0, 100]);
    expect(ren.total).toBe(50); // 2 renewed of 4 decided; "In Discussion" out
  });

  it("route: a CRM user gets the CRM metrics; a finance-only user is refused them", async () => {
    const call = () => batchPOST(makeRequest("http://x/api/analytics/v1/batch", { method: "POST", body: JSON.stringify({ series: [q("crm.pipeline_value"), q("crm.win_rate"), q("crm.renewal_rate")] }) }));
    vi.mocked(auth).mockResolvedValue({ user: { id: String(USER), tenantId: T, role: "crm" } } as any);
    expect((await call()).status).toBe(200);
    vi.mocked(auth).mockResolvedValue({ user: { id: String(USER), tenantId: T, role: "finance" } } as any);
    expect((await call()).status).toBe(403);
  });
});

describe("AC-CH-12a / AC-CH-12b and the registry", () => {
  it("AC-CH-12a: churn risk High is red or yellow (§63.5 meaning colours), never blue", () => {
    expect(["#F56868", "#F1DF38", "#C62828"]).toContain(CHURN_RISK_COLORS.high);
    expect(fs.readFileSync("components/crm/ChurnRiskChart.tsx", "utf8")).not.toMatch(/#6CADF5/i);
  });

  it("AC-CH-12b: a donut of mixed units is refused; the mixed-unit CRM donut is deleted", () => {
    const resp = (metric: string, unit: string) => ({ metric, unit, label: metric, buckets: [] }) as unknown as ChartSeriesResponse;
    expect(() => assertDonut([resp("fin.revenue", "INR"), resp("hr.headcount", "count")])).toThrow(/one unit/);
    expect(assertDonut([resp("fin.revenue", "INR"), resp("fin.expense", "INR")])).toBe(true);
    expect(fs.existsSync("components/crm/SubsystemTransactionVolumeChart.tsx")).toBe(false);
    const files = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [path.join(dir, e.name)] : []));
    expect([...files("app"), ...files("components")].filter((f) => fs.readFileSync(f, "utf8").includes("SubsystemTransactionVolumeChart"))).toEqual([]);
  });

  it("every registry metric is built (CH-07..CH-10, CH-12 done)", () => {
    expect(METRIC_IDS.filter((id) => METRICS[id].status !== "built")).toEqual([]);
  });
});
