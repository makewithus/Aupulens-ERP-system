/**
 * §62.5 inputs shared by mapping versions and statement runs: placements and per-account balances
 * read through the ACC-12 engine (D13 flag read once; year-end close left out of P&L and cash flow).
 */
import { isLedgerV2Reports } from "@/lib/accounting/ledgerCutover";
import { type ColumnData, ledgerRevision, loadColumnData, placementsWithUnknown } from "./engine";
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
