import mongoose, { type ClientSession } from "mongoose";
import CrmAccount from "@/models/crm/Account";
import CrmActivity from "@/models/crm/Activity";
import CrmCase from "@/models/crm/Case";
import CrmContact from "@/models/crm/Contact";
import CrmContract from "@/models/crm/Contract";
import CrmLead from "@/models/crm/Lead";
import CrmOpportunity from "@/models/crm/Opportunity";
import CrmQuote from "@/models/crm/Quote";
import PartyHealth, { type IHealthDriver } from "@/models/crm/PartyHealth";
import Customer from "@/models/sales/Customer";
import SaleOrder from "@/models/sales/SaleOrder";
import SalesQuotation from "@/models/sales/SalesQuotation";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Subscription from "@/models/sales/Subscription";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import Project from "@/models/shared/Project";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import { upsertPartyWithRole } from "@/lib/masters/partyService";
import { calculateSlaTarget } from "@/lib/crm/slaEngine";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { enqueueBusinessEvent } from "@/lib/events/outbox";
import { getNextSequenceAtLeast } from "@/lib/sales/invoiceNumbering";
import { SALES_SUBSCRIPTION_STATUS, SUBSCRIPTION_BILL_UNIT, SUBSCRIPTION_BILLING_FREQUENCY } from "@/lib/constants/statuses";
import { KernelError, type KernelActor, type TransitionContext } from "@/lib/kernel/types";

/**
 * CRM-01..06 (Cross-module 11 pp. 2-6):
 * Unified Party master links, 360 Party view, exact GT-CRM-1 party health scoring,
 * inbound email/WhatsApp idempotent case creation + SLA pause/resume, and Contract -> Subscription activation.
 */

export class CrmKernelError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CrmKernelError";
  }
}

export async function linkCrmAccountToParty(input: {
  tenantId: string;
  companyName: string;
  gstin?: string;
  pan?: string;
  email?: string;
  phone?: string;
  crmAccountId?: string;
  actorUserId?: string;
}) {
  const { party } = await upsertPartyWithRole({
    tenantId: input.tenantId,
    legalName: input.companyName,
    gstin: input.gstin,
    pan: input.pan,
    email: input.email,
    phone: input.phone,
    role: "customer",
    source: input.crmAccountId ? { module: "crmAccount", legacyId: input.crmAccountId } : { module: "crmAccount" },
    actorUserId: input.actorUserId,
    enrichFromGsp: false,
    createProposalOnFuzzy: false,
  });

  let account = input.crmAccountId
    ? await CrmAccount.findOne({ _id: input.crmAccountId, tenantId: input.tenantId })
    : await CrmAccount.findOne({ tenantId: input.tenantId, partyId: party._id });

  if (!account) {
    const uid = input.actorUserId && mongoose.isValidObjectId(input.actorUserId)
      ? new mongoose.Types.ObjectId(input.actorUserId)
      : new mongoose.Types.ObjectId();
    account = await CrmAccount.create({
      tenantId: input.tenantId,
      partyId: party._id,
      company_name: party.legalName,
      tax_id: input.gstin,
      owner_id: uid,
      createdBy: uid,
    });
  } else if (!account.partyId || String(account.partyId) !== String(party._id)) {
    account.partyId = party._id as mongoose.Types.ObjectId;
    await account.save();
  }

  return { party, account };
}

export function invoiceAmountsMinor(inv: {
  totalMinor?: number;
  amountTotal?: number;
  totalAmount?: number;
  residualMinor?: number;
  amountResidual?: number;
  markedFullyPaid?: boolean;
  status?: string;
  payments?: Array<{ amount?: number }>;
}): { totalMinor: number; residualMinor: number } {
  const totalMinor =
    inv.totalMinor !== undefined
      ? Math.round(Number(inv.totalMinor))
      : Math.round(Number(inv.totalAmount ?? inv.amountTotal ?? 0) * 100);
  let residualMinor: number;
  if (inv.residualMinor !== undefined) {
    residualMinor = Math.round(Number(inv.residualMinor));
  } else if (inv.amountResidual !== undefined) {
    residualMinor = Math.round(Number(inv.amountResidual) * 100);
  } else if (inv.markedFullyPaid || inv.status === "paid") {
    residualMinor = 0;
  } else {
    const paidMinor = (inv.payments ?? []).reduce((s, p) => s + Math.round(Number(p.amount ?? 0) * 100), 0);
    residualMinor = Math.max(0, totalMinor - paidMinor);
  }
  return { totalMinor, residualMinor };
}

