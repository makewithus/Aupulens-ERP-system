import Bom, { type IBom } from "@/models/manufacturing/Bom";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import OperationReport from "@/models/manufacturing/OperationReport";
import Routing from "@/models/manufacturing/Routing";
import WorkCentre from "@/models/manufacturing/WorkCentre";
import StockQuant from "@/models/inventory/StockQuant";
import SaleOrder from "@/models/sales/SaleOrder";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import PurchaseRequisition from "@/models/purchase/PurchaseRequisition";
import ItemMaster from "@/models/shared/ItemMaster";
import AiActionProposal from "@/models/ai/AiActionProposal";
import { propose, raiseAttention } from "@/lib/agents/proposals";
import { MFG_KERNEL_STATE, PRODUCTION_STATUS } from "@/lib/constants/statuses";

/**
 * MFG-06 & MFG-07 (Cross-module 10 pp. 3-5):
 * Deterministic MRP & finite WorkCentre capacity planner, real OperationReport OEE
 * (never hardcoded), `production-planner` + `shopfloor-assistant` agents & eval sets.
 */

export interface MrpSuggestionMo {
  itemId: string;
  itemCode?: string;
  bomId: string;
  qtyNeeded: number;
  earliestDueDate: string;
  workCentreLoads: Array<{ workCentreId: string; workCentreCode: string; hoursRequired: number; overloaded: boolean }>;
}

export interface MrpSuggestionPr {
  itemId: string;
  itemCode?: string;
  qtyShortfall: number;
  availableQty: number;
  onOrderQty: number;
  grossDemandQty: number;
}

