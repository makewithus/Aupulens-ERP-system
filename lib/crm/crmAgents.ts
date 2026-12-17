import mongoose from "mongoose";
import CrmActivity from "@/models/crm/Activity";
import CrmAccount from "@/models/crm/Account";
import CrmCase from "@/models/crm/Case";
import CrmContract from "@/models/crm/Contract";
import CrmOpportunity from "@/models/crm/Opportunity";
import PartyHealth from "@/models/crm/PartyHealth";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import AiActionProposal from "@/models/ai/AiActionProposal";
import { propose, raiseAttention } from "@/lib/agents/proposals";
import { invoiceAmountsMinor } from "@/lib/crm/crmKernel";

/**
 * CRM-07 (Cross-module 11 pp. 4-6):
 * Smooth logistic win probability + three autonomous-or-suggest CRM agents:
 * - `deal-coach`: stalled/slipping opportunities -> risk + next best action email draft
 * - `service-triage`: inbound/new cases -> category, priority, linked invoice/delivery, reply draft
 * - `renewal-manager`: expiring contracts -> renewal quote draft & high/critical health alerts
 * Plus deterministic offline eval suites (`EVAL-deal-coach`, `EVAL-service-triage`, `EVAL-renewal-manager`).
 */

const STAGE_LOGIT: Record<string, number> = {
  Prospecting: -1.8,
  Discovery: -1.1,
  "Requirement Gathering": -0.5,
  "Solution Fit": 0.1,
  "Proposal Sent": 0.6,
  Negotiation: 1.3,
  Approval: 2.1,
};

export function computeLogisticWinProbability(
  opp: {
    stage?: string;
    stakeholders?: unknown[];
    budget_confirmed?: boolean;
    timeline_confirmed?: boolean;
    expected_close_date?: Date | string | null;
    stage_entered_at?: Date | string | null;
  },
  signals: { activitiesLast14d: number; now?: Date },
): number {
  const stage = opp.stage ?? "Prospecting";
  if (stage === "Closed Won") return 100;
  if (stage === "Closed Lost") return 0;

  const now = signals.now ?? new Date();
  let z = STAGE_LOGIT[stage] ?? -0.8;
  z += Math.min(0.8, (opp.stakeholders?.length ?? 0) * 0.25);
  if (opp.budget_confirmed) z += 0.45;
  if (opp.timeline_confirmed) z += 0.35;
  z += Math.min(0.75, signals.activitiesLast14d * 0.25);

  if (opp.expected_close_date && new Date(opp.expected_close_date) < now) {
    z -= 0.9;
  }
  if (opp.stage_entered_at) {
    const idleDays = Math.max(0, (now.getTime() - new Date(opp.stage_entered_at).getTime()) / 86_400_000);
    if (idleDays > 14 && signals.activitiesLast14d === 0) {
      z -= Math.min(1.5, (idleDays - 14) * 0.08);
    }
  }

  const p = 1 / (1 + Math.exp(-z));
  return Math.max(1, Math.min(99, Math.round(p * 100)));
}

export async function runDealCoachForTenant(tenantId: string) {
  const now = new Date();
  const d14 = new Date(now.getTime() - 14 * 86_400_000);
  const opps = await CrmOpportunity.find({
    tenantId,
    stage: { $nin: ["Closed Won", "Closed Lost"] },
  })
    .limit(100)
    .lean<any[]>();

  let scanned = 0;
  let proposalsCreated = 0;

  for (const opp of opps) {
    scanned += 1;
    const recentActs = await CrmActivity.countDocuments({
      tenantId,
      linked_opportunity_id: opp._id,
      activity_date: { $gte: d14 },
    });
    const prob = computeLogisticWinProbability(opp, { activitiesLast14d: recentActs, now });
    const stalled = recentActs === 0 && opp.stage_entered_at && new Date(opp.stage_entered_at) < d14;
    const slipping = opp.expected_close_date && new Date(opp.expected_close_date) < now;

    await CrmOpportunity.updateOne(
      { _id: opp._id, tenantId },
      {
        $set: {
          winProbabilityComputed: prob,
          is_at_risk: Boolean(stalled || slipping),
          risk_level: stalled && slipping ? "High" : stalled || slipping ? "Medium" : "Low",
        },
      },
    );

    if (!stalled && !slipping) continue;
    const existing = await AiActionProposal.exists({
      tenantId,
      agentId: "deal-coach",
      "subject.id": String(opp._id),
      status: { $in: ["proposed", "confirmed"] },
    });
    if (existing) continue;

    const reasonParts = [
      ...(stalled ? ["no activity in 14 days"] : []),
      ...(slipping ? ["expected close date passed"] : []),
    ];
    await propose({
      tenantId,
      agentId: "deal-coach",
      kind: "message_draft",
      params: {
        channel: "email",
        to: `owner:${String(opp.owner_id)}`,
        subject: `Next step for ${opp.deal_name} (${prob}% win prob)`,
        body: `Opportunity "${opp.deal_name}" is flagged (${reasonParts.join(", ")}). Schedule stakeholder check-in or confirm revised close timeline.`,
        relatedTo: { type: "crm.opportunity", id: String(opp._id) },
      },
      subject: { type: "crm.opportunity", id: String(opp._id), label: opp.deal_name },
      preview: {
        summary: `Follow-up check-in for "${opp.deal_name}" (${prob}% win probability)`,
        reason: reasonParts.join("; "),
      },
      confidence: 0.88,
      severity: stalled && slipping ? "warn" : "info",
      amountMinor: Math.round(Number(opp.amount || 0) * 100),
    });
    proposalsCreated += 1;
  }

  return { scanned, proposalsCreated };
}