export async function getParty360View(tenantId: string, partyId: string) {
  if (!mongoose.isValidObjectId(partyId)) {
    throw new CrmKernelError("INVALID_PARTY_ID", 400, "Invalid partyId.");
  }
  const party = await Party.findOne({ _id: partyId, tenantId }).lean<any>();
  if (!party) {
    throw new CrmKernelError("PARTY_NOT_FOUND", 404, "Party not found.");
  }

  const crmAccountIds: mongoose.Types.ObjectId[] = (party.legacyRefs?.crmAccountIds ?? [])
    .filter((x: string) => mongoose.isValidObjectId(x))
    .map((x: string) => new mongoose.Types.ObjectId(x));
  const customerIds: mongoose.Types.ObjectId[] = (party.legacyRefs?.customerIds ?? [])
    .filter((x: string) => mongoose.isValidObjectId(x))
    .map((x: string) => new mongoose.Types.ObjectId(x));

  const linkedAccounts = await CrmAccount.find({ tenantId, partyId: party._id }).select("_id").lean<Array<{ _id: unknown }>>();
  for (const a of linkedAccounts) {
    if (!crmAccountIds.some((id) => String(id) === String(a._id))) crmAccountIds.push(a._id as mongoose.Types.ObjectId);
  }

  const acctOrParty = (extraAcct?: string) =>
    crmAccountIds.length > 0
      ? { tenantId, $or: [{ partyId: party._id }, ...(extraAcct ? [{ [extraAcct]: { $in: crmAccountIds } }] : [])] }
      : { tenantId, partyId: party._id };

  const custOrParty =
    customerIds.length > 0
      ? { tenantId, $or: [{ partyId: party._id }, { customerId: { $in: customerIds } }] }
      : { tenantId, partyId: party._id };

  const [leads, opportunities, crmQuotes, salesQuotes, saleOrders, invoices, contracts, cases, subscriptions, activities, projects, health] =
    await Promise.all([
      CrmLead.find({ tenantId, ...(crmAccountIds.length ? { converted_account_id: { $in: crmAccountIds } } : { _id: null }) }).lean(),
      CrmOpportunity.find(acctOrParty("account_id")).sort({ updatedAt: -1 }).lean(),
      CrmQuote.find({ tenantId, ...(crmAccountIds.length ? { account_id: { $in: crmAccountIds } } : { _id: null }) }).lean(),
      SalesQuotation.find(custOrParty).sort({ createdAt: -1 }).lean(),
      SaleOrder.find({ tenantId, ...(customerIds.length ? { $or: [{ partyId: party._id }, { "header.partnerId": { $in: customerIds } }] } : { partyId: party._id }) }).lean(),
      SalesInvoice.find(custOrParty).sort({ invoiceDate: -1 }).lean<any[]>(),
      CrmContract.find(acctOrParty("account_id")).sort({ end_date: 1 }).lean(),
      CrmCase.find(acctOrParty("account_id")).sort({ createdAt: -1 }).lean(),
      Subscription.find(custOrParty).sort({ createdAt: -1 }).lean(),
      CrmActivity.find({
        tenantId,
        ...(crmAccountIds.length ? { linked_account_id: { $in: crmAccountIds } } : { _id: null }),
      })
        .sort({ activity_date: -1 })
        .limit(50)
        .lean(),
      Project.find({ tenantId, customerId: { $in: [...customerIds, ...crmAccountIds, party._id] } }).lean(),
      PartyHealth.findOne({ tenantId, partyId: party._id }).lean(),
    ]);

  const now = new Date();
  let openArMinor = 0;
  let overdueArMinor = 0;
  for (const i of invoices) {
    if (i.status === "cancelled" || i.status === "draft") continue;
    const { residualMinor } = invoiceAmountsMinor(i);
    openArMinor += residualMinor;
    if (residualMinor > 0 && i.dueDate && new Date(i.dueDate) < now) {
      overdueArMinor += residualMinor;
    }
  }

  return {
    party,
    health: health ?? null,
    summary: {
      openOpportunities: opportunities.filter((o: any) => !["Closed Won", "Closed Lost"].includes(o.stage)).length,
      openCases: cases.filter((c: any) => !["Resolved", "Closed"].includes(c.status)).length,
      activeContracts: contracts.filter((c: any) => ["Active", "Renewal Due", "Expiring"].includes(c.status)).length,
      openArMinor,
      overdueArMinor,
      activeSubscriptions: subscriptions.filter((s: any) => s.status === "active").length,
    },
    sections: {
      leads,
      opportunities,
      quotes: salesQuotes.length > 0 ? salesQuotes : crmQuotes,
      saleOrders,
      invoices,
      contracts,
      cases,
      subscriptions,
      activities,
      projects,
    },
  };
}

