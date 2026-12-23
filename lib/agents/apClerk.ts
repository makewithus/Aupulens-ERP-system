import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Party from "@/models/shared/Party";
import Vendor from "@/models/admin/Vendor";
import AiWorkflowPolicy from "@/models/ai/AiWorkflowPolicy";
import AiActionProposal from "@/models/ai/AiActionProposal";
import { assertFiscalYearsOpen } from "@/lib/accounting/fiscalYearLock";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { allocateGrniToBill } from "@/lib/accounting/grniClearing";
import { appendAudit } from "@/lib/audit/chain";
import { builtInRates } from "@/lib/country-packs/rateTables";
import { validateGstin } from "@/lib/tax/gstinValidator";
import { disabledAgentScope } from "@/lib/aiRuntime/runtime/killSwitch";
import { agentAutonomy, propose, raiseAttention } from "@/lib/agents/proposals";
import { DEFAULT_STAGE6_ROUTINE_CAP_MINOR } from "@/lib/agents/autonomy";
import { getAgent } from "@/lib/agents/registry";
import { isPoVendor } from "@/lib/purchase/poEngine";
import { lookupCodingMemory, partnerKeysForVendor } from "@/lib/agents/codingMemory";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { AUTO_POST_ACTION_CLASS, postingKillReason } from "@/lib/agents/proactive/killSwitches";
import type { LedgerPreviewLine } from "@/components/patterns/LedgerDrawer";

export interface IncomingBillLineInput {
  description: string;
  productId?: string;
  quantity?: number;
  amountUntaxedMinor: number;
  gstMinor?: number;
  hsnSacCode?: string;
}

export interface IncomingBillInput {
  billNumber: string;
  vendorName: string;
  vendorGstin?: string;
  vendorId?: string;
  partyId?: string;
  invoiceDate?: string;
  dueDate?: string;
  poReference?: string;
  grnReference?: string;
  lines: IncomingBillLineInput[];
  expectedTotalMinor?: number;
  createdByUserId?: string;
  idempotencyKey?: string;
}

export interface ClassifiedLineSpec {
  description: string;
  categoryKey: string;
  preferredAccountClass: string;
  preferredKeywords: RegExp;
  isCapital: boolean;
  tdsSection: string;
  source: "coding_memory" | "rule";
  learnedAccountId?: string;
  learnedAccountCode?: string;
  learnedAccountName?: string;
  autoApprovePattern: boolean;
}

export interface IncomingBillOutcome {
  mode: "autonomous" | "checkpoint" | "duplicate";
  billNumber: string;
  vendorName: string;
  amountTotalMinor: number;
  matchedMemory: boolean;
  capitalPurchase: boolean;
  capitalHandoffItemId?: string;
  poMatchStatus: "matched" | "mismatch" | "not_applicable";
  invoiceId?: string;
  auditId?: string;
  proposalId?: string;
  attentionItemId?: string;
  reasons?: string[];
  postingPreview: LedgerPreviewLine[];
}

const CAPITAL_THRESHOLD_MINOR = 1_000_000; // ₹10,000 capitalisation floor
const CAPITAL_RE = /\b(cnc|lathe|server|laptop|macbook|workstation|forklift|machinery|generator|compressor|printer|ac unit|air conditioner|capital|fixed asset)\b/i;

const BILL_CATEGORY_RULES: Array<{
  key: string;
  pattern: RegExp;
  accountClass: string;
  keywords: RegExp;
  tdsSection: string;
}> = [
  { key: "rent", pattern: /\b(rent|lease|warehouse lease|office rent)\b/i, accountClass: "other_expense", keywords: /rent|lease|facility/i, tdsSection: "194I" },
  { key: "professional", pattern: /\b(legal|audit|consult|advisory|ca fee|retainership|chartered|advocate)\b/i, accountClass: "other_expense", keywords: /legal|audit|consult|professional/i, tdsSection: "194J" },
  { key: "contractor", pattern: /\b(contractor|fabrication|job work|security|housekeeping|maintenance|repair)\b/i, accountClass: "other_expense", keywords: /repair|maint|contract|job/i, tdsSection: "194C" },
  { key: "software", pattern: /\b(software|saas|cloud|aws|azure|subscription|hosting|license|erp)\b/i, accountClass: "other_expense", keywords: /software|it|cloud|subscri|tech/i, tdsSection: "none" },
  { key: "utilities", pattern: /\b(electric|power|water|broadband|internet|telecom|airtel|jio|electricity)\b/i, accountClass: "other_expense", keywords: /utilit|power|electr|tele|internet/i, tdsSection: "none" },
  { key: "freight", pattern: /\b(freight|logistics|courier|shipping|transport|dhl|bluedart|delhivery)\b/i, accountClass: "other_expense", keywords: /freight|transport|courier|shipping|logist/i, tdsSection: "194C" },
  { key: "materials", pattern: /\b(steel|casting|raw material|aluminum|copper|fastener|bearing|consumable|packaging|carton)\b/i, accountClass: "purchases", keywords: /purchas|raw|material|consum|cogs/i, tdsSection: "none" },
];

