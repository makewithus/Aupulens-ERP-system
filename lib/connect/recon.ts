/**
 * §64.7 reconciliations (INT-08, D22), each stored in `recon_runs` (one row per check and key, overwritten on re-run):
 *  - payout closure: the settlement's items (its payments less their fees, from the recon rows) sum to the payout,
 *    and the clearing account residual of those events is 0;
 *  - bank arrival: a bank line with the payout's UTR (and amount), or the only same-amount line within ±3 days;
 *    after 3 business days without one, it fails (in-transit ageing);
 *  - provider vs ledger (daily, for the previous IST day): the provider's own list of captured payments, refunds,
 *    payouts and fees = canonical events = posted journal totals, per object and per currency, so a missed webhook
 *    shows up as a named object id (AC-INT-08b).
 * A check that is not passing raises one `integration_exception` alert per key (resolved when it passes).
 * Deterministic: no model is called. Read-only towards the ledger. Server only.
 */
import mongoose from "mongoose";
import CanonicalEvent, { type ICanonicalEvent } from "@/models/shared/CanonicalEvent";
import Connection from "@/models/shared/Connection";
import ReconRun, { type IReconRun, type ReconCheck, type ReconDiff, type ReconStatus, type ReconTotal } from "@/models/shared/ReconRun";
import JournalEntry from "@/models/finance/JournalEntry";
import PlatformAlert from "@/models/platform/PlatformAlert";
import { emitPlatformAlert } from "@/lib/platform/alerts/emit";
import { resolveAlertsForKey } from "@/lib/platform/alerts/conditions";
import { PLATFORM_ALERT_TYPE, PLATFORM_SEVERITY } from "@/lib/constants/statuses";
import { businessDate, businessDayRange } from "@/lib/accounting/reportDate";
import { resolveCredentials } from "@/lib/integrations/connectionService";
import { getConnectConnector } from "./connectors";
import type { CanonicalEvent as Canonical } from "./canonical";
import { idempotencyKey } from "./postingRules";
import { pullObjects } from "./poll";
import { runConnectWorker } from "./worker";

type Ev = ICanonicalEvent & { _id: mongoose.Types.ObjectId };
const DAY_MS = 86_400_000;
export const BANK_ARRIVAL_WINDOW_DAYS = 3;
export const BANK_ARRIVAL_BUSINESS_DAYS = 3;
/** Provider objects the daily check compares, and the canonical types they post as. */
const DAILY_OBJECTS = ["payments", "refunds", "settlements"];
const DAILY_TYPES = ["payment.captured", "refund.created", "payout.paid", "fee.charged"];
const PAGE_LIMIT = 50;

const paise = (major: number) => Math.round(Number(major || 0) * 100);

/** Posted journals' debit total per journal id (paise). */
async function journalTotals(tenantId: string, ids: unknown[]) {
  const js = ids.length ? await JournalEntry.find({ tenantId, _id: { $in: ids }, status: "posted" }, "lineIds.debit lineIds.credit lineIds.accountId").lean<Array<{ _id: unknown; lineIds: Array<{ debit: number; credit: number; accountId: unknown }> }>>() : [];
  return new Map(js.map((j) => [String(j._id), j]));
}
const ledgerOf = (ev: Pick<Ev, "state" | "journalIds"> | undefined, js: Awaited<ReturnType<typeof journalTotals>>) =>
  ev?.state === "posted" ? ev.journalIds.reduce((s, id) => s + (js.get(String(id))?.lineIds.reduce((t, l) => t + paise(l.debit), 0) ?? 0), 0) : 0;

const alertKey = (connectionId: unknown, check: ReconCheck, key: string) => `connect-recon:${String(connectionId)}:${check}:${key}`;

async function store(tenantId: string, connectionId: unknown, check: ReconCheck, key: string, now: Date, r: Partial<IReconRun> & { status: ReconStatus }, alertMessage?: string) {
  const run = await ReconRun.findOneAndUpdate(
    { tenantId, connectionId, check, key },
    { $set: { currency: null, expectedMinor: null, matchedMinor: null, residualMinor: null, bankLineId: null, totals: [], diffs: [], ...r, runAt: now } },
    { upsert: true, new: true, runValidators: true },
  ).lean<IReconRun & { _id: unknown }>();
  const dedupeKey = alertKey(connectionId, check, key);
  if (r.status === "pass") await resolveAlertsForKey(PLATFORM_ALERT_TYPE.INTEGRATION_EXCEPTION, dedupeKey);
  else if (alertMessage && !(await PlatformAlert.exists({ alertType: PLATFORM_ALERT_TYPE.INTEGRATION_EXCEPTION, resolvedAt: { $exists: false }, "metadata.dedupeKey": dedupeKey }))) {
    await emitPlatformAlert({
      tenantId, alertType: PLATFORM_ALERT_TYPE.INTEGRATION_EXCEPTION, severity: r.status === "fail" ? PLATFORM_SEVERITY.ERROR : PLATFORM_SEVERITY.WARNING,
      message: alertMessage, metadata: { dedupeKey, connectionId: String(connectionId), check, key, reconRunId: String(run!._id) },
    });
  }
  return run!;
}

