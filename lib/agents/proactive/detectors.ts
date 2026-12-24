import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import Stock from "@/models/inventory/Stock";
import Product from "@/models/inventory/Product";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import { kernelStockByWarehouse } from "@/lib/inventory/locations";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import DocumentAudit from "@/models/shared/DocumentAudit";
import AiAnomaly, { AI_ANOMALY_STATUS } from "@/models/ai/AiAnomaly";
import AiDetectorHealth from "@/models/ai/AiDetectorHealth";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import AiActionProposal from "@/models/ai/AiActionProposal";
import { getAccountBalances } from "@/lib/accounting/accountBalances";
import { checkLedgerInvariants, checkExtendedInvariants } from "@/lib/accounting/invariants";
import { DOCUMENT_STATUS, AI_ATTENTION_STATUS } from "@/lib/constants/statuses";
import { findComplianceObligationsAtRisk } from "./complianceCalendar";
import { flipKillSwitch, isKilled } from "./killSwitches";
import { raiseAttention, propose } from "@/lib/agents/proposals";
import { inrMinor, inrMinorExpr, normalizeCurrency } from "@/lib/accounting/fxRate";

/**
 * PRA-06 (PRD §70.8.3): Proactive detector runner (DET-01..DET-13) with precision gating.
 * - DET-01, DET-02, DET-08, DET-13 are deterministic -> visible from day 1.
 * - New / heuristic detectors stay `silent: true` until >= 30 reviewed findings at >= 0.80 precision.
 * - Auto-disables when precision over the last 30 reviewed findings drops below 0.50.
 * - Respects detector, tenant, and platform kill switches.
 */

export const PRA_MIN_REVIEWED_SAMPLE = 30;
export const PRA_VISIBLE_PRECISION = 0.8;
export const PRA_DISABLE_PRECISION = 0.5;
export const DAY_ONE_VISIBLE_DETECTORS = new Set<string>(["DET-01", "DET-02", "DET-08", "DET-13"]);
export const ALL_DETECTOR_IDS = [
  "DET-01",
  "DET-02",
  "DET-03",
  "DET-04",
  "DET-05",
  "DET-06",
  "DET-07",
  "DET-08",
  "DET-09",
  "DET-10",
  "DET-11",
  "DET-12",
  "DET-13",
] as const;
export type DetectorId = (typeof ALL_DETECTOR_IDS)[number];

export interface DetectorFindingInput {
  detectorId: DetectorId | string;
  severity: "critical" | "high" | "medium" | "low" | "info";
  subjectRefs: Array<{ model: string; id: string }>;
  observed: string;
  expectedRange: string;
  deviation: string;
  historicalBasis: string;
  evidence: Array<{ kind: string; ref: string; label: string }>;
  suggestedChecks: string[];
  suppressionKey: string;
  amountMinor?: number;
  escalateAlways?: boolean;
}

export interface PersistedDetectorFinding extends DetectorFindingInput {
  anomalyId: string;
  silent: boolean;
  attentionItemId?: string;
}

export interface DetectorSweepReport {
  tenantId: string;
  runId: string;
  asOf: string;
  detectorsEvaluated: number;
  skippedDetectors: Array<{ detectorId: string; reason: string }>;
  findings: PersistedDetectorFinding[];
  visibleCount: number;
  silentCount: number;
  trippedPostingKillSwitch: boolean;
}

const norm = (s: unknown) => String(s ?? "").trim().toLowerCase();

export async function isDetectorVisible(tenantId: string, detectorId: string): Promise<{ visible: boolean; autoDisabled: boolean }> {
  const health = await AiDetectorHealth.findOne({ tenantId, detectorId }).lean<{
    sampleSize?: number;
    precision?: number | null;
    autoDisabled?: boolean;
  } | null>();
  if (health?.autoDisabled) return { visible: false, autoDisabled: true };
  if (DAY_ONE_VISIBLE_DETECTORS.has(detectorId)) return { visible: true, autoDisabled: false };
  const sample = health?.sampleSize ?? 0;
  const prec = health?.precision ?? 0;
  return { visible: sample >= PRA_MIN_REVIEWED_SAMPLE && prec >= PRA_VISIBLE_PRECISION, autoDisabled: false };
}

/**
 * Review a raised detector finding (human confirms or dismisses) and evaluate rolling last-30
 * precision gating per PRD §70.8.3 & AC-PRA-04.
 */
