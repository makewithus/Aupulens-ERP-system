/**
 * COA-08a (PRD §67.5 flow 1, CT-08, CT-09; owner decisions D16.8–D16.10): opening balances through the routes.
 * CT-08: the GT fixture trial balance uploads, maps (≥ 90% at ≥ 0.9), the difference reaches zero after the two
 * flagged rows are placed, and posts as one OPENING journal. CT-09: a party breakdown that does not tie is refused with
 * 422 and the gap. Also: the 1 April retained-earnings proposal, versions by reversal, the 999920 difference and the
 * close gate, the lock after the first close, both D13 paths, INV-1..3, auth and tenant isolation.
 * DB: disposable local replica set only.
 */
import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import AccountingSettings from "@/models/finance/AccountingSettings";
import Counter from "@/models/shared/Counter";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import Organization from "@/models/admin/Organization";
import FiscalYearClose from "@/models/finance/FiscalYearClose";
import ActivityLog from "@/models/admin/ActivityLog";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { checkLedgerInvariants } from "@/lib/accounting/invariants";
import { buildStatement } from "@/lib/accounting/statements/engine";
import { closeFiscalYear, planYearEndClose } from "@/lib/accounting/yearEndClose";
import { GET as statusGET } from "@/app/api/finance/opening-balances/route";
import { POST as draftPOST, PUT as draftPUT } from "@/app/api/finance/opening-balances/draft/route";
import { POST as postPOST } from "@/app/api/finance/opening-balances/post/route";
import { makeRequest } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const TO = "t-coa08-ledger"; // cut over (D13)
const TL = "t-coa08-legacy"; // posted journals
const TX = "t-coa08-other";
const TENANTS = [TO, TL, TX];
const USER = new mongoose.Types.ObjectId().toString();
const FIXTURE = path.join(__dirname, "fixtures", "ct08-nimbus-tb-2026-03-31.csv");
const L = (lakh: number) => Math.round(lakh * 100_000 * 100); // lakh → paise
const admin = { userId: USER, userName: "A", userEmail: "a@example.test", userRole: "admin" };

