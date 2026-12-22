/**
 * PLT-12 (Cross-module 03 p. 15, D41): Business Twin on balances. The opening position is the tenant's
 * balances (`getAccountBalances`: ledger_balances for D13 cut-over tenants, posted journals otherwise);
 * open documents from sales and purchasing are expected cash events; a scenario (late payment, supplier
 * delay, hiring plan, price rise) changes those events. Every event runs as a dry-run `preview()` through
 * the posting rules, and the previewed lines are applied to a COPY of the balances, so the simulated cash
 * curve uses the same rules as reality. Nothing is written except what `preview` itself ensures (rules).
 */
import { inrMinor } from "@/lib/accounting/fxRate";
import Invoice from "@/models/finance/Invoice";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import SaleOrder from "@/models/sales/SaleOrder";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { getAccountBalances } from "@/lib/accounting/accountBalances";
import { findRoleAccount } from "@/lib/accounting/accountRoles";
import { preview, type BusinessEventInput } from "@/lib/accounting/postEvent";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { OPEN_SALES_INVOICE, todayIst } from "@/lib/analytics/metrics/ageing";

export type TwinScenario =
  | { kind: "late_payment"; days: number; partyId?: string; docId?: string }
  | { kind: "supplier_delay"; days: number; partyId: string }
  | { kind: "hiring_plan"; startDate: string; headcount: number; monthlyGrossMinor: number; monthlyNetMinor?: number }
  | { kind: "price_rise"; pct: number };

type Source = "ar" | "ap" | "so" | "po" | "payroll";
export interface TwinFlow { source: Source; docId: string; partyId: string; day: string; amountMinor: number; grossMinor?: number }

export class TwinError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) { super(message); this.name = "TwinError"; }
}

