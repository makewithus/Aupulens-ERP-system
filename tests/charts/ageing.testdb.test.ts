/**
 * CH-07 (PRD §63.6) on a disposable local MongoDB.
 * AC-CH-07a: with 1,500 invoices the AR ageing total equals the AR control account (and AP the AP control),
 *   on both D13 paths (ledger store and posted journals).
 * AC-CH-07b: drafts are not counted; a half-paid invoice counts at its residual; IST due-day edges.
 * AC-CH-07c: bills never appear in the receivables invoice timeline.
 * Plus: a bucket click's list filter returns exactly that bucket's documents; the analytics route contract.
 */
import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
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
import Invoice from "@/models/finance/Invoice";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { computeSeries } from "@/lib/analytics/metrics/service";
import { todayIst } from "@/lib/analytics/metrics/ageing";
import { chartSeriesResponseSchema, type SeriesQuery } from "@/lib/analytics/metrics/contract";
import { POST as batchPOST } from "@/app/api/analytics/v1/batch/route";
import { GET as salesInvoicesGET } from "@/app/api/sales/invoices/route";
import { GET as billsGET } from "@/app/api/finance/bills/route";
import { GET as vizGET } from "@/app/api/finance/visualization/route";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";
import { ageingDrill } from "@/components/finance/charts/FinanceCharts";

const run = process.env.QA_RUN_DB_TESTS === "1";
const TF = "t-ch07-flagged"; // D13 cut over: journal_lines
const TU = "t-ch07-legacy"; // posted journals
const TB = "t-ch07-buckets";
const TENANTS = [TF, TU, TB];
const USER = new mongoose.Types.ObjectId().toString();
const CUSTOMER = new mongoose.Types.ObjectId();
const VENDOR = new mongoose.Types.ObjectId();

const addDays = (d: string, n: number) => {
  const [y, m, dd] = d.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10);
};
/** 00:00 IST on `day` + `minutes`. */
const ist = (day: string, minutes = 0) => new Date(Date.parse(`${day}T00:00:00+05:30`) + minutes * 60_000);
const r2 = (x: number) => Math.round(x * 100) / 100;

async function clean() {
  const q = { tenantId: { $in: TENANTS } };
  await Promise.all([
    Account.deleteMany(q), AccountRole.deleteMany(q), Counter.deleteMany(q), JournalEntry.deleteMany(q), JournalLine.deleteMany(q),
    LedgerBalance.deleteMany(q), Invoice.deleteMany(q), SalesInvoice.deleteMany(q), Organization.deleteMany({ subdomain: { $in: TENANTS } }),
  ]);
}

async function chart(T: string, flagged: boolean) {
  await Organization.create({ name: T, subdomain: T, ownerUserId: USER, settings: flagged ? { ledger: { v2: { reports: true } } } : {} });
  await applyStartingChart({ tenantId: T, createdBy: USER, rows: inStartingChart(["trading"]) });
  const accts = await Account.find({ tenantId: T }).lean<any[]>();
  return Object.fromEntries(accts.map((a) => [a.code, String(a._id)])) as Record<string, string>;
}

/** One posted journal: `lines` on `side` of `acct`, balanced by one line on `other`. */
async function post(T: string, acct: string, other: string, amounts: number[], debitAcct: boolean) {
  const total = r2(amounts.reduce((a, x) => a + x, 0));
  const line = (accountId: string, amount: number, debit: boolean) => ({ accountId, debit: debit ? amount : 0, credit: debit ? 0 : amount });
  return createPostedJournalEntry({
    tenantId: T, origin: "manual", voucherType: "journal", createdBy: USER,
    header: { journalType: "general", date: new Date() },
    lineIds: [...amounts.map((x) => line(acct, x, debitAcct)), line(other, total, !debitAcct)],
  } as any, null, { emitEvent: false });
}

const salesInvoice = (T: string, i: number, totalAmount: number, dueDate: Date, status: string, paid = 0) => ({
  tenantId: T, number: `INV-${i}`, customerId: CUSTOMER, invoiceDate: new Date(), dueDate, status,
  lineItems: [{ name: "Item", qty: 1, unitPrice: totalAmount, lineTotal: totalAmount }],
  taxableAmount: totalAmount, totalAmount,
  payments: paid ? [{ amount: paid, date: new Date(), mode: "Bank" }] : [],
});
const finInvoice = (T: string, name: string, moveType: string, state: string, amountResidual: number, dueDate: Date) => ({
  tenantId: T, name, moveType, state, partnerId: moveType.startsWith("out") ? CUSTOMER : VENDOR, amountTotal: amountResidual, amountResidual, dueDate,
});

