import mongoose from "mongoose";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import Invoice from "@/models/finance/Invoice";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import PurchaseRequisition from "@/models/purchase/PurchaseRequisition";
import SupplierScore from "@/models/purchase/SupplierScore";
import Vendor from "@/models/admin/Vendor";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import { AI_ATTENTION_STATUS, DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { AgentError, propose } from "@/lib/agents/proposals";

/**
 * PRC-07 (Cross-module 05 pp. 5, 7):
 * - `buyer`: ranks approved suppliers by price, OTIF, quality rejection rate, lead time, and optional MSME
 *   preference; drafts PO proposals for approved requisitions; drafts follow-up messages for overdue POs.
 * - `spend-auditor`: detects 7-day split POs just below approval caps and maverick bills without a PO.
 */

export interface SupplierCandidate {
  partyId: string;
  unitPriceMinor: number;
  otifPct: number;
  rejectPct: number;
  avgLeadTimeDays: number;
  isMsme?: boolean;
}

export function pickBestSupplier(
  candidates: SupplierCandidate[],
  opts: { msmePreference?: boolean } = {},
): SupplierCandidate | null {
  if (candidates.length === 0) return null;
  const minPrice = Math.min(...candidates.map((c) => Math.max(1, c.unitPriceMinor)));

  const scored = candidates.map((c) => {
    const priceScore = minPrice / Math.max(1, c.unitPriceMinor); // 1.0 = cheapest
    const otifScore = Math.max(0, Math.min(1, c.otifPct / 100));
    const qualityScore = Math.max(0, 1 - c.rejectPct / 100);
    const leadScore = Math.max(0, 1 - Math.min(c.avgLeadTimeDays, 60) / 60);
    const msmeBonus = opts.msmePreference && c.isMsme ? 0.05 : 0;
    const totalScore = 0.45 * priceScore + 0.3 * otifScore + 0.15 * qualityScore + 0.1 * leadScore + msmeBonus;
    return { c, totalScore };
  });

  scored.sort((a, b) => b.totalScore - a.totalScore);
  return scored[0]?.c ?? null;
}

export function detectSplitPoClusters(
  orders: Array<{ id: string; number: string; partyId: string; totalMinor: number; dateOrder: Date }>,
  thresholdMinor = 100_000_00, // PRM4 ₹1,00,000 approval limit
  windowDays = 7,
) {
  const byVendor = new Map<string, typeof orders>();
  for (const o of orders) {
    if (!(o.totalMinor > 0 && o.totalMinor < thresholdMinor)) continue;
    const arr = byVendor.get(o.partyId) ?? [];
    arr.push(o);
    byVendor.set(o.partyId, arr);
  }

  const alerts: Array<{ partyId: string; poIds: string[]; poNumbers: string[]; totalMinor: number; windowDays: number }> = [];
  const windowMs = windowDays * 86400_000;

  for (const [partyId, list] of byVendor.entries()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => a.dateOrder.getTime() - b.dateOrder.getTime());
    const cluster = sorted.filter((x) => sorted[sorted.length - 1].dateOrder.getTime() - x.dateOrder.getTime() <= windowMs);
    if (cluster.length < 2) continue;
    const sumMinor = cluster.reduce((s, x) => s + x.totalMinor, 0);
    if (sumMinor >= thresholdMinor) {
      alerts.push({
        partyId,
        poIds: cluster.map((c) => c.id),
        poNumbers: cluster.map((c) => c.number),
        totalMinor: sumMinor,
        windowDays,
      });
    }
  }
  return alerts;
}

export function runBuyerAgentEval(): { evalSet: "EVAL-buyer"; score: number; passed: boolean } {
  // Deterministic supplier ranking & split-awareness eval fixtures
  const best1 = pickBestSupplier([
    { partyId: "sup-cheap-slow", unitPriceMinor: 295_00, otifPct: 45, rejectPct: 12, avgLeadTimeDays: 30 },
    { partyId: "sup-reliable", unitPriceMinor: 300_00, otifPct: 98, rejectPct: 0.5, avgLeadTimeDays: 4 },
  ]);
  const best2 = pickBestSupplier(
    [
      { partyId: "sup-std", unitPriceMinor: 500_00, otifPct: 95, rejectPct: 0, avgLeadTimeDays: 5, isMsme: false },
      { partyId: "sup-msme", unitPriceMinor: 505_00, otifPct: 96, rejectPct: 0, avgLeadTimeDays: 5, isMsme: true },
    ],
    { msmePreference: true },
  );
  const checks = [best1?.partyId === "sup-reliable", best2?.partyId === "sup-msme"];
  const score = checks.filter(Boolean).length / checks.length;
  return { evalSet: "EVAL-buyer", score, passed: score >= 0.9 };
}