export async function reviewDetectorFinding(
  tenantId: string,
  anomalyId: string,
  outcome: "confirmed" | "dismissed",
): Promise<{
  anomalyId: string;
  detectorId: string;
  sampleSize: number;
  precision: number | null;
  rollingSampleSize: number;
  rollingPrecision: number | null;
  visible: boolean;
  autoDisabled: boolean;
  justAutoDisabled: boolean;
}> {
  await connectDB();
  const anomaly = await AiAnomaly.findOneAndUpdate(
    { _id: anomalyId, tenantId, status: AI_ANOMALY_STATUS.OPEN },
    { $set: { status: outcome === "confirmed" ? AI_ANOMALY_STATUS.CONFIRMED : AI_ANOMALY_STATUS.DISMISSED } },
    { new: true },
  );
  if (!anomaly) throw new Error(`Anomaly ${anomalyId} not found or already reviewed.`);

  const inc = outcome === "confirmed" ? { confirmed: 1 } : { dismissed: 1 };
  const health = await AiDetectorHealth.findOneAndUpdate(
    { tenantId, detectorId: anomaly.detectorId },
    { $inc: inc },
    { upsert: true, new: true },
  );

  // Rolling last-30 reviewed window per PRD §70.8.3 ("below 0.50 over the last 30")
  const recentReviewed = await AiAnomaly.find({
    tenantId,
    detectorId: anomaly.detectorId,
    status: { $in: [AI_ANOMALY_STATUS.CONFIRMED, AI_ANOMALY_STATUS.DISMISSED] },
  })
    .sort({ updatedAt: -1 })
    .limit(PRA_MIN_REVIEWED_SAMPLE)
    .select("status")
    .lean<Array<{ status: string }>>();

  const totalSample = health.confirmed + health.dismissed;
  const totalPrecision = totalSample > 0 ? health.confirmed / totalSample : null;
  const rollingSampleSize = recentReviewed.length;
  const rollingConfirmed = recentReviewed.filter((r) => r.status === AI_ANOMALY_STATUS.CONFIRMED).length;
  const rollingPrecision = rollingSampleSize > 0 ? rollingConfirmed / rollingSampleSize : totalPrecision;

  const autoDisabled =
    health.autoDisabled ||
    (rollingSampleSize >= PRA_MIN_REVIEWED_SAMPLE && (rollingPrecision ?? 1) < PRA_DISABLE_PRECISION);
  const justAutoDisabled = autoDisabled && !health.autoDisabled;

  await AiDetectorHealth.updateOne(
    { _id: health._id },
    {
      $set: {
        sampleSize: totalSample,
        precision: totalPrecision,
        autoDisabled,
        ...(justAutoDisabled ? { autoDisabledAt: new Date() } : {}),
      },
    },
  );

  if (justAutoDisabled) {
    await raiseAttention({
      tenantId,
      agentId: "books-health",
      kind: "exception",
      dedupeKey: `detector-auto-disabled:${anomaly.detectorId}`,
      title: `Detector ${anomaly.detectorId} auto-disabled`,
      why: `Rolling precision dropped to ${Math.round((rollingPrecision ?? 0) * 100)}% over the last ${rollingSampleSize} reviews (< 50% floor).`,
      subject: { type: "detector", id: anomaly.detectorId, label: anomaly.detectorId },
      severity: "warn",
    });
  }

  const visible =
    !autoDisabled &&
    (DAY_ONE_VISIBLE_DETECTORS.has(anomaly.detectorId) ||
      (totalSample >= PRA_MIN_REVIEWED_SAMPLE && (totalPrecision ?? 0) >= PRA_VISIBLE_PRECISION));

  return {
    anomalyId: String(anomaly._id),
    detectorId: anomaly.detectorId,
    sampleSize: totalSample,
    precision: totalPrecision,
    rollingSampleSize,
    rollingPrecision,
    visible,
    autoDisabled,
    justAutoDisabled,
  };
}

async function detectDet01DuplicateBills(tenantId: string): Promise<DetectorFindingInput[]> {
  const bills = await Invoice.find({
    tenantId,
    moveType: "in_invoice",
    state: { $nin: ["cancelled", "rejected"] },
  })
    .select("_id name partnerId vendorId amountTotal currencyId exchangeRate invoiceDate migrationOriginalBillNumber")
    .sort({ invoiceDate: -1 })
    .limit(500)
    .lean<Array<Record<string, any>>>();

  const findings: DetectorFindingInput[] = [];
  const seenPairs = new Set<string>();
  for (let i = 0; i < bills.length; i++) {
    for (let j = i + 1; j < bills.length; j++) {
      const a = bills[i];
      const b = bills[j];
      const sameVendor =
        (a.vendorId && b.vendorId && String(a.vendorId) === String(b.vendorId)) ||
        (a.partnerId && b.partnerId && String(a.partnerId) === String(b.partnerId));
      if (!sameVendor) continue;
      const amtA = inrMinor(a, a.amountTotal);
      const amtB = inrMinor(b, b.amountTotal);
      // ₹1 of tolerance covers exchange-rate rounding, so it applies only between two currencies.
      const sameAmount = normalizeCurrency(a.currencyId) === normalizeCurrency(b.currencyId)
        ? Math.round(Number(a.amountTotal ?? 0) * 100) === Math.round(Number(b.amountTotal ?? 0) * 100)
        : amtA > 0 && Math.abs(amtA - amtB) <= 100;
      const diffDays = Math.abs(new Date(a.invoiceDate).getTime() - new Date(b.invoiceDate).getTime()) / 86_400_000;
      const sameNo =
        Boolean(a.migrationOriginalBillNumber && b.migrationOriginalBillNumber) &&
        norm(a.migrationOriginalBillNumber) === norm(b.migrationOriginalBillNumber);
      if ((sameAmount && diffDays <= 7) || sameNo) {
        const pairKey = [String(a._id), String(b._id)].sort().join(":");
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);

        // Hold open payment/AP proposals mentioning either bill
        await AiActionProposal.updateMany(
          {
            tenantId,
            status: "proposed",
            $or: [
              { "subject.id": String(a._id) },
              { "subject.id": String(b._id) },
            ],
          },
          { $set: { lastError: `HELD BY DET-01: possible duplicate bill (${a.name} / ${b.name})` } },
        );

        findings.push({
          detectorId: "DET-01",
          severity: "high",
          subjectRefs: [
            { model: "Invoice", id: String(a._id) },
            { model: "Invoice", id: String(b._id) },
          ],
          observed: `Possible duplicate vendor bill (${a.name} and ${b.name}) for ₹${(amtA / 100).toLocaleString("en-IN")} (${Math.round(diffDays)} day(s) apart)`,
          expectedRange: "Unique vendor bill per invoice number and 7-day amount window",
          deviation: sameNo ? "Identical bill reference" : `Same vendor & amount within ${Math.round(diffDays)} days`,
          historicalBasis: "Vendor billing uniqueness rule (DET-01)",
          evidence: [
            { kind: "document", ref: String(a._id), label: String(a.name ?? a._id) },
            { kind: "document", ref: String(b._id), label: String(b.name ?? b._id) },
          ],
          suggestedChecks: ["Compare vendor invoice PDFs", "Hold payment proposal until verified"],
          suppressionKey: `det01:${pairKey}`,
          amountMinor: amtA,
          escalateAlways: true,
        });
      }
    }
  }
  return findings;
}

