import mongoose from "mongoose";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import Location from "@/models/inventory/Location";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import StockQuant from "@/models/inventory/StockQuant";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import ItemMaster from "@/models/shared/ItemMaster";
import { AI_ATTENTION_STATUS } from "@/lib/constants/statuses";
import { AgentError, propose } from "@/lib/agents/proposals";
import { ensureDefaultLocations } from "@/lib/inventory/locations";

/**
 * INV-09 (Cross-module 06 pp. 6, 8):
 * Deterministic Holt-Winters demand forecaster (`demand-planner`), 180-day slow-mover & 3-sigma
 * cost-spike detector (`inventory-valuer`), and 3-month held-out evaluation benchmark.
 */

export interface HoltWintersOptions {
  alpha?: number;
  beta?: number;
  gamma?: number;
  seasonLength?: number;
}

export function forecastHoltWinters(
  series: number[],
  horizon = 3,
  opts: HoltWintersOptions = {},
): number[] {
  const n = series.length;
  if (n === 0 || horizon <= 0) return Array.from({ length: Math.max(0, horizon) }, () => 0);
  const clean = series.map((v) => (Number.isFinite(v) && v >= 0 ? v : 0));

  if (n < 3) {
    const avg = clean.reduce((s, v) => s + v, 0) / n;
    return Array.from({ length: horizon }, () => Math.max(0, Number(avg.toFixed(4))));
  }

  const alpha = opts.alpha ?? 0.35;
  const beta = opts.beta ?? 0.15;
  const gamma = opts.gamma ?? 0.25;
  const s = opts.seasonLength ?? 12;

  if (n < s) {
    // Double exponential smoothing (Holt linear trend) for sub-annual histories.
    let level = clean[0];
    let trend = (clean[n - 1] - clean[0]) / (n - 1);
    for (let t = 1; t < n; t++) {
      const nextLevel = alpha * clean[t] + (1 - alpha) * (level + trend);
      const nextTrend = beta * (nextLevel - level) + (1 - beta) * trend;
      level = nextLevel;
      trend = nextTrend;
    }
    return Array.from({ length: horizon }, (_, idx) => {
      const h = idx + 1;
      return Math.max(0, Number((level + h * trend).toFixed(4)));
    });
  }

  // Additive Holt-Winters seasonal smoothing (when >= 12 months available).
  const firstSeasonMean = clean.slice(0, s).reduce((acc, v) => acc + v, 0) / s;
  const overlapCount = Math.min(s, n - s);
  let initialTrend = 0;
  if (overlapCount > 0) {
    let slopeSum = 0;
    for (let i = 0; i < overlapCount; i++) {
      slopeSum += (clean[s + i] - clean[i]) / s;
    }
    initialTrend = slopeSum / overlapCount;
  }

  let level = firstSeasonMean;
  let trend = initialTrend;
  const seasonals = Array.from({ length: s }, (_, i) => clean[i] - firstSeasonMean);

  for (let t = 0; t < n; t++) {
    const idx = t % s;
    const prevSeason = seasonals[idx];
    const nextLevel = alpha * (clean[t] - prevSeason) + (1 - alpha) * (level + trend);
    const nextTrend = beta * (nextLevel - level) + (1 - beta) * trend;
    const nextSeason = gamma * (clean[t] - nextLevel) + (1 - gamma) * prevSeason;
    level = nextLevel;
    trend = nextTrend;
    seasonals[idx] = nextSeason;
  }

  return Array.from({ length: horizon }, (_, idx) => {
    const h = idx + 1;
    const season = seasonals[(n + idx) % s];
    return Math.max(0, Number((level + h * trend + season).toFixed(4)));
  });
}

export interface DemandPlannerEvalResult {
  evalSet: "EVAL-demand-planner";
  seriesCount: number;
  mae: number;
  wmape: number;
  score: number;
  passed: boolean;
}

/**
 * INV-09 acceptance benchmark: holds out the final 3 months after an 18-month history
 * across representative seasonal, trending, and steady SKUs.
 */