/** Orders have no expected cash date: assume this many days after the order date (listed in `assumptions`). */
export const ORDER_TERMS_DAYS = 30;
// shortcut: caps previews per run; batch previews per (day, party) if tenants hit it.
export const MAX_TWIN_EVENTS = 400;
const OPEN_ORDER = { $in: [DOCUMENT_STATUS.PENDING_APPROVAL, DOCUMENT_STATUS.APPROVED, DOCUMENT_STATUS.POSTED] };
const DAY_MS = 86_400_000;
const istDay = (d: Date | string) => new Date(new Date(d).getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
const dayNum = (day: string) => Date.parse(`${day}T00:00:00Z`) / DAY_MS;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const toMinor = (rupees: unknown) => Math.round(Number(rupees || 0) * 100);

/** Open documents as expected cash events (minor units, IST days). */
export async function loadOpenFlows(tenantId: string): Promise<TwinFlow[]> {
  const [sales, legacyAr, bills, orders, pos] = await Promise.all([
    SalesInvoice.find({ tenantId, ...OPEN_SALES_INVOICE, isCreditNote: { $ne: true } }).select("customerId dueDate totalAmount payments.amount").lean<any[]>(),
    Invoice.find({ tenantId, state: DOCUMENT_STATUS.POSTED, moveType: "out_invoice", amountResidual: { $gt: 0 } }).select("partnerId dueDate invoiceDate amountResidual currencyId exchangeRate").lean<any[]>(),
    Invoice.find({ tenantId, state: DOCUMENT_STATUS.POSTED, moveType: "in_invoice", amountResidual: { $gt: 0 } }).select("partnerId dueDate invoiceDate amountResidual currencyId exchangeRate").lean<any[]>(),
    SaleOrder.find({ tenantId, status: OPEN_ORDER, $or: [{ invoiceIds: { $exists: false } }, { invoiceIds: { $size: 0 } }] }).select("header.partnerId header.dateOrder totals.amountTotal").lean<any[]>(),
    PurchaseOrder.find({ tenantId, status: OPEN_ORDER, $or: [{ invoiceIds: { $exists: false } }, { invoiceIds: { $size: 0 } }] }).select("partnerId dateOrder totals.amountTotal").lean<any[]>(),
  ]);
  const flows: TwinFlow[] = [];
  for (const s of sales) {
    const amountMinor = toMinor(s.totalAmount) - (s.payments ?? []).reduce((t: number, p: any) => t + toMinor(p.amount), 0);
    if (amountMinor > 0) flows.push({ source: "ar", docId: String(s._id), partyId: String(s.customerId), day: istDay(s.dueDate ?? new Date()), amountMinor });
  }
  for (const [list, source] of [[legacyAr, "ar"], [bills, "ap"]] as const) {
    for (const b of list) flows.push({ source, docId: String(b._id), partyId: String(b.partnerId), day: istDay(b.dueDate ?? b.invoiceDate ?? new Date()), amountMinor: inrMinor(b, b.amountResidual) });
  }
  for (const o of orders) {
    const amountMinor = toMinor(o.totals?.amountTotal);
    if (amountMinor > 0 && o.header?.partnerId) flows.push({ source: "so", docId: String(o._id), partyId: String(o.header.partnerId), day: addDays(istDay(o.header.dateOrder ?? new Date()), ORDER_TERMS_DAYS), amountMinor });
  }
  for (const o of pos) {
    const amountMinor = toMinor(o.totals?.amountTotal);
    if (amountMinor > 0 && o.partnerId) flows.push({ source: "po", docId: String(o._id), partyId: String(o.partnerId), day: addDays(istDay(o.dateOrder ?? new Date()), ORDER_TERMS_DAYS), amountMinor });
  }
  return flows;
}

/** Pure: the scenario's version of the flows. */
export function applyScenario(flows: TwinFlow[], s: TwinScenario, horizonEnd: string): TwinFlow[] {
  if (s.kind === "late_payment") {
    return flows.map((f) => ((f.source === "ar" || f.source === "so") && (!s.partyId || f.partyId === s.partyId) && (!s.docId || f.docId === s.docId) ? { ...f, day: addDays(f.day, s.days) } : f));
  }
  if (s.kind === "supplier_delay") {
    // Goods arrive late, so the supplier is billed and paid later.
    return flows.map((f) => (f.source === "po" && f.partyId === s.partyId ? { ...f, day: addDays(f.day, s.days) } : f));
  }
  if (s.kind === "price_rise") {
    // Only orders not yet invoiced are repriced; issued invoices keep their amount.
    return flows.map((f) => (f.source === "so" ? { ...f, amountMinor: Math.round(f.amountMinor * (1 + s.pct / 100)) } : f));
  }
  const extra: TwinFlow[] = [];
  const grossMinor = s.headcount * s.monthlyGrossMinor;
  const netMinor = s.headcount * (s.monthlyNetMinor ?? s.monthlyGrossMinor);
  for (let m = 0, day = s.startDate; day <= horizonEnd; m++) {
    extra.push({ source: "payroll", docId: `twin-hire-${m}`, partyId: "", day, amountMinor: netMinor, grossMinor });
    const [y, mo, d] = s.startDate.split("-").map(Number);
    const next = new Date(Date.UTC(y, mo - 1 + m + 1, 1));
    const last = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
    day = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth(), Math.min(d, last))).toISOString().slice(0, 10);
  }
  return [...flows, ...extra];
}