async function detectDet02BankDetailChange(tenantId: string, asOf: Date): Promise<DetectorFindingInput[]> {
  const windowStart = new Date(asOf.getTime() - 14 * 86_400_000);
  const bankAudits = await DocumentAudit.find({
    tenantId,
    createdAt: { $gte: windowStart, $lte: asOf },
    $or: [
      { changedFields: { $in: ["bankAccount", "bankAccountNumber", "ifsc", "bankDetails", "bank_account"] } },
      { action: /bank.*change|update_bank/i },
    ],
  })
    .select("docId docType docNumber changedFields createdAt")
    .lean<Array<Record<string, any>>>();

  const openBills = await Invoice.find({
    tenantId,
    moveType: "in_invoice",
    state: DOCUMENT_STATUS.POSTED,
    amountResidual: { $gt: 0 },
  })
    .select("_id name partnerId vendorId amountResidual currencyId exchangeRate")
    .lean<Array<Record<string, any>>>();

  const findings: DetectorFindingInput[] = [];
  for (const audit of bankAudits) {
    const entityId = String(audit.docId);
    const affectedBills = openBills.filter(
      (b) => String(b.partnerId) === entityId || String(b.vendorId ?? "") === entityId,
    );
    const ageDays = Math.max(0, Math.round((asOf.getTime() - new Date(audit.createdAt).getTime()) / 86_400_000));
    findings.push({
      detectorId: "DET-02",
      severity: "critical",
      subjectRefs: [
        { model: String(audit.docType || "Party"), id: entityId },
        ...affectedBills.map((b) => ({ model: "Invoice", id: String(b._id) })),
      ],
      observed: `Payee bank details changed ${ageDays} day(s) ago before payment; payee blocked pending human verification`,
      expectedRange: "No unverified payee bank changes prior to payment run",
      deviation: "Sensitive master bank-detail modification near pending payable settlement",
      historicalBasis: "Payment security rule (DET-02)",
      evidence: [{ kind: "record", ref: entityId, label: String(audit.docNumber ?? entityId) }],
      suggestedChecks: ["Call vendor on known verified number to confirm new IFSC/account", "Payee stays blocked until human sign-off"],
      suppressionKey: `det02:${entityId}:${String(audit._id)}`,
      amountMinor: affectedBills.reduce((s, b) => s + inrMinor(b, b.amountResidual), 0),
      escalateAlways: true,
    });
  }
  return findings;
}

async function detectDet03MissingTds(tenantId: string): Promise<DetectorFindingInput[]> {
  const bills = await Invoice.find({
    tenantId,
    moveType: "in_invoice",
    state: DOCUMENT_STATUS.POSTED,
    $expr: { $gt: [inrMinorExpr("$amountUntaxed"), 3_000_000] }, // ₹30,000
  })
    .select("_id name partnerId amountUntaxed amountTotal currencyId exchangeRate discrepancyNotes invoiceLines")
    .lean<Array<Record<string, any>>>();

  const roles = await PartyRole.find({ tenantId, role: "vendor", "tax.tdsSection": { $exists: true, $ne: null } })
    .select("partyId tax")
    .lean<Array<Record<string, any>>>();
  const tdsRoleByParty = new Map(roles.map((r) => [String(r.partyId), r]));

  const findings: DetectorFindingInput[] = [];
  for (const bill of bills) {
    const role = tdsRoleByParty.get(String(bill.partnerId));
    if (!role) continue;
    const billHasTdsNote = /tds/i.test(String(bill.discrepancyNotes ?? ""));
    if (billHasTdsNote) continue;
    const je = await JournalEntry.findOne({ tenantId, "header.ref": { $regex: bill.name, $options: "i" }, status: DOCUMENT_STATUS.POSTED })
      .select("lineIds")
      .lean<{ lineIds?: Array<{ label?: string }> } | null>();
    const hasTdsLine = Boolean(je?.lineIds?.some((l) => /tds/i.test(String(l.label ?? ""))));
    if (!hasTdsLine) {
      findings.push({
        detectorId: "DET-03",
        severity: "high",
        subjectRefs: [{ model: "Invoice", id: String(bill._id) }],
        observed: `TDS (${role.tax?.tdsSection}) not withheld on posted bill ${bill.name} (₹${(inrMinor(bill, bill.amountUntaxed) / 100).toLocaleString("en-IN")})`,
        expectedRange: `TDS section ${role.tax?.tdsSection} withheld above threshold`,
        deviation: "Missing TDS deduction on liable vendor bill",
        historicalBasis: "Vendor tax profile & Sec 194C/194J/194I thresholds",
        evidence: [{ kind: "document", ref: String(bill._id), label: String(bill.name ?? bill._id) }],
        suggestedChecks: ["Post correcting TDS accrual entry", "Deduct TDS from settlement"],
        suppressionKey: `det03:${String(bill._id)}`,
        amountMinor: Math.round(inrMinor(bill, bill.amountUntaxed) * (Number(role.tax?.tdsRate ?? 10) / 100)),
      });
    }
  }
  return findings;
}