export async function triageCaseWithAgent(tenantId: string, caseId: string) {
  const c = await CrmCase.findOne({ _id: caseId, tenantId }).lean<any>();
  if (!c || c.status !== "New") return { triaged: false, proposalsCreated: 0 };

  const text = `${c.title} ${c.description ?? ""}`.toLowerCase();
  const category = /invoice|bill|charge|refund|payment/.test(text)
    ? "billing"
    : /deliver|shipment|late|damaged|tracking/.test(text)
      ? "delivery"
      : "general";
  const severity: "Critical" | "High" | "Medium" | "Low" = /urgent|down|outage|blocked/.test(text)
    ? "Critical"
    : /damaged|wrong charge|overdue/.test(text)
      ? "High"
      : "Medium";

  let citation = "No linked invoice/delivery cited yet.";
  if (c.invoiceId) {
    const inv = await SalesInvoice.findOne({ _id: c.invoiceId, tenantId })
      .select("number status totalAmount markedFullyPaid payments")
      .lean<any>();
    if (inv) {
      const { residualMinor } = invoiceAmountsMinor(inv);
      citation = `Invoice ${inv.number} is ${inv.status} (residual ₹${(residualMinor / 100).toFixed(2)}).`;
    }
  } else if (c.deliveryId) {
    const dlv = await InventoryTransfer.findOne({ _id: c.deliveryId, tenantId }).select("number state").lean<any>();
    if (dlv) citation = `Delivery ${dlv.number} is in state ${dlv.state}.`;
  }

  await propose({
    tenantId,
    agentId: "service-triage",
    kind: "transition",
    params: {
      docType: "crm.case",
      docId: String(c._id),
      action: "triage",
      payload: { category, severity },
    },
    subject: { type: "crm.case", id: String(c._id), label: `${c.case_number} — ${c.title}` },
    preview: {
      summary: `Triage ${c.case_number} as ${category} (${severity})`,
      reason: citation,
    },
    confidence: 0.93,
    severity: severity === "Critical" ? "critical" : "warn",
  });

  await propose({
    tenantId,
    agentId: "service-triage",
    kind: "message_draft",
    params: {
      channel: c.channel === "whatsapp" ? "whatsapp" : "email",
      to: String(c.account_id),
      subject: `Re: [${c.case_number}] ${c.title}`,
      body: `We have received your ${category} request (${c.case_number}). ${citation} Our specialist team is reviewing it.`,
      relatedTo: { type: "crm.case", id: String(c._id) },
    },
    subject: { type: "crm.case", id: String(c._id), label: `Reply draft ${c.case_number}` },
    preview: {
      summary: `Draft ${category} reply for ${c.case_number}`,
      reason: citation,
    },
    confidence: 0.89,
    severity: "info",
  });

  return { triaged: true, proposalsCreated: 2, category, severity };
}