export function runDemandPlannerEval(): DemandPlannerEvalResult {
  const heldOutFixtures: Array<{ name: string; months21: number[] }> = [
    {
      name: "seasonal-bearing",
      months21: [120, 110, 115, 130, 140, 135, 150, 160, 175, 210, 230, 205, 125, 116, 122, 136, 145, 142, 157, 168, 182],
    },
    {
      name: "growth-sensor",
      months21: [50, 54, 58, 61, 65, 69, 73, 76, 80, 84, 88, 92, 95, 99, 103, 106, 110, 114, 118, 122, 125],
    },
    {
      name: "consumable-oil",
      months21: [200, 196, 204, 198, 202, 200, 195, 205, 198, 201, 199, 203, 200, 197, 202, 199, 201, 198, 201, 200, 199],
    },
  ];

  let absErrSum = 0;
  let actualSum = 0;
  let pointCount = 0;

  for (const fx of heldOutFixtures) {
    const train18 = fx.months21.slice(0, 18);
    const holdout3 = fx.months21.slice(18, 21);
    const predicted3 = forecastHoltWinters(train18, 3);
    for (let i = 0; i < 3; i++) {
      absErrSum += Math.abs(holdout3[i] - predicted3[i]);
      actualSum += holdout3[i];
      pointCount += 1;
    }
  }

  const mae = pointCount > 0 ? Number((absErrSum / pointCount).toFixed(4)) : 0;
  const wmape = actualSum > 0 ? Number((absErrSum / actualSum).toFixed(4)) : 0;
  const score = Math.max(0, Number((1 - wmape).toFixed(4)));

  return {
    evalSet: "EVAL-demand-planner",
    seriesCount: heldOutFixtures.length,
    mae,
    wmape,
    score,
    passed: wmape <= 0.15,
  };
}

export function detectCostSpikeOutlier(baselineUnitCosts: number[], candidateUnitCost: number): {
  isSpike: boolean;
  mean: number;
  stdDev: number;
  zScore: number;
} {
  if (baselineUnitCosts.length < 3) {
    return { isSpike: false, mean: candidateUnitCost, stdDev: 0, zScore: 0 };
  }
  const mean = baselineUnitCosts.reduce((s, v) => s + v, 0) / baselineUnitCosts.length;
  const variance = baselineUnitCosts.reduce((s, v) => s + (v - mean) ** 2, 0) / baselineUnitCosts.length;
  const stdDev = Math.sqrt(variance);
  const effectiveStd = Math.max(stdDev, mean * 0.02, 1);
  const zScore = (candidateUnitCost - mean) / effectiveStd;
  return {
    isSpike: zScore > 3,
    mean: Number(mean.toFixed(2)),
    stdDev: Number(stdDev.toFixed(2)),
    zScore: Number(zScore.toFixed(2)),
  };
}

export function evaluateInventoryValuerBenchmark(): { evalSet: "EVAL-inventory-valuer"; score: number; passed: boolean } {
  const spikePositive = detectCostSpikeOutlier([10000, 10200, 9800, 10100, 9900], 14500);
  const normalNoise = detectCostSpikeOutlier([10000, 10200, 9800, 10100, 9900], 10300);
  const checks = [spikePositive.isSpike === true, normalNoise.isSpike === false];
  const score = checks.filter(Boolean).length / checks.length;
  return { evalSet: "EVAL-inventory-valuer", score, passed: score >= 0.9 };
}

export interface DemandPlannerRunSummary {
  tenantId: string;
  evaluatedItems: number;
  proposalsCreated: number;
  skippedExisting: number;
  forecasts: Array<{
    itemId: string;
    itemCode: string;
    warehouseId: string;
    availableQty: number;
    incomingQty: number;
    forecastNextMonth: number;
    suggestedReorderQty: number;
    estimatedMinor: number;
    monthsWithHistory: number;
    coldStart: boolean;
    proposalId?: string;
  }>;
  valuerFlags: {
    slowMoversFlagged: number;
    costSpikesFlagged: number;
  };
}

const DEMAND_PLANNER_AUTO_LIMIT_MINOR = 50_000_00; // ₹50,000 a line (Cross-module 06 p. 6)