/** Payout closure for one posted payout (`payout.paid`, key = settlement id). */
export async function checkPayoutClosure(tenantId: string, payout: Ev, now = new Date()) {
  const connectionId = payout.connectionId;
  const settlementId = payout.source.objectId;
  const fees = await CanonicalEvent.find({ tenantId, connectionId, type: "fee.charged", "payload.settlementId": settlementId }).lean<Ev[]>();
  const paymentIds = fees.map((f) => String(f.payload.paymentId ?? f.source.objectId));
  const payments = await CanonicalEvent.find({ tenantId, connectionId, type: "payment.captured", "source.objectId": { $in: paymentIds } }).lean<Ev[]>();
  const byId = new Map(payments.map((p) => [p.source.objectId, p]));
  const diffs: ReconDiff[] = [];
  for (const f of fees) {
    const pid = String(f.payload.paymentId ?? f.source.objectId);
    const p = byId.get(pid);
    if (!p) diffs.push({ objectId: pid, type: "payment.captured", issue: "settled by the provider but no canonical payment" });
    else if (p.state !== "posted") diffs.push({ objectId: pid, type: "payment.captured", issue: `payment is ${p.state}, not posted`, canonicalMinor: p.amountMinor });
    if (f.state !== "posted") diffs.push({ objectId: pid, type: "fee.charged", issue: `fee is ${f.state}, not posted`, canonicalMinor: f.amountMinor });
  }
  if (!fees.length) diffs.push({ objectId: settlementId, type: "payout.paid", issue: "no settlement items yet (recon rows not pulled)" });
  // shortcut: items are payments less their fees; refunds/adjustments inside a settlement are not itemized yet (they show as a residual).
  const matched = payments.reduce((s, p) => s + (p.amountMinor ?? 0), 0) - fees.reduce((s, f) => s + (f.amountMinor ?? 0), 0);
  const expected = payout.amountMinor ?? 0;

  const conn = await Connection.findOne({ _id: connectionId, tenantId }, "settings").lean<{ settings?: { clearingAccountId?: unknown } }>();
  const clearing = conn?.settings?.clearingAccountId ? String(conn.settings.clearingAccountId) : null;
  const evs = [...payments, ...fees, payout];
  const js = await journalTotals(tenantId, evs.filter((e) => e.state === "posted").flatMap((e) => e.journalIds));
  const residual = clearing
    ? [...js.values()].flatMap((j) => j.lineIds).filter((l) => String(l.accountId) === clearing).reduce((s, l) => s + paise(l.debit) - paise(l.credit), 0)
    : matched - expected;
  if (matched !== expected) diffs.push({ objectId: settlementId, type: "payout.paid", issue: `items sum to ${matched}, payout is ${expected}`, providerMinor: expected, canonicalMinor: matched });
  const status: ReconStatus = !diffs.length && residual === 0 ? "pass" : "open";
  return store(tenantId, connectionId, "payout_closure", settlementId, now, { status, currency: payout.currency, expectedMinor: expected, matchedMinor: matched, residualMinor: residual, diffs },
    `Payout ${settlementId} is not closed: ${diffs.map((d) => `${d.objectId} ${d.issue}`).join("; ") || `clearing residual ${residual}`}.`);
}

/** Weekdays (IST) strictly after `from` up to `to`. */
export function businessDaysBetween(from: Date, to: Date) {
  let n = 0;
  for (let d = Date.parse(`${businessDate(from)}T12:00:00+05:30`) + DAY_MS; d <= to.getTime(); d += DAY_MS) {
    const dow = new Date(d + 5.5 * 3_600_000).getUTCDay();
    if (dow !== 0 && dow !== 6) n += 1;
  }
  return n;
}