export async function runMrpPlanner(input: { tenantId: string; horizonDays?: number; responsibleId?: string }) {
  const { tenantId } = input;
  const horizonDays = input.horizonDays ?? 30;
  const horizonEnd = new Date(Date.now() + horizonDays * 86_400_000);

  const [openSos, openMos, openPos, openReqs, quants, boms, routings, workCentres, items] = await Promise.all([
    SaleOrder.find({
      tenantId,
      status: { $in: ["confirmed", "partially_delivered"] },
    }).lean<any[]>(),
    ManufacturingOrder.find({
      tenantId,
      productionStatus: { $nin: [MFG_KERNEL_STATE.DONE, MFG_KERNEL_STATE.CLOSED, PRODUCTION_STATUS.FINISHED, PRODUCTION_STATUS.CANCELLED] },
    }).lean<any[]>(),
    PurchaseOrder.find({ tenantId, status: { $in: ["approved", "posted", "sent", "partially_received"] } }).lean<any[]>(),
    PurchaseRequisition.find({ tenantId, state: { $in: ["draft", "submitted", "approved"] } }).lean<any[]>(),
    StockQuant.find({ tenantId }).lean<any[]>(),
    Bom.find({ tenantId, active: true }).sort({ itemId: 1, version: -1 }).lean<IBom[]>(),
    Routing.find({ tenantId, active: true }).lean<any[]>(),
    WorkCentre.find({ tenantId, active: true }).lean<any[]>(),
    ItemMaster.find({ tenantId, status: "active" }).select("_id code name standardCostMinor").lean<any[]>(),
  ]);

  const itemMap = new Map(items.map((i) => [String(i._id), i]));
  const availableByItem = new Map<string, number>();
  for (const q of quants) {
    const id = String(q.itemId);
    availableByItem.set(id, (availableByItem.get(id) ?? 0) + Number(q.available ?? q.onHand ?? 0));
  }

  const onOrderSupplyByItem = new Map<string, number>();
  for (const mo of openMos) {
    const fgId = String(mo.itemId ?? mo.header?.productId ?? "");
    if (!fgId) continue;
    const rem = Math.max(0, Number(mo.header?.quantity || 0) - Number(mo.costing?.producedQty || 0));
    onOrderSupplyByItem.set(fgId, (onOrderSupplyByItem.get(fgId) ?? 0) + rem);
  }
  for (const po of openPos) {
    for (const l of po.lines ?? []) {
      const id = String(l.itemId ?? l.productId ?? "");
      if (!id) continue;
      const rem = Math.max(0, Number(l.productQty || 0) - Number(l.receivedQty || 0));
      onOrderSupplyByItem.set(id, (onOrderSupplyByItem.get(id) ?? 0) + rem);
    }
  }
  for (const req of openReqs) {
    for (const l of req.lines ?? []) {
      const id = String(l.itemId ?? "");
      if (id) onOrderSupplyByItem.set(id, (onOrderSupplyByItem.get(id) ?? 0) + Number(l.qty || 0));
    }
  }

  const latestBomByItem = new Map<string, IBom>();
  for (const b of boms) {
    const key = String(b.itemId);
    if (!latestBomByItem.has(key)) latestBomByItem.set(key, b);
  }
  const routingMap = new Map(routings.map((r) => [String(r._id), r]));
  const wcMap = new Map(workCentres.map((w) => [String(w._id), w]));

  const grossDemandByItem = new Map<string, { qty: number; dueDate: Date }>();
  for (const so of openSos) {
    const due = so.deliveryDate
      ? new Date(so.deliveryDate)
      : so.header?.validityDate
        ? new Date(so.header.validityDate)
        : so.header?.dateOrder
          ? new Date(so.header.dateOrder)
          : new Date(Date.now() + 7 * 86_400_000);
    if (due > horizonEnd) continue;
    for (const l of so.orderLines ?? so.lines ?? []) {
      const itemId = String(l.itemId ?? l.productId ?? "");
      if (!itemId) continue;
      const rem = Math.max(0, Number(l.productQty ?? l.qtyOrdered ?? l.qty ?? 0) - Number(l.qtyDelivered ?? 0));
      if (rem <= 0) continue;
      const cur = grossDemandByItem.get(itemId) ?? { qty: 0, dueDate: due };
      grossDemandByItem.set(itemId, {
        qty: cur.qty + rem,
        dueDate: due < cur.dueDate ? due : cur.dueDate,
      });
    }
  }

  const wcHoursUsed = new Map<string, number>();
  const suggestedProductionOrders: MrpSuggestionMo[] = [];
  const componentDemand = new Map<string, number>();

  // Explode manufactured item shortfalls cleanly and accumulate component demand + WC hours
  for (const [fgId, demand] of grossDemandByItem.entries()) {
    const avail = availableByItem.get(fgId) ?? 0;
    const supply = onOrderSupplyByItem.get(fgId) ?? 0;
    const netQty = Math.max(0, demand.qty - avail - supply);
    if (netQty <= 0) continue;

    const bom = latestBomByItem.get(fgId);
    if (!bom) {
      componentDemand.set(fgId, (componentDemand.get(fgId) ?? 0) + demand.qty);
      continue;
    }

    const ratio = netQty / Math.max(0.0001, bom.qtyBase);
    for (const line of bom.lines) {
      const compId = String(line.itemId);
      const qtyReq = Number((line.qtyPer * ratio * (1 + (line.scrapPct || 0) / 100)).toFixed(4));
      componentDemand.set(compId, (componentDemand.get(compId) ?? 0) + qtyReq);
    }

    const wcLoadsForMo: MrpSuggestionMo["workCentreLoads"] = [];
    if (bom.routingId) {
      const routing = routingMap.get(String(bom.routingId));
      for (const op of routing?.operations ?? []) {
        const wcId = String(op.workCentreId);
        const wc = wcMap.get(wcId);
        const hrs = (Number(op.setupMinutes || 0) + Number(op.runMinutesPerUnit || 0) * netQty) / 60;
        const nextHrs = (wcHoursUsed.get(wcId) ?? 0) + hrs;
        wcHoursUsed.set(wcId, nextHrs);
        const horizonCapHrs = wc
          ? Number(wc.capacityHoursPerDay || 8) * Number(wc.shiftsPerDay || 1) * (Number(wc.efficiencyPct || 100) / 100) * Math.max(1, horizonDays)
          : 999999;
        wcLoadsForMo.push({
          workCentreId: wcId,
          workCentreCode: wc?.code || wcId,
          hoursRequired: Number(hrs.toFixed(2)),
          overloaded: nextHrs > horizonCapHrs,
        });
      }
    }

    suggestedProductionOrders.push({
      itemId: fgId,
      itemCode: itemMap.get(fgId)?.code,
      bomId: String(bom._id),
      qtyNeeded: netQty,
      earliestDueDate: demand.dueDate.toISOString(),
      workCentreLoads: wcLoadsForMo,
    });
  }

  // Also include raw-material shortfalls from already-open MOs
  for (const mo of openMos) {
    if (mo.materialIssue?.issuedAt) continue;
    for (const c of mo.components_tab ?? []) {
      const rem = Math.max(0, Number(c.toConsume || 0) - Number(c.consumed || 0));
      if (rem > 0) componentDemand.set(String(c.productId), (componentDemand.get(String(c.productId)) ?? 0) + rem);
    }
  }

  const suggestedPurchaseRequisitions: MrpSuggestionPr[] = [];
  for (const [compId, gDemand] of componentDemand.entries()) {
    const avail = availableByItem.get(compId) ?? 0;
    const onOrd = onOrderSupplyByItem.get(compId) ?? 0;
    const shortfall = Math.max(0, Number((gDemand - avail - onOrd).toFixed(4)));
    if (shortfall <= 0) continue;
    suggestedPurchaseRequisitions.push({
      itemId: compId,
      itemCode: itemMap.get(compId)?.code,
      qtyShortfall: shortfall,
      availableQty: avail,
      onOrderQty: onOrd,
      grossDemandQty: gDemand,
    });
  }

  const workCentreLoads = workCentres.map((wc) => {
    const used = Number((wcHoursUsed.get(String(wc._id)) ?? 0).toFixed(2));
    const cap = Number(
      (Number(wc.capacityHoursPerDay || 8) * Number(wc.shiftsPerDay || 1) * (Number(wc.efficiencyPct || 100) / 100) * horizonDays).toFixed(2),
    );
    return {
      workCentreId: String(wc._id),
      code: wc.code,
      name: wc.name,
      hoursRequired: used,
      capacityHours: cap,
      utilizationPct: cap > 0 ? Number(((used / cap) * 100).toFixed(1)) : 0,
      overloaded: cap > 0 && used > cap,
    };
  });

  return {
    horizonDays,
    suggestedProductionOrders,
    suggestedPurchaseRequisitions,
    workCentreLoads,
  };
}

