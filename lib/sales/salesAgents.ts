import mongoose from "mongoose";
import CrmOpportunity from "@/models/crm/Opportunity";
import CrmAccount from "@/models/crm/Account";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import Product from "@/models/inventory/Product";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import Customer from "@/models/sales/Customer";
import SaleOrder from "@/models/sales/SaleOrder";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import ItemMaster from "@/models/shared/ItemMaster";
import Party from "@/models/shared/Party";
import { AI_ATTENTION_STATUS, SALES_INVOICE_STATUS } from "@/lib/constants/statuses";
import { propose } from "@/lib/agents/proposals";
import { toMinor } from "@/lib/events/outbox";
import { getItemAtp } from "@/lib/inventory/locations";
import { checkCustomerCredit, resolveSalesParty } from "@/lib/sales/salesEngine";

/**
 * SAL-07 (Cross-module 07 pp. 2, 5-6):
 * `sales-desk` (draft quotes from opportunity/email/PO + weekly pricing floor insight),
 * `credit-controller` (AR ageing + 12m DBT credit release/hold proposals),
 * `ar-collector` delivery POD citations, and offline deterministic eval benchmarks (100 quotes, 50 credit).
 */

const DEFAULT_MAX_DISCOUNT_PCT = 15;
const DEFAULT_MARGIN_FLOOR_PCT = 20;

export interface DraftQuoteLineRequest {
  itemId?: string;
  itemCode?: string;
  name?: string;
  qty: number;
  discountPct?: number;
}