function monthKeyOffset(base: Date, monthsBack: number): string {
  const d = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() - monthsBack, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export async function runDemandPlannerForTenant(
  tenantId: string,
  options: { now?: Date; dryRun?: boolean } = {},
): Promise<DemandPlannerRunSummary> {
  const now = options.now ?? new Date();
  const cutoff18m = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 17, 1));
  const cutoff180d = new Date(now.getTime() - 180 * 86400_000);

  const monthKeys18: string[] = [];
  for (let m = 17; m >= 0; m--) {
    monthKeys18.push(monthKeyOffset(now, m));
  }

  const [items, locations, quants, outboundMoves, openTransfers, openPlannerAlerts, openValuerAlerts, openLayers] = await Promise.all([
    ItemMaster.find({ tenantId, status: "active", kind: "stock" }).lean<any[]>(),
    Location.find({ tenantId }).lean<any[]>(),
    StockQuant.find({ tenantId }).lean<any[]>(),
    StockLedgerMove.find({ tenantId, at: { $gte: cutoff18m } }).sort({ at: 1 }).lean<any[]>(),
    InventoryTransfer.find({
      tenantId,
      operation: { $in: ["receipt", "internal"] },
      state: { $in: ["draft", "ready", "qc"] },
    })
      .select("warehouseId lines")
      .lean<any[]>(),
    AiAttentionItem.find({
      tenantId,
      workflowId: "demand-planner",
      status: AI_ATTENTION_STATUS.OPEN,
    })
      .select("subject.id")
      .lean<Array<{ subject?: { id?: string } }>>(),
    AiAttentionItem.find({
      tenantId,
      workflowId: "inventory-valuer",
      status: AI_ATTENTION_STATUS.OPEN,
    })
      .select("dedupeKey subject.id")
      .lean<Array<{ dedupeKey?: string; subject?: { id?: string } }>>(),
    ValuationLayer.find({ tenantId, qtyRemaining: { $gt: 0 } }).sort({ at: 1 }).lean<any[]>(),
  ]);

  const locKindById = new Map(locations.map((l) => [String(l._id), String(l.kind)]));
  const existingPlannerSubjects = new Set(openPlannerAlerts.map((a) => String(a.subject?.id || "")));
  const existingValuerKeys = new Set(openValuerAlerts.map((a) => String(a.dedupeKey || "")));

  const outboundByItemWhMonth = new Map<string, Map<string, number>>();
  const inboundCostsByItem = new Map<string, Array<{ at: Date; unitCostMinor: number; itemId: string }>>();
  const latestOutboundByItemWh = new Map<string, Date>();

  for (const mv of outboundMoves) {
    const fromKind = locKindById.get(String(mv.fromLocationId));
    const toKind = locKindById.get(String(mv.toLocationId));
    const itemId = String(mv.itemId);
    const whId = String(mv.warehouseId);
    const at = new Date(mv.at);

    if (fromKind === "internal" && (toKind === "customer" || toKind === "production" || toKind === "scrap")) {
      const ik = `${itemId}:${whId}`;
      const mk = `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, "0")}`;
      let perMonth = outboundByItemWhMonth.get(ik);
      if (!perMonth) {
        perMonth = new Map();
        outboundByItemWhMonth.set(ik, perMonth);
      }
      perMonth.set(mk, (perMonth.get(mk) ?? 0) + Number(mv.qty || 0));
      const prevLatest = latestOutboundByItemWh.get(ik);
      if (!prevLatest || at > prevLatest) latestOutboundByItemWh.set(ik, at);
    } else if (fromKind !== "internal" && toKind === "internal" && Number(mv.unitCostMinor || 0) > 0) {
      const arr = inboundCostsByItem.get(itemId) ?? [];
      arr.push({ at, unitCostMinor: Number(mv.unitCostMinor), itemId });
      inboundCostsByItem.set(itemId, arr);
    }
  }

  const availByItemWh = new Map<string, { available: number; avgCostMinor: number }>();
  for (const q of quants) {
    const key = `${String(q.itemId)}:${String(q.warehouseId)}`;
    const prev = availByItemWh.get(key) ?? { available: 0, avgCostMinor: 0 };
    const avail = Math.max(0, Number(q.onHand || 0) - Number(q.reserved || 0));
    prev.available += avail;
    if (Number(q.avgCostMinor || 0) > 0) prev.avgCostMinor = Number(q.avgCostMinor);
    availByItemWh.set(key, prev);
  }

  const incomingByItemWh = new Map<string, number>();
  for (const tr of openTransfers) {
    const whId = String(tr.warehouseId);
    for (const l of tr.lines ?? []) {
      const key = `${String(l.itemId)}:${whId}`;
      incomingByItemWh.set(key, (incomingByItemWh.get(key) ?? 0) + Number(l.qtyDemand || 0));
    }
  }

  const defaultWh = items.length > 0 ? await ensureDefaultLocations(tenantId) : null;
  const whIds = [...new Set(locations.filter((l) => l.kind === "internal").map((l) => String(l.warehouseId)))];
  if (whIds.length === 0 && defaultWh) whIds.push(String(defaultWh.warehouseId));

  const summary: DemandPlannerRunSummary = {
    tenantId,
    evaluatedItems: items.length,
    proposalsCreated: 0,
    skippedExisting: 0,
    forecasts: [],
    valuerFlags: { slowMoversFlagged: 0, costSpikesFlagged: 0 },
  };

  for (const item of items) {
    const itemId = String(item._id);
    for (const whId of whIds) {
      const key = `${itemId}:${whId}`;
      const perMonth = outboundByItemWhMonth.get(key);
      const monthsWithHistory = perMonth ? perMonth.size : 0;
      const series = monthKeys18.map((mk) => perMonth?.get(mk) ?? 0);
      // Use leading non-zero slice when cold-start item has < 12 months so initial zeros don't bias level
      const firstActive = series.findIndex((v) => v > 0);
      const trimmed = firstActive >= 0 ? series.slice(firstActive) : [];
      const [nextMonthForecast] = forecastHoltWinters(trimmed.length > 0 ? trimmed : [], 1);

      const qInfo = availByItemWh.get(key) ?? { available: 0, avgCostMinor: 0 };
      const incomingQty = incomingByItemWh.get(key) ?? 0;
      const whReorder = item.reorder?.byWarehouse?.[whId];
      const reorderMin = Number(whReorder?.min ?? item.reorder?.min ?? 0);
      const reorderMax = Number(whReorder?.max ?? item.reorder?.max ?? Math.ceil(nextMonthForecast * 1.5));

      const effectiveMin = Math.max(reorderMin, Math.ceil(nextMonthForecast));
      const netPosition = qInfo.available + incomingQty;
      if (!(effectiveMin > 0 && netPosition < effectiveMin)) continue;

      const suggestedReorderQty = Math.max(1, Math.ceil(Math.max(reorderMax, effectiveMin) - netPosition));
      const unitCostMinor = Number(item.standardCostMinor || qInfo.avgCostMinor || 0);
      const estimatedMinor = Math.round(suggestedReorderQty * unitCostMinor);
      const coldStart = monthsWithHistory < 6;
      const underAutoLimit = !coldStart && estimatedMinor > 0 && estimatedMinor < DEMAND_PLANNER_AUTO_LIMIT_MINOR;

      const forecastEntry: DemandPlannerRunSummary["forecasts"][number] = {
        itemId,
        itemCode: item.code,
        warehouseId: whId,
        availableQty: qInfo.available,
        incomingQty,
        forecastNextMonth: Number(nextMonthForecast.toFixed(2)),
        suggestedReorderQty,
        estimatedMinor,
        monthsWithHistory,
        coldStart,
      };

      const subjectKey = `${itemId}:${whId}`;
      if (existingPlannerSubjects.has(subjectKey) || existingPlannerSubjects.has(itemId)) {
        summary.skippedExisting += 1;
        summary.forecasts.push(forecastEntry);
        continue;
      }

      if (!options.dryRun) {
        try {
          const { proposal } = await propose({
            tenantId,
            agentId: "demand-planner",
            kind: "create_doc",
            params: {
              docType: "inventory.transfer",
              data: {
                operation: "receipt",
                warehouseId: whId,
                lines: [
                  {
                    itemId,
                    itemCode: item.code,
                    itemName: item.name,
                    uom: item.uom?.base || "PCS",
                    qtyDemand: suggestedReorderQty,
                    ...(unitCostMinor > 0 ? { unitCostMinor } : {}),
                  },
                ],
              },
            },
            subject: {
              type: "item",
              id: subjectKey,
              label: `${item.code} ${item.name}`,
            },
            preview: {
              summary: `Replenish ${item.code} (+${suggestedReorderQty} ${item.uom?.base || "PCS"})`,
              reason: `Available ${qInfo.available} + incoming ${incomingQty} < threshold ${effectiveMin} (forecast ${nextMonthForecast.toFixed(1)}/mo).`,
              evidence: [
                { label: "Holt-Winters 1m forecast", ref: `${nextMonthForecast.toFixed(1)} ${item.uom?.base || "PCS"}` },
                { label: "History months", ref: String(monthsWithHistory) },
                { label: "Auto-policy eligible", ref: underAutoLimit ? "Yes (< ₹50k & >=6m)" : coldStart ? "No (cold start)" : "No (>= ₹50k)" },
              ],
            },
            amountMinor: estimatedMinor || undefined,
            severity: qInfo.available <= 0 ? "critical" : "warn",
          });
          forecastEntry.proposalId = String(proposal._id);
          summary.proposalsCreated += 1;
          existingPlannerSubjects.add(subjectKey);
        } catch (err) {
          if (!(err instanceof AgentError && err.code === "AGENT_DISABLED")) throw err;
        }
      }
      summary.forecasts.push(forecastEntry);
    }
  }

  // inventory-valuer duty #1: slow-mover check (>= 180 days with remaining layers and 0 outbound moves).
  const checkedSlowKey = new Set<string>();
  const itemById = new Map(items.map((i) => [String(i._id), i]));
  for (const layer of openLayers) {
    const itemId = String(layer.itemId);
    const whId = String(layer.warehouseId);
    const ik = `${itemId}:${whId}`;
    if (checkedSlowKey.has(ik)) continue;
    checkedSlowKey.add(ik);

    const lastOut = latestOutboundByItemWh.get(ik);
    if (lastOut && lastOut > cutoff180d) continue;
    if (new Date(layer.at) > cutoff180d) continue;

    const dedupeKey = `slow_mover:${ik}`;
    if (existingValuerKeys.has(dedupeKey)) continue;

    const item = itemById.get(itemId);
    if (!options.dryRun && item) {
      await AiAttentionItem.create({
        tenantId,
        workflowId: "inventory-valuer",
        kind: "anomaly",
        module: "inventory",
        subject: { type: "item", id: itemId, label: `${item.code} ${item.name}` },
        severity: "warn",
        priority: "medium",
        what: `Slow-moving stock: ${item.code} has had zero outbound moves in 180 days`,
        why: `Oldest open valuation layer dated ${new Date(layer.at).toISOString().slice(0, 10)}; review Ind AS 2 NRV write-down.`,
        evidence: [{ kind: "layer", ref: String(layer._id), label: `Remaining value ${(Number(layer.valueRemainingMinor || 0) / 100).toFixed(2)}` }],
        amountMinor: Number(layer.valueRemainingMinor || 0),
        dedupeKey,
      }).catch(() => null);
      existingValuerKeys.add(dedupeKey);
    }
    summary.valuerFlags.slowMoversFlagged += 1;
  }

  // inventory-valuer duty #2: 3-sigma inbound cost spike detection.
  for (const [itemId, costList] of inboundCostsByItem.entries()) {
    if (costList.length < 4) continue;
    const baseline = costList.slice(0, -1).map((c) => c.unitCostMinor);
    const latest = costList[costList.length - 1];
    const check = detectCostSpikeOutlier(baseline, latest.unitCostMinor);
    if (!check.isSpike) continue;

    const dedupeKey = `cost_spike:${itemId}:${latest.at.toISOString().slice(0, 10)}`;
    if (existingValuerKeys.has(dedupeKey)) continue;

    const item = itemById.get(itemId);
    if (!options.dryRun) {
      await AiAttentionItem.create({
        tenantId,
        workflowId: "inventory-valuer",
        kind: "anomaly",
        module: "inventory",
        subject: { type: "item", id: itemId, label: item ? `${item.code} ${item.name}` : itemId },
        severity: "warn",
        priority: "medium",
        what: `Inbound cost spike (>3 sigma) on ${item ? item.code : itemId}`,
        why: `Latest unit cost ₹${(latest.unitCostMinor / 100).toFixed(2)} vs historical mean ₹${(check.mean / 100).toFixed(2)} (z=${check.zScore}).`,
        evidence: [{ kind: "cost", ref: String(check.zScore), label: `mean ${(check.mean / 100).toFixed(2)}` }],
        dedupeKey,
      }).catch(() => null);
      existingValuerKeys.add(dedupeKey);
    }
    summary.valuerFlags.costSpikesFlagged += 1;
  }

  return summary;
}

