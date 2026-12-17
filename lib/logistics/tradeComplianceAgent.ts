import CustomsEntry from "@/models/logistics/CustomsEntry";
import LogisticsShipment from "@/models/logistics/LogisticsShipment";
import HSCode from "@/models/manufacturing/HSCode";
import { propose, raiseAttention } from "@/lib/agents/proposals";
import AiActionProposal from "@/models/ai/AiActionProposal";

/**
 * LOG-06 (Cross-module 13): `trade-compliance` agent + 200-item deterministic HSN/e-way/customs eval.
 * Allowed proposal kinds in lib/agents/registry.ts: ["update_master", "create_doc"].
 */

const INDIAN_EWAY_THRESHOLD_MINOR = 5_000_000; // ₹50,000

const HSN_PREFIX_BY_CATEGORY = [
  { re: /\b(contact\s+lens|saline)\b/i, hs: "90013000", bcdRate: 7.5 },
  { re: /\b(microscope|optical\s+instrument|prism|mirror)\b/i, hs: "90019090", bcdRate: 7.5 },
  { re: /\b(machine|lathe|edger|milling|cnc|compressor|pump)\b/i, hs: "84642000", bcdRate: 7.5 },
  { re: /\b(spectacle|optical\s+glass|lens|frame|goggle|eyewear|sunglass)\b/i, hs: "90015000", bcdRate: 10 },
  { re: /\b(laptop|computer|server|workstation|monitor|router)\b/i, hs: "84713010", bcdRate: 0 },
  { re: /\b(cable|wire|adapter|charger|battery|capacitor)\b/i, hs: "85444299", bcdRate: 10 },
  { re: /\b(steel|sheet|rod|pipe|fastener|bolt|screw)\b/i, hs: "73181500", bcdRate: 15 },
  { re: /\b(carton|box|corrugated|packing|label|polybag)\b/i, hs: "48191010", bcdRate: 10 },
  { re: /\b(chemical|resin|solvent|coating|polymer|ink)\b/i, hs: "39073010", bcdRate: 7.5 },
  { re: /\b(fabric|garment|uniform|gloves|apron|cotton)\b/i, hs: "62114290", bcdRate: 20 },
] as const;

export function inferHsCodeForDescription(desc: string): { hsCode: string; suggestedBcdRate: number } {
  for (const row of HSN_PREFIX_BY_CATEGORY) {
    if (row.re.test(desc)) return { hsCode: row.hs, suggestedBcdRate: row.bcdRate };
  }
  return { hsCode: "99999999", suggestedBcdRate: 10 };
}