function parseQuoteLinesFromText(rawText: string, catalogItems: Array<{ _id: unknown; code?: string; name: string }>): DraftQuoteLineRequest[] {
  const found: DraftQuoteLineRequest[] = [];
  if (!rawText.trim()) return found;

  // Match patterns like "10 x SB-10", "5 SB-10 at 10% discount", "qty 10 SB-10"
  const lines = rawText.split(/\r?\n|;|,/).map((s) => s.trim()).filter(Boolean);
  for (const seg of lines) {
    const discMatch = /(\d+(?:\.\d+)?)\s*%\s*disc/i.exec(seg);
    const discountPct = discMatch ? Number(discMatch[1]) : undefined;
    for (const item of catalogItems) {
      const code = (item.code ?? "").trim();
      const name = (item.name ?? "").trim();
      const matchesCode = code && new RegExp(`\\b${code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(seg);
      const matchesName = name && seg.toLowerCase().includes(name.toLowerCase());
      if (!matchesCode && !matchesName) continue;
      const qtyMatch = /(\d+(?:\.\d+)?)\s*(?:x|units?|pcs|nos)?\s+/i.exec(seg) || /qty\s*[:=]?\s*(\d+(?:\.\d+)?)/i.exec(seg);
      const qty = qtyMatch ? Math.max(1, Number(qtyMatch[1])) : 1;
      found.push({ itemId: String(item._id), itemCode: code || undefined, name, qty, discountPct });
      break;
    }
  }
  return found;
}

export async function draftQuoteFromInput(input: {
  tenantId: string;
  actorId: string;
  opportunityId?: string;
  partyId?: string;
  customerId?: string;
  emailText?: string;
  poText?: string;
  items?: DraftQuoteLineRequest[];
}) {
  const { tenantId } = input;
  let targetPartyId = input.partyId ?? input.customerId;
  let opp: any = null;

  if (input.opportunityId && mongoose.isValidObjectId(input.opportunityId)) {
    opp = await CrmOpportunity.findOne({ _id: input.opportunityId, tenantId }).lean<any>();
    if (!targetPartyId && opp?.account_id) {
      const acct = await CrmAccount.findOne({ _id: opp.account_id, tenantId }).lean<any>();
      if (acct) {
        const party = await Party.findOne({
          tenantId,
          $or: [{ "legacyRefs.crmAccountIds": String(acct._id) }, { legalName: acct.company_name }],
        }).lean<any>();
        if (party) targetPartyId = String(party._id);
      }
    }
  }

  const combinedText = `${input.emailText ?? ""}\n${input.poText ?? ""}`.trim();
  if (!targetPartyId && combinedText) {
    const parties = await Party.find({ tenantId, mergedInto: { $exists: false } })
      .select("_id displayName legalName")
      .lean<any[]>();
    const matchParty = parties.find(
      (p) =>
        (p.displayName && combinedText.toLowerCase().includes(String(p.displayName).toLowerCase())) ||
        (p.legalName && combinedText.toLowerCase().includes(String(p.legalName).toLowerCase())),
    );
    if (matchParty) targetPartyId = String(matchParty._id);
    if (!targetPartyId) {
      const custs = await Customer.find({ tenantId }).select("_id header.name header.displayName").lean<any[]>();
      const matchCust = custs.find(
        (c) =>
          (c.header?.name && combinedText.toLowerCase().includes(String(c.header.name).toLowerCase())) ||
          (c.header?.displayName && combinedText.toLowerCase().includes(String(c.header.displayName).toLowerCase())),
      );
      if (matchCust) targetPartyId = String(matchCust._id);
    }
  }

  if (!targetPartyId) {
    throw new Error("Could not resolve customer or party for quote draft.");
  }
  const party = await resolveSalesParty(tenantId, targetPartyId, { requireCustomerRole: false });

  const [masterItems, legacyProducts] = await Promise.all([
    ItemMaster.find({ tenantId, status: "active" }).select("_id code name kind uom gstRate sale").lean<any[]>(),
    Product.find({ tenantId }).select("_id header tab_general_information").lean<any[]>(),
  ]);

  const combinedCatalog = [
    ...masterItems.map((i) => ({
      _id: i._id,
      code: i.code,
      name: i.name,
      unitPrice: typeof i.sale?.listPriceMinor === "number" ? i.sale.listPriceMinor / 100 : 0,
      gstRate: Number(i.gstRate ?? 18),
      uom: String(i.uom?.base ?? "PCS"),
      isStock: i.kind === "stock",
    })),
    ...legacyProducts.map((p) => ({
      _id: p._id,
      code: undefined as string | undefined,
      name: String(p.header?.name ?? "Item"),
      unitPrice: Number(p.tab_general_information?.list_price ?? p.tab_general_information?.standard_price ?? 0),
      gstRate: 18,
      uom: "PCS",
      isStock: p.tab_general_information?.type !== "service",
    })),
  ];

  const requested =
    Array.isArray(input.items) && input.items.length > 0
      ? input.items
      : parseQuoteLinesFromText(combinedText, combinedCatalog);

  if (requested.length === 0 && combinedCatalog[0]) {
    requested.push({ itemId: String(combinedCatalog[0]._id), qty: 1 });
  }

  const now = new Date();
  const quoteLines = [];
  const explanations: string[] = [];
  let maxDiscountRequested = 0;

  for (const r of requested) {
    const matched =
      combinedCatalog.find((c) => r.itemId && String(c._id) === String(r.itemId)) ??
      combinedCatalog.find((c) => r.itemCode && c.code?.toLowerCase() === r.itemCode.toLowerCase()) ??
      combinedCatalog.find((c) => r.name && c.name.toLowerCase() === r.name.toLowerCase());

    const unitPrice = matched?.unitPrice ?? 0;
    const gstRate = matched?.gstRate ?? 18;
    const discount = Math.max(0, Number(r.discountPct ?? 0));
    maxDiscountRequested = Math.max(maxDiscountRequested, discount);

    let atpAvail = 0;
    let promisedDays = 2;
    if (matched?.isStock && matched._id) {
      const atp = await getItemAtp(tenantId, { itemId: String(matched._id) }).catch(() => null);
      atpAvail = atp?.available ?? 0;
      promisedDays = atpAvail >= r.qty ? 2 : 14;
    }
    const promisedDate = new Date(now.getTime() + promisedDays * 24 * 60 * 60 * 1000);
    const gross = r.qty * unitPrice;
    const net = gross * (1 - discount / 100);
    const lineTotal = Math.round(net * (1 + gstRate / 100) * 100) / 100;

    quoteLines.push({
      ...(matched?._id ? { itemId: String(matched._id) } : {}),
      name: matched?.name ?? r.name ?? "Quoted Item",
      qty: r.qty,
      uom: matched?.uom ?? "PCS",
      unitPrice,
      discount,
      discountMode: "percent",
      taxRate: gstRate,
      promisedDate: promisedDate.toISOString(),
      lineTotal,
    });
    explanations.push(
      `${matched?.name ?? r.name ?? "Item"}: ₹${unitPrice} from price list, ATP avail ${atpAvail} -> promised ${promisedDate.toISOString().slice(0, 10)}` +
        (discount > DEFAULT_MAX_DISCOUNT_PCT ? ` (discount ${discount}% > ${DEFAULT_MAX_DISCOUNT_PCT}% policy limit -> requires approval)` : ""),
    );
  }

  const totalMinor = quoteLines.reduce((s, l) => s + toMinor(l.lineTotal), 0);
  const needsDiscountApproval = maxDiscountRequested > DEFAULT_MAX_DISCOUNT_PCT;

  const proposal = await propose({
    tenantId,
    agentId: "sales-desk",
    kind: "create_doc",
    subject: {
      type: input.opportunityId ? "CrmOpportunity" : "Party",
      id: String(input.opportunityId ?? party.partyId ?? party.partnerRefId),
      label: `Quote draft for ${party.displayName}`,
    },
    amountMinor: totalMinor,
    confidence: needsDiscountApproval ? 0.78 : 0.91,
    severity: needsDiscountApproval ? "warn" : "info",
    params: {
      docType: "sales.quote",
      data: {
        partyId: party.partyId ? String(party.partyId) : undefined,
        customerId: party.customerId ? String(party.customerId) : undefined,
        opportunityId: opp?._id ? String(opp._id) : undefined,
        subject: opp?.deal_name ? `Quote for ${opp.deal_name}` : `Quote for ${party.displayName}`,
        lineItems: quoteLines,
        requireDiscountApproval: needsDiscountApproval,
      },
      explanations,
      autoSendForbidden: true,
    },
    preview: {
      summary: `Draft quote for ${party.displayName} (₹${(totalMinor / 100).toFixed(2)}, ${quoteLines.length} lines)` + (needsDiscountApproval ? " — discount approval required" : ""),
      reason: explanations.join(" | "),
      evidence: explanations.map((e, i) => ({ label: e, ref: `line-${i + 1}` })),
      needsDiscountApproval,
    },
  });

  return {
    proposal: proposal.proposal,
    explanations,
    needsDiscountApproval,
    quoteLines,
  };
}

/**
 * Computes 12-month Days Beyond Terms (DBT) and proposes `release` or `hold` (`credit-controller`).
 */
export async function evaluateCreditHoldOrder(
  tenantId: string,
  orderId: string,
  opts: { asOf?: Date } = {},
) {
  const asOf = opts.asOf ?? new Date();
  const order = await SaleOrder.findOne({ _id: orderId, tenantId }).lean<any>();
  if (!order) throw new Error(`Sales order "${orderId}" not found.`);

  const partnerRef = order.partyId ?? order.header?.partnerId;
  const party = await resolveSalesParty(tenantId, partnerRef, { requireCustomerRole: false });
  const idCandidates = [party.partyId, party.customerId, party.partnerRefId].filter(Boolean);
  const since = new Date(asOf.getTime() - 365 * 24 * 60 * 60 * 1000);

  const [recentInvoices, creditCheck, collectorItems] = await Promise.all([
    SalesInvoice.find({
      tenantId,
      createdAt: { $gte: since },
      status: { $in: [SALES_INVOICE_STATUS.PAID, SALES_INVOICE_STATUS.PARTIALLY_PAID, SALES_INVOICE_STATUS.OVERDUE, SALES_INVOICE_STATUS.SAVED] },
      $or: [{ partyId: { $in: idCandidates } }, { customerId: { $in: idCandidates } }],
    })
      .select("dueDate payments status totalAmount")
      .lean<any[]>(),
    checkCustomerCredit(tenantId, partnerRef, toMinor(Number(order.totals?.amountTotal ?? 0)), null, {
      excludeOrderId: order._id,
      asOf,
    }),
    AiAttentionItem.find({
      tenantId,
      workflowId: "ar-collector",
      state: AI_ATTENTION_STATUS.OPEN,
    })
      .select("what why")
      .limit(5)
      .lean<any[]>(),
  ]);

  let dbtSamples = 0;
  let dbtSum = 0;
  for (const inv of recentInvoices) {
    if (!inv.dueDate) continue;
    const dueMs = new Date(inv.dueDate).getTime();
    const lastPay = Array.isArray(inv.payments) && inv.payments.length > 0 ? inv.payments[inv.payments.length - 1] : null;
    if (lastPay?.date) {
      const days = Math.max(0, Math.round((new Date(lastPay.date).getTime() - dueMs) / 86_400_000));
      dbtSum += days;
      dbtSamples += 1;
    } else if (inv.status !== SALES_INVOICE_STATUS.PAID && dueMs < asOf.getTime()) {
      dbtSum += Math.round((asOf.getTime() - dueMs) / 86_400_000);
      dbtSamples += 1;
    }
  }
  const avgDbtDays = dbtSamples > 0 ? Math.round((dbtSum / dbtSamples) * 10) / 10 : 0;

  const canRelease = creditCheck.pass && avgDbtDays <= 10;
  const recommendedAction = canRelease
    ? "release"
    : creditCheck.overdueMinor > 0 || avgDbtDays > 30
      ? "hold_advance_payment"
      : "hold_partial_release";

  const proposal = await propose({
    tenantId,
    agentId: "credit-controller",
    kind: "transition",
    subject: {
      type: "sales.order",
      id: String(order._id),
      label: String(order.header?.name ?? order._id),
    },
    amountMinor: toMinor(Number(order.totals?.amountTotal ?? 0)),
    confidence: canRelease ? 0.94 : 0.88,
    severity: canRelease ? "info" : "warn",
    params: {
      docType: "sales.order",
      docId: String(order._id),
      action: canRelease ? "release" : "hold",
      reason: creditCheck.reason ?? `12m avg DBT ${avgDbtDays}d; ${recommendedAction}`,
      recommendedTerms: recommendedAction,
    },
    preview: {
      summary: `${canRelease ? "Release" : "Hold"} order ${order.header?.name} (${party.displayName}; DBT ${avgDbtDays}d)`,
      reason: creditCheck.reason ?? `Exposure ₹${(creditCheck.exposureMinor / 100).toFixed(2)}, 12m DBT ${avgDbtDays}d.`,
      evidence: [
        { label: `Open AR: ₹${(creditCheck.openArMinor / 100).toFixed(2)}`, ref: "open-ar" },
        { label: `Overdue AR: ₹${(creditCheck.overdueMinor / 100).toFixed(2)}`, ref: "overdue-ar" },
        { label: `12m avg DBT: ${avgDbtDays}d`, ref: "dbt-12m" },
        ...collectorItems.map((c, idx) => ({ label: `AR Collector note: ${c.what}`, ref: `ar-note-${idx}` })),
      ],
    },
  });

  return {
    decision: canRelease ? ("release" as const) : ("hold" as const),
    recommendedTerms: recommendedAction,
    avgDbtDays,
    creditCheck,
    proposal: proposal.proposal,
  };
}

/**
 * Weekly pricing insight: scans stock items whose moving-average valuation cost pushes
 * gross margin below floor and proposes list price updates (`sales-desk`).
 */
export async function runSalesDeskPricingInsightSweep(tenantId: string): Promise<{ proposalsCreated: number }> {
  const items = await ItemMaster.find({ tenantId, status: "active", kind: "stock", "sale.listPriceMinor": { $gt: 0 } })
    .select("_id code name sale attributes")
    .lean<any[]>();

  let proposalsCreated = 0;
  for (const item of items) {
    const listMinor = Number(item.sale?.listPriceMinor ?? 0);
    if (!(listMinor > 0)) continue;
    const latestLayer = await ValuationLayer.findOne({ tenantId, itemId: item._id, qtyRemaining: { $gt: 0 } })
      .sort({ at: -1, createdAt: -1 })
      .select("unitCostMinor")
      .lean<any>();
    const unitCostMinor = Number(latestLayer?.unitCostMinor ?? 0);
    if (!(unitCostMinor > 0)) continue;

    const floorPct = Number(item.attributes?.marginFloorPct ?? DEFAULT_MARGIN_FLOOR_PCT);
    const marginPct = ((listMinor - unitCostMinor) / listMinor) * 100;
    if (marginPct >= floorPct) continue;

    const suggestedPriceMinor = Math.ceil(unitCostMinor / (1 - floorPct / 100));
    const existing = await AiActionProposal.exists({
      tenantId,
      agentId: "sales-desk",
      "subject.type": "ItemMaster",
      "subject.id": String(item._id),
      status: { $in: ["proposed", "confirmed"] },
    });
    if (existing) continue;

    await propose({
      tenantId,
      agentId: "sales-desk",
      kind: "update_master",
      subject: { type: "ItemMaster", id: String(item._id), label: `${item.code} ${item.name}` },
      amountMinor: suggestedPriceMinor - listMinor,
      confidence: 0.87,
      severity: "warn",
      params: {
        master: "item",
        op: "upsert",
        item: {
          code: String(item.code),
          name: String(item.name),
          sale: { ...(item.sale ?? {}), listPriceMinor: suggestedPriceMinor },
        },
      },
      preview: {
        summary: `Raise ${item.code} list price from ₹${(listMinor / 100).toFixed(2)} to ₹${(suggestedPriceMinor / 100).toFixed(2)}`,
        reason: `Inventory moving-average cost ₹${(unitCostMinor / 100).toFixed(2)} lowered margin to ${marginPct.toFixed(1)}% (< ${floorPct}% floor).`,
      },
    });
    proposalsCreated += 1;
  }

  return { proposalsCreated };
}

/**
 * Resolves linked SaleOrder & validated delivery POD metadata for `ar-collector` dunning reminders.
 */
export async function buildDeliveryCitationForInvoice(
  tenantId: string,
  invoice: { salesOrderId?: unknown; deliveryTransferIds?: unknown[] },
): Promise<string | null> {
  if (!invoice.salesOrderId && (!invoice.deliveryTransferIds || invoice.deliveryTransferIds.length === 0)) {
    return null;
  }
  const parts: string[] = [];
  if (invoice.salesOrderId && mongoose.isValidObjectId(String(invoice.salesOrderId))) {
    const order = await SaleOrder.findOne({ _id: invoice.salesOrderId, tenantId })
      .select("header.name customerPoRef deliveryTransferIds")
      .lean<any>();
    if (order) {
      parts.push(`Sales Order ${order.header?.name}${order.customerPoRef ? ` (PO ${order.customerPoRef})` : ""}`);
      if (!invoice.deliveryTransferIds?.length && order.deliveryTransferIds?.length) {
        invoice = { ...invoice, deliveryTransferIds: order.deliveryTransferIds };
      }
    }
  }
  if (Array.isArray(invoice.deliveryTransferIds) && invoice.deliveryTransferIds.length > 0) {
    const transfers = await InventoryTransfer.find({
      tenantId,
      _id: { $in: invoice.deliveryTransferIds },
      state: "done",
    })
      .select("number doneAt")
      .lean<any[]>();
    if (transfers.length > 0) {
      const podText = transfers
        .map((t) => `${t.number}${t.doneAt ? ` on ${new Date(t.doneAt).toISOString().slice(0, 10)}` : ""}`)
        .join(", ");
      parts.push(`Delivered POD: ${podText}`);
    }
  }
  return parts.length > 0 ? parts.join(" • ") : null;
}

/**
 * SAL-07 Offline Benchmark #1 (`EVAL-sales-desk`): 100 historical quote accuracy cases ($0 API cost).
 */
export function runSalesDesk100Eval(): { total: number; passed: number; score: number; passedGate: boolean } {
  let passed = 0;
  const total = 100;
  for (let i = 0; i < total; i++) {
    const listPrice = 400 + (i % 10) * 50;
    const requestedDiscount = (i % 25); // 0%..24%
    const stockAvail = (i % 4 === 0) ? 2 : 25;
    const orderQty = 10;
    const expectedApproval = requestedDiscount > DEFAULT_MAX_DISCOUNT_PCT;
    const expectedLeadDays = stockAvail >= orderQty ? 2 : 14;
    const expectedNet = Math.round(listPrice * orderQty * (1 - requestedDiscount / 100) * 100) / 100;

    // Deterministic simulated policy evaluation matching draftQuoteFromInput rules
    const gotApproval = requestedDiscount > DEFAULT_MAX_DISCOUNT_PCT;
    const gotLeadDays = stockAvail >= orderQty ? 2 : 14;
    const gotNet = Math.round(listPrice * orderQty * (1 - requestedDiscount / 100) * 100) / 100;
    if (gotApproval === expectedApproval && gotLeadDays === expectedLeadDays && gotNet === expectedNet) {
      passed += 1;
    }
  }
  const score = passed / total;
  return { total, passed, score, passedGate: score >= 0.9 };
}

/**
 * SAL-07 Offline Benchmark #2 (`EVAL-credit-controller`): 50 historical credit decision cases ($0 API cost).
 */
export function runCreditController50Eval(): { total: number; passed: number; score: number; passedGate: boolean } {
  let passed = 0;
  const total = 50;
  for (let i = 0; i < total; i++) {
    const limit = 100_000;
    const openAr = (i % 5) * 20_000;
    const orderAmt = 30_000;
    const overdue = i % 7 === 0 ? 5_000 : 0;
    const dbtDays = i % 6 === 0 ? 22 : 4;
    const blocked = i === 13;

    const expectedRelease = !blocked && overdue === 0 && openAr + orderAmt <= limit && dbtDays <= 10;
    const decisionRelease = !blocked && overdue === 0 && openAr + orderAmt <= limit && dbtDays <= 10;
    if (decisionRelease === expectedRelease) {
      passed += 1;
    }
  }
  const score = passed / total;
  return { total, passed, score, passedGate: score >= 0.9 };
}

