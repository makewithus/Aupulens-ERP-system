/**
 * §62.5 inputs shared by mapping versions and statement runs: placements and per-account balances
 * read through the ACC-12 engine (D13 flag read once; year-end close left out of P&L and cash flow).
 */
import mongoose from "mongoose";
import JournalEntry from "@/models/finance/JournalEntry";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { isLedgerV2Reports } from "@/lib/accounting/ledgerCutover";
import { businessDayRange } from "@/lib/accounting/reportDate";
import { type ColumnData, ledgerRevision, loadColumnData, placementsWithUnknown, YEAR_END_CLOSE_ORIGINS } from "./engine";
import { loadPlacements, type Placement } from "./placement";
import { fiscalYearStartDay, type DayRange } from "./periods";

export class Schedule3Error extends Error {
  constructor(public readonly code: string, public readonly status: number, message: string) {
    super(message);
  }
}

export type ScheduleInputs = {
  placements: Placement[];
  /** Closing balance at `range.to` (debit-positive paise). */
  bs: Map<string, number>;
  /** Movement in `range` (debit-positive paise). */
  pl: Map<string, number>;
  cfData: ColumnData;
  ledgerRevision: string;
  source: "ledger_store" | "posted_journals";
};

const pick = (data: ColumnData, f: "closingMinor" | "periodMinor") => new Map([...data].map(([id, v]) => [id, v[f]]));

export async function loadScheduleInputs(tenantId: string, range: DayRange): Promise<ScheduleInputs> {
  const active = await isLedgerV2Reports(tenantId);
  const [placementMap, rev, bsData, plData, cfData] = await Promise.all([
    loadPlacements(tenantId),
    ledgerRevision(tenantId, active),
    loadColumnData(tenantId, { from: fiscalYearStartDay(range.to), to: range.to }, {}, active, "bs"),
    loadColumnData(tenantId, range, {}, active, "pl"),
    loadColumnData(tenantId, range, {}, active, "cf"),
  ]);
  return {
    placements: placementsWithUnknown(placementMap, [bsData, plData, cfData]),
    bs: pick(bsData, "closingMinor"),
    pl: pick(plData, "periodMinor"),
    cfData,
    ledgerRevision: rev,
    source: active ? "ledger_store" : "posted_journals",
  };
}

/**
 * Closing balance per (account, party) at `to` from posted journals (debit-positive paise), for the
 * per-party wrong-side rule (AC-COA-AD-03). Lines without a party are left out: the caller treats the
 * rest of the account balance as the no-party remainder. Reads posted journals for every tenant (the
 * source of truth both before and after the D13 cut-over).
 */
export async function loadPartyBalances(tenantId: string, accountIds: string[], to: string): Promise<Map<string, Map<string, number>>> {
  const out = new Map<string, Map<string, number>>();
  if (!accountIds.length) return out;
  const end = businessDayRange(to, to)!.$lte;
  const ids = accountIds.map((id) => new mongoose.Types.ObjectId(id));
  const rows = await JournalEntry.aggregate<{ _id: { a: mongoose.Types.ObjectId; p: mongoose.Types.ObjectId }; net: number }>([
    { $match: { tenantId, status: DOCUMENT_STATUS.POSTED, "lineIds.accountId": { $in: ids }, "header.date": { $lte: end } } },
    { $unwind: "$lineIds" },
    { $match: { "lineIds.accountId": { $in: ids }, "lineIds.partnerId": { $ne: null } } },
    {
      $group: {
        _id: { a: "$lineIds.accountId", p: "$lineIds.partnerId" },
        net: { $sum: { $subtract: [{ $round: [{ $multiply: [{ $ifNull: ["$lineIds.debit", 0] }, 100] }, 0] }, { $round: [{ $multiply: [{ $ifNull: ["$lineIds.credit", 0] }, 100] }, 0] }] } },
      },
    },
  ]);
  for (const r of rows) {
    if (!r.net) continue;
    const a = String(r._id.a);
    if (!out.has(a)) out.set(a, new Map());
    out.get(a)!.set(String(r._id.p), r.net);
  }
  return out;
}

/**
 * Legs of every posted journal dated in `range` (IST days), year-end close left out, debit-positive paise,
 * for the run's cash flow and SOCE. Posted journals are the source of truth before and after the D13 cut-over.
 * shortcut: loads the period's journals into memory (one projection, no lines kept but account and amount);
 * upgrade to a `journal_lines` aggregation by journal when a tenant's year exceeds what a run can hold.
 */
export async function loadPeriodJournals(tenantId: string, range: DayRange): Promise<Array<Array<{ accountId: string; minor: number }>>> {
  const bounds = businessDayRange(range.from, range.to)!;
  const docs = await JournalEntry.find(
    { tenantId, status: DOCUMENT_STATUS.POSTED, "header.date": bounds, origin: { $nin: YEAR_END_CLOSE_ORIGINS } },
    { "lineIds.accountId": 1, "lineIds.debit": 1, "lineIds.credit": 1 },
  )
    .sort({ _id: 1 })
    .lean<Array<{ lineIds?: Array<{ accountId?: unknown; debit?: number; credit?: number }> }>>();
  return docs.map((d) =>
    (d.lineIds ?? [])
      .filter((l) => l.accountId)
      .map((l) => ({ accountId: String(l.accountId), minor: Math.round((l.debit ?? 0) * 100) - Math.round((l.credit ?? 0) * 100) })),
  );
}