async function detectDet04GstMismatch(tenantId: string): Promise<DetectorFindingInput[]> {
  const flagged = await Invoice.find({
    tenantId,
    state: DOCUMENT_STATUS.POSTED,
    $or: [{ taxMismatchStatus: "mismatch" }, { gstInputEligible: false }],
  })
    .select("_id name amountTax taxMismatchStatus gstInputEligible")
    .lean<Array<Record<string, any>>>();

  return flagged.map((inv) => ({
    detectorId: "DET-04",
    severity: "high",
    subjectRefs: [{ model: "Invoice", id: String(inv._id) }],
    observed: `GST 2B/GSTR-1 mismatch or ineligible ITC on ${inv.name} (₹${Number(inv.amountTax ?? 0).toLocaleString("en-IN")})`,
    expectedRange: "100% GSTR-2B / GSTR-1 reconciliation",
    deviation: inv.taxMismatchStatus === "mismatch" ? "GSTR mismatch" : "Input tax pending GSTR-2B",
    historicalBasis: "§67.16.3 PU-01 GST input reclaimable vs pending rule",
    evidence: [{ kind: "document", ref: String(inv._id), label: String(inv.name ?? inv._id) }],
    suggestedChecks: ["Move ITC to Input GST Pending 2B", "Follow up with supplier for GSTR-1 filing"],
    suppressionKey: `det04:${String(inv._id)}`,
    amountMinor: Math.round(Number(inv.amountTax ?? 0) * 100),
  }));
}

async function detectDet05MsmeOverdue(tenantId: string, asOf: Date): Promise<DetectorFindingInput[]> {
  const msmeParties = await Party.find({ tenantId, "msme.udyam": { $exists: true, $ne: null } })
    .select("_id displayName msme")
    .lean<Array<Record<string, any>>>();
  if (msmeParties.length === 0) return [];
  const partyMap = new Map(msmeParties.map((p) => [String(p._id), p]));

  const unpaid = await Invoice.find({
    tenantId,
    moveType: "in_invoice",
    state: DOCUMENT_STATUS.POSTED,
    amountResidual: { $gt: 0 },
  })
    .select("_id name partnerId invoiceDate dueDate amountResidual currencyId exchangeRate")
    .lean<Array<Record<string, any>>>();

  const findings: DetectorFindingInput[] = [];
  for (const bill of unpaid) {
    const p = partyMap.get(String(bill.partnerId));
    if (!p) continue;
    const agreedDays = Math.min(45, Math.max(15, Math.round((new Date(bill.dueDate).getTime() - new Date(bill.invoiceDate).getTime()) / 86_400_000) || 15));
    const ageDays = Math.floor((asOf.getTime() - new Date(bill.invoiceDate).getTime()) / 86_400_000);
    if (ageDays >= agreedDays - 5) {
      findings.push({
        detectorId: "DET-05",
        severity: ageDays > agreedDays ? "critical" : "high",
        subjectRefs: [{ model: "Invoice", id: String(bill._id) }],
        observed: `MSME vendor ${p.displayName} bill ${bill.name} unpaid ${ageDays}d (Sec 43B(h) limit ${agreedDays}d)`,
        expectedRange: `Settled within ${agreedDays} days`,
        deviation: ageDays > agreedDays ? `Past 43B(h) limit by ${ageDays - agreedDays}d` : `Within 5 days of ${agreedDays}d statutory limit`,
        historicalBasis: "MSMED Act Sec 15 / Income Tax Sec 43B(h)",
        evidence: [{ kind: "document", ref: String(bill._id), label: String(bill.name ?? bill._id) }],
        suggestedChecks: ["Prioritize in next payment run"],
        suppressionKey: `det05:${String(bill._id)}`,
        amountMinor: inrMinor(bill, bill.amountResidual),
      });
    }
  }
  return findings;
}

async function detectDet06UnusualManualJournal(tenantId: string, asOf: Date): Promise<DetectorFindingInput[]> {
  const since = new Date(asOf.getTime() - 30 * 86_400_000);
  const manual = await JournalEntry.find({
    tenantId,
    origin: "manual",
    status: DOCUMENT_STATUS.POSTED,
    "header.date": { $gte: since, $lte: asOf },
  })
    .select("_id header totals")
    .lean<Array<Record<string, any>>>();

  const findings: DetectorFindingInput[] = [];
  for (const je of manual) {
    const dt = new Date(je.header?.date ?? asOf);
    const ist = new Date(dt.getTime() + 330 * 60_000);
    const day = ist.getUTCDay();
    const hour = ist.getUTCHours();
    const totalMinor = Math.round(Number(je.totals?.totalDebit ?? 0) * 100);
    const isWeekend = day === 0 || day === 6;
    const isLate = hour < 6 || hour >= 22;
    const isRoundLarge = totalMinor >= 1_000_000 && totalMinor % 1_000_000 === 0;
    if (isWeekend || isLate || isRoundLarge) {
      const reasons = [isWeekend ? "weekend posting" : null, isLate ? "late-night hour" : null, isRoundLarge ? "exact round ₹10k multiple" : null].filter(Boolean);
      findings.push({
        detectorId: "DET-06",
        severity: "medium",
        subjectRefs: [{ model: "JournalEntry", id: String(je._id) }],
        observed: `Unusual manual journal ${je.header?.name ?? je._id}: ${reasons.join(", ")}`,
        expectedRange: "Weekday business-hour routine postings",
        deviation: reasons.join(" + "),
        historicalBasis: "Journal timing & round-amount behavioral pattern",
        evidence: [{ kind: "document", ref: String(je._id), label: String(je.header?.name ?? je._id) }],
        suggestedChecks: ["Verify supporting voucher for manual journal"],
        suppressionKey: `det06:${String(je._id)}`,
        amountMinor: totalMinor,
      });
    }
  }
  return findings;
}