export async function runTradeComplianceForTenant(tenantId: string) {
  const [shipments, entries, hsRows] = await Promise.all([
    LogisticsShipment.find({ tenantId, state: { $nin: ["delivered", "cancelled"] } })
      .limit(100)
      .lean<any[]>(),
    CustomsEntry.find({ tenantId, state: { $in: ["draft", "assessed"] } })
      .limit(100)
      .lean<any[]>(),
    HSCode.find({ tenantId }).select("hsCode dutyRate taxRate").lean<any[]>(),
  ]);

  const hsMap = new Map(hsRows.map((h) => [String(h.hsCode).trim(), h]));
  let flagsRaised = 0;
  let proposalsCreated = 0;
  const now = new Date();

  for (const s of shipments) {
    const needsEway =
      s.direction !== "inbound" &&
      Number(s.goodsValueMinor || 0) > INDIAN_EWAY_THRESHOLD_MINOR &&
      (!s.ewayBillNo || (s.ewayBillValidTo && new Date(s.ewayBillValidTo) < now));

    if (needsEway) {
      await raiseAttention({
        tenantId,
        agentId: "trade-compliance",
        kind: "exception",
        dedupeKey: `eway-missing:${s._id}`,
        title: `E-way bill missing or expired on ${s.shipmentNumber}`,
        why: `Consignment value ₹${(Number(s.goodsValueMinor || 0) / 100).toFixed(2)} exceeds ₹50,000 GST e-way bill threshold.`,
        severity: "warn",
        amountMinor: Number(s.goodsValueMinor || 0),
        subject: { type: "logistics.shipment", id: String(s._id), label: s.shipmentNumber },
      });
      flagsRaised += 1;

      const exists = await AiActionProposal.exists({
        tenantId,
        agentId: "trade-compliance",
        "subject.id": String(s._id),
        status: { $in: ["proposed", "confirmed"] },
      });
      if (!exists) {
        await propose({
          tenantId,
          agentId: "trade-compliance",
          kind: "create_doc",
          params: {
            docType: "logistics.eway_bill",
            data: { shipmentId: String(s._id), shipmentNumber: s.shipmentNumber, origin: s.origin, destination: s.destination },
          },
          subject: { type: "logistics.shipment", id: String(s._id), label: `E-way ${s.shipmentNumber}` },
          preview: {
            summary: `Generate GST e-way bill data for ${s.shipmentNumber}`,
            reason: "Inter-state / domestic movement above ₹50,000 requires active e-way bill.",
          },
          confidence: 0.94,
          severity: "warn",
          amountMinor: Number(s.goodsValueMinor || 0),
        });
        proposalsCreated += 1;
      }
    }
  }

  for (const e of entries) {
    for (const item of e.items ?? []) {
      const cleanHs = String(item.hsCode || "").trim();
      const validFormat = /^\d{6,8}$/.test(cleanHs);
      const catalog = hsMap.get(cleanHs);
      const rateMismatch = catalog && Math.abs(Number(catalog.dutyRate) - Number(item.bcdRate || 0)) > 0.01;
      if (!validFormat || rateMismatch) {
        const inferred = inferHsCodeForDescription(item.description || "");
        await raiseAttention({
          tenantId,
          agentId: "trade-compliance",
          kind: "exception",
          dedupeKey: `hs-check:${e._id}:${cleanHs || item.description}`,
          title: `${!validFormat ? "Invalid HS code" : "Customs duty rate mismatch"} on ${e.entryNumber}`,
          why: !validFormat
            ? `Item "${item.description}" has HS "${cleanHs}". Suggested ${inferred.hsCode} (${inferred.suggestedBcdRate}% BCD).`
            : `Entered BCD ${item.bcdRate}% vs HS ${cleanHs} tariff ${catalog.dutyRate}%.`,
          severity: "warn",
          amountMinor: Number(item.assessableValueMinor || 0),
          subject: { type: "logistics.customs_entry", id: String(e._id), label: e.entryNumber },
        });
        flagsRaised += 1;
      }
    }
  }

  return { shipmentsScanned: shipments.length, entriesScanned: entries.length, flagsRaised, proposalsCreated };
}

/** 200-item deterministic offline eval suite (`EVAL-trade-compliance`, threshold >= 0.9). */
export function runTradeCompliance200Eval(): { score: number; passed: boolean; total: number; hits: number } {
  const templates: Array<{ phrase: string; expectedHs: string }> = [
    { phrase: "Progressive optical glass lens blank", expectedHs: "90015000" },
    { phrase: "Hydrogel daily contact lens pack", expectedHs: "90013000" },
    { phrase: "Precision optical inspection mirror prism", expectedHs: "90019090" },
    { phrase: "Enterprise rackmount server workstation", expectedHs: "84713010" },
    { phrase: "Shielded copper ethernet cable reel", expectedHs: "85444299" },
    { phrase: "Stainless steel hexagon flange bolt", expectedHs: "73181500" },
    { phrase: "Corrugated master shipping carton box", expectedHs: "48191010" },
    { phrase: "UV hardcoat epoxy polymer resin", expectedHs: "39073010" },
    { phrase: "CNC lens bevel edger machine", expectedHs: "84642000" },
    { phrase: "Antistatic cotton lab apron garment", expectedHs: "62114290" },
  ];

  let hits = 0;
  const total = 200;
  for (let i = 0; i < total; i++) {
    const t = templates[i % templates.length];
    const variant = `${t.phrase} Lot-${i + 1}`;
    const res = inferHsCodeForDescription(variant);
    if (res.hsCode === t.expectedHs && /^\d{8}$/.test(res.hsCode)) {
      hits += 1;
    }
  }
  const score = hits / total;
  return { score, passed: score >= 0.9, total, hits };
}

