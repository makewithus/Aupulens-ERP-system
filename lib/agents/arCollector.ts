import connectDB from "@/lib/db";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Customer from "@/models/sales/Customer";
import AiDispute, { AI_DISPUTE_STATUS } from "@/models/ai/AiDispute";
import AiActionProposal from "@/models/ai/AiActionProposal";
import { propose, raiseAttention } from "@/lib/agents/proposals";
import { SALES_INVOICE_STATUS } from "@/lib/constants/statuses";
import { trackEvent } from "@/lib/platform/telemetry";
import { buildDeliveryCitationForInvoice } from "@/lib/sales/salesAgents";

export type CollectionsStage = "friendly" | "firm" | "escalation" | "final";

export function collectionsStageForDays(overdueDays: number): CollectionsStage {
  if (overdueDays >= 90) return "final";
  if (overdueDays >= 46) return "escalation";
  if (overdueDays >= 16) return "firm";
  return "friendly";
}

export interface ScanCollectionsResult {
  scannedInvoices: number;
  reminderProposalsCreated: number;
  creditHoldProposalsCreated: number;
  missingContactExceptions: number;
  skippedDisputed: Array<{ invoiceId: string; invoiceNumber: string; customerId: string; disputeReason: string }>;
  skippedAlreadyProposed: string[];
  proposedIds: string[];
}

/**
 * AGT-08c (`ar-collector` / AI-05): scans overdue non-disputed sales invoices, proposes staged
 * email reminder drafts (`message_draft`, never auto-sent without approval), and proposes
 * credit holds for severe arrears (`>= holdThresholdDays` or `>= holdThresholdAmountMinor`).
 * Invoices with open `AiDispute` records are ALWAYS skipped.
 */