async function detectDet07SuspenseNonZero(tenantId: string): Promise<DetectorFindingInput[]> {
  const balances = await getAccountBalances(tenantId, { allTime: true, hideZero: true });
  return balances.accounts
    .filter(
      (a) =>
        a.closingMinor !== 0 &&
        (a.accountClass === "suspense" ||
          a.accountClass === "opening_difference" ||
          /suspense|clearing|rounding/i.test(`${a.name ?? ""} ${a.code ?? ""}`)),
    )
    .map((a) => ({
      detectorId: "DET-07",
      severity: "high",
      subjectRefs: [{ model: "Account", id: a.id }],
      observed: `Clearing/Suspense account ${a.code} (${a.name}) has non-zero balance ₹${(Math.abs(a.closingMinor) / 100).toLocaleString("en-IN")}`,
      expectedRange: "0 balance at close",
      deviation: `Uncleared ${a.closingMinor} paise`,
      historicalBasis: "Close gate zero-suspense invariant",
      evidence: [{ kind: "record", ref: a.id, label: `${a.code} ${a.name}` }],
      suggestedChecks: ["Reclassify to proper expense/asset/liability account before period close"],
      suppressionKey: `det07:${a.id}`,
      amountMinor: Math.abs(a.closingMinor),
    }));
}

/** On hand per product, and the kernel's stock value (layers + open work in progress, as INV-8 ties it to the ledger). */
async function kernelStockHealth(tenantId: string) {
  const sum = (field: string) => ({ $group: { _id: null, n: { $sum: field } } });
  const [rows, [layers], [wip]] = await Promise.all([
    kernelStockByWarehouse(tenantId),
    ValuationLayer.aggregate<{ n: number }>([{ $match: { tenantId } }, sum("$valueRemainingMinor")]),
    ManufacturingOrder.aggregate<{ n: number }>([{ $match: { tenantId } }, sum("$costing.wipBalanceMinor")]),
  ]);
  const qty = new Map<string, number>();
  for (const r of rows) qty.set(r._id.product, (qty.get(r._id.product) ?? 0) + r.quantity);
  return { stock: [...qty].map(([_id, n]) => ({ _id, qty: n })), valueMinor: Math.round((layers?.n ?? 0) + (wip?.n ?? 0)) };
}

async function detectDet08StockHealth(tenantId: string): Promise<DetectorFindingInput[]> {
  const kernel = (await isKernelModuleEnabled(tenantId, "inventory")) ? await kernelStockHealth(tenantId) : null;
  const [aggStock, products, accounts] = await Promise.all([
    kernel ? kernel.stock : Stock.aggregate<{ _id: mongoose.Types.ObjectId; qty: number }>([
      { $match: { tenantId } },
      { $group: { _id: "$product", qty: { $sum: { $cond: [{ $eq: ["$type", "out"] }, { $multiply: ["$quantity", -1] }, "$quantity"] } } } },
    ]),
    Product.find({ tenantId }).select("_id header.name tab_general_information.standard_price").lean<Array<Record<string, any>>>(),
    Account.find({ tenantId, $or: [{ controlRole: "INVENTORY" }, { accountClass: "inventory" }] }).select("_id").lean(),
  ]);

  const findings: DetectorFindingInput[] = [];
  const productMap = new Map(products.map((p) => [String(p._id), p]));
  let stockValuationMinor = kernel?.valueMinor ?? 0;

  for (const row of aggStock) {
    const pid = String(row._id);
    const prod = productMap.get(pid);
    const price = Number(prod?.tab_general_information?.standard_price ?? 0);
    if (!kernel) stockValuationMinor += Math.round(row.qty * price * 100);
    if (row.qty < 0) {
      findings.push({
        detectorId: "DET-08",
        severity: "critical",
        subjectRefs: [{ model: "Product", id: pid }],
        observed: `Negative stock on-hand (${row.qty}) for ${prod?.header?.name ?? pid}`,
        expectedRange: "Quantity >= 0",
        deviation: `Below zero by ${Math.abs(row.qty)} unit(s)`,
        historicalBasis: "Physical inventory non-negativity invariant (DET-08)",
        evidence: [{ kind: "record", ref: pid, label: String(prod?.header?.name ?? pid) }],
        suggestedChecks: ["Post missing GRN/receipt or stock adjustment"],
        suppressionKey: `det08:neg:${pid}`,
        escalateAlways: true,
      });
    }
  }

  if (accounts.length > 0 && stockValuationMinor !== 0) {
    const balances = await getAccountBalances(tenantId, { allTime: true, hideZero: false });
    const invAcctSet = new Set(accounts.map((a) => String(a._id)));
    const glMinor = balances.accounts.filter((a) => invAcctSet.has(a.id)).reduce((s, a) => s + a.closingMinor, 0);
    if (Math.abs(stockValuationMinor - glMinor) > 100) {
      findings.push({
        detectorId: "DET-08",
        severity: "high",
        subjectRefs: [{ model: "Account", id: String(accounts[0]._id) }],
        observed: `Stock valuation (₹${(stockValuationMinor / 100).toLocaleString("en-IN")}) diverges from Inventory GL (₹${(glMinor / 100).toLocaleString("en-IN")})`,
        expectedRange: "Subledger valuation == Inventory GL within ₹1",
        deviation: `Gap ${Math.abs(stockValuationMinor - glMinor)} paise (INV-8)`,
        historicalBasis: "Inventory GL tie-out (DET-08 / INV-8)",
        evidence: [{ kind: "record", ref: String(accounts[0]._id), label: "Inventory GL" }],
        suggestedChecks: ["Reconcile unbilled stock receipts and valuation entries"],
        suppressionKey: `det08:gl-tie:${tenantId}`,
        amountMinor: Math.abs(stockValuationMinor - glMinor),
        escalateAlways: true,
      });
    }
  }
  return findings;
}

