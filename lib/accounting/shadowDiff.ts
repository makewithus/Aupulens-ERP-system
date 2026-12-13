import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import JournalEntry from "@/models/finance/JournalEntry";
import ShadowDiff, { type IShadowDiff } from "@/models/finance/ShadowDiff";
import { preview, type BusinessEventInput } from "@/lib/accounting/postEvent";
import { toMinor } from "@/lib/accounting/postingGuard";
import { supportsTransactions } from "@/lib/accounting/financialTransaction";
import { appendAudit, type AuditActor } from "@/lib/audit/chain";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";

/**
 * QA-05 (FTG pp. 6-7, CM03 p. 31; D43): shadow mode for the rule-driven posting engine. Each legacy posted journal of
 * a mapped flow is replayed as its business event through `preview()` (dry run, writes nothing) and the two are
 * compared per account in paise. Results live in `shadow_diffs`; a flow cuts over only after 14 days of comparisons
 * with no unexplained difference (`cutoverGate`). POSTING_GUARD_MODE and the legacy posting paths are untouched.
 */

export const SHADOW_WINDOW_DAYS = 14;
const SHADOW_ACTOR = { kind: "system" as const, id: "shadow-diff" };
const istDay = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);

type Line = { accountId?: unknown; debit?: number; credit?: number };

/**
 * Legacy journal -> business event, per journal origin. shortcut: only manual journals are mapped (their event is
 * rebuilt from the journal's own lines); invoices, bills, payments and payroll need builders from their source
 * documents: add each here as its flow moves to postEvent, or call `shadowCompare` from that legacy path with the event.
 */
export const SHADOW_EVENT_BUILDERS: Record<string, (je: Record<string, any>) => BusinessEventInput | null> = {
  manual: (je) => ({
    type: "journal.manual.posted",
    docId: String(je._id),
    docNumber: je.header?.name,
    occurredAt: je.header?.date,
    payload: {
      lines: (je.lineIds as any[]).map((l) => ({
        accountId: String(l.accountId),
        debit: Number(l.debit) || 0,
        credit: Number(l.credit) || 0,
        ...(l.partnerId ? { partnerId: String(l.partnerId) } : {}),
        ...(l.label ? { label: String(l.label) } : {}),
      })),
    },
  }),
};

function netByAccount(lines: Line[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const l of lines) {
    if (!l?.accountId) continue;
    const k = String(l.accountId);
    m.set(k, (m.get(k) ?? 0) + toMinor(l.debit ?? 0) - toMinor(l.credit ?? 0));
  }
  return m;
}

/** Accounts whose signed net (debit - credit, paise) differs between the legacy journal and the preview. */
export function diffLines(legacy: Line[], shadow: Line[]): IShadowDiff["diffs"] {
  const a = netByAccount(legacy);
  const b = netByAccount(shadow);
  return [...new Set([...a.keys(), ...b.keys()])].sort()
    .map((k) => ({ accountId: new mongoose.Types.ObjectId(k), legacyMinor: a.get(k) ?? 0, shadowMinor: b.get(k) ?? 0, diffMinor: (b.get(k) ?? 0) - (a.get(k) ?? 0) }))
    .filter((d) => d.diffMinor !== 0);
}

/**
 * The legacy journal is already in the balances the guard reads (H-09 cash floor, S-07 overdraft), so a plain replay
 * would count it twice. Inside a transaction that is always aborted, the journal is set to draft first; nothing is kept.
 * shortcut: without a replica set the replay counts the journal twice for balance rules; tests and Atlas have one.
 */
async function previewWithoutEntry(tenantId: string, entryId: unknown, event: BusinessEventInput) {
  if (!supportsTransactions()) return preview({ tenantId, actor: SHADOW_ACTOR }, event);
  const session = await mongoose.startSession();
  try {
    session.startTransaction();
    await JournalEntry.updateOne({ _id: entryId, tenantId }, { $set: { status: DOCUMENT_STATUS.DRAFT } }, { session });
    return await preview({ tenantId, actor: SHADOW_ACTOR, session }, event);
  } finally {
    await session.abortTransaction().catch(() => {});
    await session.endSession();
  }
}