/** Bank arrival for one posted payout: the bank line that carries it (any connection of the workspace). */
export async function checkBankArrival(tenantId: string, payout: Ev, now = new Date()) {
  const base = { tenantId, type: "bank.line", amountMinor: payout.amountMinor, currency: payout.currency };
  const utr = typeof payout.payload.utr === "string" ? payout.payload.utr : null;
  let line = utr ? await CanonicalEvent.findOne({ ...base, "payload.utr": utr }).lean<Ev>() : null;
  if (!line) {
    const at = +payout.occurredAt;
    const near = await CanonicalEvent.find({ ...base, occurredAt: { $gte: new Date(at - BANK_ARRIVAL_WINDOW_DAYS * DAY_MS), $lte: new Date(at + BANK_ARRIVAL_WINDOW_DAYS * DAY_MS) } }).limit(2).lean<Ev[]>();
    if (near.length === 1) line = near[0];
  }
  const key = payout.source.objectId;
  if (line) return store(tenantId, payout.connectionId, "bank_arrival", key, now, { status: "pass", currency: payout.currency, expectedMinor: payout.amountMinor, matchedMinor: line.amountMinor, residualMinor: 0, bankLineId: line.source.objectId });
  const late = businessDaysBetween(payout.occurredAt, now) > BANK_ARRIVAL_BUSINESS_DAYS;
  return store(tenantId, payout.connectionId, "bank_arrival", key, now, { status: late ? "fail" : "open", currency: payout.currency, expectedMinor: payout.amountMinor, matchedMinor: 0, residualMinor: payout.amountMinor },
    late ? `Payout ${key}${utr ? ` (UTR ${utr})` : ""} has not reached the bank after ${BANK_ARRIVAL_BUSINESS_DAYS} business days.` : undefined);
}

/** Every provider object of one IST day, normalized (pure) to the canonical types the daily check compares. */
async function providerDay(tenantId: string, connectionId: string, day: string) {
  const conn = await Connection.findOne({ _id: connectionId, tenantId });
  if (!conn) throw new Error("Connection not found.");
  const connector = getConnectConnector(conn.connectorId);
  const objects = connector?.manifest.ingress.poll?.objects ?? [];
  if (!connector?.list) throw new Error(`${conn.connectorId} has no list() to reconcile against.`);
  const ctx = { tenantId, entityId: conn.entityId, connectionId, credentials: await resolveCredentials(conn) };
  const norm = { tenantId, entityId: conn.entityId, connectionId };
  const range = businessDayRange(day, day) as { $gte: Date; $lte: Date };
  const window = { from: range.$gte, to: new Date(+range.$lte + 1) };
  const events: Canonical[] = [];
  for (const object of DAILY_OBJECTS.filter((o) => objects.includes(o))) {
    let cursor: string | undefined;
    for (let pages = 0; pages < PAGE_LIMIT; pages++) {
      const page = await connector.list(ctx, object, cursor, window);
      for (const item of page.items) for (const e of connector.normalize(item, norm)) if (DAILY_TYPES.includes(e.type) && +new Date(e.occurredAt) >= +window.from && +new Date(e.occurredAt) < +window.to) events.push(e);
      cursor = page.next ?? undefined;
      if (!cursor) break;
    }
    if (cursor) throw new Error(`${object}: more than ${PAGE_LIMIT} pages for ${day}.`);
  }
  if (objects.includes("settlement_recon")) {
    // Fees come from the settlement recon rows of the day (not filtered by time: a row carries its settled time).
    const page = await connector.list(ctx, "settlement_recon", day);
    for (const item of page.items) events.push(...connector.normalize(item, norm).filter((e) => e.type === "fee.charged"));
  }
  return { events, window };
}