async function detectDet09MissingRecurringBill(tenantId: string, asOf: Date): Promise<DetectorFindingInput[]> {
  const curY = asOf.getUTCFullYear();
  const curM = asOf.getUTCMonth();
  const bills = await Invoice.find({
    tenantId,
    moveType: "in_invoice",
    state: { $nin: ["cancelled", "rejected"] },
  })
    .select("_id name partnerId vendorId invoiceDate amountTotal currencyId exchangeRate")
    .lean<Array<Record<string, any>>>();

  const byVendor = new Map<string, Array<Record<string, any>>>();
  for (const b of bills) {
    const k = String(b.vendorId ?? b.partnerId ?? "");
    if (!k) continue;
    (byVendor.get(k) ?? byVendor.set(k, []).get(k)!).push(b);
  }

  const findings: DetectorFindingInput[] = [];
  for (const [vendorKey, list] of byVendor.entries()) {
    const prior = list.filter((b) => {
      const d = new Date(b.invoiceDate);
      return d.getUTCFullYear() < curY || (d.getUTCFullYear() === curY && d.getUTCMonth() < curM);
    });
    const priorMonths = new Set(prior.map((b) => new Date(b.invoiceDate).toISOString().slice(0, 7)));
    if (priorMonths.size < 2) continue;
    const hasCurrentMonth = list.some((b) => {
      const d = new Date(b.invoiceDate);
      return d.getUTCFullYear() === curY && d.getUTCMonth() === curM;
    });
    if (hasCurrentMonth) continue;
    const avgDay = Math.round(prior.reduce((s, b) => s + new Date(b.invoiceDate).getUTCDate(), 0) / prior.length);
    if (asOf.getUTCDate() > avgDay) {
      const avgMinor = Math.round(prior.reduce((s, b) => s + inrMinor(b, b.amountTotal), 0) / prior.length);
      findings.push({
        detectorId: "DET-09",
        severity: "medium",
        subjectRefs: [{ model: "Party", id: vendorKey }],
        observed: `Expected recurring bill missing past day ${avgDay} (estimated ₹${(avgMinor / 100).toLocaleString("en-IN")})`,
        expectedRange: `Monthly bill on day ~${avgDay}`,
        deviation: `Delayed by ${asOf.getUTCDate() - avgDay} day(s)`,
        historicalBasis: `${priorMonths.size} prior consecutive months billed`,
        evidence: prior.slice(0, 2).map((b) => ({ kind: "document", ref: String(b._id), label: String(b.name ?? b._id) })),
        suggestedChecks: ["Propose period-end expense accrual"],
        suppressionKey: `det09:${vendorKey}:${curY}-${String(curM + 1).padStart(2, "0")}`,
        amountMinor: avgMinor,
      });
    }
  }
  return findings;
}

async function detectDet10ExpenseStepChange(tenantId: string, asOf: Date): Promise<DetectorFindingInput[]> {
  const curY = asOf.getUTCFullYear();
  const curM = asOf.getUTCMonth() + 1;
  const prevY = curM === 1 ? curY - 1 : curY;
  const prevM = curM === 1 ? 12 : curM - 1;
  const curPeriod = `${curY}-${String(curM).padStart(2, "0")}`;
  const prevPeriod = `${prevY}-${String(prevM).padStart(2, "0")}`;
  const [curBal, prevBal] = await Promise.all([
    getAccountBalances(tenantId, { period: curPeriod, hideZero: true }),
    getAccountBalances(tenantId, { period: prevPeriod, hideZero: true }),
  ]);
  const prevMap = new Map(prevBal.accounts.map((a) => [a.id, a]));
  const findings: DetectorFindingInput[] = [];
  for (const cur of curBal.accounts) {
    if (cur.element !== "EXPENSE" && !/expense|cost/i.test(cur.accountClass ?? "")) continue;
    const prev = prevMap.get(cur.id);
    if (!prev || prev.closingMinor < 100_000) continue; // ignore base < ₹1,000
    const delta = cur.closingMinor - prev.closingMinor;
    if (delta > prev.closingMinor * 0.25) {
      findings.push({
        detectorId: "DET-10",
        severity: "medium",
        subjectRefs: [{ model: "Account", id: cur.id }],
        observed: `${cur.name} stepped up ${Math.round((delta / prev.closingMinor) * 100)}% MoM (₹${(prev.closingMinor / 100).toLocaleString("en-IN")} -> ₹${(cur.closingMinor / 100).toLocaleString("en-IN")})`,
        expectedRange: `Within +/-25% of prior month ₹${(prev.closingMinor / 100).toLocaleString("en-IN")}`,
        deviation: `+₹${(delta / 100).toLocaleString("en-IN")}`,
        historicalBasis: "AI-15 MoM expense ratio check",
        evidence: [{ kind: "record", ref: cur.id, label: `${cur.code} ${cur.name}` }],
        suggestedChecks: ["Inspect top vendor bills driving the step increase"],
        suppressionKey: `det10:${cur.id}:${curY}-${String(curM).padStart(2, "0")}`,
        amountMinor: delta,
      });
    }
  }
  return findings;
}

