/**
 * Open items of an account as at a reporting date, from posted journals (§62.1.6 ageing notes, S3-V-006,
 * AC-GT-D-04 trace). Per account and party, moves on the side of the balance stay open and the other side
 * settles the oldest first (FIFO), so the open items of a party always sum to its balance at that date.
 * Each item keeps its journal and source document, so a statement line traces to the sub-ledger and the bill.
 * Server only.
 */
import mongoose from "mongoose";
import JournalEntry from "@/models/finance/JournalEntry";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { BUSINESS_TIMEZONE, businessDayRange } from "@/lib/accounting/reportDate";
import { getAccountClass, isAccountClassId } from "@/lib/accounting/classes/registry";

/** One journal line, debit-positive paise, `day` as IST YYYY-MM-DD. */
export type LedgerMove = { accountId: string; partyId: string | null; journalId: string; day: string; minor: number; origin: string | null; sourceId: string | null };
export type OpenItem = LedgerMove & { openMinor: number };

/** FIFO open items per (account, party); `moves` must be in date order. Pure. */
export function fifoOpenItems(moves: LedgerMove[]): OpenItem[] {
  const groups = new Map<string, LedgerMove[]>();
  for (const m of moves) {
    const k = `${m.accountId}|${m.partyId ?? ""}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(m);
  }
  const out: OpenItem[] = [];
  for (const g of groups.values()) {
    const sign = Math.sign(g.reduce((s, m) => s + m.minor, 0));
    if (!sign) continue;
    let settle = g.reduce((s, m) => s + (Math.sign(m.minor) === -sign ? Math.abs(m.minor) : 0), 0);
    for (const m of g) {
      if (Math.sign(m.minor) !== sign) continue;
      const used = Math.min(Math.abs(m.minor), settle);
      settle -= used;
      if (Math.abs(m.minor) > used) out.push({ ...m, openMinor: sign * (Math.abs(m.minor) - used) });
    }
  }
  return out;
}

/** Posted journal lines on `accountIds` up to the end of `to` (IST), oldest first. */
export async function loadLedgerMoves(tenantId: string, accountIds: string[], to: string): Promise<LedgerMove[]> {
  if (!accountIds.length) return [];
  const ids = accountIds.map((id) => new mongoose.Types.ObjectId(id));
  const end = businessDayRange(to, to)!.$lte;
  const cents = (v: string) => ({ $round: [{ $multiply: [{ $ifNull: [v, 0] }, 100] }, 0] });
  // shortcut: unwinds every journal touching the accounts up to `to`; move to `journal_lines` by (account, party) when a control account outgrows one aggregation.
  const rows = await JournalEntry.aggregate<{ a: unknown; p: unknown; j: unknown; day: string; minor: number; origin: string | null; s: unknown }>([
    { $match: { tenantId, status: DOCUMENT_STATUS.POSTED, "lineIds.accountId": { $in: ids }, "header.date": { $lte: end } } },
    { $unwind: "$lineIds" },
    { $match: { "lineIds.accountId": { $in: ids } } },
    {
      $project: {
        _id: 0, a: "$lineIds.accountId", p: "$lineIds.partnerId", j: "$_id", origin: { $ifNull: ["$origin", null] }, s: "$lineIds.sourceId",
        day: { $dateToString: { format: "%Y-%m-%d", date: "$header.date", timezone: BUSINESS_TIMEZONE } },
        minor: { $subtract: [cents("$lineIds.debit"), cents("$lineIds.credit")] },
      },
    },
    { $match: { minor: { $ne: 0 } } },
    { $sort: { day: 1, j: 1 } },
  ]);
  return rows.map((r) => ({ accountId: String(r.a), partyId: r.p ? String(r.p) : null, journalId: String(r.j), day: r.day, minor: r.minor, origin: r.origin, sourceId: r.s ? String(r.s) : null }));
}

export async function loadOpenItems(tenantId: string, accountIds: string[], to: string): Promise<OpenItem[]> {
  return fifoOpenItems(await loadLedgerMoves(tenantId, accountIds, to));
}

/** A line's account entry as the run stores it: a reclassified entry names the parties moved to this line. */
export type LineAccountRef = { accountId: string; classId: string | null; reclass?: string; partyIds?: string[] };

/**
 * The open items behind one account entry of a statement line: a reclassified entry holds only its parties;
 * the plain entry holds the parties (and unassigned lines) whose balance is on the class's normal side.
 */
export function itemsForEntry(items: OpenItem[], entry: LineAccountRef): OpenItem[] {
  const mine = items.filter((i) => i.accountId === entry.accountId);
  if (entry.reclass) return mine.filter((i) => i.partyId && entry.partyIds?.includes(i.partyId));
  const normal = entry.classId && isAccountClassId(entry.classId) && getAccountClass(entry.classId).normalBalance === "CREDIT" ? -1 : 1;
  return mine.filter((i) => !i.partyId || Math.sign(i.openMinor) === normal);
}

/** Whole days from `day` to `to` (both IST YYYY-MM-DD). */
export function daysBetween(day: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86_400_000);
}

export const isPartyControl = (classId: string | null) => Boolean(classId && isAccountClassId(classId) && ["AR", "AP"].includes(getAccountClass(classId).controlRole));