export function runSpendAuditorEval(): { evalSet: "EVAL-spend-auditor"; score: number; passed: boolean } {
  const clusters = detectSplitPoClusters([
    { id: "1", number: "PO-1", partyId: "V1", totalMinor: 60_000_00, dateOrder: new Date("2026-10-01") },
    { id: "2", number: "PO-2", partyId: "V1", totalMinor: 55_000_00, dateOrder: new Date("2026-10-04") },
    { id: "3", number: "PO-3", partyId: "V2", totalMinor: 40_000_00, dateOrder: new Date("2026-10-01") },
  ]);
  const legitSingle = detectSplitPoClusters([
    { id: "4", number: "PO-4", partyId: "V3", totalMinor: 90_000_00, dateOrder: new Date("2026-10-01") },
  ]);
  const checks = [clusters.length === 1 && clusters[0].partyId === "V1", legitSingle.length === 0];
  const score = checks.filter(Boolean).length / checks.length;
  return { evalSet: "EVAL-spend-auditor", score, passed: score >= 0.9 };
}

export async function runBuyerAgentForTenant(
  tenantId: string,
  options: { now?: Date; msmePreference?: boolean } = {},
) {
  const now = options.now ?? new Date();
  const [reqs, scores, historicalPos, overduePos, openBuyerAlerts, vendorRoles, msmeParties, vendors] = await Promise.all([
    PurchaseRequisition.find({ tenantId, state: "approved" }).lean<any[]>(),
    SupplierScore.find({ tenantId, period: "overall" }).lean<any[]>(),
    PurchaseOrder.find({ tenantId, status: { $ne: DOCUMENT_STATUS.CANCELLED } }).sort({ dateOrder: -1 }).limit(100).lean<any[]>(),
    PurchaseOrder.find({
      tenantId,
      status: { $in: [DOCUMENT_STATUS.APPROVED, "sent", "partially_received"] },
      expectedDeliveryDate: { $lt: now },
    }).lean<any[]>(),
    AiAttentionItem.find({ tenantId, workflowId: "buyer", status: AI_ATTENTION_STATUS.OPEN })
      .select("dedupeKey subject.id")
      .lean<Array<{ dedupeKey?: string; subject?: { id?: string } }>>(),
    PartyRole.find({ tenantId, role: "vendor", status: "active" }).select("partyId").lean<any[]>(),
    Party.find({ tenantId, "msme.category": { $in: ["micro", "small", "medium"] } }).select("_id").lean<any[]>(),
    Vendor.find({ tenantId, isActive: { $ne: false } }).select("_id name contactEmail").lean<any[]>(),
  ]);

  const seenSubjects = new Set(openBuyerAlerts.map((a) => String(a.subject?.id || "")));
  const seenKeys = new Set(openBuyerAlerts.map((a) => String(a.dedupeKey || "")));
  const scoreByParty = new Map(scores.map((s) => [String(s.partyId), s]));
  const msmeSet = new Set(msmeParties.map((m) => String(m._id)));
  const vendorPartyIds = [...new Set([
    ...vendorRoles.map((r) => String(r.partyId)),
    ...vendors.map((v) => String(v._id)),
  ])];

  // Historical unit price per item:supplier
  const lastPriceByItemVendor = new Map<string, number>();
  for (const po of historicalPos) {
    const pId = String(po.partyId ?? po.partnerId ?? "");
    for (const l of po.orderLines ?? []) {
      const k = `${String(l.itemId ?? l.productId)}:${pId}`;
      if (!lastPriceByItemVendor.has(k)) {
        lastPriceByItemVendor.set(k, Number(l.unitPriceMinor ?? Math.round(Number(l.priceUnit || 0) * 100)));
      }
    }
  }

  let poProposalsCreated = 0;
  let followupsCreated = 0;

  for (const req of reqs) {
    if (Array.isArray(req.orderedPoIds) && req.orderedPoIds.length > 0) continue;
    const reqIdStr = String(req._id);
    if (seenSubjects.has(reqIdStr)) continue;

    const firstLine = req.lines?.[0];
    const itemIdStr = firstLine?.itemId ? String(firstLine.itemId) : "";
    const candidates: SupplierCandidate[] = vendorPartyIds.map((pid) => {
      const sc = scoreByParty.get(pid);
      const histPrice = itemIdStr ? lastPriceByItemVendor.get(`${itemIdStr}:${pid}`) : undefined;
      return {
        partyId: pid,
        unitPriceMinor: histPrice ?? Number(firstLine?.estUnitPriceMinor || 100_00),
        otifPct: sc?.otifPct ?? 100,
        rejectPct: sc?.rejectPct ?? 0,
        avgLeadTimeDays: sc?.avgLeadTimeDays ?? 7,
        isMsme: msmeSet.has(pid),
      };
    });

    const chosen = pickBestSupplier(candidates, { msmePreference: options.msmePreference });
    if (!chosen) continue;

    const orderLines = (req.lines ?? []).map((l: any) => {
      const unitMinor = (l.itemId && lastPriceByItemVendor.get(`${String(l.itemId)}:${chosen.partyId}`)) ?? Number(l.estUnitPriceMinor ?? chosen.unitPriceMinor ?? 0);
      return {
        productId: l.itemId ?? new mongoose.Types.ObjectId(),
        itemId: l.itemId,
        name: l.description,
        uom: l.uom || "PCS",
        productQty: l.qty,
        unitPriceMinor: unitMinor,
        priceUnit: unitMinor / 100,
        gstRate: 18,
        requisitionLineId: l._id,
      };
    });

    const amountMinor = orderLines.reduce((s: number, l: any) => s + Math.round(l.productQty * l.unitPriceMinor * 1.18), 0);

    try {
      await propose({
        tenantId,
        agentId: "buyer",
        kind: "create_doc",
        params: {
          docType: "purchase.order",
          data: {
            partnerId: chosen.partyId,
            partyId: chosen.partyId,
            requisitionId: req._id,
            source: "buyer_agent",
            orderLines,
          },
        },
        subject: { type: "purchase.requisition", id: reqIdStr, label: String(req.number) },
        preview: {
          summary: `Draft PO for ${req.number} (OTIF ${chosen.otifPct}%)`,
          reason: `Selected supplier ranking best across price, OTIF (${chosen.otifPct}%), and ${chosen.avgLeadTimeDays}d lead time.`,
          evidence: [{ label: "Requisition", ref: req.number }],
        },
        amountMinor,
        severity: "info",
      });
      poProposalsCreated += 1;
      seenSubjects.add(reqIdStr);
    } catch (err) {
      if (!(err instanceof AgentError && err.code === "AGENT_DISABLED")) throw err;
    }
  }

  for (const po of overduePos) {
    const poKey = `followup:${String(po._id)}`;
    if (seenKeys.has(poKey) || seenSubjects.has(String(po._id))) continue;
    const vendor = vendors.find((v) => String(v._id) === String(po.partyId ?? po.partnerId));
    try {
      await propose({
        tenantId,
        agentId: "buyer",
        kind: "message_draft",
        params: {
          channel: "email",
          to: vendor?.contactEmail || `vendor-${String(po.partnerId).slice(-6)}@example.com`,
          subject: `Follow-up on overdue PO ${po.name}`,
          body: `Hello, PO ${po.name} expected delivery has passed. Please share an updated dispatch date.`,
        },
        subject: { type: "purchase.order", id: String(po._id), label: String(po.name) },
        preview: {
          summary: `Send dispatch follow-up for overdue ${po.name}`,
          reason: `Expected delivery ${new Date(po.expectedDeliveryDate).toISOString().slice(0, 10)} has passed.`,
        },
        severity: "warn",
      });
      followupsCreated += 1;
      seenSubjects.add(String(po._id));
    } catch (err) {
      if (!(err instanceof AgentError && err.code === "AGENT_DISABLED")) throw err;
    }
  }

  return { poProposalsCreated, followupsCreated };
}