/** Provider vs ledger for one IST day (YYYY-MM-DD): per object and per type+currency. */
export async function checkProviderVsLedger(tenantId: string, connectionId: string, day: string, now = new Date()) {
  const { events, window } = await providerDay(tenantId, connectionId, day);
  const provider = new Map<string, Canonical>();
  for (const e of events) provider.set(idempotencyKey(e), e);
  const canon = await CanonicalEvent.find({
    tenantId, connectionId,
    $or: [{ idempotencyKey: { $in: [...provider.keys()] } }, { type: { $in: DAILY_TYPES.filter((t) => t !== "fee.charged") }, occurredAt: { $gte: window.from, $lt: window.to } }],
  }).lean<Ev[]>();
  const byKey = new Map(canon.map((c) => [c.idempotencyKey, c]));
  const js = await journalTotals(tenantId, canon.filter((c) => c.state === "posted").flatMap((c) => c.journalIds));

  const diffs: ReconDiff[] = [];
  const totals = new Map<string, ReconTotal>();
  const total = (type: string, currency: string) => {
    const k = `${type}|${currency}`;
    if (!totals.has(k)) totals.set(k, { type, currency, providerMinor: 0, canonicalMinor: 0, ledgerMinor: 0 });
    return totals.get(k)!;
  };
  for (const [key, p] of provider) {
    const c = byKey.get(key);
    const ledger = ledgerOf(c, js);
    const t = total(p.type, p.currency ?? "");
    t.providerMinor += p.amountMinor ?? 0;
    t.canonicalMinor += c?.amountMinor ?? 0;
    t.ledgerMinor += ledger;
    const d = { objectId: p.source.objectId, type: p.type, providerMinor: p.amountMinor, canonicalMinor: c?.amountMinor ?? null, ledgerMinor: ledger };
    if (!c) diffs.push({ ...d, issue: "in the provider's report but never received (no canonical event)" });
    else if (c.amountMinor !== p.amountMinor) diffs.push({ ...d, issue: "amount differs from the provider" });
    else if (c.state !== "posted") diffs.push({ ...d, issue: `not posted (${c.state})` });
    else if (ledger !== p.amountMinor) diffs.push({ ...d, issue: "posted journals differ from the provider" });
  }
  for (const c of canon) {
    if (provider.has(c.idempotencyKey)) continue;
    const ledger = ledgerOf(c, js);
    const t = total(c.type, c.currency ?? "");
    t.canonicalMinor += c.amountMinor ?? 0;
    t.ledgerMinor += ledger;
    diffs.push({ objectId: c.source.objectId, type: c.type, issue: "in the books but not in the provider's report", providerMinor: null, canonicalMinor: c.amountMinor, ledgerMinor: ledger });
  }
  return store(tenantId, new mongoose.Types.ObjectId(connectionId), "provider_vs_ledger", day, now, { status: diffs.length ? "fail" : "pass", totals: [...totals.values()], diffs },
    `Provider vs ledger for ${day}: ${diffs.length} object(s) differ (${diffs.slice(0, 5).map((d) => `${d.objectId} ${d.issue}`).join("; ")}${diffs.length > 5 ? "; …" : ""}).`);
}

/** Daily run for one connection: pull yesterday's recon rows, post them, then all three checks. */
export async function reconcileConnection(tenantId: string, connectionId: string, now = new Date()) {
  const day = businessDate(new Date(+now - DAY_MS)) as string;
  const conn = await Connection.findOne({ _id: connectionId, tenantId }, "connectorId").lean<{ connectorId: string }>();
  if (getConnectConnector(conn?.connectorId ?? "")?.manifest.ingress.poll?.objects.includes("settlement_recon")) {
    await pullObjects(tenantId, connectionId, "settlement_recon", day);
    await runConnectWorker({ budgetMs: 20_000 });
  }
  const runs: IReconRun[] = [];
  const done = await ReconRun.find({ tenantId, connectionId, check: { $in: ["payout_closure", "bank_arrival"] }, status: "pass" }, "check key").lean<Array<{ check: string; key: string }>>();
  const passed = new Set(done.map((d) => `${d.check}:${d.key}`));
  const payouts = await CanonicalEvent.find({ tenantId, connectionId, type: "payout.paid", state: "posted", occurredAt: { $gte: new Date(+now - 30 * DAY_MS) } }).limit(500).lean<Ev[]>();
  for (const p of payouts) {
    if (!passed.has(`payout_closure:${p.source.objectId}`)) runs.push(await checkPayoutClosure(tenantId, p, now));
    if (!passed.has(`bank_arrival:${p.source.objectId}`)) runs.push(await checkBankArrival(tenantId, p, now));
  }
  runs.push(await checkProviderVsLedger(tenantId, connectionId, day, now));
  return runs;
}

/** Scheduler entry (daily, after 02:00 IST): every connection that can list, not paused. */
export async function runConnectRecon(now = new Date()) {
  const conns = await Connection.find({ mode: { $ne: "paused" } }, "tenantId connectorId").lean<Array<{ _id: unknown; tenantId: string; connectorId: string }>>();
  const summary = { connections: 0, failed: 0, errors: [] as string[] };
  for (const c of conns) {
    if (!getConnectConnector(c.connectorId)?.list) continue;
    try {
      const runs = await reconcileConnection(c.tenantId, String(c._id), now);
      summary.connections += 1;
      summary.failed += runs.filter((r) => r.status !== "pass").length;
    } catch (e) {
      summary.errors.push(`${String(c._id)}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return summary;
}
