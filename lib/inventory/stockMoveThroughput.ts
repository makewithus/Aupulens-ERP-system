import { businessDate } from "@/lib/accounting/reportDate";

export const EXECUTED_STOCK_MOVE_STATUSES = new Set([
  "done",
  "move_executed",
  "valuation_updated",
  "accounting_created",
]);

export const STOCK_MOVE_THROUGHPUT_SERIES = [
  { key: "incoming", name: "Inbound", color: "#8AE06C" },
  { key: "outgoing", name: "Outbound", color: "#F56868" },
  { key: "internal", name: "Internal", color: "#6CADF5" },
  { key: "adjustment", name: "Adjustment", color: "#F1DF38" },
] as const;

export interface ThroughputDayPoint {
  date: string;
  incoming: number;
  outgoing: number;
  internal: number;
  adjustment: number;
  total: number;
}

function moveMatchesWarehouse(move: any, warehouseName: string): boolean {
  if (!warehouseName || warehouseName === "all") return true;
  const srcName = move.sourceLocation?.warehouseName || move.sourceLocation?.warehouseId?.name;
  const dstName = move.destinationLocation?.warehouseName || move.destinationLocation?.warehouseId?.name;
  return srcName === warehouseName || dstName === warehouseName;
}

/**
 * Aggregates executed stock moves by business date and moveType (inbound, outbound, internal, adjustment),
 * optionally scoped to a single warehouse. Skips draft/requested/cancelled moves.
 */
export function buildStockMoveThroughput(
  stockMoves: ReadonlyArray<any>,
  selectedWarehouse = "all",
): ThroughputDayPoint[] {
  if (!stockMoves || stockMoves.length === 0) return [];

  const byDate = new Map<string, ThroughputDayPoint>();
  for (const move of stockMoves) {
    if (!EXECUTED_STOCK_MOVE_STATUSES.has(String(move.moveStatus || "").toLowerCase())) continue;
    if (!moveMatchesWarehouse(move, selectedWarehouse)) continue;

    const d = move.effectiveDate || move.scheduledDate || move.createdAt;
    if (!d) continue;
    const dateStr = businessDate(d);
    if (!dateStr) continue;

    const units = Array.isArray(move.lines)
      ? move.lines.reduce((sum: number, l: any) => {
          const done = Number(l.done) || 0;
          const planned = Number(l.demand ?? l.quantity ?? 0) || 0;
          return sum + (done > 0 ? done : planned);
        }, 0)
      : 0;
    if (units <= 0) continue;

    let entry = byDate.get(dateStr);
    if (!entry) {
      entry = { date: dateStr, incoming: 0, outgoing: 0, internal: 0, adjustment: 0, total: 0 };
      byDate.set(dateStr, entry);
    }

    const mt = move.moveType;
    if (mt === "incoming") entry.incoming += units;
    else if (mt === "outgoing") entry.outgoing += units;
    else if (mt === "adjustment") entry.adjustment += units;
    else entry.internal += units;
    entry.total += units;
  }

  return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
}