export async function runSpendAuditorForTenant(
  tenantId: string,
  options: { now?: Date; splitLimitMinor?: number } = {},
) {
  const now = options.now ?? new Date();
  const limitMinor = options.splitLimitMinor ?? 100_000_00;
  const sevenDaysAgo = new Date(now.getTime() - 7 * 86400_000);

  const [recentPos, historicPos, noPoBills, existingAlerts] = await Promise.all([
    PurchaseOrder.find({
      tenantId,
      status: { $ne: DOCUMENT_STATUS.CANCELLED },
      dateOrder: { $gte: sevenDaysAgo, $lte: now },
    }).lean<any[]>(),
    PurchaseOrder.find({ tenantId, status: { $ne: DOCUMENT_STATUS.CANCELLED } }).select("orderLines.productId").lean<any[]>(),
    Invoice.find({
      tenantId,
      moveType: "in_invoice",
      state: { $ne: DOCUMENT_STATUS.CANCELLED },
      $and: [{ $or: [{ purchaseOrderId: { $exists: false } }, { purchaseOrderId: null }] }, { $or: [{ poReference: { $exists: false } }, { poReference: "" }, { poReference: null }] }],
    }).lean<any[]>(),
    AiAttentionItem.find({ tenantId, workflowId: "spend-auditor", status: AI_ATTENTION_STATUS.OPEN }).select("dedupeKey").lean<any[]>(),
  ]);

  const seenKeys = new Set(existingAlerts.map((a) => String(a.dedupeKey || "")));
  const contractItemIds = new Set(
    historicPos.flatMap((po) => (po.orderLines ?? []).map((l: any) => String(l.itemId ?? l.productId ?? ""))).filter(Boolean),
  );

  const splitClusters = detectSplitPoClusters(
    recentPos.map((po) => ({
      id: String(po._id),
      number: String(po.name),
      partyId: String(po.partyId ?? po.partnerId),
      totalMinor: Number(po.totals?.totalMinor ?? Math.round(Number(po.totals?.amountTotal || 0) * 100)),
      dateOrder: new Date(po.dateOrder),
    })),
    limitMinor,
    7,
  );

  let splitAlertsCreated = 0;
  for (const cl of splitClusters) {
    const key = `split_po:${cl.partyId}:${cl.poIds.join(",")}`;
    if (seenKeys.has(key)) continue;
    await AiAttentionItem.create({
      tenantId,
      workflowId: "spend-auditor",
      kind: "anomaly",
      module: "procurement",
      subject: { type: "vendor", id: cl.partyId, label: cl.poNumbers.join(", ") },
      severity: "warn",
      priority: "high",
      what: `Potential split-PO pattern across ${cl.poNumbers.length} orders`,
      why: `${cl.poNumbers.join(", ")} total ₹${(cl.totalMinor / 100).toFixed(2)} within ${cl.windowDays} days under approval cap.`,
      amountMinor: cl.totalMinor,
      dedupeKey: key,
    }).catch(() => null);
    seenKeys.add(key);
    splitAlertsCreated += 1;
  }

  let maverickAlertsCreated = 0;
  for (const bill of noPoBills) {
    const hitsContractItem = (bill.invoiceLines ?? []).some((l: any) => contractItemIds.has(String(l.productId || "")));
    if (!hitsContractItem) continue;
    const key = `maverick:${String(bill._id)}`;
    if (seenKeys.has(key)) continue;
    await AiAttentionItem.create({
      tenantId,
      workflowId: "spend-auditor",
      kind: "anomaly",
      module: "procurement",
      subject: { type: "purchase.bill", id: String(bill._id), label: String(bill.name || bill._id) },
      severity: "warn",
      priority: "medium",
      what: `Maverick spend: bill ${bill.name || String(bill._id)} has no PO`,
      why: `Bill covers contracted inventory item(s) without an approved purchase order.`,
      amountMinor: Math.round(Number(bill.amountTotal || 0) * 100),
      dedupeKey: key,
    }).catch(() => null);
    seenKeys.add(key);
    maverickAlertsCreated += 1;
  }

  return { splitAlertsCreated, maverickAlertsCreated };
}