async function detectDet11CustomerCreditRisk(tenantId: string, asOf: Date): Promise<DetectorFindingInput[]> {
  const overdueCutoff90 = new Date(asOf.getTime() - 90 * 86_400_000);
  const overdue = await Invoice.find({
    tenantId,
    moveType: "out_invoice",
    state: DOCUMENT_STATUS.POSTED,
    amountResidual: { $gt: 0 },
    dueDate: { $lte: overdueCutoff90 },
  })
    .select("_id name partnerId dueDate amountResidual currencyId exchangeRate")
    .lean<Array<Record<string, any>>>();

  return overdue.map((inv) => {
    const days = Math.floor((asOf.getTime() - new Date(inv.dueDate).getTime()) / 86_400_000);
    return {
      detectorId: "DET-11",
      severity: days > 180 ? "critical" : "high",
      subjectRefs: [{ model: "Invoice", id: String(inv._id) }],
      observed: `Customer invoice ${inv.name} overdue ${days} days (₹${(inrMinor(inv, inv.amountResidual) / 100).toLocaleString("en-IN")}); watch for Ind AS 109 ECL`,
      expectedRange: "Collected within 90 days of due date",
      deviation: `Overdue ${days} days`,
      historicalBasis: "§67.18.3 Ind AS 109 overdue watch rule",
      evidence: [{ kind: "document", ref: String(inv._id), label: String(inv.name ?? inv._id) }],
      suggestedChecks: ["Place customer on credit watch", "Review for ECL provision"],
      suppressionKey: `det11:${String(inv._id)}`,
      amountMinor: inrMinor(inv, inv.amountResidual),
    };
  });
}

async function detectDet12StatutoryDueAtRisk(tenantId: string, asOf: Date): Promise<DetectorFindingInput[]> {
  const atRisk = await findComplianceObligationsAtRisk(tenantId, asOf, 3);
  return atRisk.map((ob) => ({
    detectorId: "DET-12",
    severity: "critical",
    subjectRefs: [{ model: "ComplianceCalendarEntry", id: String(ob._id) }],
    observed: `Statutory due date at risk: ${ob.returnType} (${ob.periodKey}) due ${new Date(ob.dueDate).toISOString().slice(0, 10)} and not yet ready`,
    expectedRange: "Return working marked ready >= 3 days before due date",
    deviation: `Status=${ob.status} within 3-day horizon`,
    historicalBasis: ob.sectionOrRule,
    evidence: [{ kind: "record", ref: String(ob._id), label: `${ob.returnType} ${ob.periodKey}` }],
    suggestedChecks: ["Prepare statutory working papers", "Escalate to tax owner for approval & filing"],
    suppressionKey: `det12:${ob.obligationKey}:${ob.periodKey}`,
    escalateAlways: true,
  }));
}

async function detectDet13InvariantsBroken(tenantId: string): Promise<DetectorFindingInput[]> {
  const [base, ext] = await Promise.all([checkLedgerInvariants(tenantId), checkExtendedInvariants(tenantId)]);
  const broken: string[] = [];
  if (!base.inv1.ok) broken.push(`INV-1 (unbalanced: ${base.inv1.unbalancedEntries.length})`);
  if (!base.inv2.ok) broken.push("INV-2 (A != L + E)");
  if (!base.inv3.ok) broken.push("INV-3 (journals != lines != balances)");
  if (!ext.inv4.ok) broken.push(`INV-4 (AR/AP tie-out diff)`);
  if (!ext.inv6.ok) broken.push(`INV-6 (non-posting accounts: ${ext.inv6.badEntryIds.length})`);
  if (!ext.inv7.ok) broken.push("INV-7 (GST ledger != invoice tax)");
  if (!ext.inv10.ok) broken.push(`INV-10 (bank GL vs statement: ${ext.inv10.mismatches.length})`);
  if (broken.length === 0) return [];
  return [
    {
      detectorId: "DET-13",
      severity: "critical",
      subjectRefs: [{ model: "Tenant", id: tenantId }],
      observed: `Books health invariants failed: ${broken.join("; ")}`,
      expectedRange: "INV-1..INV-10 all green",
      deviation: broken.join(", "),
      historicalBasis: "Continuous books-health invariant check (DET-13)",
      evidence: [{ kind: "record", ref: tenantId, label: "Ledger Invariants" }],
      suggestedChecks: ["Inspect broken invariant details", "Re-enable posting agents only after green verification"],
      suppressionKey: `det13:${tenantId}`,
      escalateAlways: true,
    },
  ];
}

export interface RunDetectorsOptions {
  asOf?: Date;
  only?: DetectorId[];
}