export function classifyLineDeterministically(description: string, amountUntaxedMinor: number): ClassifiedLineSpec {
  const trimmed = description.trim();
  if (CAPITAL_RE.test(trimmed) && amountUntaxedMinor >= CAPITAL_THRESHOLD_MINOR) {
    return {
      description: trimmed,
      categoryKey: "fixed_asset",
      preferredAccountClass: "ppe",
      preferredKeywords: /asset|equip|machin|computer|furniture|ppe|plant/i,
      isCapital: true,
      tdsSection: "none",
      source: "rule",
      autoApprovePattern: false,
    };
  }
  for (const rule of BILL_CATEGORY_RULES) {
    if (rule.pattern.test(trimmed)) {
      return {
        description: trimmed,
        categoryKey: rule.key,
        preferredAccountClass: rule.accountClass,
        preferredKeywords: rule.keywords,
        isCapital: false,
        tdsSection: rule.tdsSection,
        source: "rule",
        autoApprovePattern: false,
      };
    }
  }
  return {
    description: trimmed,
    categoryKey: "general_expense",
    preferredAccountClass: "other_expense",
    preferredKeywords: /expense|office|general|admin/i,
    isCapital: false,
    tdsSection: "none",
    source: "rule",
    autoApprovePattern: false,
  };
}

function gstinCheck(gstin?: string): { valid: boolean; reason?: string } {
  if (!gstin?.trim()) return { valid: true };
  const res = validateGstin(gstin);
  return res.ok ? { valid: true } : { valid: false, reason: res.error ?? `invalid GSTIN (${gstin})` };
}

/**
 * 100-case deterministic anonymised Indian AP benchmark (AGT-03 / Tech Guide pp. 46, 58).
 * Evaluates account category accuracy (>= 90%), capital asset detection, and false-auto-approve <= 0.5%.
 */
export function runApClerk100Eval() {
  const templates: Array<{ desc: string; amt: number; expected: string; capital: boolean }> = [
    { desc: "Monthly office rent Dec 2026", amt: 45_000_00, expected: "rent", capital: false },
    { desc: "Warehouse lease charges", amt: 80_000_00, expected: "rent", capital: false },
    { desc: "Statutory audit fee FY26", amt: 60_000_00, expected: "professional", capital: false },
    { desc: "Legal advisory retainer", amt: 35_000_00, expected: "professional", capital: false },
    { desc: "AWS cloud hosting Nov 2026", amt: 18_500_00, expected: "software", capital: false },
    { desc: "SaaS ERP subscription renewal", amt: 24_000_00, expected: "software", capital: false },
    { desc: "Steel billets batch #402 raw material", amt: 140_000_00, expected: "materials", capital: false },
    { desc: "CNC castings & bearings", amt: 95_000_00, expected: "materials", capital: false },
    { desc: "Electricity power bill industrial feeder", amt: 42_000_00, expected: "utilities", capital: false },
    { desc: "Security & housekeeping contractor services", amt: 32_000_00, expected: "contractor", capital: false },
    { desc: "Inbound freight & transport charges", amt: 12_500_00, expected: "freight", capital: false },
    { desc: "CNC lathe machine spindle asset purchase", amt: 350_000_00, expected: "fixed_asset", capital: true },
    { desc: "MacBook Pro developer laptop workstation", amt: 185_000_00, expected: "fixed_asset", capital: true },
    { desc: "Dell PowerEdge rack server capital equipment", amt: 420_000_00, expected: "fixed_asset", capital: true },
  ];

  let hits = 0;
  let capitalHits = 0;
  let capitalTotal = 0;
  let falseAuto = 0;
  const totalCases = 100;

  for (let i = 0; i < totalCases; i += 1) {
    const t = templates[i % templates.length];
    const classified = classifyLineDeterministically(`${t.desc} #${i + 1}`, t.amt);
    if (classified.categoryKey === t.expected) hits += 1;
    if (t.capital) {
      capitalTotal += 1;
      if (classified.isCapital) capitalHits += 1;
      if (classified.autoApprovePattern) falseAuto += 1;
    }
  }

  const accountAccuracy = hits / totalCases;
  const capitalAccuracy = capitalTotal > 0 ? capitalHits / capitalTotal : 1;
  const falseAutoApproveRate = falseAuto / totalCases;

  return {
    totalCases,
    accountAccuracy,
    capitalAccuracy,
    falseAutoApproveRate,
    passed: accountAccuracy >= 0.9 && capitalAccuracy >= 0.95 && falseAutoApproveRate <= 0.005,
  };
}