/** 1,500 sales invoices (drafts, cancelled, paid, half-paid) plus legacy finance invoices, a credit note and bills; GL posted to match. */
async function seedBig(T: string, flagged: boolean) {
  const a = await chart(T, flagged);
  const today = todayIst();
  const docs: any[] = [];
  const arDebits: number[] = [];
  const receipts: number[] = [];
  for (let i = 0; i < 1500; i++) {
    const total = r2(1000 + i * 0.37);
    const due = ist(addDays(today, 20 - (i % 150)), i % 2 ? 0 : 23 * 60 + 59);
    if (i % 11 === 0) { docs.push(salesInvoice(T, i, total, due, "draft")); continue; } // never posted
    if (i % 13 === 0) { docs.push(salesInvoice(T, i, total, due, "cancelled")); continue; } // reversed: no AR
    arDebits.push(total);
    if (i % 7 === 0) { docs.push(salesInvoice(T, i, total, due, "paid", total)); receipts.push(total); continue; }
    if (i % 3 === 0) { const half = r2(total / 2); docs.push(salesInvoice(T, i, total, due, "partially_paid", half)); receipts.push(half); continue; }
    docs.push(salesInvoice(T, i, total, due, "saved"));
  }
  await SalesInvoice.insertMany(docs);
  for (let k = 0; k < arDebits.length; k += 150) await post(T, a["112110"], a["410110"], arDebits.slice(k, k + 150), true);
  for (let k = 0; k < receipts.length; k += 150) await post(T, a["112110"], a["110210"], receipts.slice(k, k + 150), false);

  await Invoice.insertMany([
    finInvoice(T, "LEG-1", "out_invoice", "posted", 2500.55, ist(addDays(today, -100))),
    finInvoice(T, "LEG-2", "out_invoice", "posted", 700, ist(addDays(today, 5))),
    finInvoice(T, "LEG-3", "out_refund", "posted", 100.1, ist(addDays(today, -3))),
    finInvoice(T, "LEG-4", "out_invoice", "draft", 9999, ist(today)),
    finInvoice(T, "BILL-1", "in_invoice", "posted", 4000.4, ist(addDays(today, -40))),
    finInvoice(T, "BILL-2", "in_invoice", "posted", 1200, ist(addDays(today, 10))),
    finInvoice(T, "BILL-3", "in_invoice", "draft", 8888, ist(today)),
  ]);
  await post(T, a["112110"], a["410110"], [2500.55, 700], true);
  await post(T, a["112110"], a["410110"], [100.1], false);
  await post(T, a["210110"], a["610310"], [4000.4, 1200], false);
  const residual = docs.filter((d) => ["saved", "partially_paid"].includes(d.status)).reduce((s, d) => s + Math.round(d.totalAmount * 100) - Math.round((d.payments[0]?.amount ?? 0) * 100), 0);
  return { arMinor: residual + 250055 + 70000 - 10010, apMinor: 400040 + 120000 };
}

const q = (metric: SeriesQuery["metric"]): SeriesQuery => ({ metric, from: todayIst(), to: todayIst(), grain: "day", compare: "none" });
const asAdmin = (T: string) => vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "admin" } } as any);