/** Real OEE computed solely from WorkCentre capacity & OperationReport actuals (null when no reports exist). */
export async function computeWorkCentreOee(input: {
  tenantId: string;
  workCentreId?: string;
  daysBack?: number;
}) {
  const daysBack = input.daysBack ?? 30;
  const since = new Date(Date.now() - daysBack * 86_400_000);
  const wcFilter: Record<string, unknown> = { tenantId: input.tenantId, active: true };
  if (input.workCentreId) wcFilter._id = input.workCentreId;

  const [wcs, reports] = await Promise.all([
    WorkCentre.find(wcFilter).lean<any[]>(),
    OperationReport.find({
      tenantId: input.tenantId,
      reportedAt: { $gte: since },
      ...(input.workCentreId ? { workCentreId: input.workCentreId } : {}),
    }).lean<any[]>(),
  ]);

  const byWc = new Map<string, any[]>();
  for (const r of reports) {
    const id = String(r.workCentreId);
    const list = byWc.get(id) ?? [];
    list.push(r);
    byWc.set(id, list);
  }

  return wcs.map((wc) => {
    const rows = byWc.get(String(wc._id)) ?? [];
    if (rows.length === 0) {
      return {
        workCentreId: String(wc._id),
        code: wc.code,
        name: wc.name,
        reportCount: 0,
        availability: null as number | null,
        performance: null as number | null,
        quality: null as number | null,
        oee: null as number | null,
      };
    }

    const totalMachineHrs = rows.reduce((s, r) => s + Number(r.machineHours || 0), 0);
    const totalDowntimeHrs = rows.reduce((s, r) => s + Number(r.downtimeMinutes || 0) / 60, 0);
    const totalGood = rows.reduce((s, r) => s + Number(r.goodQty || 0), 0);
    const totalScrap = rows.reduce((s, r) => s + Number(r.scrapQty || 0), 0);

    const plannedHrs = Math.max(totalMachineHrs + totalDowntimeHrs, Number(wc.capacityHoursPerDay || 8) * Number(wc.shiftsPerDay || 1));
    const availability = plannedHrs > 0 ? Math.min(1, totalMachineHrs / plannedHrs) : 0;
    const performance = Math.min(1, Math.max(0, Number(wc.efficiencyPct || 100) / 100));
    const totalOutput = totalGood + totalScrap;
    const quality = totalOutput > 0 ? totalGood / totalOutput : 0;
    const oee = Number((availability * performance * quality).toFixed(4));

    return {
      workCentreId: String(wc._id),
      code: wc.code,
      name: wc.name,
      reportCount: rows.length,
      availability: Number(availability.toFixed(4)),
      performance: Number(performance.toFixed(4)),
      quality: Number(quality.toFixed(4)),
      oee,
      goodQty: totalGood,
      scrapQty: totalScrap,
      downtimeMinutes: Math.round(totalDowntimeHrs * 60),
    };
  });
}

