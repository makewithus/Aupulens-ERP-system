/**
 * Shadow-mode diff report (INT-09, §64.8 "shadow computes journals into proposals without posting"): for each parked
 * shadow proposal of a connection, what the ledger already holds for the same provider object, so a new connector
 * (or version) can be promoted only when its proposals agree with the books. Read-only: it writes nothing.
 *  - matched by object: posted journals with the same `providerObjectId` (another connection or an import);
 *  - else by amount and day: every proposal line has a posted line on the same account, side and amount, same IST day.
 * Result per event: same | different | missing. Server only.
 */
import CanonicalEvent, { type ICanonicalEvent } from "@/models/shared/CanonicalEvent";
import JournalEntry from "@/models/finance/JournalEntry";
import { businessDayRange, businessDate } from "@/lib/accounting/reportDate";

export const SHADOW_DIFF_MAX = 500;
type Line = { accountId: string; side: "Dr" | "Cr"; amountMinor: number };
type JLine = { accountId: unknown; debit: number; credit: number };
export type ShadowDiffRow = { canonicalId: string; objectId: string; type: string; occurredAt: Date; status: "same" | "different" | "missing"; matchedBy: "object" | "amount_day" | null; proposal: Line[]; ledger: Line[] };

const paise = (n: number) => Math.round(Number(n || 0) * 100);
const toLines = (ls: JLine[]): Line[] => ls.flatMap((l) => [
  ...(paise(l.debit) ? [{ accountId: String(l.accountId), side: "Dr" as const, amountMinor: paise(l.debit) }] : []),
  ...(paise(l.credit) ? [{ accountId: String(l.accountId), side: "Cr" as const, amountMinor: paise(l.credit) }] : []),
]);
const sig = (ls: Line[]) => ls.map((l) => `${l.accountId}|${l.side}|${l.amountMinor}`).sort().join(",");

export async function shadowDiff(tenantId: string, connectionId: string, from: Date, to: Date) {
  const events = await CanonicalEvent.find({ tenantId, connectionId, state: "parked", "proposal.0": { $exists: true }, occurredAt: { $gte: from, $lte: to } })
    .sort({ occurredAt: 1 }).limit(SHADOW_DIFF_MAX + 1).lean<Array<ICanonicalEvent & { _id: unknown }>>();
  const tooMany = events.length > SHADOW_DIFF_MAX;
  const rows: ShadowDiffRow[] = [];
  for (const ev of events.slice(0, SHADOW_DIFF_MAX)) {
    const proposal: Line[] = ev.proposal.map((p) => ({ accountId: p.accountId ?? `unresolved:${p.account}`, side: p.side, amountMinor: p.amountMinor }));
    const base = { canonicalId: String(ev._id), objectId: ev.source.objectId, type: ev.type, occurredAt: ev.occurredAt, proposal };
    const byObject = await JournalEntry.find({ tenantId, status: "posted", providerObjectId: ev.source.objectId }, "lineIds.accountId lineIds.debit lineIds.credit").lean<Array<{ lineIds: JLine[] }>>();
    if (byObject.length) {
      const ledger = toLines(byObject.flatMap((j) => j.lineIds));
      rows.push({ ...base, matchedBy: "object", ledger, status: sig(ledger) === sig(proposal) ? "same" : "different" });
      continue;
    }
    const day = businessDayRange(businessDate(ev.occurredAt) as string, businessDate(ev.occurredAt) as string);
    const found: Line[] = [];
    for (const l of proposal) {
      if (l.accountId.startsWith("unresolved:")) continue;
      const amount = l.amountMinor / 100;
      const hit = await JournalEntry.exists({ tenantId, status: "posted", "header.date": day, lineIds: { $elemMatch: { accountId: l.accountId, [l.side === "Dr" ? "debit" : "credit"]: amount } } });
      if (hit) found.push(l);
    }
    const all = found.length === proposal.length;
    rows.push({ ...base, matchedBy: found.length ? "amount_day" : null, ledger: found, status: all ? "same" : found.length ? "different" : "missing" });
  }
  const count = (s: ShadowDiffRow["status"]) => rows.filter((r) => r.status === s).length;
  return { rows, tooMany, summary: { events: rows.length, same: count("same"), different: count("different"), missing: count("missing") } };
}
