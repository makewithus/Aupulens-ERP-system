/**
 * AC-STM-01 (§62.5.6) on GT-D (§49A.4): NIMBUS-IN at 31 March 2026, Division II, ₹ lakh. The ledger is built
 * with real postings: an opening journal at 31 March 2024, the FY 2024-25 trading (P&L fixture column),
 * the ACC-15 close of FY 2024-25, then FY 2025-26 journals that give the GT-D trial balance and the cash flow
 * facts (capex, new lease, CWIP transfer, tax paid, gratuity paid). Lines Schedule III needs finer than an
 * account class (right-of-use assets, MSME payables, deferred tax, OCI tax, interest received) come from one
 * approved mapping version. Every presented value must equal the GT-D tables; S3-V-001/002/004/005/006 pass
 * (S3-V-006: the trade receivables and payables ageing notes equal their lines). AC-GT-D-03/04 are in statementRuns.testdb.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import AccountingSettings from "@/models/finance/AccountingSettings";
import Counter from "@/models/shared/Counter";
import FiscalYearClose from "@/models/finance/FiscalYearClose";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import MappingVersion from "@/models/finance/MappingVersion";
import StatementRun from "@/models/finance/StatementRun";
import Organization from "@/models/admin/Organization";
import { applyStartingChart } from "@/lib/accounting/startingChart";
import { setRoleAccount } from "@/lib/accounting/accountRoles";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { closeFiscalYear } from "@/lib/accounting/yearEndClose";
import { decideMappingVersion, proposeMappingChange } from "@/lib/accounting/statements/mappingVersions";
import { generateStatementRun } from "@/lib/accounting/statements/statementRuns";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-gt-d-nimbus";
const A = new mongoose.Types.ObjectId().toString();
const B = new mongoose.Types.ObjectId().toString();

// code, name, class
const CHART: Array<[string, string, string]> = [
  ["120110", "PPE gross block", "ppe"], ["120111", "Accumulated depreciation", "accumulated_depreciation"], ["121110", "Capital work-in-progress", "cwip"],
  ["122110", "Right-of-use assets (net)", "ppe"], ["123210", "Intangible assets under development", "intangible"], ["124110", "Security deposits (non-current)", "deposit"],
  ["126110", "Deferred tax assets (net)", "deferred_tax_asset"], ["113410", "Advance income tax (net of provisions)", "tax_input"],
  ["112110", "Trade receivables (gross)", "trade_receivable"], ["112190", "Allowance for expected credit loss", "ecl_allowance"],
  ["110210", "Cash and bank (current accounts)", "bank"], ["110310", "Fixed deposits, original maturity over 3 months", "bank"], ["111110", "Other current assets", "prepaid"],
  ["310110", "Share capital", "share_capital"], ["319910", "Retained earnings", "retained_earnings"], ["318110", "OCI reserve", "reserves"], ["317110", "Interim dividend", "dividend"],
  ["215110", "Term loan", "borrowing"], ["216110", "Lease liabilities", "lease_liability"], ["214110", "Provision for gratuity", "provision"],
  ["210110", "Trade payables: MSME", "trade_payable"], ["210120", "Trade payables: others", "trade_payable"], ["211110", "Other financial liabilities", "accrued_expense"],
  ["212110", "Other current liabilities", "customer_advance"], ["213110", "Current tax liabilities (net)", "tax_output"],
  ["410110", "Revenue from operations", "revenue"], ["420110", "Interest income", "other_income"], ["420120", "Other income", "other_income"],
  ["710110", "Employee benefits expense", "employee_cost"], ["820110", "Finance costs: term loan", "finance_cost"], ["820120", "Finance costs: leases", "finance_cost"],
  ["810110", "Depreciation", "depreciation_expense"], ["610110", "Other expenses", "other_expense"], ["910110", "Current tax expense", "tax_expense"],
  ["910120", "Deferred tax", "tax_expense"], ["920110", "OCI: remeasurement of defined benefit plans", "oci_item"], ["920120", "Income tax on OCI items", "oci_item"],
];
const MAPPING: Array<[string, string]> = [
  ["122110", "BS.A1.b2"], ["123210", "BS.A1.f"], ["113410", "BS.A1.i2"], ["110310", "BS.A2.b4"], ["210110", "BS.L2.c1"], ["211110", "BS.L2.d"],
  ["213110", "BS.L2.g"], ["910120", "PL.VIII.b"], ["920120", "PL.XIV.A.ii"], ["420110", "CF.B.6"],
];

const lakhToPaise = (x: number) => Math.round(x * 1e7);
const id: Record<string, string> = {};

async function post(day: string, legs: Array<[string, number, number]>) {
  await createPostedJournalEntry({
    tenantId: T, origin: "manual", voucherType: "journal", createdBy: A,
    header: { journalType: "general", date: new Date(`${day}T06:00:00Z`) },
    lineIds: legs.map(([code, dr, cr]) => ({ accountId: id[code], debit: Math.round(dr * 1e7) / 100, credit: Math.round(cr * 1e7) / 100 })),
  } as any, null, { emitEvent: false });
}
const dr = (code: string, x: number): [string, number, number] => [code, x, 0];
const cr = (code: string, x: number): [string, number, number] => [code, 0, x];
const pay = (day: string, code: string, x: number) => post(day, [dr(code, x), cr("110210", x)]);
const receive = (day: string, code: string, x: number) => post(day, [dr("110210", x), cr(code, x)]);

async function clean() {
  const q = { tenantId: T };
  await Promise.all([
    Account.deleteMany(q), AccountRole.deleteMany(q), AccountingSettings.deleteMany(q), Counter.deleteMany(q), FiscalYearClose.deleteMany(q),
    JournalEntry.deleteMany(q), JournalLine.deleteMany(q), LedgerBalance.deleteMany(q), MappingVersion.deleteMany(q), StatementRun.deleteMany(q),
    Organization.deleteMany({ subdomain: T }),
  ]);
}

async function buildLedger() {
  await Organization.create({ name: "NIMBUS-IN", subdomain: T, ownerUserId: A, settings: { ledger: { v2: { reports: true } } } });
  await applyStartingChart({ tenantId: T, createdBy: A, rows: CHART.map(([code, name, accountClass]) => ({ code, name, accountClass })) });
  for (const [code] of CHART) id[code] = String((await Account.findOne({ tenantId: T, code }).lean<any>())._id);
  await setRoleAccount(T, "retained_earnings", id["319910"], { userId: A });
  await setRoleAccount(T, "oci_reserve", id["318110"], { userId: A });

  // Opening at 31 March 2024: the 31 March 2025 balance sheet less the FY 2024-25 trading below.
  await post("2024-03-31", [
    dr("120110", 1240.3), cr("120111", 679.5), dr("121110", 22.6), dr("122110", 208.7), dr("123210", 31.2), dr("124110", 38.4), dr("126110", 26), dr("113410", 21.5),
    dr("112110", 727.4), cr("112190", 15), cr("110210", 12.67), dr("110310", 100), dr("111110", 301.9),
    cr("310110", 500), dr("319910", 12.81), dr("318110", 1.66),
    cr("215110", 480), cr("216110", 208.4), cr("214110", 71.1), cr("210110", 38.7), cr("210120", 468.9), cr("211110", 88.2), cr("212110", 151.6), cr("213110", 18.4),
  ]);
  // FY 2024-25 trading (the GT-D comparative column), settled in cash.
  await post("2025-03-15", [
    cr("410110", 4120), cr("420120", 48.1), dr("710110", 2110.4), dr("820110", 61.7), dr("810110", 171.3), dr("610110", 1318.9),
    dr("910110", 131.2), cr("910120", 3.9), dr("920110", 3.4), cr("920120", 0.86), dr("110210", 375.96),
  ]);
  await closeFiscalYear(T, "2024-25", { userId: A, userName: "Owner", userRole: "admin" });

  // FY 2025-26.
  const d = "2025-10-15";
  await post(d, [dr("112110", 4860), cr("410110", 4860)]); // credit sales
  await receive(d, "112110", 4765.95);
  await post(d, [dr("610110", 3.2), cr("112190", 3.2)]); // expected credit loss
  await receive(d, "212110", 25.25); // customer advances
  await receive(d, "420110", 18.4);
  await receive(d, "420120", 44);
  await pay(d, "120110", 180);
  await pay(d, "121110", 48.2);
  await post(d, [dr("120110", 22.6), cr("121110", 22.6)]); // CWIP capitalised
  await post(d, [dr("810110", 128.4), cr("120111", 128.4)]);
  await post(d, [dr("122110", 40), cr("216110", 40)]); // new lease (non-cash)
  await post(d, [dr("810110", 62.4), cr("122110", 62.4)]);
  await pay(d, "123210", 43.3);
  await pay(d, "124110", 3.2);
  await pay(d, "110310", 24.69);
  await pay(d, "111110", 115.45);
  await post(d, [dr("610110", 1417.4), cr("210120", 1417.4)]);
  await pay(d, "210120", 1379.6);
  await post(d, [dr("610110", 100), cr("210110", 100)]);
  await pay(d, "210110", 92.5);
  await post(d, [dr("710110", 14), cr("214110", 14)]); // gratuity expense
  await post(d, [dr("710110", 8.25), cr("211110", 8.25)]); // salaries accrued
  await pay(d, "710110", 2388.25);
  await post(d, [dr("920110", 8.4), cr("214110", 8.4)]); // remeasurement loss to OCI
  await post(d, [dr("126110", 2.11), cr("920120", 2.11)]);
  await pay(d, "214110", 9);
  await pay(d, "215110", 80);
  await pay(d, "820110", 34.1);
  await post(d, [dr("820120", 18.2), cr("216110", 18.2)]); // interest on lease liability
  await pay(d, "216110", 75.3);
  await post(d, [dr("910110", 194.45), cr("213110", 194.45)]);
  await pay(d, "213110", 188.35);
  await pay(d, "113410", 7.4);
  await post(d, [dr("126110", 6.15), cr("910120", 6.15)]);
  await pay(d, "317110", 150);

  const { version } = await proposeMappingChange({ tenantId: T, layoutId: "IN-S3-DIV2", changes: MAPPING.map(([code, lineId]) => ({ accountId: id[code], lineId })), reason: "GT-D presentation (subtypes until §62.3 classification)", effectiveFrom: "2024-04-01", userId: A });
  await decideMappingVersion({ tenantId: T, layoutId: "IN-S3-DIV2", version: version.version, userId: B, decision: "approved" });
}

const FACTS = () => ({
  weightedAverageShares: 5_000_000,
  currentPortions: { [id["215110"]]: lakhToPaise(80), [id["216110"]]: lakhToPaise(48.7), [id["214110"]]: lakhToPaise(26.1) },
  previous: { weightedAverageShares: 5_000_000, currentPortions: { [id["215110"]]: lakhToPaise(80), [id["216110"]]: lakhToPaise(43.1), [id["214110"]]: lakhToPaise(21.3) } },
});

// GT-D expected outputs (₹ lakh; EPS in ₹): [2026, 2025].
const BS: Record<string, [number, number]> = {
  "BS.A1.a": [635, 560.8], "BS.A1.b": [48.2, 22.6], "BS.A1.b2": [186.3, 208.7], "BS.A1.f": [74.5, 31.2], "BS.A1.h4": [41.6, 38.4], "BS.A1.i": [34.26, 26], "BS.A1.i2": [28.9, 21.5],
  "BS.A1.T": [1048.76, 909.2], "BS.A2.b2": [803.25, 712.4], "BS.A2.b3": [397.55, 363.29], "BS.A2.b4": [124.69, 100], "BS.A2.d": [417.35, 301.9], "BS.A2.T": [1742.84, 1477.59],
  "BS.A.T": [2791.6, 2386.79], "BS.E1.a": [500, 500], "BS.E1.b": [765.1, 361.49], "BS.E1.T": [1265.1, 861.49],
  "BS.L1.a": [320, 400], "BS.L1.b": [142.6, 165.3], "BS.L1.e": [58.4, 49.8], "BS.L1.T": [521, 615.1],
  "BS.L2.a": [80, 80], "BS.L2.b": [48.7, 43.1], "BS.L2.c1": [46.2, 38.7], "BS.L2.c2": [506.7, 468.9], "BS.L2.d": [96.45, 88.2], "BS.L2.e": [176.85, 151.6], "BS.L2.f": [26.1, 21.3], "BS.L2.g": [24.5, 18.4],
  "BS.L2.T": [1005.5, 910.2], "BS.EL.T": [2791.6, 2386.79],
};
const PL: Record<string, [number, number]> = {
  "PL.I": [4860, 4120], "PL.II": [62.4, 48.1], "PL.III": [4922.4, 4168.1], "PL.IV.d": [2410.5, 2110.4], "PL.IV.e": [52.3, 61.7], "PL.IV.f": [190.8, 171.3], "PL.IV.g": [1520.6, 1318.9],
  "PL.IV.T": [4174.2, 3662.3], "PL.VII": [748.2, 505.8], "PL.VIII.a": [194.45, 131.2], "PL.VIII.b": [-6.15, -3.9], "PL.XIII": [559.9, 378.5],
  "PL.XIV.A.i": [-8.4, -3.4], "PL.XIV.A.ii": [2.11, 0.86], "PL.XIV": [-6.29, -2.54], "PL.XV": [553.61, 375.96], "PL.XVI": [11.2, 7.57], "PL.XVII": [11.2, 7.57],
};
const CF: Record<string, number> = {
  "CF.A.0": 748.2, "CF.A.1.a": 190.8, "CF.A.1.b": 52.3, "CF.A.1.c": -18.4, "CF.A.2": 972.9, "CF.A.3.b": -90.85, "CF.A.3.c": -115.45, "CF.A.3.d": -3.2, "CF.A.3.e": 45.3,
  "CF.A.3.f": 8.25, "CF.A.3.g": 25.25, "CF.A.3.h": 5, "CF.A.4": 847.2, "CF.A.T": -195.75, "CF.A.N": 651.45,
  "CF.B.1": -228.2, "CF.B.2": -43.3, "CF.B.4": -24.69, "CF.B.6": 18.4, "CF.B.N": -277.79,
  "CF.C.1": -80, "CF.C.2": -75.3, "CF.C.4": -34.1, "CF.C.5": -150, "CF.C.N": -339.4, "CF.D": 34.26, "CF.E": 363.29, "CF.F": 397.55,
};

describe.skipIf(!run)("GT-D: complete Division II statements from the NIMBUS-IN trial balance (AC-STM-01)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([StatementRun.init(), MappingVersion.init()]);
    await clean();
    await buildLedger();
  }, 300_000);
  afterAll(clean);

  it("every value equals GT-D and the validations pass; regeneration is identical (AC-GT-D-01/02)", async () => {
    const r = await generateStatementRun({ tenantId: T, layoutId: "IN-S3-DIV2", from: "2025-04-01", to: "2026-03-31", facts: FACTS(), userId: A });
    const lines = r.statements.flatMap((s) => s.lines);
    const got = (lineId: string) => lines.find((l) => l.lineId === lineId)!;

    expect(r.unit).toBe("lakhs");
    expect(Object.fromEntries(Object.keys(BS).map((k) => [k, [got(k).presented, got(k).previous!.presented]]))).toEqual(BS);
    expect(Object.fromEntries(Object.keys(PL).map((k) => [k, [got(k).presented, got(k).previous!.presented]]))).toEqual(PL);
    expect(Object.fromEntries(Object.keys(CF).map((k) => [k, got(k).presented]))).toEqual(CF);

    const soce = r.statements.find((s) => s.statement === "SOCE")!.lines;
    const row = (lineId: string) => soce.find((l) => l.lineId === lineId)!.presentedCells;
    expect(row("SOCE.1")).toEqual({ SC: 500, RE: 365.69, OCI: -4.2, OR: 0 });
    expect(row("SOCE.4")).toEqual({ SC: 0, RE: 559.9, OCI: 0, OR: 0 });
    expect(row("SOCE.5")).toEqual({ SC: 0, RE: 0, OCI: -6.29, OR: 0 });
    expect(row("SOCE.6")).toEqual({ SC: 0, RE: -150, OCI: 0, OR: 0 });
    expect(row("SOCE.9")).toEqual({ SC: 500, RE: 775.59, OCI: -10.49, OR: 0 });

    const status = Object.fromEntries(r.validations.map((v) => [v.id, v.status]));
    expect(["S3-V-001", "S3-V-002", "S3-V-004", "S3-V-005", "S3-V-006", "COA-AD-V04"].map((id) => status[id])).toEqual(["pass", "pass", "pass", "pass", "pass", "pass"]);
    // Person-given notes and the questionnaire are not in the GT-D facts: FINAL stays blocked until a person completes them.
    expect([status["S3-V-010"], status["S3-V-015"], r.status]).toEqual(["warn", "warn", "DRAFT"]);
    const note = (id: string) => r.notes.find((n) => n.noteId === id)!;
    expect([note("N04").applicable, note("N05").applicable, note("N18").applicable]).toEqual([true, true, true]);
    expect(r.roundingLog).toEqual([]);
    expect(r.comparative).toMatchObject({ period: { from: "2024-04-01", to: "2025-03-31" }, reclassificationNote: null });

    const again = await generateStatementRun({ tenantId: T, layoutId: "IN-S3-DIV2", from: "2025-04-01", to: "2026-03-31", facts: FACTS(), userId: B });
    expect(again.valuesHash).toBe(r.valuesHash);
  });
});