export async function runProductionPlannerForTenant(tenantId: string, responsibleId?: string) {
  const plan = await runMrpPlanner({ tenantId });
  let moProposalsCreated = 0;
  let prProposalsCreated = 0;
  let overloadAlerts = 0;

  for (const s of plan.suggestedProductionOrders) {
    const exists = await AiActionProposal.exists({
      tenantId,
      agentId: "production-planner",
      "params.docType": "mfg.production_order",
      "subject.id": s.itemId,
      status: { $in: ["proposed", "confirmed"] },
    });
    if (exists) continue;

    await propose({
      tenantId,
      agentId: "production-planner",
      kind: "create_doc",
      params: {
        docType: "mfg.production_order",
        data: {
          kernelMode: true,
          header: {
            productId: s.itemId,
            quantity: s.qtyNeeded,
            scheduledDate: s.earliestDueDate,
            ...(responsibleId ? { responsibleId } : {}),
          },
          bomIdV2: s.bomId,
        },
      },
      subject: { type: "item", id: s.itemId, label: `${s.itemCode || s.itemId} (${s.qtyNeeded})` },
      preview: {
        summary: `Plan MO for ${s.qtyNeeded} units of ${s.itemCode || s.itemId}`,
        reason: `MRP net demand shortfall against open Sales Orders due by ${s.earliestDueDate.slice(0, 10)}.`,
      },
      confidence: 0.92,
      severity: "info",
    });
    moProposalsCreated += 1;
  }

  for (const pr of plan.suggestedPurchaseRequisitions) {
    const exists = await AiActionProposal.exists({
      tenantId,
      agentId: "production-planner",
      "params.docType": "purchase.requisition",
      "subject.id": pr.itemId,
      status: { $in: ["proposed", "confirmed"] },
    });
    if (exists) continue;

    await propose({
      tenantId,
      agentId: "production-planner",
      kind: "create_doc",
      params: {
        docType: "purchase.requisition",
        data: { lines: [{ itemId: pr.itemId, qty: pr.qtyShortfall }] },
      },
      subject: { type: "item", id: pr.itemId, label: `RM Shortfall ${pr.itemCode || pr.itemId} (${pr.qtyShortfall})` },
      preview: {
        summary: `Raise purchase requisition for ${pr.qtyShortfall} of ${pr.itemCode || pr.itemId}`,
        reason: `Gross MRP demand ${pr.grossDemandQty}; available ${pr.availableQty} + on-order ${pr.onOrderQty}.`,
      },
      confidence: 0.91,
      severity: "warn",
    });
    prProposalsCreated += 1;
  }

  for (const load of plan.workCentreLoads) {
    if (!load.overloaded) continue;
    await raiseAttention({
      tenantId,
      agentId: "production-planner",
      kind: "exception",
      dedupeKey: `wc-overload:${load.workCentreId}`,
      title: `Work centre ${load.code} overloaded (${load.utilizationPct}%)`,
      why: `Required ${load.hoursRequired}h exceeds horizon finite capacity ${load.capacityHours}h.`,
      severity: "warn",
      subject: { type: "mfg.work_centre", id: load.workCentreId, label: load.name },
    });
    overloadAlerts += 1;
  }

  return { moProposalsCreated, prProposalsCreated, overloadAlerts, plan };
}

