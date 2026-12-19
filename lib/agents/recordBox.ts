import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import Vendor from "@/models/admin/Vendor";
import Party from "@/models/shared/Party";
import JournalEntry from "@/models/finance/JournalEntry";
import DocumentAudit from "@/models/shared/DocumentAudit";
import AiWorkflowPolicy from "@/models/ai/AiWorkflowPolicy";
import type { KernelActor } from "@/lib/kernel/types";
import { parseMoney } from "@/lib/parse/money";
import { builtInRates } from "@/lib/country-packs/rateTables";
import { assertFiscalYearsOpen } from "@/lib/accounting/fiscalYearLock";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { appendAudit } from "@/lib/audit/chain";
import { disabledAgentScope } from "@/lib/aiRuntime/runtime/killSwitch";
import { agentAutonomy, propose } from "@/lib/agents/proposals";
import { DEFAULT_STAGE6_ROUTINE_CAP_MINOR } from "@/lib/agents/autonomy";
import { getAgent } from "@/lib/agents/registry";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { AUTO_POST_ACTION_CLASS, postingKillReason } from "@/lib/agents/proactive/killSwitches";
import type { LedgerPreviewLine } from "@/components/patterns/LedgerDrawer";

export interface RecordBoxInput {
  text: string;
  amountMinor?: number;
  counterparty?: string;
  category?: string;
  /** Answer to an `EXPENSE_ACCOUNT_REQUIRED` question: the expense account to debit. */
  expenseAccountId?: string;
  date?: string;
  mode?: "preview" | "submit";
  idempotencyKey?: string;
}

export interface TaxCheckDetail {
  tdsSection: string;
  tdsRatePct: number;
  tdsThresholdMinor: number;
  tdsDueMinor: number;
  tdsNote: string;
  gstMinor: number;
  gstRatePct: number;
  gstNote: string;
}

export interface RecordBoxOutcome {
  mode: "preview" | "checkpoint" | "autonomous";
  summary: string;
  flow: "expense_payment" | "vendor_bill" | "receipt";
  category: string;
  counterparty: string | null;
  knownPayee: boolean;
  priorCleanCount: number;
  date: string;
  amountMinor: number;
  taxCheck: TaxCheckDetail;
  duplicateWarning: string | null;
  balanced: boolean;
  lines: LedgerPreviewLine[];
  proposalId?: string;
  attentionItemId?: string;
  journalId?: string;
  journalNumber?: string;
  auditId?: string;
  reasons?: string[];
}

export class RecordBoxError extends Error {
  constructor(readonly code: string, readonly status: number, message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = "RecordBoxError";
  }
}

const CATEGORY_PATTERNS: Array<[string, RegExp]> = [
  ["rent", /\b(rent|lease)\b/i],
  ["professional", /\b(legal|audit|consult|advisory|professional|accountant|ca fee)\b/i],
  ["contractor", /\b(contractor|maintenance|repair|cleaning|security)\b/i],
  ["software", /\b(software|saas|cloud|aws|azure|subscription|hosting|license)\b/i],
  ["utilities", /\b(electric|power|water|internet|broadband|telecom|phone)\b/i],
  ["travel", /\b(travel|flight|hotel|cab|uber|train|conveyance)\b/i],
  ["office", /\b(stationery|office|supplies|pantry)\b/i],
];

function extractAmountMinor(text: string, override?: number): number {
  if (typeof override === "number" && Number.isSafeInteger(override) && override > 0) return override;
  const currencyMatch = text.match(/(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)/i);
  const rawMatch = currencyMatch ?? text.match(/\b(\d[\d,]*(?:\.\d{1,2})?)\b/);
  if (!rawMatch?.[1]) throw new RecordBoxError("AMOUNT_NOT_FOUND", 422, "Could not determine transaction amount from text.");
  const parsed = parseMoney(rawMatch[1]);
  if (!parsed || parsed.minor <= BigInt(0)) throw new RecordBoxError("INVALID_AMOUNT", 422, "Transaction amount must be positive.");
  return Number(parsed.minor);
}