export async function scanAndProposeCollections(
  tenantId: string,
  options: {
    asOfDate?: Date;
    customerId?: string;
    minOverdueDays?: number;
    holdThresholdDays?: number;
    holdThresholdAmountMinor?: number;
    limit?: number;
  } = {},
): Promise<ScanCollectionsResult> {
  await connectDB();

  const asOf = options.asOfDate ?? new Date();
  const minOverdueDays = options.minOverdueDays ?? 1;
  const holdThresholdDays = options.holdThresholdDays ?? 90;
  const holdThresholdAmountMinor = options.holdThresholdAmountMinor ?? 50_000_000; // ₹5L
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 300);

  const invoiceQuery: Record<string, unknown> = {
    tenantId,
    status: {
      $in: [
        SALES_INVOICE_STATUS.SAVED,
        SALES_INVOICE_STATUS.PARTIALLY_PAID,
        SALES_INVOICE_STATUS.OVERDUE,
      ],
    },
    markedFullyPaid: { $ne: true },
    dueDate: { $lt: asOf },
  };
  if (options.customerId) {
    invoiceQuery.customerId = options.customerId;
  }

  const invoices = await (SalesInvoice as any)
    .find(invoiceQuery)
    .sort({ dueDate: 1 })
    .limit(limit)
    .lean();

  const openDisputes = await AiDispute.find({
    tenantId,
    status: AI_DISPUTE_STATUS.OPEN,
  })
    .select("subjectId subjectModel reason")
    .lean<Array<{ subjectId?: unknown; subjectModel?: string; reason?: string }>>();

  const disputeByInvoiceId = new Map<string, string>();
  for (const d of openDisputes) {
    if (d.subjectId) {
      disputeByInvoiceId.set(String(d.subjectId), d.reason || "Open dispute");
    }
  }

  const customerIds = [...new Set(invoices.map((i: any) => String(i.customerId)).filter(Boolean))];
  const customers = customerIds.length
    ? await Customer.find({ tenantId, _id: { $in: customerIds } })
        .select("_id header contact_details contactPersons")
        .lean<Array<Record<string, any>>>()
    : [];
  const custById = new Map(customers.map((c) => [String(c._id), c]));

  const existingOpenProposals = await AiActionProposal.find({
    tenantId,
    agentId: "ar-collector",
    status: "proposed",
  })
    .select("actionType params subject")
    .lean<Array<{ actionType?: string; params?: Record<string, unknown>; subject?: { id?: string } }>>();

  const openMsgInvoiceIds = new Set(
    existingOpenProposals
      .filter((p) => p.actionType === "message_draft" && p.subject?.id)
      .map((p) => String(p.subject!.id)),
  );
  const openHoldCustomerIds = new Set(
    existingOpenProposals
      .filter((p) => p.actionType === "schedule" && p.params?.docType === "sales.credit_hold" && p.subject?.id)
      .map((p) => String(p.subject!.id)),
  );

  const skippedDisputed: ScanCollectionsResult["skippedDisputed"] = [];
  const skippedAlreadyProposed: string[] = [];
  const proposedIds: string[] = [];
  let reminderProposalsCreated = 0;
  let creditHoldProposalsCreated = 0;
  let missingContactExceptions = 0;

  const customerAgg = new Map<
    string,
    { customerName: string; totalOverdueMinor: number; maxOverdueDays: number; invoiceNumbers: string[] }
  >();

  for (const inv of invoices) {
    const invId = String(inv._id);
    const custId = String(inv.customerId);
    const totalMinor = Math.round(Number(inv.totalAmount ?? 0) * 100);
    const paidMinor = Math.round(
      ((inv.payments as Array<{ amount?: number }>) ?? []).reduce((s, p) => s + Number(p.amount ?? 0), 0) * 100,
    );
    const unpaidMinor = totalMinor - paidMinor;
    if (unpaidMinor <= 0) continue;

    const overdueDays = Math.floor((asOf.getTime() - new Date(inv.dueDate).getTime()) / (24 * 60 * 60_000));
    if (overdueDays < minOverdueDays) continue;

    // AGT-08c: NEVER generate reminders or credit holds for disputed invoices.
    const disputeReason = disputeByInvoiceId.get(invId);
    if (disputeReason !== undefined) {
      skippedDisputed.push({
        invoiceId: invId,
        invoiceNumber: String(inv.number ?? invId),
        customerId: custId,
        disputeReason,
      });
      continue;
    }

    const cust = custById.get(custId);
    const custName = cust?.header?.displayName || cust?.header?.name || `Customer ${custId}`;
    const email = cust?.contact_details?.email || cust?.contactPersons?.[0]?.email || "";
    const stage = collectionsStageForDays(overdueDays);

    const agg = customerAgg.get(custId) ?? {
      customerName: custName,
      totalOverdueMinor: 0,
      maxOverdueDays: 0,
      invoiceNumbers: [],
    };
    agg.totalOverdueMinor += unpaidMinor;
    agg.maxOverdueDays = Math.max(agg.maxOverdueDays, overdueDays);
    agg.invoiceNumbers.push(String(inv.number ?? invId));
    customerAgg.set(custId, agg);

    if (openMsgInvoiceIds.has(invId)) {
      skippedAlreadyProposed.push(invId);
      continue;
    }

    const amountRupees = (unpaidMinor / 100).toLocaleString("en-IN", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

    if (!email) {
      await raiseAttention({
        tenantId,
        agentId: "ar-collector",
        kind: "exception",
        severity: "warn",
        dedupeKey: `missing-email:${invId}`,
        title: `Missing email for overdue invoice ${inv.number} (${custName})`,
        why: `Invoice ${inv.number} is ${overdueDays} day(s) overdue for ₹${amountRupees}, but customer "${custName}" has no billing email on file.`,
        subject: { type: "SalesInvoice", id: invId, label: String(inv.number ?? invId) },
        amountMinor: unpaidMinor,
        assignee: { role: "finance" },
      });
      missingContactExceptions += 1;
      continue;
    }

    const subjectLine =
      stage === "final" || stage === "escalation"
        ? `Urgent: Overdue Payment Reminder — Invoice ${inv.number} (₹${amountRupees})`
        : `Payment Reminder: Invoice ${inv.number} due ${new Date(inv.dueDate).toISOString().slice(0, 10)}`;

    const podCitation = await buildDeliveryCitationForInvoice(tenantId, inv).catch(() => null);
    const bodyText =
      `Dear ${custName},\n\n` +
      `This is a ${stage} reminder regarding Invoice ${inv.number} for ₹${amountRupees}, ` +
      `which is ${overdueDays} day(s) past its due date.\n` +
      (podCitation ? `Delivery reference: ${podCitation}\n` : "") +
      `\nPlease share payment confirmation or reach out if you need a copy of the invoice.\n\n` +
      `Regards,\nAccounts Receivable Team`;

    const res = await propose({
      tenantId,
      agentId: "ar-collector",
      kind: "message_draft",
      subject: { type: "SalesInvoice", id: invId, label: String(inv.number ?? invId) },
      amountMinor: unpaidMinor,
      confidence: 0.92,
      severity: overdueDays >= 60 ? "critical" : "warn",
      dueAt: new Date(inv.dueDate),
      params: {
        channel: "email",
        to: email,
        subject: subjectLine,
        body: bodyText,
        relatedTo: { type: "SalesInvoice", id: invId, number: inv.number, stage, overdueDays },
      },
      preview: {
        summary: `Send ${stage} payment reminder for ${inv.number} (₹${amountRupees}, ${overdueDays}d overdue)`,
        reason: `Invoice ${inv.number} for ${custName} is ${overdueDays} day(s) overdue with no open dispute.`,
        evidence: [
          { label: `Customer: ${custName} <${email}>`, ref: custId },
          { label: `Invoice ${inv.number}: ₹${amountRupees}`, ref: invId },
        ],
      },
    });

    openMsgInvoiceIds.add(invId);
    proposedIds.push(String(res.proposal._id));
    reminderProposalsCreated += 1;
  }

  // Propose credit hold for severe non-disputed customer arrears.
  for (const [custId, agg] of customerAgg.entries()) {
    if (
      agg.maxOverdueDays < holdThresholdDays &&
      agg.totalOverdueMinor < holdThresholdAmountMinor
    ) {
      continue;
    }
    if (openHoldCustomerIds.has(custId)) continue;

    const totalRupees = (agg.totalOverdueMinor / 100).toLocaleString("en-IN", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

    const holdRes = await propose({
      tenantId,
      agentId: "ar-collector",
      kind: "schedule",
      subject: { type: "Customer", id: custId, label: agg.customerName },
      amountMinor: agg.totalOverdueMinor,
      confidence: 0.88,
      severity: "critical",
      params: {
        docType: "sales.credit_hold",
        docId: custId,
        fields: {
          holdProposed: true,
          maxOverdueDays: agg.maxOverdueDays,
          totalOverdueMinor: agg.totalOverdueMinor,
          invoiceNumbers: agg.invoiceNumbers,
        },
      },
      preview: {
        summary: `Place credit hold on ${agg.customerName} (₹${totalRupees}, ${agg.maxOverdueDays}d overdue)`,
        reason: `Non-disputed arrears across ${agg.invoiceNumbers.length} invoice(s) exceed threshold (${agg.maxOverdueDays} days / ₹${totalRupees}).`,
        evidence: agg.invoiceNumbers.slice(0, 5).map((n) => ({ label: `Invoice ${n}`, ref: n })),
      },
    });

    openHoldCustomerIds.add(custId);
    proposedIds.push(String(holdRes.proposal._id));
    creditHoldProposalsCreated += 1;
  }

  await trackEvent("agents.ar_collector.scanned", {
    tenantId,
    scannedInvoices: String(invoices.length),
    reminderProposalsCreated: String(reminderProposalsCreated),
    skippedDisputed: String(skippedDisputed.length),
  }).catch(() => undefined);

  return {
    scannedInvoices: invoices.length,
    reminderProposalsCreated,
    creditHoldProposalsCreated,
    missingContactExceptions,
    skippedDisputed,
    skippedAlreadyProposed,
    proposedIds,
  };
}