const session = (T: string) => vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "finance", name: "U", email: "u@example.test" } } as any);
const json = (body: unknown, method = "POST") => makeRequest("http://x/api", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function clean() {
  const q = { tenantId: { $in: TENANTS } };
  await Promise.all([
    Account.deleteMany(q), AccountRole.deleteMany(q), AccountingSettings.deleteMany(q), Counter.deleteMany(q), JournalEntry.deleteMany(q),
    JournalLine.deleteMany(q), LedgerBalance.deleteMany(q), FiscalYearClose.deleteMany(q), ActivityLog.deleteMany(q), Customer.deleteMany(q),
    Vendor.deleteMany(q), Organization.deleteMany({ subdomain: { $in: TENANTS } }),
  ]);
}

/** NIMBUS-IN's chart: base + Ind AS, plus the two accounts it adds before the opening. */
async function chart(T: string, flagged: boolean) {
  await Organization.create({ name: T, subdomain: T, ownerUserId: USER, settings: flagged ? { ledger: { v2: { reports: true } } } : {} });
  await applyStartingChart({ tenantId: T, createdBy: USER, rows: inStartingChart(["ind-as"]) });
  for (const [code, name, accountClass] of [["123210", "Intangible assets under development", "cwip"], ["110310", "Fixed deposits", "bank"]]) {
    await Account.create({ tenantId: T, code, accountCode: code, name, accountName: name, accountClass, isPosting: true, isActive: true });
  }
  const accts = await Account.find({ tenantId: T }).lean<any[]>();
  const customer = await Customer.create({ tenantId: T, header: { name: "Zenith Labs", is_company: true }, createdBy: USER });
  const customer2 = await Customer.create({ tenantId: T, header: { name: "Kestrel Foods", is_company: true }, createdBy: USER });
  const vendor = await Vendor.create({ tenantId: T, name: "Coolserve Systems", category: "Services" });
  return { a: Object.fromEntries(accts.map((x) => [x.code, String(x._id)])) as Record<string, string>, customer: String(customer._id), customer2: String(customer2._id), vendor: String(vendor._id) };
}

describe.skipIf(!run)("COA-08a opening balances (DB)", () => {
  const t: Record<string, Awaited<ReturnType<typeof chart>>> = {};
  beforeAll(async () => {
    await connectDB();
    await clean();
    t[TO] = await chart(TO, true);
    t[TL] = await chart(TL, false);
    t[TX] = await chart(TX, true);
  }, 120_000);
  afterAll(async () => {
    await clean();
    await mongoose.disconnect();
  });

  /** CT-08 + CT-09 on one tenant, through the routes. Returns the grid that finally posts. */
  async function ct08(T: string) {
    const { a, customer, customer2, vendor } = t[T];
    session(T);
    const form = new FormData();
    form.set("goLiveDate", "2026-04-01");
    form.set("file", new File([readFileSync(FIXTURE)], "nimbus-tb.csv", { type: "text/csv" }));
    const up = await draftPOST(makeRequest("http://x/api", { method: "POST", body: form }));
    expect(up.status).toBe(200);
    const draft = await up.json();
    expect(draft.mapping.rows).toHaveLength(34);
    expect(draft.mapping.confidentShare).toBeGreaterThanOrEqual(0.9);
    // "Other current assets" has no confident home, so the grid is short by it: the bar shows the gap.
    expect(draft.evaluation.differenceMinor).toBe(-L(417.35));

    // The person places it (prepaid) and keeps "Other income" on interest income, as proposed.
    const lines = [...draft.lines, { accountId: a["113110"], debitMinor: L(417.35), creditMinor: 0 }];
    const edited = await (await draftPUT(json({ goLiveDate: "2026-04-01", lines }, "PUT"))).json();
    expect(edited.evaluation.differenceMinor).toBe(0);
    const codes = edited.evaluation.issues.map((i: any) => i.code).sort();
    expect(codes).toEqual(["NOMINAL_ON_FY_START", "PARTY_BREAKDOWN_MISMATCH", "PARTY_BREAKDOWN_MISMATCH"]);
    expect(edited.evaluation.nominalProposal.amountMinor).toBe(-L(4860 + 62.40 - 2410.50 - 52.30 - 190.80 - 1520.60 - 194.45 + 6.15 - 8.40 + 2.11));

    // CT-09: receivables broken down short by ₹1,000 → 422 with the exact gap; nothing posted.
    const withParties = (arShortMinor: number) => lines.map((l: any) =>
      l.accountId === a["112110"] ? { ...l, parties: [
        { partyId: customer, ref: "INV-2526-0412", date: "2026-02-10", dueDate: "2026-03-12", amountMinor: L(500) },
        { partyId: customer2, ref: "INV-2526-0450", date: "2026-03-05", dueDate: "2026-04-04", amountMinor: L(321.45) - arShortMinor },
      ] }
        : l.accountId === a["210110"] ? { ...l, parties: [{ partyId: vendor, ref: "CS/2026/1187", dueDate: "2026-04-15", amountMinor: -L(552.90) }] }
          : l);
    const refused = await postPOST(json({ goLiveDate: "2026-04-01", lines: withParties(100_000), confirmNominalToRetained: true }));
    expect(refused.status).toBe(422);
    const body = await refused.json();
    expect(body.issues).toEqual([expect.objectContaining({ code: "PARTY_BREAKDOWN_MISMATCH", accountCode: "112110", accountMinor: L(821.45), partiesMinor: L(821.45) - 100_000, gapMinor: 100_000 })]);
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(0);

    // D16.10: the 1 April nominal move needs the person's confirmation.
    const unconfirmed = await (await postPOST(json({ goLiveDate: "2026-04-01", lines: withParties(0) }))).json();
    expect(unconfirmed.issues.map((i: any) => i.code)).toEqual(["NOMINAL_ON_FY_START"]);
    const ok = await postPOST(json({ goLiveDate: "2026-04-01", lines: withParties(0), confirmNominalToRetained: true }));
    expect(ok.status).toBe(200);
    return { posted: await ok.json(), lines: withParties(0) };
  }

  it("CT-08 + CT-09 on both D13 paths: upload, map, place, refuse a gap, post one OPENING journal", async () => {
    for (const T of [TO, TL]) {
      const { a, customer } = t[T];
      const { posted } = await ct08(T);
      expect(posted.version).toBe(1);
      const je = await JournalEntry.findById(posted.journalId).lean<any>();
      expect(je).toMatchObject({ origin: "opening_balance", status: "posted", header: expect.objectContaining({ journalType: "opening" }) });
      expect(je.header.date.toISOString()).toBe("2026-03-31T18:30:00.000Z"); // 1 April 00:00 IST
      expect(je.header.name).not.toMatch(/^DRAFT\//);
      expect((je.ruleFlags ?? []).map((f: any) => f.rule).filter((r: string) => ["H-05", "H-06", "H-11"].includes(r))).toEqual([]);
      const ar = je.lineIds.filter((l: any) => String(l.accountId) === a["112110"]);
      expect(ar).toHaveLength(2);
      expect(String(ar[0].partnerId)).toBe(customer);
      expect(ar[0].label).toMatch(/INV-2526-0412.*due 2026-03-12/);
      // Nominal balances moved: no income/expense line; retained earnings = opening RE + the year's profit; OCI to the OCI reserve.
      for (const code of ["410110", "710110", "610520", "910110"]) expect(je.lineIds.some((l: any) => String(l.accountId) === a[code])).toBe(false);
      const net = (code: string) => je.lineIds.filter((l: any) => String(l.accountId) === a[code]).reduce((s: number, l: any) => s + Math.round(l.debit * 100) - Math.round(l.credit * 100), 0);
      expect(net("319910")).toBe(-L(365.69) - L(4860 + 62.40 - 2410.50 - 52.30 - 190.80 - 1520.60 - 194.45 + 6.15));
      expect(net("318110")).toBe(L(4.20) + L(8.40 - 2.11));

      const bs = await buildStatement({ tenantId: T, type: "bs", from: "2026-04-01", to: "2026-04-30" });
      expect(bs.validations.map((v) => v.code)).not.toContain("BS_NOT_BALANCED");
      expect(bs.rows.find((r) => r.id === "bs.total_assets")!.cells[0].amountMinor).toBe(L(2791.60)); // assets net of depreciation and ECL
      const pl = await buildStatement({ tenantId: T, type: "pl", from: "2026-04-01", to: "2026-04-30" });
      expect(pl.rows.find((r) => r.id === "pl.profit_for_the_period")?.cells[0].amountMinor ?? 0).toBe(0);
      const inv = await checkLedgerInvariants(T);
      expect(inv.inv1.ok && inv.inv2.ok).toBe(true);
      if (T === TO) expect(inv.inv3.ok).toBe(true);
      expect((await AccountingSettings.findOne({ tenantId: T }).lean<any>()).openingBalances.goLiveDate.toISOString()).toBe("2026-03-31T18:30:00.000Z");
    }
  }, 180_000);

  it("posting again reverses the previous version and keeps it; status shows the version in force", async () => {
    const { a } = t[TO];
    session(TO);
    const status1 = await (await statusGET()).json();
    expect(status1).toMatchObject({ goLiveDate: "2026-04-01", locked: false, current: expect.objectContaining({ version: 1 }) });
    // v2: the bank figure was 1,000 too low; the difference goes to 999920 for now.
    const lines = status1.current.lines.map((l: any) => (l.accountId === a["110210"] ? { ...l, debitMinor: l.debitMinor + 100_000 } : l))
      .filter((l: any) => l.accountId !== a["999920"]);
    const res = await (await postPOST(json({ goLiveDate: "2026-04-01", lines }))).json();
    expect(res).toMatchObject({ version: 2, differenceMinor: 100_000 });
    const v1 = await JournalEntry.findById(status1.current.journalId).lean<any>();
    expect(v1.isReversed).toBe(true);
    const rev = await JournalEntry.findById(res.reversalId).lean<any>();
    expect(String(rev.reversedEntryId)).toBe(String(v1._id));
    const v2 = await JournalEntry.findById(res.journalId).lean<any>();
    const od = v2.lineIds.find((l: any) => String(l.accountId) === a["999920"]);
    expect(Math.round(od.credit * 100)).toBe(100_000);
    expect((await (await statusGET()).json()).current.version).toBe(2);
    expect(await ActivityLog.countDocuments({ tenantId: TO, activity: "opening_balances_posted" })).toBe(2);
    expect((await checkLedgerInvariants(TO)).inv3.ok).toBe(true);
    // The 999920 balance blocks the close of the go-live year (D16.4).
    const plan = await planYearEndClose(TO, "2026-27", new Date("2027-04-05T06:00:00Z"));
    expect(plan.gates.find((g) => g.gate === "MUST_BE_ZERO")?.items).toEqual([expect.objectContaining({ code: "999920", closingMinor: -100_000 })]);
  }, 60_000);

  it("mid-year go-live keeps income and expense as year-to-date figures; no confirmation asked", async () => {
    const { a } = t[TX];
    session(TX);
    const ev = await (await draftPUT(json({
      goLiveDate: "2026-10-01",
      lines: [
        { accountId: a["110210"], debitMinor: 500_000, creditMinor: 0 },
        { accountId: a["410110"], debitMinor: 0, creditMinor: 800_000 },
        { accountId: a["610310"], debitMinor: 300_000, creditMinor: 0 },
      ],
    }, "PUT"))).json();
    expect(ev.evaluation.issues).toEqual([]);
    expect(ev.evaluation.nominalProposal).toBeNull();
    expect(ev.evaluation.lineIds.map((l: any) => l.accountId)).toEqual([a["110210"], a["410110"], a["610310"]]);
  });

  it("refuses other tenants' accounts and parties, suspense lines, bad dates and unreadable uploads", async () => {
    const { a } = t[TX];
    session(TX);
    const res = await (await postPOST(json({
      goLiveDate: "2026-13-01",
      lines: [
        { accountId: t[TO].a["110210"], debitMinor: 100, creditMinor: 0 },
        { accountId: a["999910"], debitMinor: 100, creditMinor: 0 },
        { accountId: a["112110"], debitMinor: 100, creditMinor: 0, parties: [{ partyId: t[TO].customer, amountMinor: 100 }] },
      ],
    }))).json();
    expect(res.code).toBe("OPENING_NOT_READY");
    expect(res.issues.map((i: any) => i.code).sort()).toEqual(["ACCOUNT_NOT_ALLOWED", "INVALID_GO_LIVE_DATE", "PARTY_NOT_FOUND", "UNKNOWN_ACCOUNT"]);
    const form = new FormData();
    form.set("goLiveDate", "2026-04-01");
    form.set("file", new File(["%PDF"], "tb.pdf"));
    const bad = await draftPOST(makeRequest("http://x/api", { method: "POST", body: form }));
    expect(bad.status).toBe(400);
    expect((await bad.json()).code).toBe("UPLOAD_UNREADABLE");
    vi.mocked(auth).mockResolvedValue(null as any);
    expect((await postPOST(json({}))).status).toBe(401);
    expect((await statusGET()).status).toBe(401);
  });

  it("locks the opening after the first year-end close (§67.5 step 7)", async () => {
    session(TL);
    await closeFiscalYear(TL, "2025-26", admin);
    const status = await (await statusGET()).json();
    expect(status.locked).toBe(true);
    const res = await postPOST(json({ goLiveDate: "2026-04-01", lines: status.current.lines }));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("OPENING_LOCKED");
  }, 60_000);
});