export function parseScenario(raw: unknown): TwinScenario {
  const s = (raw ?? {}) as Record<string, unknown>;
  const int = (v: unknown, min: number, max: number, name: string) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new TwinError("BAD_SCENARIO", 400, `${name} must be an integer between ${min} and ${max}.`);
    return n;
  };
  const id = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  if (s.kind === "late_payment") return { kind: "late_payment", days: int(s.days, 1, 365, "days"), partyId: id(s.partyId), docId: id(s.docId) };
  if (s.kind === "supplier_delay") {
    const partyId = id(s.partyId);
    if (!partyId) throw new TwinError("BAD_SCENARIO", 400, "supplier_delay needs partyId.");
    return { kind: "supplier_delay", days: int(s.days, 1, 365, "days"), partyId };
  }
  if (s.kind === "price_rise") {
    const pct = Number(s.pct);
    if (!Number.isFinite(pct) || pct <= -100 || pct > 1000) throw new TwinError("BAD_SCENARIO", 400, "pct must be a number above -100 and at most 1000.");
    return { kind: "price_rise", pct };
  }
  if (s.kind === "hiring_plan") {
    if (typeof s.startDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s.startDate)) throw new TwinError("BAD_SCENARIO", 400, "startDate must be yyyy-mm-dd.");
    const gross = int(s.monthlyGrossMinor, 1, 1e12, "monthlyGrossMinor");
    const net = s.monthlyNetMinor === undefined ? undefined : int(s.monthlyNetMinor, 0, gross, "monthlyNetMinor");
    return { kind: "hiring_plan", startDate: s.startDate, headcount: int(s.headcount, 1, 10_000, "headcount"), monthlyGrossMinor: gross, ...(net === undefined ? {} : { monthlyNetMinor: net }) };
  }
  throw new TwinError("BAD_SCENARIO", 400, "kind must be late_payment, supplier_delay, hiring_plan or price_rise.");
}

export interface TwinResult {
  asOf: string;
  balanceSource: string;
  openingCashMinor: number;
  weeks: Array<{ weekStart: string; baselineMinor: number; scenarioMinor: number; deltaMinor: number }>;
  lowestDeltaMinor: number;
  events: { baseline: number; scenario: number };
  skipped: Array<{ docId: string; code: string; detail: string }>;
  assumptions: string[];
}