describe.skipIf(!run)("CH-07 receivables and payables ageing (disposable DB)", () => {
  const expected: Record<string, { arMinor: number; apMinor: number }> = {};

  beforeAll(async () => {
    await connectDB();
    await clean();
    expected[TF] = await seedBig(TF, true);
    expected[TU] = await seedBig(TU, false);
  }, 300_000);
  afterAll(async () => {
    await clean();
  });

  it("AC-CH-07a: 1,500 invoices; ageing totals equal the AR and AP control accounts on both D13 paths, identically", async () => {
    const out: Record<string, unknown> = {};
    for (const T of [TF, TU]) {
      const [ar, ap] = await computeSeries(T, [q("fin.ar_ageing"), q("fin.ap_ageing")]);
      for (const r of [ar, ap]) expect(chartSeriesResponseSchema.safeParse(r).success).toBe(true);
      expect(Math.round(ar.total! * 100)).toBe(expected[T].arMinor);
      expect(ar.stamp.reconciles).toMatchObject({ report: "bs", line: "ar_control", diff: 0 });
      expect(Math.round(ar.stamp.reconciles!.value * 100)).toBe(expected[T].arMinor);
      expect(Math.round(ap.total! * 100)).toBe(expected[T].apMinor);
      expect(ap.stamp.reconciles).toMatchObject({ line: "ap_control", diff: 0 });
      expect(ar.state).toBe("ok");
      const members = Object.values(ar.buckets[0].series!).reduce((s, v) => s + Math.round((v ?? 0) * 100), 0);
      expect(members).toBe(expected[T].arMinor); // buckets sum to the total
      expect(Object.keys(ar.buckets[0].series!)).toEqual(["Not due", "1–30", "31–60", "61–90", "90+"]);
      out[T] = [ar.buckets, ap.buckets];
    }
    expect(out[TF]).toEqual(out[TU]);
    expect((await computeSeries(TF, [q("fin.ap_ageing")]))[0].stamp.source).toBe("ledger_store");
    expect((await computeSeries(TU, [q("fin.ap_ageing")]))[0].stamp.source).toBe("posted_journals");
  }, 120_000);

  it("AC-CH-07b: a draft is not counted, a half-paid invoice counts at its residual, IST due-day edges", async () => {
    const a = await chart(TB, false);
    const today = todayIst();
    await SalesInvoice.insertMany([
      salesInvoice(TB, 1, 1000, ist(today), "saved"), // due 00:00 IST today: not due
      salesInvoice(TB, 2, 2000, ist(addDays(today, -45)), "partially_paid", 1000), // 31–60 at its residual 1,000
      salesInvoice(TB, 3, 5000, ist(addDays(today, -45)), "draft"), // never counted
      salesInvoice(TB, 4, 300, ist(today, -1), "saved"), // 23:59 IST yesterday: 1–30
    ]);
    await post(TB, a["112110"], a["410110"], [1000, 2000, 300], true);
    await post(TB, a["112110"], a["110210"], [1000], false);
    const [ar] = await computeSeries(TB, [q("fin.ar_ageing")]);
    expect(ar.buckets[0].series).toEqual({ "Not due": 1000, "1–30": 300, "31–60": 1000, "61–90": 0, "90+": 0 });
    expect(ar.total).toBe(2300);
    expect(ar.stamp.reconciles?.diff).toBe(0);

    // A bucket click opens the list filtered to exactly that bucket's open documents.
    expect(ageingDrill("ar")(ar.buckets[0], "31–60")).toBe("/finance/receivables?ageing=31_60");
    expect(ageingDrill("ap")(ar.buckets[0], undefined)).toBe("/finance/payables");
    asAdmin(TB);
    const list = await (await salesInvoicesGET(makeRequest("http://x/api/sales/invoices?ageing=31_60&limit=50"))).json();
    expect(list.data.map((d: any) => d.number)).toEqual(["INV-2"]);
    expect((await (await salesInvoicesGET(makeRequest("http://x/api/sales/invoices?ageing=1_30"))).json()).data.map((d: any) => d.number)).toEqual(["INV-4"]);
    expect((await salesInvoicesGET(makeRequest("http://x/api/sales/invoices?ageing=bogus"))).status).toBe(400);
  }, 60_000);

  it("bills list filter by bucket returns only open posted bills in that bucket", async () => {
    asAdmin(TF);
    const res = await billsGET(makeRequest("http://x/api/finance/bills?ageing=31_60&limit=50"));
    expect((await res.json()).bills.map((b: any) => b.name)).toEqual(["BILL-1"]);
  });

  it("AC-CH-07c: bills never appear in the receivables invoice timeline", async () => {
    const T = TB;
    const tomorrow = ist(addDays(todayIst(), 1), 600);
    await Invoice.insertMany([finInvoice(T, "TL-INV", "out_invoice", "posted", 111, tomorrow), finInvoice(T, "TL-BILL", "in_invoice", "posted", 9000, tomorrow)]);
    asAdmin(T);
    const body = await (await vizGET(makeRequest("http://x/api/finance/visualization?type=invoice-timeline&dateRange=30&groupBy=day"))).json();
    const rows = body.data ?? body;
    expect(rows.reduce((s: number, r: any) => s + r.total, 0)).toBe(111);
  });

  it("route: ageing is as at today (400 for an earlier `to` or a compare), 200 with the contract otherwise", async () => {
    asAdmin(TF);
    const call = (series: unknown[]) => batchPOST(makeRequest("http://x/api/analytics/v1/batch", { method: "POST", body: JSON.stringify({ series }) }));
    const yesterday = addDays(todayIst(), -1);
    expect((await call([{ ...q("fin.ar_ageing"), from: yesterday, to: yesterday }])).status).toBe(400);
    expect((await call([{ ...q("fin.ar_ageing"), compare: "prev_period" }])).status).toBe(400);
    const ok = await call([q("fin.ar_ageing"), { metric: "fin.revenue", from: "2026-04-01", to: todayIst(), grain: "month" }]);
    expect(ok.status).toBe(200);
    const { series } = await ok.json();
    expect(series[0].stamp.reconciles.diff).toBe(0);
  });
});