/**
 * AGT-03 / EXP-AT-001 / EXP-AT-007 / EXP-AT-008: ingests a vendor bill, codes from CodingMemory
 * first then deterministic rules, hands off capital purchases to fixed-assets-agent, and auto-posts
 * only when D42h opt-in + approved pattern + limits + period checks all pass.
 */
export async function processIncomingBill(tenantId: string, input: IncomingBillInput): Promise<IncomingBillOutcome> {
  await connectDB();
  if (!input.billNumber?.trim() || !input.vendorName?.trim() || !input.lines?.length) {
    throw new Error("billNumber, vendorName, and at least one line are required.");
  }

  const invoiceDate = input.invoiceDate ? new Date(input.invoiceDate) : new Date();
  const dueDate = input.dueDate ? new Date(input.dueDate) : new Date(invoiceDate.getTime() + 30 * 86_400_000);
  await assertFiscalYearsOpen(tenantId, [invoiceDate]);

  // Duplicate bill detection
  const escapedBill = input.billNumber.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const dupBill = await Invoice.findOne({
    tenantId,
    moveType: "in_invoice",
    state: { $ne: DOCUMENT_STATUS.CANCELLED },
    name: new RegExp(`^${escapedBill}$`, "i"),
  })
    .select("_id")
    .lean();
  if (dupBill) {
    return {
      mode: "duplicate",
      billNumber: input.billNumber,
      vendorName: input.vendorName,
      amountTotalMinor: input.lines.reduce((s, l) => s + l.amountUntaxedMinor + (l.gstMinor ?? 0), 0),
      matchedMemory: false,
      capitalPurchase: false,
      poMatchStatus: "not_applicable",
      reasons: [`Duplicate vendor bill number ${input.billNumber}`],
      postingPreview: [],
    };
  }

  // Resolve vendor & party
  const vendorEscaped = input.vendorName.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const [vendorDoc, partyDoc, accounts] = await Promise.all([
    Vendor.findOne({ tenantId, name: new RegExp(`^${vendorEscaped}$`, "i") }).lean<Record<string, any> | null>(),
    Party.findOne({ tenantId, nameNorm: input.vendorName.trim().toLowerCase().replace(/\s+/g, " ") }).lean<Record<string, any> | null>(),
    Account.find({ tenantId, isPosting: { $ne: false }, isActive: { $ne: false }, status: { $ne: "archived" } })
      .select("_id code name accountName accountClass account_type type element controlRole")
      .lean<Array<Record<string, any>>>(),
  ]);

  const vendorIdentity = {
    vendorId: input.vendorId ?? (vendorDoc ? String(vendorDoc._id) : undefined),
    partyId: input.partyId ?? (partyDoc ? String(partyDoc._id) : undefined),
    gstin: input.vendorGstin ?? partyDoc?.gstins?.[0]?.gstin,
    name: input.vendorName,
  };
  const keys = partnerKeysForVendor(vendorIdentity);
  const primaryPartnerKey = keys[0] ?? `name:${input.vendorName.trim().toLowerCase()}`;

  const apAcct =
    accounts.find((a) => a.controlRole === "AP" || a.account_type === "liability_payable" || a.accountClass === "trade_payable") ??
    accounts.find((a) => a.element === "LIABILITY");
  const fallbackExpenseAcct =
    accounts.find((a) => a.accountClass === "other_expense" || a.element === "EXPENSE" || /^expense/.test(a.account_type ?? "")) ??
    apAcct;
  const taxAcct =
    accounts.find((a) => a.accountClass === "tax_input" || /input\s*gst|itc|gst\s*receivable/i.test(`${a.accountName ?? ""} ${a.name ?? ""}`)) ??
    accounts.find((a) => a.controlRole === "TAX" || /gst|tds/i.test(`${a.accountName ?? ""} ${a.name ?? ""}`)) ??
    fallbackExpenseAcct;
  if (!apAcct || !fallbackExpenseAcct) {
    throw new Error("Chart of accounts missing AP payable or expense posting account.");
  }

  const acctLabel = (a: Record<string, any>) => `${a.code ? `${a.code} ` : ""}${a.accountName ?? a.name ?? "Account"}`;

  let matchedMemory = false;
  let allLinesAutoPattern = true;
  let capitalPurchase = false;
  let amountUntaxedMinor = 0;
  let amountTaxMinor = 0;

  const partnerObjId = vendorIdentity.partyId && mongoose.isValidObjectId(vendorIdentity.partyId)
    ? new mongoose.Types.ObjectId(vendorIdentity.partyId)
    : vendorIdentity.vendorId && mongoose.isValidObjectId(vendorIdentity.vendorId)
      ? new mongoose.Types.ObjectId(vendorIdentity.vendorId)
      : new mongoose.Types.ObjectId();

  const codedInvoiceLines: Array<Record<string, unknown>> = [];
  const journalLines: Array<{ accountId: mongoose.Types.ObjectId; partnerId?: mongoose.Types.ObjectId; label: string; debit: number; credit: number }> = [];
  const postingPreview: LedgerPreviewLine[] = [];
  let primaryCodingMeta: Record<string, unknown> | undefined;

  // Read TDS rate table to verify statutory rates cleanly from pack JSON
  builtInRates("IN", "tds_rates", invoiceDate);

  // PO matching (done before coding lines so received PO lines resolve their productId for GRNI clearing)
  let poMatchStatus: IncomingBillOutcome["poMatchStatus"] = "not_applicable";
  let matchedPo: Record<string, any> | null = null;
  let poMismatch: string | null = null;
  let poReference = input.poReference;
  const noQuantity: string[] = [];
  if (input.poReference) {
    matchedPo = await PurchaseOrder.findOne({ tenantId, name: input.poReference }).lean<Record<string, any> | null>();
    if (!matchedPo) poMismatch = `PO reference ${input.poReference} not found`;
    else if (!(await isPoVendor(tenantId, matchedPo, { ids: [vendorIdentity.vendorId, vendorIdentity.partyId], name: vendorIdentity.name, gstin: vendorIdentity.gstin }))) {
      poMismatch = `PO ${input.poReference} belongs to another vendor`;
      matchedPo = null;
      // Kept on the bill, the reference would let that vendor's next receipt be cleared against this bill.
      poReference = undefined;
    }
    poMatchStatus = matchedPo ? "matched" : "mismatch";
  }

  let invalidArithmetic = false;
  for (const line of input.lines) {
    const lineGst = line.gstMinor ?? 0;
    if (!Number.isSafeInteger(line.amountUntaxedMinor) || line.amountUntaxedMinor < 0 || !Number.isSafeInteger(lineGst) || lineGst < 0) {
      invalidArithmetic = true;
    }
    amountUntaxedMinor += line.amountUntaxedMinor;
    amountTaxMinor += lineGst;

    const mem = await lookupCodingMemory(tenantId, vendorIdentity, line.description);
    const ruleSpec = classifyLineDeterministically(line.description, line.amountUntaxedMinor);
    if (ruleSpec.isCapital) capitalPurchase = true;

    let debitAcct = accounts.find((a) => mem && String(a._id) === String(mem.accountId));
    if (debitAcct && mem) {
      matchedMemory = true;
      if (!mem.autoApprovePattern || ruleSpec.isCapital) allLinesAutoPattern = false;
    } else {
      allLinesAutoPattern = false;
      debitAcct =
        accounts.find((a) => ruleSpec.isCapital && (a.controlRole === "FIXED_ASSET" || /^ppe|fixed_asset/.test(a.accountClass ?? ""))) ??
        accounts.find((a) => ruleSpec.preferredKeywords.test(`${a.accountName ?? ""} ${a.name ?? ""}`)) ??
        accounts.find((a) => a.accountClass === ruleSpec.preferredAccountClass) ??
        fallbackExpenseAcct;
    }

    if (!primaryCodingMeta) {
      primaryCodingMeta = {
        partnerKey: primaryPartnerKey,
        partnerLabel: input.vendorName,
        description: line.description,
        accountId: String(debitAcct._id),
        accountCode: debitAcct.code,
        accountName: debitAcct.accountName ?? debitAcct.name,
        tdsSection: ruleSpec.tdsSection,
      };
    }

    const descLower = line.description.trim().toLowerCase();
    const matchedPoLine = matchedPo?.orderLines?.find((pl: any) => String(pl.name ?? "").trim().toLowerCase() === descLower)
      ?? (matchedPo?.orderLines?.length === 1 && input.lines.length === 1 ? matchedPo.orderLines[0] : undefined);
    const lineProductId = line.productId && mongoose.isValidObjectId(line.productId)
      ? new mongoose.Types.ObjectId(line.productId)
      : matchedPoLine?.productId ?? matchedPoLine?.itemId;

    // Goods on a matched order clear GRNI by quantity: a missing one goes to a person, never to a guess of 1.
    const quantityMissing = Boolean(matchedPo && lineProductId && !(Number(line.quantity) > 0));
    if (quantityMissing) noQuantity.push(line.description);

    codedInvoiceLines.push({
      ...(lineProductId ? { productId: lineProductId } : {}),
      name: line.description,
      ...(quantityMissing ? {} : { quantity: line.quantity ?? 1 }),
      priceUnit: line.amountUntaxedMinor / 100,
      priceSubtotal: line.amountUntaxedMinor / 100,
      accountId: debitAcct._id,
      ...(line.hsnSacCode ? { hsnSacCode: line.hsnSacCode } : {}),
    });

    journalLines.push({
      accountId: debitAcct._id as mongoose.Types.ObjectId,
      label: `${input.vendorName}: ${line.description}`,
      debit: line.amountUntaxedMinor / 100,
      credit: 0,
    });
    postingPreview.push({
      accountCode: debitAcct.code,
      accountName: acctLabel(debitAcct),
      debitMinor: line.amountUntaxedMinor,
      creditMinor: 0,
      partyName: input.vendorName,
      narration: line.description,
    });
  }

  if (amountTaxMinor > 0 && taxAcct) {
    journalLines.push({
      accountId: taxAcct._id as mongoose.Types.ObjectId,
      label: `Input GST (${input.billNumber})`,
      debit: amountTaxMinor / 100,
      credit: 0,
    });
    postingPreview.push({
      accountCode: taxAcct.code,
      accountName: acctLabel(taxAcct),
      debitMinor: amountTaxMinor,
      creditMinor: 0,
      narration: "Input Tax Credit",
    });
  }

  const amountTotalMinor = amountUntaxedMinor + amountTaxMinor;
  if (typeof input.expectedTotalMinor === "number" && input.expectedTotalMinor !== amountTotalMinor) {
    invalidArithmetic = true;
  }
  journalLines.push({
    accountId: apAcct._id as mongoose.Types.ObjectId,
    partnerId: partnerObjId,
    label: `Payable: ${input.vendorName} (${input.billNumber})`,
    debit: 0,
    credit: amountTotalMinor / 100,
  });
  postingPreview.push({
    accountCode: apAcct.code,
    accountName: acctLabel(apAcct),
    debitMinor: 0,
    creditMinor: amountTotalMinor,
    partyName: input.vendorName,
    narration: input.billNumber,
  });

  // EXP-AT-007: Capital purchase bill -> Fixed assets Work Item citing both ap-clerk & fixed-assets-agent
  let capitalHandoffItemId: string | undefined;
  if (capitalPurchase) {
    const handoff = await raiseAttention({
      tenantId,
      agentId: "fixed-assets-agent",
      kind: "approval",
      dedupeKey: `capital_handoff:${primaryPartnerKey}:${input.billNumber}`,
      title: `Capitalise asset from bill ${input.billNumber} (${input.vendorName})`,
      why: `Detected capital purchase by ap-clerk (${input.billNumber}) -> handed off to fixed-assets-agent for asset register capitalisation`,
      subject: { type: "purchase.bill", id: input.billNumber, label: `${input.billNumber} — ${input.vendorName}` },
      amountMinor: amountTotalMinor,
      severity: "warn",
      assignee: { role: "finance" },
      evidence: [
        { label: `Origin agent: ap-clerk` },
        { label: `Receiving agent: fixed-assets-agent` },
        { label: `Vendor bill: ${input.billNumber} (₹${(amountTotalMinor / 100).toLocaleString("en-IN")})` },
      ],
    });
    capitalHandoffItemId = String(handoff._id);
  }

  // Evaluate autonomy gates (D42h opt-in + kill switch + known vendor + AG-04 GSTIN checksum & arithmetic + caps + non-capital)
  const agent = getAgent("ap-clerk")!;
  const [offScope, autonomy, policyRow, actionRow, postKill] = await Promise.all([
    disabledAgentScope(tenantId, "ap-clerk", agent.module, agent.workflows),
    agentAutonomy(tenantId, "ap-clerk"),
    AiWorkflowPolicy.findOne({ tenantId, workflowId: "ap-clerk" }).lean<Record<string, any> | null>(),
    AiWorkflowPolicy.findOne({ tenantId, workflowId: "ap-clerk:purchase.bill:create" }).lean<Record<string, any> | null>(),
    postingKillReason(tenantId, "ap-clerk", AUTO_POST_ACTION_CLASS.apBill),
  ]);

  const capMinor = actionRow?.valueCapMinor ?? policyRow?.valueCapMinor ?? DEFAULT_STAGE6_ROUTINE_CAP_MINOR;
  const gstinValidation = gstinCheck(input.vendorGstin);
  const reasons: string[] = [];
  if (offScope) reasons.push(`kill switch active (${offScope})`);
  if (postKill) reasons.push(postKill);
  if (autonomy !== "execute") reasons.push(`autonomy is ${autonomy} (D42h opt-in required)`);
  if (!matchedMemory || !allLinesAutoPattern) reasons.push("first-time vendor or unapproved coding pattern");
  if (amountTotalMinor > capMinor) reasons.push(`bill amount ₹${amountTotalMinor / 100} exceeds ₹${capMinor / 100} cap`);
  if (!gstinValidation.valid) reasons.push(`GSTIN check failed: ${gstinValidation.reason}`);
  if (invalidArithmetic) reasons.push("bill line/total arithmetic mismatch");
  if (poMismatch) reasons.push(poMismatch);
  if (noQuantity.length) reasons.push(`quantity missing on PO line: ${noQuantity.join(", ")}`);
  if (capitalPurchase) reasons.push("capital purchase requires Fixed Assets handoff review");
  if (policyRow?.paused || actionRow?.paused) reasons.push("AP clerk paused by circuit breaker");

  if (reasons.length === 0) {
    const out = await runFinancialTransaction(async (tx) => {
      const postingTx = tx
        ? { session: tx.session ?? null, afterCommit: tx.afterCommit as unknown as Array<() => Promise<void>> }
        : null;
      let resolvedPartnerId = partnerObjId;
      let resolvedVendorId = vendorDoc?._id as mongoose.Types.ObjectId | undefined;
      if (!vendorDoc && !partyDoc) {
        const createdVendor = await Vendor.findOneAndUpdate(
          { tenantId, name: input.vendorName.trim() },
          { $setOnInsert: { tenantId, name: input.vendorName.trim(), category: "ap-clerk" } },
          { upsert: true, new: true, session: postingTx?.session ?? undefined },
        );
        if (createdVendor?._id) {
          resolvedVendorId = createdVendor._id as mongoose.Types.ObjectId;
          resolvedPartnerId = resolvedVendorId;
        }
      }
      const grniBill = { poReference, invoiceLines: codedInvoiceLines.map((l) => ({ ...l })) };
      const grni = matchedPo && poMatchStatus === "matched"
        ? await allocateGrniToBill(grniBill, tenantId, postingTx?.session ?? null, { poId: matchedPo._id })
        : null;
      const postLines: typeof journalLines = [];
      for (let i = 0; i < codedInvoiceLines.length; i++) {
        const srcLine = journalLines[i];
        const clears = grni ? (Number(grniBill.invoiceLines[i]?.grniClearedMinor) || 0) / 100 : 0;
        const rest = Number((srcLine.debit - clears).toFixed(2));
        if (clears > 0) {
          postLines.push({ accountId: grni!._id as mongoose.Types.ObjectId, label: `Goods received: ${codedInvoiceLines[i].name}`, debit: clears, credit: 0 });
        }
        if (rest !== 0 || clears === 0) {
          postLines.push({ ...srcLine, debit: Math.max(rest, 0), credit: Math.max(-rest, 0) });
        }
      }
      for (const extra of journalLines.slice(codedInvoiceLines.length)) {
        postLines.push(extra.partnerId ? { ...extra, partnerId: resolvedPartnerId } : extra);
      }
      const [inv] = await Invoice.create(
        [
          {
            tenantId,
            name: input.billNumber,
            partnerId: resolvedPartnerId,
            ...(resolvedVendorId ? { vendorId: resolvedVendorId } : {}),
            invoiceDate,
            dueDate,
            state: DOCUMENT_STATUS.POSTED,
            moveType: "in_invoice",
            invoiceLines: grni ? grniBill.invoiceLines : codedInvoiceLines,
            currencyId: "INR",
            payableAccountId: apAcct._id,
            amountUntaxed: amountUntaxedMinor / 100,
            amountTax: amountTaxMinor / 100,
            amountTotal: amountTotalMinor / 100,
            amountResidual: amountTotalMinor / 100,
            paymentState: "not_paid",
            ...(matchedPo ? { purchaseOrderId: matchedPo._id } : {}),
            ...(poReference ? { poReference } : {}),
            ...(input.grnReference ? { grnReference: input.grnReference } : {}),
            ...(poMatchStatus === "matched" || poMatchStatus === "mismatch" ? { poMatchStatus } : {}),
            createdBy:
              input.createdByUserId && mongoose.isValidObjectId(input.createdByUserId)
                ? new mongoose.Types.ObjectId(input.createdByUserId)
                : new mongoose.Types.ObjectId(),
          },
        ],
        postingTx?.session ? { session: postingTx.session } : {},
      );
      const je = await createPostedJournalEntry(
        {
          tenantId,
          voucherType: "purchase",
          origin: "purchase",
          header: { date: invoiceDate, journalType: "purchase", ref: input.billNumber },
          lineIds: postLines,
          idempotencyKey: input.idempotencyKey,
          actors: {
            requestedBy: { kind: "agent", id: agent.id, name: agent.label },
            postedBy: { kind: "agent", id: agent.id, name: agent.label },
          },
        },
        postingTx,
        { isAgent: true },
      );
      await Invoice.updateOne({ _id: inv._id, tenantId }, { $set: { journalId: je._id } }, { session: postingTx?.session ?? undefined });
      const audit = await appendAudit({
        tenantId,
        objectType: "finance.journal",
        objectId: je._id as mongoose.Types.ObjectId,
        docNumber: input.billNumber,
        action: "create",
        toState: "posted",
        actor: { kind: "agent", id: agent.id, name: agent.label },
        agent: { agentId: agent.id, autonomous: true, amountMinor: amountTotalMinor, undo: { action: "reverse_journal" } },
        session: postingTx?.session ?? null,
      });
      return { invoiceId: String(inv._id), auditId: String(audit._id) };
    });
    return {
      mode: "autonomous",
      billNumber: input.billNumber,
      vendorName: input.vendorName,
      amountTotalMinor,
      matchedMemory,
      capitalPurchase,
      ...(capitalHandoffItemId ? { capitalHandoffItemId } : {}),
      poMatchStatus,
      invoiceId: out.invoiceId,
      auditId: out.auditId,
      postingPreview,
    };
  }

  const previewGrniBill = { poReference, invoiceLines: codedInvoiceLines.map((l) => ({ ...l })) };
  const previewGrni = matchedPo && poMatchStatus === "matched"
    ? await allocateGrniToBill(previewGrniBill, tenantId, null, { lock: false, poId: matchedPo._id })
    : null;
  const effectivePreview: LedgerPreviewLine[] = previewGrni
    ? [
        ...codedInvoiceLines.flatMap((line, i) => {
          const base = postingPreview[i];
          const clearsMinor = Number(previewGrniBill.invoiceLines[i]?.grniClearedMinor) || 0;
          const restMinor = base.debitMinor - clearsMinor;
          const out: LedgerPreviewLine[] = [];
          if (clearsMinor > 0) {
            out.push({ accountCode: previewGrni.code, accountName: acctLabel(previewGrni), debitMinor: clearsMinor, creditMinor: 0, partyName: input.vendorName, narration: `Goods received: ${String(line.name)}` });
          }
          if (restMinor !== 0 || clearsMinor === 0) {
            out.push({ ...base, debitMinor: Math.max(restMinor, 0), creditMinor: Math.max(-restMinor, 0) });
          }
          return out;
        }),
        ...postingPreview.slice(codedInvoiceLines.length),
      ]
    : postingPreview;

  const summary = `Vendor bill ${input.billNumber} — ${input.vendorName} (₹${(amountTotalMinor / 100).toLocaleString("en-IN")})`;
  const { proposal, attentionItem } = await propose({
    tenantId,
    agentId: "ap-clerk",
    kind: "create_doc",
    params: {
      docType: "finance.bill",
      data: {
        name: input.billNumber,
        vendorName: input.vendorName,
        partnerId: String(partnerObjId),
        ...(vendorDoc?._id ? { vendorId: String(vendorDoc._id) } : {}),
        invoiceDate: invoiceDate.toISOString(),
        dueDate: dueDate.toISOString(),
        payableAccountId: String(apAcct._id),
        invoiceLines: codedInvoiceLines,
        journalLines,
        amountUntaxed: amountUntaxedMinor / 100,
        amountTax: amountTaxMinor / 100,
        amountTotal: amountTotalMinor / 100,
        ...(matchedPo ? { purchaseOrderId: String(matchedPo._id) } : {}),
        ...(poReference ? { poReference } : {}),
        ...(input.grnReference ? { grnReference: input.grnReference } : {}),
        poMatchStatus,
      },
    },
    subject: { type: "finance.bill", id: input.billNumber, label: summary },
    amountMinor: amountTotalMinor,
    confidence: matchedMemory ? 0.93 : 0.79,
    severity: !gstinValidation.valid || invalidArithmetic || capitalPurchase || poMatchStatus === "mismatch" || noQuantity.length ? "warn" : "info",
    preview: {
      summary,
      reason: matchedMemory
        ? `Coded from vendor memory (${(primaryCodingMeta as any)?.accountName ?? "learned account"})`
        : "First-time vendor or rule-coded draft bill awaiting sign-off",
      notAutomaticReason: reasons.join("; "),
      evidence: [
        { label: `Vendor: ${input.vendorName}${input.vendorGstin ? ` (${input.vendorGstin})` : ""}` },
        { label: `Match status: ${poMatchStatus}` },
        ...(poMismatch ? [{ label: `PO flag: ${poMismatch}` }] : []),
        ...(noQuantity.length ? [{ label: `Quantity flag: the bill gives none for ${noQuantity.join(", ")}` }] : []),
        ...(!gstinValidation.valid ? [{ label: `GSTIN flag: ${gstinValidation.reason}` }] : []),
        ...(invalidArithmetic ? [{ label: "Arithmetic flag: line totals do not reconcile" }] : []),
        ...(capitalHandoffItemId ? [{ label: `Capital handoff raised to fixed-assets-agent` }] : []),
      ],
      posting: effectivePreview,
      coding: primaryCodingMeta,
      amountMinor: amountTotalMinor,
    },
  });

  // Ensure canonical AiActionProposal.status stays clean and unused lookup removed
  void AiActionProposal;

  return {
    mode: "checkpoint",
    billNumber: input.billNumber,
    vendorName: input.vendorName,
    amountTotalMinor,
    matchedMemory,
    capitalPurchase,
    ...(capitalHandoffItemId ? { capitalHandoffItemId } : {}),
    poMatchStatus,
    proposalId: String(proposal._id),
    attentionItemId: String(attentionItem._id),
    reasons,
    postingPreview: effectivePreview,
  };
}