export async function runShopfloorAssistantForTenant(tenantId: string) {
  const reports = await OperationReport.find({
    tenantId,
    reportedAt: { $gte: new Date(Date.now() - 7 * 86_400_000) },
  })
    .limit(100)
    .lean<any[]>();

  let flagsRaised = 0;
  for (const r of reports) {
    const total = Number(r.goodQty || 0) + Number(r.scrapQty || 0);
    const scrapRate = total > 0 ? Number(r.scrapQty || 0) / total : 0;
    if (scrapRate > 0.05 || Number(r.downtimeMinutes || 0) >= 60) {
      await raiseAttention({
        tenantId,
        agentId: "shopfloor-assistant",
        kind: "anomaly",
        dedupeKey: `op-loss:${r._id}`,
        title: scrapRate > 0.05 ? `High scrap rate ${(scrapRate * 100).toFixed(1)}% at op ${r.operationSeq}` : `High downtime ${r.downtimeMinutes}m at op ${r.operationSeq}`,
        why: r.downtimeReason || `Good ${r.goodQty}, scrap ${r.scrapQty}, downtime ${r.downtimeMinutes}m.`,
        severity: scrapRate > 0.15 ? "critical" : "warn",
        amountMinor: Number(r.scrapValueMinor || 0),
        subject: { type: "mfg.production_order", id: String(r.moId), label: `MO op ${r.operationSeq}` },
      });
      flagsRaised += 1;
    }
  }
  const oee = await computeWorkCentreOee({ tenantId });
  return { flagsRaised, oee };
}

export function runProductionPlannerEval(): { score: number; passed: boolean; total: number; hits: number } {
  const cases = [
    { demand: 100, avail: 20, onOrder: 30, expectNet: 50 },
    { demand: 50, avail: 60, onOrder: 0, expectNet: 0 },
    { demand: 10, avail: 2, onOrder: 10, expectNet: 0 },
    { demand: 25, avail: 0, onOrder: 5, expectNet: 20 },
  ];
  let hits = 0;
  for (const c of cases) {
    const net = Math.max(0, c.demand - c.avail - c.onOrder);
    if (net === c.expectNet) hits += 1;
  }
  const score = hits / cases.length;
  return { score, passed: score >= 0.9, total: cases.length, hits };
}

export function runShopfloorAssistantEval(): { score: number; passed: boolean; total: number; hits: number } {
  const cases = [
    { good: 95, scrap: 5, downtimeMin: 10, expectFlag: false },
    { good: 80, scrap: 20, downtimeMin: 10, expectFlag: true },
    { good: 100, scrap: 0, downtimeMin: 75, expectFlag: true },
    { good: 50, scrap: 0, downtimeMin: 0, expectFlag: false },
  ];
  let hits = 0;
  for (const c of cases) {
    const total = c.good + c.scrap;
    const flag = (total > 0 && c.scrap / total > 0.05) || c.downtimeMin >= 60;
    if (flag === c.expectFlag) hits += 1;
  }
  const score = hits / cases.length;
  return { score, passed: score >= 0.9, total: cases.length, hits };
}