function extractCounterparty(text: string, override?: string): string | null {
  if (override?.trim()) return override.trim();
  const match = text.match(/\b(?:to|from|by)\s+([A-Z][A-Za-z0-9&.,' -]{1,60}?)(?=\s+(?:for|on|against|via|with|incl|plus|at)\b|$|[.!?,])/);
  return match?.[1]?.trim() ?? null;
}

function detectCategory(text: string, override?: string): string {
  if (override?.trim()) return override.trim().toLowerCase();
  for (const [cat, re] of CATEGORY_PATTERNS) {
    if (re.test(text)) return cat;
  }
  return "other";
}

function detectGstRate(text: string): { ratePct: number; inclusive: boolean } {
  const m = text.match(/\b(incl(?:uding|\.)?|plus|\+)?\s*(5|12|18|28)\s*%\s*gst\b/i);
  if (!m) return { ratePct: 0, inclusive: false };
  return { ratePct: Number(m[2]), inclusive: Boolean(m[1] && /incl/i.test(m[1])) };
}

function evaluateTaxChecks(amountMinor: number, category: string, text: string, asOf: Date): TaxCheckDetail {
  const tdsRows = builtInRates<{ legacy?: string; rate?: number }>("IN", "tds_rates", asOf);
  let tdsSection = "none";
  let tdsRatePct = 0;
  let tdsThresholdMinor = 0;
  let tdsDueMinor = 0;
  let tdsNote = "No TDS section triggered for this expense category";

  if (category === "rent") {
    const row = tdsRows.find((r) => r.key === "393(1):194I:rent_land_building");
    tdsSection = row?.value.legacy ?? "194I";
    tdsRatePct = row?.value.rate ?? 10;
    tdsThresholdMinor = 5_000_000; // ₹50,000/month under Sec 194I / 194IB threshold
    if (amountMinor > tdsThresholdMinor) {
      tdsDueMinor = Math.round((amountMinor * tdsRatePct) / 100);
      tdsNote = `TDS Sec ${tdsSection} (${tdsRatePct}%) applied cleanly above ₹50,000 threshold`;
    } else {
      tdsNote = `TDS Sec ${tdsSection} (${tdsRatePct}%) checked and not due (₹${(amountMinor / 100).toLocaleString("en-IN")} <= ₹50,000/month threshold)`;
    }
  } else if (category === "professional") {
    const row = tdsRows.find((r) => r.key === "393(1):194J:professional_fees_other_royalty");
    tdsSection = row?.value.legacy ?? "194J";
    tdsRatePct = row?.value.rate ?? 10;
    tdsThresholdMinor = 3_000_000; // ₹30,000/year
    if (amountMinor > tdsThresholdMinor) {
      tdsDueMinor = Math.round((amountMinor * tdsRatePct) / 100);
      tdsNote = `TDS Sec ${tdsSection} (${tdsRatePct}%) deducted cleanly`;
    } else {
      tdsNote = `TDS Sec ${tdsSection} checked and not due (<= ₹30,000 threshold)`;
    }
  } else if (category === "contractor") {
    const row = tdsRows.find((r) => r.key === "393(1):194C:contractor_others");
    tdsSection = row?.value.legacy ?? "194C";
    tdsRatePct = row?.value.rate ?? 2;
    tdsThresholdMinor = 3_000_000;
    if (amountMinor > tdsThresholdMinor) {
      tdsDueMinor = Math.round((amountMinor * tdsRatePct) / 100);
      tdsNote = `TDS Sec ${tdsSection} (${tdsRatePct}%) deducted cleanly`;
    } else {
      tdsNote = `TDS Sec ${tdsSection} checked and not due (<= ₹30,000 single threshold)`;
    }
  }

  const gst = detectGstRate(text);
  let gstMinor = 0;
  let gstNote = "No GST split specified";
  if (gst.ratePct > 0) {
    gstMinor = gst.inclusive
      ? Math.round(amountMinor - amountMinor / (1 + gst.ratePct / 100))
      : Math.round((amountMinor * gst.ratePct) / 100);
    gstNote = `GST ${gst.ratePct}% (${gst.inclusive ? "inclusive" : "added"}) checked`;
  }

  return { tdsSection, tdsRatePct, tdsThresholdMinor, tdsDueMinor, tdsNote, gstMinor, gstRatePct: gst.ratePct, gstNote };
}

/**
 * AGT-05 / EXP-AT-002 / X-03: parses a natural-language financial event into a balanced journal
 * with explicit GST/TDS and period/duplicate checks. Guarantees `preview lines === posted lines`.
 */
export async function recordTransactionIntent(
  tenantId: string,
  actor: KernelActor,
  input: RecordBoxInput,
): Promise<RecordBoxOutcome> {
  if (!input.text?.trim()) throw new RecordBoxError("BAD_REQUEST", 400, "text is required.");
  await connectDB();

  const text = input.text.trim();
  const mode = input.mode ?? "preview";
  const amountMinor = extractAmountMinor(text, input.amountMinor);
  const counterparty = extractCounterparty(text, input.counterparty);
  const category = detectCategory(text, input.category);
  const flow: RecordBoxOutcome["flow"] = /\b(received|collected)\b/i.test(text)
    ? "receipt"
    : /\b(bill|invoice)\b/i.test(text)
      ? "vendor_bill"
      : "expense_payment";

  const entryDate = input.date ? new Date(input.date) : new Date();
  if (Number.isNaN(entryDate.getTime())) throw new RecordBoxError("BAD_REQUEST", 400, "Invalid date.");
  await assertFiscalYearsOpen(tenantId, [entryDate]);

  const taxCheck = evaluateTaxChecks(amountMinor, category, text, entryDate);
  const totalOutMinor = taxCheck.gstMinor > 0 && !/incl/i.test(text) ? amountMinor + taxCheck.gstMinor : amountMinor;
  const baseExpenseMinor = totalOutMinor - taxCheck.gstMinor;

  const accounts = await Account.find({
    tenantId,
    isPosting: { $ne: false },
    isActive: { $ne: false },
    status: { $ne: "archived" },
  })
    .select("_id code name accountName accountClass account_type type element controlRole")
    .lean<Array<Record<string, any>>>();

  const pickAcct = (pred: (a: Record<string, any>) => boolean) => accounts.find(pred);
  const label = (a: Record<string, any>) => String(a.accountName || a.name || a.code || "Account");

  const bankOrPayable =
    flow === "vendor_bill"
      ? pickAcct((a) => a.controlRole === "AP" || a.account_type === "liability_payable" || a.accountClass === "trade_payable")
      : pickAcct((a) => a.controlRole === "BANK" || a.accountClass === "bank" || a.accountClass === "cash" || a.account_type === "asset_cash");

  const isExpenseAcct = (a: Record<string, any>) =>
    a.element === "EXPENSE" || /^expense/.test(a.account_type ?? "") || /expense|cost|depreciation/.test(a.accountClass ?? "");
  const catRe = new RegExp(`\\b${category.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
  // DEC-DA-03: only an expense account named for the category is taken; otherwise ask (never the first expense
  // account, never a non-expense account that happens to share the word).
  const expenseAccounts = accounts.filter((a) => String(a._id) !== String(bankOrPayable?._id) && isExpenseAcct(a));
  const named = category === "other" ? [] : expenseAccounts.filter((a) => catRe.test(`${a.accountName ?? ""} ${a.name ?? ""}`));
  let expenseAcct: Record<string, any> | undefined;
  if (input.expenseAccountId) {
    expenseAcct = expenseAccounts.find((a) => String(a._id) === String(input.expenseAccountId));
    if (!expenseAcct) throw new RecordBoxError("INVALID_EXPENSE_ACCOUNT", 422, "The chosen account is not an active expense account.");
  } else if (named.length === 1) {
    expenseAcct = named[0];
  } else if (named.length > 1) {
    // Several match the category: take the one whose whole name the sentence spells out ("office rent" -> Office Rent,
    // not Rent), and only when exactly one has the longest such name; otherwise ask.
    const lc = text.toLowerCase();
    const spelled = named
      .map((a) => ({ a, w: `${a.accountName ?? ""} ${a.name ?? ""}`.toLowerCase().match(/[a-z0-9]+/g) ?? [] }))
      .filter(({ w }) => w.length > 0 && w.every((x) => new RegExp(`\\b${x}\\b`).test(lc)));
    const longest = Math.max(0, ...spelled.map(({ w }) => new Set(w).size));
    const best = spelled.filter(({ w }) => new Set(w).size === longest);
    if (best.length === 1) expenseAcct = best[0].a;
  }

  const arOrIncome =
    pickAcct((a) => a.controlRole === "AR" || a.accountClass === "trade_receivable" || a.element === "INCOME");

  if (!bankOrPayable || (flow === "receipt" && !arOrIncome) || (flow !== "receipt" && expenseAccounts.length === 0)) {
    throw new RecordBoxError("ACCOUNTS_NOT_CONFIGURED", 422, "Chart of accounts is missing a required bank, AP, or expense account.");
  }
  if (flow !== "receipt" && !expenseAcct) {
    const options = (named.length > 1 ? named : expenseAccounts).slice(0, 4).map((a) => ({ id: String(a._id), code: a.code, label: label(a) }));
    throw new RecordBoxError(
      "EXPENSE_ACCOUNT_REQUIRED",
      422,
      named.length > 1 ? `More than one expense account matches "${category}". Which one should be debited?` : "Which expense account should this be booked to?",
      { slot: "expenseAccountId", options },
    );
  }

  // Tax lines go only to a tax account of the right kind; a missing one is refused, never booked to the bank or AP.
  const nameOf = (a: Record<string, any>) => `${a.accountName ?? ""} ${a.name ?? ""}`;
  const gstInputAcct =
    flow !== "receipt" && taxCheck.gstMinor > 0
      ? pickAcct((a) => a.accountClass === "tax_input" || a.type === "gst_input" || /input\s*gst|\bitc\b/i.test(nameOf(a)))
      : undefined;
  const tdsPayableAcct =
    flow !== "receipt" && taxCheck.tdsDueMinor > 0
      ? pickAcct((a) => a.accountClass === "tds_payable" || a.type === "tds_payable" || /tds\s*payable/i.test(nameOf(a)))
      : undefined;
  if ((flow !== "receipt" && taxCheck.gstMinor > 0 && !gstInputAcct) || (flow !== "receipt" && taxCheck.tdsDueMinor > 0 && !tdsPayableAcct)) {
    throw new RecordBoxError(
      "TAX_ACCOUNT_REQUIRED",
      422,
      `Set up ${!gstInputAcct && taxCheck.gstMinor > 0 ? "an Input GST" : "a TDS payable"} account before recording this.`,
    );
  }

  let resolvedCounterpartyId: mongoose.Types.ObjectId | undefined;
  let knownPayee = false;
  if (counterparty) {
    const escaped = counterparty.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const nameRegex = new RegExp(`^${escaped}$`, "i");
    const [partyHit, vendorHit] = await Promise.all([
      Party.findOne({ tenantId, nameNorm: counterparty.toLowerCase().trim() }).select("_id").lean<{ _id?: unknown } | null>(),
      Vendor.findOne({ tenantId, name: nameRegex }).select("_id").lean<{ _id?: unknown } | null>(),
    ]);
    knownPayee = Boolean(partyHit || vendorHit);
    const hitId = vendorHit?._id ?? partyHit?._id;
    if (hitId && mongoose.isValidObjectId(hitId)) {
      resolvedCounterpartyId = new mongoose.Types.ObjectId(String(hitId));
    }
  }

  // Build exact balanced Dr/Cr preview lines + posting payload lines
  const lines: Array<LedgerPreviewLine & { accountId: string; partnerId?: mongoose.Types.ObjectId }> = [];
  if (flow === "receipt") {
    lines.push({
      accountId: String(bankOrPayable._id),
      accountCode: bankOrPayable.code,
      accountName: label(bankOrPayable),
      debitMinor: totalOutMinor,
      creditMinor: 0,
      partyName: counterparty ?? undefined,
      narration: text,
    });
    lines.push({
      accountId: String(arOrIncome!._id),
      accountCode: arOrIncome!.code,
      accountName: label(arOrIncome!),
      debitMinor: 0,
      creditMinor: totalOutMinor,
      ...(resolvedCounterpartyId && (arOrIncome!.controlRole === "AR" || arOrIncome!.accountClass === "trade_receivable")
        ? { partnerId: resolvedCounterpartyId }
        : {}),
      partyName: counterparty ?? undefined,
      narration: text,
    });
  } else {
    lines.push({
      accountId: String(expenseAcct!._id),
      accountCode: expenseAcct!.code,
      accountName: label(expenseAcct!),
      debitMinor: baseExpenseMinor,
      creditMinor: 0,
      partyName: counterparty ?? undefined,
      narration: text,
    });
    if (taxCheck.gstMinor > 0 && gstInputAcct) {
      lines.push({
        accountId: String(gstInputAcct._id),
        accountCode: gstInputAcct.code,
        accountName: label(gstInputAcct),
        debitMinor: taxCheck.gstMinor,
        creditMinor: 0,
        narration: taxCheck.gstNote,
      });
    }
    if (taxCheck.tdsDueMinor > 0 && tdsPayableAcct) {
      lines.push({
        accountId: String(tdsPayableAcct._id),
        accountCode: tdsPayableAcct.code,
        accountName: label(tdsPayableAcct),
        debitMinor: 0,
        creditMinor: taxCheck.tdsDueMinor,
        narration: `TDS ${taxCheck.tdsSection}`,
      });
    }
    const netSettlementMinor = totalOutMinor - taxCheck.tdsDueMinor;
    lines.push({
      accountId: String(bankOrPayable._id),
      accountCode: bankOrPayable.code,
      accountName: label(bankOrPayable),
      debitMinor: 0,
      creditMinor: netSettlementMinor,
      ...(resolvedCounterpartyId && (flow === "vendor_bill" || bankOrPayable.controlRole === "AP" || bankOrPayable.accountClass === "trade_payable")
        ? { partnerId: resolvedCounterpartyId }
        : {}),
      partyName: counterparty ?? undefined,
      narration: text,
    });
  }

  const sumDr = lines.reduce((s, l) => s + l.debitMinor, 0);
  const sumCr = lines.reduce((s, l) => s + l.creditMinor, 0);
  const balanced = sumDr === sumCr && sumDr > 0;

  const refText = `RecordBox: ${counterparty ?? category} (${text.slice(0, 60)})`;
  const sevenDaysAgo = new Date(entryDate.getTime() - 7 * 86_400_000);
  const dupExists = counterparty
    ? await JournalEntry.exists({
        tenantId,
        status: DOCUMENT_STATUS.POSTED,
        "header.date": { $gte: sevenDaysAgo, $lte: entryDate },
        "header.ref": new RegExp(counterparty.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"),
        "lineIds.debit": baseExpenseMinor / 100,
      })
    : null;
  const duplicateWarning = dupExists ? `Similar posted entry for ${counterparty} within 7 days.` : null;

  const priorCleanCount = knownPayee
    ? await DocumentAudit.countDocuments({
        tenantId,
        docType: "finance.journal",
        "agent.agentId": "expense-agent",
        action: { $in: ["create", "record_box"] },
      })
    : 0;

  const summary = `${flow === "receipt" ? "Receipt" : "Expense"} ₹${(totalOutMinor / 100).toLocaleString("en-IN")}${counterparty ? ` — ${counterparty}` : ""}`;
  const isoDate = entryDate.toISOString().slice(0, 10);

  const previewLines: LedgerPreviewLine[] = lines.map(({ partnerId: _pid, ...rest }) => rest);

  if (mode === "preview") {
    return {
      mode: "preview",
      summary,
      flow,
      category,
      counterparty,
      knownPayee,
      priorCleanCount,
      date: isoDate,
      amountMinor: totalOutMinor,
      taxCheck,
      duplicateWarning,
      balanced,
      lines: previewLines,
    };
  }

  // Exact line payload passed identically to autonomous posting or human-approved proposal
  const lineIds = lines.map((l) => ({
    accountId: new mongoose.Types.ObjectId(l.accountId),
    ...(l.partnerId ? { partnerId: l.partnerId } : {}),
    label: l.narration ?? text,
    debit: l.debitMinor / 100,
    credit: l.creditMinor / 100,
  }));

  const agent = getAgent("expense-agent")!;
  const [offScope, autonomy, policyRow, actionPolicyRow, postKill] = await Promise.all([
    disabledAgentScope(tenantId, "expense-agent", agent.module, agent.workflows),
    agentAutonomy(tenantId, "expense-agent"),
    AiWorkflowPolicy.findOne({ tenantId, workflowId: "expense-agent" }).lean<Record<string, any> | null>(),
    AiWorkflowPolicy.findOne({ tenantId, workflowId: "expense-agent:finance.journal:create" }).lean<Record<string, any> | null>(),
    postingKillReason(tenantId, "expense-agent", AUTO_POST_ACTION_CLASS.expense),
  ]);

  const caps = [actionPolicyRow?.valueCapMinor, policyRow?.valueCapMinor].filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v),
  );
  const capMinor = caps.length > 0 ? Math.min(...caps) : DEFAULT_STAGE6_ROUTINE_CAP_MINOR;
  const reasons: string[] = [];
  if (offScope) reasons.push(`kill switch active (${offScope})`);
  if (postKill) reasons.push(postKill);
  if (autonomy !== "execute") reasons.push(`autonomy is ${autonomy} (D42h opt-in required)`);
  if (!knownPayee) reasons.push("first-time or unmatched counterparty");
  if (totalOutMinor > capMinor) reasons.push(`amount ₹${totalOutMinor / 100} exceeds ₹${capMinor / 100} limit`);
  if (duplicateWarning) reasons.push(duplicateWarning);
  if (policyRow?.paused || actionPolicyRow?.paused) reasons.push("expense agent paused");
  if (reasons.length === 0) {
    const entry = await createPostedJournalEntry({
      tenantId,
      voucherType: "journal",
      origin: "expenses",
      header: { date: entryDate, journalType: "general", ref: refText },
      lineIds,
      idempotencyKey: input.idempotencyKey,
      createdBy: mongoose.isValidObjectId(actor.id) ? actor.id : undefined,
      actors: {
        requestedBy: { kind: "agent", id: agent.id, name: agent.label },
        postedBy: { kind: actor.kind, id: actor.id, name: actor.name },
      },
    }, null, { isAgent: true });
    const audit = await appendAudit({
      tenantId,
      objectType: "finance.journal",
      objectId: entry._id as mongoose.Types.ObjectId,
      docNumber: entry.header?.name,
      action: "create",
      toState: "posted",
      actor: { kind: "agent", id: actor.id, name: agent.label },
      agent: { agentId: agent.id, autonomous: true, amountMinor: totalOutMinor, undo: { action: "reverse_journal" } },
    });
    return {
      mode: "autonomous",
      summary,
      flow,
      category,
      counterparty,
      knownPayee,
      priorCleanCount,
      date: isoDate,
      amountMinor: totalOutMinor,
      taxCheck,
      duplicateWarning,
      balanced,
      lines: previewLines,
      journalId: String(entry._id),
      journalNumber: entry.header?.name,
      auditId: String(audit._id),
    };
  }

  const { proposal, attentionItem } = await propose({
    tenantId,
    agentId: "expense-agent",
    kind: "create_doc",
    params: {
      docType: "finance.journal",
      data: {
        voucherType: "journal",
        origin: "expenses",
        header: { date: entryDate.toISOString(), journalType: "general", ref: refText },
        lineIds,
      },
    },
    subject: { type: "finance.journal", id: "new", label: summary },
    amountMinor: totalOutMinor,
    confidence: knownPayee ? 0.94 : 0.78,
    severity: duplicateWarning ? "warn" : "info",
    requestedBy: actor.id,
    preview: {
      summary,
      reason: `${taxCheck.tdsNote}; ${taxCheck.gstNote}`,
      evidence: [
        { label: counterparty ? `Payee: ${counterparty} (${knownPayee ? "known" : "new"})` : "No payee matched" },
        { label: taxCheck.tdsNote },
        ...(duplicateWarning ? [{ label: duplicateWarning }] : []),
      ],
      posting: previewLines,
      amountMinor: totalOutMinor,
      taxCheck,
    },
  });

  return {
    mode: "checkpoint",
    summary,
    flow,
    category,
    counterparty,
    knownPayee,
    priorCleanCount,
    date: isoDate,
    amountMinor: totalOutMinor,
    taxCheck,
    duplicateWarning,
    balanced,
    lines: previewLines,
    reasons,
    proposalId: String(proposal._id),
    attentionItemId: String(attentionItem._id),
  };
}