export async function simulateScenario(tenantId: string, scenario: TwinScenario, opts: { weeks?: number; today?: string } = {}): Promise<TwinResult> {
  const weeks = Math.min(Math.max(opts.weeks ?? 12, 4), 26);
  const today = opts.today ?? todayIst();
  const week0 = addDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7)); // Monday
  const horizonEnd = addDays(week0, weeks * 7 - 1);

  const [balances, bank, cash, salaryPayable] = await Promise.all([
    getAccountBalances(tenantId, { to: today, includeInactive: true }),
    findRoleAccount(tenantId, "bank"),
    findRoleAccount(tenantId, "cash"),
    findRoleAccount(tenantId, "salary_payable"),
  ]);
  const settleAccount = bank ?? cash;
  if (!settleAccount) throw new TwinError("TWIN_NO_BANK", 422, "No bank or cash account is set for this workspace.");
  const cashIds = new Set(balances.accounts.filter((a) => a.accountClass === "cash" || a.accountClass === "bank").map((a) => a.id));
  cashIds.add(String(settleAccount._id));
  const opening = new Map(balances.accounts.map((a) => [a.id, a.closingMinor]));
  const openingCashMinor = [...cashIds].reduce((t, id) => t + (opening.get(id) ?? 0), 0);

  const baselineFlows = await loadOpenFlows(tenantId);
  const skipped: TwinResult["skipped"] = [];
  const memo = new Map<string, Promise<Array<{ accountId: string; netMinor: number }> | null>>();
  const actor = { kind: "system" as const, id: "business-twin" };

  const linesFor = (f: TwinFlow, day: string) => {
    const key = `${f.source}|${f.partyId}|${f.amountMinor}|${f.grossMinor ?? 0}|${day}`;
    if (!memo.has(key)) {
      const rupees = f.amountMinor / 100;
      const occurredAt = new Date(`${day}T12:00:00+05:30`);
      const event: BusinessEventInput =
        f.source === "payroll"
          ? { type: "hr.payroll.finalised", docId: `twin:${f.docId}`, occurredAt, payload: { docNumber: "TWIN", gross: (f.grossMinor ?? f.amountMinor) / 100, net: rupees, statutory: ((f.grossMinor ?? f.amountMinor) - f.amountMinor) / 100 } }
          : f.source === "ar" || f.source === "so"
            ? { type: "sales.payment.received", docId: `twin:${f.docId}`, occurredAt, payload: { docNumber: "TWIN", partnerId: f.partyId, netReceived: rupees, allocated: rupees, depositAccountId: String(settleAccount._id) } }
            : { type: "purchase.bill.paid", docId: `twin:${f.docId}`, occurredAt, payload: { docNumber: "TWIN", partnerId: f.partyId, netPaid: rupees, allocated: rupees, paymentAccountId: String(settleAccount._id) } };
      memo.set(key, preview({ tenantId, actor, hypothetical: f.source === "payroll" }, event).then((r) => {
        if ("code" in r) { skipped.push({ docId: f.docId, code: r.code, detail: r.detail }); return null; }
        const lines = r.lines.map((l: any) => ({ accountId: String(l.accountId), netMinor: Math.round(Number(l.debit || 0) * 100) - Math.round(Number(l.credit || 0) * 100) }));
        // shortcut: the payroll rule accrues salary payable; the twin pays the net out the same day (statutory/TDS dues not simulated).
        if (f.source === "payroll" && salaryPayable) {
          const payable = lines.filter((l) => l.accountId === String(salaryPayable._id)).reduce((t, l) => t - l.netMinor, 0);
          if (payable > 0) lines.push({ accountId: String(salaryPayable._id), netMinor: payable }, { accountId: String(settleAccount._id), netMinor: -payable });
        }
        return lines;
      }));
    }
    return memo.get(key)!;
  };

  const curve = async (flows: TwinFlow[]) => {
    const due = flows
      .map((f) => ({ f, day: f.day < today ? today : f.day })) // overdue: expected now
      .filter((x) => x.day <= horizonEnd)
      .sort((a, b) => a.day.localeCompare(b.day));
    if (due.length > MAX_TWIN_EVENTS) throw new TwinError("TWIN_TOO_MANY_EVENTS", 422, `More than ${MAX_TWIN_EVENTS} open documents in the horizon; shorten it.`);
    const copy = new Map(opening);
    const weekly = new Array<number>(weeks).fill(0);
    for (const { f, day } of due) {
      const lines = await linesFor(f, day);
      if (!lines) continue;
      for (const l of lines) copy.set(l.accountId, (copy.get(l.accountId) ?? 0) + l.netMinor);
      weekly[Math.floor((dayNum(day) - dayNum(week0)) / 7)] += lines.filter((l) => cashIds.has(l.accountId)).reduce((t, l) => t + l.netMinor, 0);
    }
    let running = openingCashMinor;
    return { count: due.length, points: weekly.map((w) => (running += w)) };
  };

  const base = await curve(baselineFlows);
  const scen = await curve(applyScenario(baselineFlows, scenario, horizonEnd));
  const weeksOut = base.points.map((b, i) => ({ weekStart: addDays(week0, i * 7), baselineMinor: b, scenarioMinor: scen.points[i], deltaMinor: scen.points[i] - b }));
  const seen = new Set<string>();
  return {
    asOf: today,
    balanceSource: balances.source,
    openingCashMinor,
    weeks: weeksOut,
    lowestDeltaMinor: Math.min(0, ...weeksOut.map((w) => w.deltaMinor)),
    events: { baseline: base.count, scenario: scen.count },
    skipped: skipped.filter((s) => !seen.has(s.docId + s.code) && seen.add(s.docId + s.code)),
    assumptions: [
      "Overdue items are expected in the first week.",
      `Open sales and purchase orders not yet invoiced are expected ${ORDER_TERMS_DAYS} days after the order date.`,
      "Recurring payroll, tax dues and other planned spend are not in the baseline.",
    ],
  };
}