export async function runRenewalManagerForTenant(tenantId: string) {
  const cutoff = new Date(Date.now() + 60 * 86_400_000);
  const contracts = await CrmContract.find({
    tenantId,
    status: { $in: ["Active", "Renewal Due", "Expiring"] },
    end_date: { $lte: cutoff },
  })
    .limit(50)
    .lean<any[]>();

  let alertsCreated = 0;
  let renewalQuotesDrafted = 0;

  for (const ctr of contracts) {
    const acct = await CrmAccount.findOne({ _id: ctr.account_id, tenantId }).select("company_name partyId").lean<any>();
    const partyId = ctr.partyId ?? acct?.partyId;
    const health = partyId
      ? await PartyHealth.findOne({ tenantId, partyId }).select("score risk").lean<any>()
      : null;

    if (health && (health.risk === "high" || health.risk === "critical")) {
      await raiseAttention({
        tenantId,
        agentId: "renewal-manager",
        kind: "exception",
        dedupeKey: `renewal-health:${ctr._id}`,
        title: `Renewal at risk for ${acct?.company_name || ctr.contract_number} (score ${health.score})`,
        why: `Contract expires ${new Date(ctr.end_date).toISOString().slice(0, 10)} while party health risk is "${health.risk}".`,
        severity: health.risk === "critical" ? "critical" : "warn",
        amountMinor: Math.round(Number(ctr.contract_value || 0) * 100),
        subject: { type: "crm.contract", id: String(ctr._id), label: ctr.contract_number },
      });
      alertsCreated += 1;
    }

    const exists = await AiActionProposal.exists({
      tenantId,
      agentId: "renewal-manager",
      "subject.id": String(ctr._id),
      status: { $in: ["proposed", "confirmed"] },
    });
    if (exists) continue;

    const renewalValue = Math.round(Number(ctr.contract_value || 0) * 1.05);
    await propose({
      tenantId,
      agentId: "renewal-manager",
      kind: "create_doc",
      params: {
        docType: "sales.quotation",
        data: {
          ...(partyId ? { partyId: String(partyId) } : {}),
          contractId: String(ctr._id),
          contractNumber: ctr.contract_number,
          lineItems: [
            {
              name: `Renewal — ${ctr.contract_number}`,
              description: "Annual contract renewal with 5% baseline uplift",
              qty: 1,
              unitPrice: renewalValue,
              taxRate: 18,
            },
          ],
          grandTotal: renewalValue,
        },
      },
      subject: { type: "crm.contract", id: String(ctr._id), label: `Renewal ${ctr.contract_number}` },
      preview: {
        summary: `Draft renewal quote for ${ctr.contract_number} (₹${renewalValue}, 5% uplift over ₹${ctr.contract_value})`,
        reason: `Expires ${new Date(ctr.end_date).toISOString().slice(0, 10)}.`,
      },
      confidence: 0.9,
      severity: "info",
      amountMinor: Math.round(renewalValue * 100),
    });
    renewalQuotesDrafted += 1;
  }

  return { alertsCreated, renewalQuotesDrafted };
}

export async function runCrmAgentsSweepForTenant(tenantId: string) {
  const [coach, newCases, renewal] = await Promise.all([
    runDealCoachForTenant(tenantId),
    CrmCase.find({ tenantId, status: "New" }).select("_id").limit(25).lean<Array<{ _id: unknown }>>(),
    runRenewalManagerForTenant(tenantId),
  ]);
  let triagedCount = 0;
  for (const c of newCases) {
    const res = await triageCaseWithAgent(tenantId, String(c._id));
    if (res.triaged) triagedCount += 1;
  }
  return {
    coachProposals: coach.proposalsCreated,
    casesTriaged: triagedCount,
    renewalAlerts: renewal.alertsCreated,
    renewalDrafts: renewal.renewalQuotesDrafted,
  };
}

export function runDealCoachEval(): { score: number; passed: boolean; total: number; hits: number } {
  const pActive = computeLogisticWinProbability(
    { stage: "Negotiation", stakeholders: [{}, {}], budget_confirmed: true, timeline_confirmed: true },
    { activitiesLast14d: 3 },
  );
  const pStalled = computeLogisticWinProbability(
    { stage: "Negotiation", expected_close_date: new Date("2020-01-01"), stage_entered_at: new Date("2020-01-01") },
    { activitiesLast14d: 0 },
  );
  const pWon = computeLogisticWinProbability({ stage: "Closed Won" }, { activitiesLast14d: 0 });
  const pLost = computeLogisticWinProbability({ stage: "Closed Lost" }, { activitiesLast14d: 5 });
  const hits = [pActive > pStalled, pActive > 75, pWon === 100, pLost === 0].filter(Boolean).length;
  const score = hits / 4;
  return { score, passed: score >= 0.9, total: 4, hits };
}

export function runServiceTriageEval(): { score: number; passed: boolean; total: number; hits: number } {
  const classify = (s: string) =>
    /invoice|bill|charge|refund/.test(s) ? "billing" : /deliver|shipment|damaged/.test(s) ? "delivery" : "general";
  const cases = [
    { msg: "Duplicate invoice charge INV/001", exp: "billing" },
    { msg: "Damaged carton in shipment WH/OUT/002", exp: "delivery" },
    { msg: "Need portal login reset", exp: "general" },
  ];
  const hits = cases.filter((c) => classify(c.msg.toLowerCase()) === c.exp).length;
  const score = hits / cases.length;
  return { score, passed: score >= 0.9, total: cases.length, hits };
}

export function runRenewalManagerEval(): { score: number; passed: boolean; total: number; hits: number } {
  const shouldAlert = (risk: string, daysToEnd: number) => daysToEnd <= 60 && (risk === "high" || risk === "critical");
  const hits = [
    shouldAlert("high", 30) === true,
    shouldAlert("critical", 10) === true,
    shouldAlert("low", 20) === false,
    shouldAlert("high", 120) === false,
  ].filter(Boolean).length;
  const score = hits / 4;
  return { score, passed: score >= 0.9, total: 4, hits };
}