export interface PartyHealthSignalsInput {
  billing90dMinor: number;
  overdueArMinor: number;
  avgDaysBeyondTerms: number;
  orderDropRatio: number; // 0..1 fraction down vs median
  openP1Cases: number;
  openP2Cases: number;
  lateDeliveries: number;
  contactedInLast30d: boolean;
}

/** Exact GT-CRM-1 deterministic health computation (0..100, two decimals, four+ named penalty drivers). */
export function computePartyHealthPure(signals: PartyHealthSignalsInput): {
  score: number;
  risk: "low" | "medium" | "high" | "critical";
  drivers: IHealthDriver[];
  overdueArShare: number;
} {
  const overdueArShare =
    signals.billing90dMinor > 0
      ? Math.min(1, Math.max(0, signals.overdueArMinor / signals.billing90dMinor))
      : signals.overdueArMinor > 0
        ? 1
        : 0;

  const pOverdue = Number((overdueArShare * 30).toFixed(2));
  const pDays = Number((Math.min(1, Math.max(0, signals.avgDaysBeyondTerms) / 60) * 15).toFixed(2));
  const pOrderDrop = Number((Math.min(1, Math.max(0, signals.orderDropRatio)) * 20).toFixed(2));
  const pCases = Number(Math.min(25, signals.openP1Cases * 20 + signals.openP2Cases * 15).toFixed(2));
  const pLate = Number(Math.min(10, signals.lateDeliveries * 5).toFixed(2));
  const pContact = signals.contactedInLast30d ? 0 : 10;

  const drivers: IHealthDriver[] = [];
  if (pOverdue > 0) {
    drivers.push({
      key: "overdueAr",
      label: "Overdue AR share",
      penalty: -pOverdue,
      detail: `${(overdueArShare * 100).toFixed(1)}% overdue of 90-day billing`,
    });
  }
  if (pDays > 0) {
    drivers.push({
      key: "daysBeyondTerms",
      label: "Days beyond terms",
      penalty: -pDays,
      detail: `Average ${signals.avgDaysBeyondTerms.toFixed(1)} days past due date`,
    });
  }
  if (pOrderDrop > 0) {
    drivers.push({
      key: "orderDrop",
      label: "Order volume drop",
      penalty: -pOrderDrop,
      detail: `Orders down ${(signals.orderDropRatio * 100).toFixed(0)}% vs trailing median`,
    });
  }
  if (pCases > 0) {
    drivers.push({
      key: "openCases",
      label: "Open support cases",
      penalty: -pCases,
      detail: `${signals.openP1Cases} P1, ${signals.openP2Cases} P2 open case(s)`,
    });
  }
  if (pLate > 0) {
    drivers.push({
      key: "lateDeliveries",
      label: "Late deliveries",
      penalty: -pLate,
      detail: `${signals.lateDeliveries} delayed transfer(s)`,
    });
  }
  if (pContact > 0) {
    drivers.push({
      key: "noContact",
      label: "No recent contact",
      penalty: -pContact,
      detail: "No CRM touchpoint logged in past 30 days",
    });
  }

  const totalPenalty = pOverdue + pDays + pOrderDrop + pCases + pLate + pContact;
  const score = Number(Math.max(0, Math.min(100, 100 - totalPenalty)).toFixed(2));
  const risk: "low" | "medium" | "high" | "critical" =
    score >= 80 ? "low" : score >= 60 ? "medium" : score >= 40 ? "high" : "critical";

  return { score, risk, drivers, overdueArShare };
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export async function refreshPartyHealthForParty(tenantId: string, partyId: string, asOf = new Date()) {
  const pid = new mongoose.Types.ObjectId(partyId);
  const party = await Party.findOne({ _id: pid, tenantId }).lean<any>();
  if (!party) throw new CrmKernelError("PARTY_NOT_FOUND", 404, "Party not found.");

  const crmAccounts = await CrmAccount.find({ tenantId, partyId: pid }).select("_id").lean<Array<{ _id: unknown }>>();
  const crmAccountIds = crmAccounts.map((a) => a._id as mongoose.Types.ObjectId);
  for (const legId of party.legacyRefs?.crmAccountIds ?? []) {
    if (mongoose.isValidObjectId(legId) && !crmAccountIds.some((x) => String(x) === String(legId))) {
      crmAccountIds.push(new mongoose.Types.ObjectId(legId));
    }
  }
  const customerIds: mongoose.Types.ObjectId[] = (party.legacyRefs?.customerIds ?? [])
    .filter((x: string) => mongoose.isValidObjectId(x))
    .map((x: string) => new mongoose.Types.ObjectId(x));

  const d90 = new Date(asOf.getTime() - 90 * 86_400_000);
  const d30 = new Date(asOf.getTime() - 30 * 86_400_000);
  const d180 = new Date(asOf.getTime() - 180 * 86_400_000);

  const [invoices, cases, acts, transfers] = await Promise.all([
    SalesInvoice.find({
      tenantId,
      status: { $nin: ["draft", "cancelled"] },
      $or: [
        { invoiceDate: { $gte: d90 } },
        { markedFullyPaid: { $ne: true }, status: { $ne: "paid" } },
      ],
      ...(customerIds.length ? { $or: [{ partyId: pid }, { customerId: { $in: customerIds } }] } : { partyId: pid }),
    }).lean<any[]>(),
    CrmCase.find({
      tenantId,
      status: { $nin: ["Resolved", "Closed"] },
      ...(crmAccountIds.length ? { $or: [{ partyId: pid }, { account_id: { $in: crmAccountIds } }] } : { partyId: pid }),
    }).lean<any[]>(),
    CrmActivity.countDocuments({
      tenantId,
      activity_date: { $gte: d30 },
      ...(crmAccountIds.length ? { linked_account_id: { $in: crmAccountIds } } : { _id: null }),
    }),
    InventoryTransfer.countDocuments({
      tenantId,
      partyId: pid,
      operation: "delivery",
      state: { $in: ["draft", "ready", "qc"] },
      scheduledAt: { $lt: asOf },
    }),
  ]);

  let billing90dMinor = 0;
  let overdueArMinor = 0;
  let daysBeyondSum = 0;
  let overdueCount = 0;

  for (const inv of invoices) {
    const { totalMinor, residualMinor: resMinor } = invoiceAmountsMinor(inv);
    if (inv.invoiceDate && new Date(inv.invoiceDate) >= d90) {
      billing90dMinor += totalMinor;
    }
    if (resMinor > 0 && inv.dueDate && new Date(inv.dueDate) < asOf) {
      overdueArMinor += resMinor;
      const daysPast = Math.max(0, (asOf.getTime() - new Date(inv.dueDate).getTime()) / 86_400_000);
      daysBeyondSum += daysPast;
      overdueCount += 1;
    }
  }
  const avgDaysBeyondTerms = overdueCount > 0 ? daysBeyondSum / overdueCount : 0;

  // Compare recent 30d confirmed sales orders against trailing 30d monthly buckets
  const orders180 = await SaleOrder.find({
    tenantId,
    status: { $nin: ["draft", "cancelled"] },
    "header.dateOrder": { $gte: d180 },
    ...(customerIds.length ? { $or: [{ partyId: pid }, { "header.partnerId": { $in: customerIds } }] } : { partyId: pid }),
  })
    .select("header.dateOrder totals.amountTotal")
    .lean<any[]>();

  let current30Sum = 0;
  const priorBuckets = [0, 0, 0, 0, 0];
  for (const o of orders180) {
    const dt = new Date(o.header?.dateOrder ?? asOf);
    const daysAgo = (asOf.getTime() - dt.getTime()) / 86_400_000;
    const amt = Number(o.totals?.amountTotal || 0);
    if (daysAgo <= 30) {
      current30Sum += amt;
    } else {
      const idx = Math.min(4, Math.max(0, Math.floor((daysAgo - 30) / 30)));
      priorBuckets[idx] += amt;
    }
  }
  const priorMed = median(priorBuckets.filter((v) => v > 0));
  const orderDropRatio = priorMed > 0 && current30Sum < priorMed ? Math.min(1, (priorMed - current30Sum) / priorMed) : 0;

  const openP1Cases = cases.filter((c) => c.severity === "Critical").length;
  const openP2Cases = cases.filter((c) => c.severity === "High" || c.severity === "Medium").length;

  const computed = computePartyHealthPure({
    billing90dMinor,
    overdueArMinor,
    avgDaysBeyondTerms,
    orderDropRatio,
    openP1Cases,
    openP2Cases,
    lateDeliveries: transfers,
    contactedInLast30d: acts > 0,
  });

  const saved = await PartyHealth.findOneAndUpdate(
    { tenantId, partyId: pid },
    {
      $set: {
        ...(crmAccountIds[0] ? { crmAccountId: crmAccountIds[0] } : {}),
        score: computed.score,
        risk: computed.risk,
        drivers: computed.drivers,
        metrics: {
          billing90dMinor,
          overdueArMinor,
          overdueArShare: computed.overdueArShare,
          avgDaysBeyondTerms,
          orderDropRatio,
          openP1Cases,
          openP2Cases,
          lateDeliveries: transfers,
          contactedInLast30d: acts > 0,
        },
        computedAt: asOf,
      },
    },
    { upsert: true, new: true },
  );

  if (crmAccountIds.length > 0) {
    await CrmAccount.updateMany(
      { _id: { $in: crmAccountIds }, tenantId },
      {
        $set: {
          account_health_score: Math.round(computed.score),
          status: computed.risk === "high" || computed.risk === "critical" ? "At Risk" : "Active",
        },
      },
    );
  }

  return saved;
}

/** CRM-03: Idempotent inbound Email/WhatsApp message -> Activity + Case + linked Invoice/Delivery. */
export async function handleInboundCrmMessage(input: {
  tenantId: string;
  channel: "email" | "whatsapp";
  senderName?: string;
  senderEmail?: string;
  senderPhone?: string;
  gstin?: string;
  subject: string;
  body: string;
  externalThreadId: string;
  actorId: string;
}) {
  const existingCase = await CrmCase.findOne({
    tenantId: input.tenantId,
    externalThreadId: input.externalThreadId,
  }).lean();
  if (existingCase) {
    return { deduplicated: true, crmCase: existingCase };
  }

  const { party, account } = await linkCrmAccountToParty({
    tenantId: input.tenantId,
    companyName: input.senderName?.trim() || input.senderEmail || input.senderPhone || "Inbound Customer",
    gstin: input.gstin,
    email: input.senderEmail,
    phone: input.senderPhone,
    actorUserId: input.actorId,
  });

  const actorObjId = mongoose.isValidObjectId(input.actorId)
    ? new mongoose.Types.ObjectId(input.actorId)
    : new mongoose.Types.ObjectId();

  // Extract document numbers from text cleanly (invoices INV/... or deliveries WH/OUT/...)
  const invMatch = /\b(INV[-/][A-Z0-9-/]+)\b/i.exec(`${input.subject} ${input.body}`);
  const delMatch = /\b(WH\/OUT\/[A-Z0-9-/]+|DLV[-/][A-Z0-9-/]+)\b/i.exec(`${input.subject} ${input.body}`);

  const [linkedInv, linkedDel] = await Promise.all([
    invMatch ? SalesInvoice.findOne({ tenantId: input.tenantId, number: invMatch[1] }).select("_id").lean<any>() : null,
    delMatch ? InventoryTransfer.findOne({ tenantId: input.tenantId, number: delMatch[1] }).select("_id").lean<any>() : null,
  ]);

  const severity: "Critical" | "High" | "Medium" | "Low" = /urgent|broken|damaged|wrong charge|overdue/i.test(input.body)
    ? "High"
    : "Medium";

  const seq = await getNextSequenceAtLeast(input.tenantId, "crm_case", 1);
  const caseNumber = `CASE-${String(seq).padStart(5, "0")}`;

  const crmCase = await CrmCase.create({
    tenantId: input.tenantId,
    partyId: party._id,
    ...(linkedInv?._id ? { invoiceId: linkedInv._id } : {}),
    ...(linkedDel?._id ? { deliveryId: linkedDel._id } : {}),
    channel: input.channel,
    externalThreadId: input.externalThreadId,
    case_number: caseNumber,
    title: input.subject,
    description: input.body,
    account_id: account._id,
    owner_id: actorObjId,
    severity,
    status: "New",
    sla_target_at: calculateSlaTarget(severity),
    createdBy: actorObjId,
  });

  await CrmActivity.create({
    tenantId: input.tenantId,
    type: input.channel === "whatsapp" ? "WhatsApp" : "Email",
    subject: input.subject,
    description: input.body,
    performed_by_id: actorObjId,
    activity_date: new Date(),
    linked_account_id: account._id,
    linked_case_id: crmCase._id,
    createdBy: actorObjId,
  });

  await enqueueBusinessEvent({
    tenantId: input.tenantId,
    eventKey: "crm.case.record_created",
    idempotencyKey: `crm:case:created:${crmCase._id}`,
    payload: {
      version: 1,
      documentId: String(crmCase._id),
      docType: "crm.case",
      status: "New",
      occurredAt: new Date().toISOString(),
    },
  });

  return { deduplicated: false, crmCase, partyId: String(party._id), accountId: String(account._id) };
}

/** CRM-02: Winning an opportunity requires an accepted quote, ensures customer role, and converts quote to a draft SaleOrder. */
export async function winCrmOpportunityEffects(ctx: TransitionContext): Promise<Record<string, unknown>> {
  const { tenantId, doc, actor, session } = ctx;
  const salesQuote = await SalesQuotation.findOne({
    tenantId,
    opportunityId: doc._id,
    status: { $in: ["accepted", "converted"] },
  })
    .session(session ?? null);
  const crmQuote = salesQuote
    ? null
    : await CrmQuote.findOne({
        tenantId,
        opportunity_id: doc._id,
        status: "Accepted",
      })
        .session(session ?? null)
        .lean<any>();

  if (!salesQuote && !crmQuote) {
    throw new KernelError(
      "GUARD_FAILED",
      "Winning an opportunity requires an accepted quote linked to this deal.",
      { subCode: "ACCEPTED_QUOTE_REQUIRED" },
    );
  }

  let partyId = doc.partyId as mongoose.Types.ObjectId | undefined;
  if (!partyId && doc.account_id) {
    const acc = await CrmAccount.findOne({ _id: doc.account_id, tenantId }).select("partyId").session(session ?? null).lean<any>();
    partyId = acc?.partyId;
  }
  if (partyId) {
    await PartyRole.updateOne(
      { tenantId, partyId, role: "customer" },
      { $setOnInsert: { tenantId, partyId, role: "customer", active: true } },
      { upsert: true, session: session ?? undefined },
    );
  }

  if (salesQuote && !salesQuote.saleOrderId) {
    const { convertSalesQuoteToOrder } = await import("@/lib/sales/salesEngine");
    const converted = await convertSalesQuoteToOrder({
      ...ctx,
      docType: "sales.quote",
      doc: salesQuote,
      previousState: String(salesQuote.status),
      toState: "converted",
      action: "convert_to_order",
    });
    if (converted.saleOrderId) {
      salesQuote.saleOrderId = converted.saleOrderId as mongoose.Types.ObjectId;
      salesQuote.status = "converted";
      await salesQuote.save({ session: session ?? undefined });
    }
  } else if (crmQuote) {
    const existingSo = await SaleOrder.exists({ tenantId, quoteNumber: crmQuote.quote_number }).session(session ?? null);
    if (!existingSo) {
      const { createDocument } = await import("@/lib/kernel");
      const orderLines = (Array.isArray(crmQuote.line_items) ? crmQuote.line_items : []).map((li: any) => {
        const qty = Math.max(0.0001, Number(li.quantity ?? 1));
        const unitPrice = Math.max(0, Number(li.unit_price ?? 0));
        const discount = Math.max(0, Number(li.discount_percent ?? 0));
        const net = Math.round(qty * unitPrice * (1 - discount / 100) * 100) / 100;
        return {
          name: String(li.item_name ?? "Item"),
          productQty: qty,
          qtyDelivered: 0,
          qtyInvoiced: 0,
          priceUnit: unitPrice,
          discount,
          discountMode: "percent",
          taxRate: Math.max(0, Number(li.tax_percent ?? 0)),
          priceSubtotal: net,
          taxIds: [],
        };
      });
      await createDocument({
        tenantId,
        docType: "sales.order",
        actor,
        idempotencyKey: `crm-opp-win:${String(doc._id)}`,
        session,
        data: {
          quoteNumber: crmQuote.quote_number,
          ...(partyId ? { partyId } : {}),
          header: { partnerId: partyId ?? doc.account_id, dateOrder: new Date() },
          orderLines,
        },
      });
    }
  }

  return {
    probability: 100,
    stage_entered_at: new Date(),
    ...(partyId ? { partyId } : {}),
  };
}

/** CRM-06: Activate a CRM Contract into a Sales recurring Subscription + emit outbox event. */
export async function convertContractToSubscription(input: {
  tenantId: string;
  contractId: string;
  actor: KernelActor;
}) {
  const { tenantId, contractId, actor } = input;
  if (!mongoose.isValidObjectId(contractId)) {
    throw new CrmKernelError("NOT_FOUND", 404, "Contract not found.");
  }

  return runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const contract = await CrmContract.findOne({ _id: contractId, tenantId }).session(session);
    if (!contract) throw new CrmKernelError("NOT_FOUND", 404, "Contract not found.");
    if (contract.subscriptionId) {
      const existingSub = await Subscription.findOne({ _id: contract.subscriptionId, tenantId }).session(session).lean();
      if (existingSub) return { contract, subscription: existingSub, created: false };
    }

    const activeStatuses = ["Active", "Renewal Due", "Expiring"];
    if (["Expired", "Cancelled", "Renewed"].includes(String(contract.status))) {
      throw new CrmKernelError(
        "INVALID_CONTRACT_STATE",
        409,
        `Cannot create a subscription from a ${contract.status} contract.`,
      );
    }
    if (!activeStatuses.includes(String(contract.status))) {
      throw new CrmKernelError(
        "CONTRACT_NOT_ACTIVE",
        409,
        "Contract must be signed and active before converting to a billing subscription.",
      );
    }

    const account = await CrmAccount.findOne({ _id: contract.account_id, tenantId }).session(session).lean<any>();
    let partyId = contract.partyId ?? account?.partyId;
    if (!partyId && account) {
      const linked = await linkCrmAccountToParty({
        tenantId,
        companyName: account.company_name,
        gstin: account.tax_id,
        crmAccountId: String(account._id),
        actorUserId: actor.id,
      });
      partyId = linked.party._id;
    }

    let customer = partyId
      ? await Customer.findOne({ tenantId, partyId }).session(session).lean<any>()
      : null;
    const actorObjId = mongoose.isValidObjectId(actor.id)
      ? new mongoose.Types.ObjectId(actor.id)
      : contract.owner_id;
    if (!customer) {
      const createdCust = await Customer.create(
        [
          {
            tenantId,
            ...(partyId ? { partyId } : {}),
            header: { name: account?.company_name || contract.contract_number, displayName: account?.company_name || contract.contract_number },
            createdBy: actorObjId,
          },
        ],
        session ? { session } : undefined,
      );
      customer = createdCust[0];
    }

    const freq = String(contract.billing_frequency || "Annual");
    const termMs = Math.max(0, new Date(contract.end_date).getTime() - new Date(contract.start_date).getTime());
    const termMonths = Math.max(1, Math.round(termMs / (30.4375 * 86_400_000)));
    const periods =
      freq === "Monthly"
        ? termMonths
        : freq === "Quarterly"
          ? Math.max(1, Math.round(termMonths / 3))
          : freq === "Semi-Annual"
            ? Math.max(1, Math.round(termMonths / 6))
            : freq === "Annual"
              ? Math.max(1, Math.round(termMonths / 12))
              : 1;
    const billEveryUnit =
      freq === "Monthly" || freq === "Quarterly" || freq === "Semi-Annual"
        ? SUBSCRIPTION_BILL_UNIT.MONTHS
        : SUBSCRIPTION_BILL_UNIT.YEARS;
    const billEvery = freq === "Quarterly" ? 3 : freq === "Semi-Annual" ? 6 : 1;
    const billingFrequency =
      freq === "Monthly"
        ? SUBSCRIPTION_BILLING_FREQUENCY.MONTHLY
        : freq === "Quarterly"
          ? SUBSCRIPTION_BILLING_FREQUENCY.QUARTERLY
          : freq === "Semi-Annual"
            ? SUBSCRIPTION_BILLING_FREQUENCY.HALF_YEARLY
            : SUBSCRIPTION_BILLING_FREQUENCY.YEARLY;

    // contract_value on CRM contracts is the TOTAL contract value; divide across billing periods in integer paise.
    const totalContractMinor = Math.round(Number(contract.contract_value || 0) * 100);
    const periodSubtotalMinor = Math.round(totalContractMinor / periods);
    const taxRate = 18;
    const taxMinor = Math.round((periodSubtotalMinor * taxRate) / 100);
    const periodSubtotal = periodSubtotalMinor / 100;
    const taxAmount = taxMinor / 100;
    const totalAmount = (periodSubtotalMinor + taxMinor) / 100;

    const seq = await getNextSequenceAtLeast(tenantId, "sales_subscription", 1, session ?? undefined);
    const subNumber = `SUB-${String(seq).padStart(6, "0")}`;

    const [sub] = await Subscription.create(
      [
        {
          tenantId,
          customerId: customer._id,
          ...(partyId ? { partyId } : {}),
          contractId: contract._id,
          recognition: "ratable",
          number: subNumber,
          profileName: `${contract.contract_number} — ${account?.company_name || "Subscription"}`,
          lineItems: [
            {
              name: `Contract ${contract.contract_number}`,
              description: contract.terms || "Recurring contract billing",
              qty: 1,
              unitPrice: periodSubtotal,
              discount: 0,
              discountMode: "percent",
              taxRate,
              lineTotal: periodSubtotal,
            },
          ],
          subTotal: periodSubtotal,
          taxAmount,
          totalAmount,
          billEvery,
          billEveryUnit,
          billingFrequency,
          startDate: contract.start_date,
          activatedOn: new Date(),
          nextBillingOn: contract.start_date,
          expiresOn: contract.end_date,
          neverExpires: false,
          autoRenew: Boolean(contract.auto_renew),
          status: SALES_SUBSCRIPTION_STATUS.ACTIVE,
          createdBy: actorObjId,
        },
      ],
      session ? { session } : undefined,
    );

    contract.subscriptionId = sub._id as mongoose.Types.ObjectId;
    if (partyId) contract.partyId = partyId;
    await contract.save({ session: session ?? undefined });

    await enqueueBusinessEvent({
      tenantId,
      eventKey: "crm.contract.converted_to_subscription",
      idempotencyKey: `crm:contract:sub:${contract._id}`,
      session,
      payload: {
        version: 1,
        documentId: String(contract._id),
        docType: "crm.contract",
        status: "Active",
        subscriptionId: String(sub._id),
        occurredAt: new Date().toISOString(),
      },
    });

    return { contract, subscription: sub, created: true };
  });
}