export async function runProactiveDetectors(
  tenantId: string,
  options: RunDetectorsOptions = {},
): Promise<DetectorSweepReport> {
  await connectDB();
  const asOf = options.asOf ?? new Date();
  const runObjectId = new mongoose.Types.ObjectId();
  const targets: DetectorId[] = options.only ?? [...ALL_DETECTOR_IDS];

  const skippedDetectors: Array<{ detectorId: string; reason: string }> = [];
  const rawFindings: DetectorFindingInput[] = [];

  for (const id of targets) {
    const killed = await isKilled(tenantId, { detectorId: id });
    if (killed.killed) {
      skippedDetectors.push({ detectorId: id, reason: `kill_switch:${killed.scope}` });
      continue;
    }
    const vis = await isDetectorVisible(tenantId, id);
    if (vis.autoDisabled) {
      skippedDetectors.push({ detectorId: id, reason: "auto_disabled_low_precision" });
      continue;
    }
    switch (id) {
      case "DET-01":
        rawFindings.push(...(await detectDet01DuplicateBills(tenantId)));
        break;
      case "DET-02":
        rawFindings.push(...(await detectDet02BankDetailChange(tenantId, asOf)));
        break;
      case "DET-03":
        rawFindings.push(...(await detectDet03MissingTds(tenantId)));
        break;
      case "DET-04":
        rawFindings.push(...(await detectDet04GstMismatch(tenantId)));
        break;
      case "DET-05":
        rawFindings.push(...(await detectDet05MsmeOverdue(tenantId, asOf)));
        break;
      case "DET-06":
        rawFindings.push(...(await detectDet06UnusualManualJournal(tenantId, asOf)));
        break;
      case "DET-07":
        rawFindings.push(...(await detectDet07SuspenseNonZero(tenantId)));
        break;
      case "DET-08":
        rawFindings.push(...(await detectDet08StockHealth(tenantId)));
        break;
      case "DET-09":
        rawFindings.push(...(await detectDet09MissingRecurringBill(tenantId, asOf)));
        break;
      case "DET-10":
        rawFindings.push(...(await detectDet10ExpenseStepChange(tenantId, asOf)));
        break;
      case "DET-11":
        rawFindings.push(...(await detectDet11CustomerCreditRisk(tenantId, asOf)));
        break;
      case "DET-12":
        rawFindings.push(...(await detectDet12StatutoryDueAtRisk(tenantId, asOf)));
        break;
      case "DET-13":
        rawFindings.push(...(await detectDet13InvariantsBroken(tenantId)));
        break;
    }
  }

  let trippedPostingKillSwitch = false;
  const findings: PersistedDetectorFinding[] = [];
  let visibleCount = 0;
  let silentCount = 0;

  for (const f of rawFindings) {
    const vis = await isDetectorVisible(tenantId, f.detectorId);
    const silent = !vis.visible;
    const anomaly = await AiAnomaly.create({
      tenantId,
      detectorId: f.detectorId,
      runId: runObjectId,
      severity: f.severity,
      subjectRefs: f.subjectRefs,
      observed: f.observed,
      expectedRange: f.expectedRange,
      deviation: f.deviation,
      historicalBasis: f.historicalBasis,
      evidence: f.evidence,
      suggestedChecks: f.suggestedChecks,
      suppressionKey: f.suppressionKey,
      silent,
      status: AI_ANOMALY_STATUS.OPEN,
    });

    await AiDetectorHealth.findOneAndUpdate(
      { tenantId, detectorId: f.detectorId },
      { $inc: { raised: 1 } },
      { upsert: true, new: true },
    );

    let attentionItemId: string | undefined;
    if (!silent) {
      visibleCount += 1;
      const attn = await raiseAttention({
        tenantId,
        agentId: "books-health",
        kind: "anomaly",
        dedupeKey: f.suppressionKey,
        title: `[${f.detectorId}] ${f.observed.slice(0, 110)}`,
        why: f.deviation,
        subject: {
          type: f.subjectRefs[0]?.model ?? "tenant",
          id: f.subjectRefs[0]?.id ?? tenantId,
          label: f.detectorId,
        },
        severity: f.severity === "critical" ? "critical" : f.severity === "high" ? "warn" : "info",
        amountMinor: f.amountMinor,
        evidence: f.evidence.map((e) => ({ label: e.label, ref: e.ref })),
      });
      attentionItemId = String((attn as any)._id);
    } else {
      silentCount += 1;
    }

    if (f.detectorId === "DET-13") {
      await flipKillSwitch({
        tenantId,
        scope: "tenant",
        targetKey: "posting_agents",
        active: true,
        automaticTrip: true,
        reason: f.observed,
        actor: { kind: "agent", id: "books-health", name: "DET-13 Books Health" },
      });
      trippedPostingKillSwitch = true;
    }

    findings.push({
      ...f,
      anomalyId: String(anomaly._id),
      silent,
      attentionItemId,
    });
  }

  // DET-03 / DET-09 optional proactive safe proposals (only when posting agents aren't killed)
  if (!trippedPostingKillSwitch) {
    const kPosting = await isKilled(tenantId, { isPosting: true, agentId: "tax-agent" });
    if (!kPosting.killed) {
      for (const f of findings) {
        if (f.detectorId === "DET-09" && !f.silent && f.amountMinor && f.amountMinor > 0) {
          await propose({
            tenantId,
            agentId: "expense-agent",
            kind: "schedule",
            params: { docType: "accrual", docId: f.subjectRefs[0]?.id ?? tenantId, fields: { note: f.observed } },
            subject: { type: "vendor", id: f.subjectRefs[0]?.id ?? tenantId, label: f.detectorId },
            preview: { summary: `Accrue missing recurring bill (${f.suppressionKey})`, reason: f.observed },
            amountMinor: f.amountMinor,
          }).catch(() => undefined);
        }
      }
    }
  }

  // Auto-resolve any previous critical priority items if DET-13 is clean in full sweep
  if (targets.includes("DET-13") && !findings.some((f) => f.detectorId === "DET-13")) {
    await AiAttentionItem.updateMany(
      { tenantId, dedupeKey: `books-health:det13:${tenantId}`, status: AI_ATTENTION_STATUS.OPEN },
      { $set: { state: "done", status: AI_ATTENTION_STATUS.RESOLVED, resolvedAt: asOf } },
    );
  }

  return {
    tenantId,
    runId: String(runObjectId),
    asOf: asOf.toISOString(),
    detectorsEvaluated: targets.length - skippedDetectors.length,
    skippedDetectors,
    findings,
    visibleCount,
    silentCount,
    trippedPostingKillSwitch,
  };
}