const debitMinor = (lines: Line[]) => lines.reduce((s, l) => s + toMinor(l?.debit ?? 0), 0);

/** Compare one legacy posted journal with `preview(event)` and store the result (re-runs keep an explanation). */
export async function shadowCompare(input: { tenantId: string; legacyEntryId: unknown; event: BusinessEventInput; now?: Date }) {
  const je = await JournalEntry.findOne({ _id: input.legacyEntryId, tenantId: input.tenantId, status: DOCUMENT_STATUS.POSTED }).lean<Record<string, any> | null>();
  if (!je) throw new Error(`Journal ${String(input.legacyEntryId)} is not a posted journal of this workspace.`);
  const legacy: Line[] = je.lineIds ?? [];
  const res = await previewWithoutEntry(input.tenantId, je._id, input.event);
  const shadow: Line[] = res.ok ? res.lines : [];
  const diffs = res.ok ? diffLines(legacy, shadow) : [];
  const status = !res.ok ? "error" : diffs.length ? "diff" : "match";
  return ShadowDiff.findOneAndUpdate(
    { tenantId: input.tenantId, legacyEntryId: je._id },
    {
      $set: {
        flow: input.event.type, legacyNumber: je.header?.name, day: istDay(input.now ?? new Date()), status,
        legacyDebitMinor: debitMinor(legacy), shadowDebitMinor: debitMinor(shadow), diffs,
        ...("code" in res ? { error: { code: res.code, detail: res.detail } } : {}),
      },
      ...(res.ok ? { $unset: { error: 1 } } : {}),
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ).lean<IShadowDiff>();
}

/** Compare every mapped legacy journal posted in [since, until) that has no shadow row yet. */
export async function runShadowDiffs(tenantId: string, opts: { since: Date; until?: Date; now?: Date; limit?: number }) {
  const origins = Object.keys(SHADOW_EVENT_BUILDERS);
  const done = new Set((await ShadowDiff.distinct("legacyEntryId", { tenantId, createdAt: { $gte: new Date(opts.since.getTime() - 86_400_000) } })).map(String));
  const cursor = JournalEntry.find({
    tenantId, status: DOCUMENT_STATUS.POSTED, origin: { $in: origins }, reversedEntryId: { $exists: false },
    "header.journalType": { $ne: "opening" }, createdAt: { $gte: opts.since, $lt: opts.until ?? new Date() },
  }).sort({ createdAt: 1 }).limit(opts.limit ?? 5_000).lean<Record<string, any>>().cursor();
  const summary = { compared: 0, match: 0, diff: 0, error: 0 };
  for await (const je of cursor) {
    if (done.has(String(je._id))) continue;
    const event = SHADOW_EVENT_BUILDERS[je.origin]?.(je);
    if (!event) continue;
    const row = await shadowCompare({ tenantId, legacyEntryId: je._id, event, now: opts.now });
    summary.compared += 1;
    summary[row.status] += 1;
  }
  return summary;
}

/** A person records why a difference is expected (e.g. a deliberate rule change); written to the audit chain. */
export async function explainShadowDiff(tenantId: string, id: string, actor: AuditActor, reason: string) {
  const why = String(reason ?? "").trim();
  if (why.length < 3) throw Object.assign(new Error("Give a reason (at least 3 characters)."), { status: 400, code: "REASON_REQUIRED" });
  if (!mongoose.isValidObjectId(id)) throw Object.assign(new Error("Shadow diff not found."), { status: 404, code: "NOT_FOUND" });
  const row = await ShadowDiff.findOneAndUpdate(
    { _id: id, tenantId, status: { $in: ["diff", "error"] } },
    { $set: { explained: { by: actor.id, at: new Date(), reason: why } } },
    { new: true },
  ).lean<IShadowDiff | null>();
  if (!row) throw Object.assign(new Error("Shadow diff not found or nothing to explain."), { status: 404, code: "NOT_FOUND" });
  await appendAudit({ tenantId, objectType: "shadow_diff", objectId: row._id, action: "explain", fromState: row.status, toState: "explained", actor, reason: why });
  return row;
}

const windowStart = (now: Date, days: number) => istDay(new Date(now.getTime() - (days - 1) * 86_400_000));

/** Daily report per IST day and flow over the last `days` days. */
export async function shadowDiffReport(tenantId: string, opts: { days?: number; now?: Date; flow?: string } = {}) {
  const now = opts.now ?? new Date();
  const days = opts.days ?? SHADOW_WINDOW_DAYS;
  const rows = await ShadowDiff.aggregate<{ _id: { day: string; flow: string }; compared: number; match: number; diff: number; error: number; unexplained: number }>([
    { $match: { tenantId, day: { $gte: windowStart(now, days) }, ...(opts.flow ? { flow: opts.flow } : {}) } },
    {
      $group: {
        _id: { day: "$day", flow: "$flow" },
        compared: { $sum: 1 },
        match: { $sum: { $cond: [{ $eq: ["$status", "match"] }, 1, 0] } },
        diff: { $sum: { $cond: [{ $eq: ["$status", "diff"] }, 1, 0] } },
        error: { $sum: { $cond: [{ $eq: ["$status", "error"] }, 1, 0] } },
        unexplained: { $sum: { $cond: [{ $and: [{ $ne: ["$status", "match"] }, { $not: ["$explained.at"] }] }, 1, 0] } },
      },
    },
    { $sort: { "_id.day": -1, "_id.flow": 1 } },
  ]);
  return rows.map(({ _id, ...c }) => ({ day: _id.day, flow: _id.flow, ...c }));
}

/**
 * Cutover gate for a flow (or all flows): open only when the first comparison is at least 14 days old and no
 * difference or error in the last 14 days is unexplained.
 */
export async function cutoverGate(tenantId: string, opts: { flow?: string; now?: Date } = {}) {
  const now = opts.now ?? new Date();
  const scope = { tenantId, ...(opts.flow ? { flow: opts.flow } : {}) };
  const first = await ShadowDiff.findOne(scope, "day").sort({ day: 1 }).lean<{ day: string } | null>();
  const unexplained = await ShadowDiff.countDocuments({ ...scope, day: { $gte: windowStart(now, SHADOW_WINDOW_DAYS) }, status: { $ne: "match" }, "explained.at": { $exists: false } });
  const reasons: string[] = [];
  if (!first) reasons.push("No shadow comparisons yet.");
  else if (first.day > istDay(new Date(now.getTime() - SHADOW_WINDOW_DAYS * 86_400_000))) reasons.push(`Shadow mode started ${first.day}; it needs ${SHADOW_WINDOW_DAYS} days.`);
  if (unexplained) reasons.push(`${unexplained} unexplained difference(s) in the last ${SHADOW_WINDOW_DAYS} days.`);
  return { open: reasons.length === 0, flow: opts.flow ?? null, since: first?.day ?? null, unexplained, reasons };
}

/** Daily job: compare the previous ~day of legacy postings for every active tenant. */
export async function runShadowDiffJob(options: { tenantIds?: string[]; now?: Date } = {}) {
  await connectDB();
  const now = options.now ?? new Date();
  const tenants = options.tenantIds?.length
    ? options.tenantIds
    : (await Organization.find({ isActive: true }, "subdomain").lean<Array<{ subdomain?: string }>>()).map((o) => o.subdomain).filter((s): s is string => Boolean(s));
  const totals = { tenants: tenants.length, compared: 0, diff: 0, error: 0, errors: [] as string[] };
  for (const tenantId of tenants) {
    try {
      const s = await runShadowDiffs(tenantId, { since: new Date(now.getTime() - 26 * 3_600_000), until: now, now });
      totals.compared += s.compared; totals.diff += s.diff; totals.error += s.error;
    } catch (err) {
      totals.errors.push(`${tenantId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return totals;
}
