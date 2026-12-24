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
import { configuredBankAccountId } from "@/lib/accounting/bankAccounts";
import { evaluateJournal, loadGuardFacts, postingGuardMode, type JournalDraft } from "@/lib/accounting/postingGuard";
import { businessDate, formatBusinessDate } from "@/lib/accounting/reportDate";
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
  /** Answer to a `PAYING_ACCOUNT_REQUIRED` question: the bank or cash account the money moves through. */
  payingAccountId?: string;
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

/** One row of "Checks before posting". A `fail` is something the posting guard will refuse. */
export interface RecordCheck {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail" | "info";
  value: string;
  detail?: string;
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
  duplicate: { journalId: string; number: string | null; date: string; amountMinor: number } | null;
  checks: RecordCheck[];
  /** Plain reasons a submit waits for a second person; empty when it posts at once. */
  approvalReasons: string[];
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

export function extractAmountMinor(text: string, override?: number): number {
  if (typeof override === "number" && Number.isSafeInteger(override) && override > 0) return override;
  const currencyMatch = text.match(/(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)/i);
  const rawMatch = currencyMatch ?? text.match(/\b(\d[\d,]*(?:\.\d{1,2})?)\b/);
  if (!rawMatch?.[1]) throw new RecordBoxError("AMOUNT_NOT_FOUND", 422, "Could not determine transaction amount from text.");
  const parsed = parseMoney(rawMatch[1]);
  if (!parsed || parsed.minor <= BigInt(0)) throw new RecordBoxError("INVALID_AMOUNT", 422, "Transaction amount must be positive.");
  return Number(parsed.minor);
}

type RecordFlow = RecordBoxOutcome["flow"];

/** Where a name in the sentence ends: a linking word, an amount, punctuation or the end. */
const NAME_END = "(?=\\s+(?:for|on|against|via|with|incl|plus|at|from|to|into|by|using|through|in cash|deduct)\\b|\\s*₹|\\s+(?:rs|inr)\\b|\\s+\\d[\\d,]{2,}|\\s*$|\\s*[.!?,])";
/** "by UPI" or "from bank" says how it was paid, not who was paid. */
const PAYMENT_MEANS = /^(?:upi|neft|rtgs|imps|cash|petty cash|bank|card|credit card|debit card|cheque|check)(?:\s+(?:transfer|account|payment|a\/c))?$/i;

export function extractCounterparty(text: string, flow: RecordFlow, override?: string): { name: string | null; via: string | null } {
  if (override?.trim()) return { name: override.trim(), via: null };
  // A payment goes "to" its party and "from" a bank; a receipt or a bill comes "from" its party.
  for (const via of flow === "expense_payment" ? ["to", "by", "from"] : ["from", "by", "to"]) {
    const name = text.match(new RegExp(`\\b${via}\\s+([A-Z][A-Za-z0-9&.,' -]{1,60}?)${NAME_END}`))?.[1]?.trim();
    if (name && !PAYMENT_MEANS.test(name)) return { name, via };
  }
  return { name: null, via: null };
}

type Acct = Record<string, any>;
const accountLabel = (a: Acct) => String(a.accountName || a.name || a.code || "Account");
const wordsOf = (s: string) => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];
/** Words that do not tell one bank or cash account from another. */
const GENERIC_ACCOUNT_WORDS = new Set("bank account ac a c current savings cash in hand the our my company ltd limited upi neft rtgs imps cheque check card transfer january february march april may june july august september october november december".split(" "));
const isCashAccount = (a: Acct) => a.accountClass === "cash" || (a.accountClass !== "bank" && a.controlRole !== "BANK" && /cash/i.test(accountLabel(a)));

/**
 * The bank or cash account the money moves through, and why. The sentence decides ("from HDFC", "from bank", "in cash"),
 * then the only bank, then the configured default. Anything else is a question, never the first account in the chart.
 */
async function resolvePayingAccount(input: {
  tenantId: string;
  text: string;
  flow: RecordFlow;
  candidates: Acct[];
  chosenId?: string;
  /** The party was named with "to", so a "from X" in the same sentence can only be the paying account. */
  partyIsTo: boolean;
}): Promise<{ account: Acct; why: string; fromSource?: string }> {
  const { text, candidates } = input;
  const ask = (pool: Acct[], message: string): never => {
    throw new RecordBoxError("PAYING_ACCOUNT_REQUIRED", 422, message, {
      slot: "payingAccountId",
      options: pool.slice(0, 6).map((a) => ({ id: String(a._id), code: a.code, label: accountLabel(a) })),
    });
  };
  const verb = input.flow === "receipt" ? "Which account received this money?" : "Which account was this paid from?";
  if (input.chosenId) {
    const account = candidates.find((a) => String(a._id) === String(input.chosenId));
    if (!account) throw new RecordBoxError("INVALID_PAYING_ACCOUNT", 422, "The chosen account is not an active bank or cash account.");
    return { account, why: "You chose this account" };
  }

  const links = input.flow === "receipt" ? "into|in|to|via|through" : "from|via|through|using";
  for (const m of text.matchAll(new RegExp(`\\b(${links})\\s+([A-Za-z][A-Za-z0-9&' -]*?)${NAME_END}`, "gi"))) {
    const words = wordsOf(m[2]).filter((w) => !GENERIC_ACCOUNT_WORDS.has(w));
    if (words.length === 0) continue;
    const hits = candidates.filter((a) => { const name = new Set(wordsOf(accountLabel(a))); return words.every((w) => name.has(w)); });
    if (hits.length === 1) return { account: hits[0], why: `You said "${m[0].trim()}"`, fromSource: m[2].trim() };
    if (hits.length > 1) ask(hits, `More than one account matches "${m[2].trim()}". ${verb}`);
    const link = m[1].toLowerCase();
    if (link === "into" || (link === "from" && input.partyIsTo)) ask(candidates, `No bank or cash account is called "${m[2].trim()}". ${verb}`);
  }

  const means = text.match(/\b(?:(?:from|by|via|in|into|through|using)\s+(?:the\s+|our\s+)?)?(?:petty\s+)?(cash|bank|cheque|upi|neft|rtgs|imps)\b/i);
  const wantsCash = means ? /cash/i.test(means[1]) : false;
  const banks = candidates.filter((a) => !isCashAccount(a));
  const pool = means ? (wantsCash ? candidates.filter(isCashAccount) : banks) : banks.length ? banks : candidates;
  if (pool.length === 0) ask(candidates, `There is no active ${wantsCash ? "cash" : "bank"} account. ${verb}`);
  const said = means ? `You said "${means[0].trim()}"` : null;
  if (pool.length === 1) return { account: pool[0], why: said ?? `Your only ${isCashAccount(pool[0]) ? "cash" : "bank"} account` };
  const defaultId = await configuredBankAccountId(input.tenantId, pool);
  const account = pool.find((a) => String(a._id) === defaultId);
  return account ? { account, why: `${said ? `${said}; this is` : "This is"} your default account` } : ask(pool, verb);
}

export function detectCategory(text: string, override?: string): string {
  if (override?.trim()) return override.trim().toLowerCase();
  for (const [cat, re] of CATEGORY_PATTERNS) {
    if (re.test(text)) return cat;
  }
  return "other";
}

export function detectGstRate(text: string): { ratePct: number; inclusive: boolean } {
  const m = text.match(/\b(incl(?:uding|\.)?|plus|\+)?\s*(5|12|18|28)\s*%\s*gst\b/i);
  if (!m) return { ratePct: 0, inclusive: false };
  return { ratePct: Number(m[2]), inclusive: Boolean(m[1] && /incl/i.test(m[1])) };
}

export function evaluateTaxChecks(amountMinor: number, category: string, text: string, asOf: Date): TaxCheckDetail {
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

export const isExpenseAccount = (a: Acct) =>
  a.element === "EXPENSE" || /^expense/.test(a.account_type ?? "") || /expense|cost|depreciation/.test(a.accountClass ?? "");

/**
 * DEC-DA-03: the expense account a sentence names, or none. Never the first expense account, and never a non-expense
 * account that happens to share the word.
 */
export function pickExpenseAccount(expenseAccounts: Acct[], text: string, category: string, chosenId?: string): { account?: Acct; why: string; matches: Acct[] } {
  const catRe = new RegExp(`\\b${category.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
  const matches = category === "other" ? [] : expenseAccounts.filter((a) => catRe.test(`${a.accountName ?? ""} ${a.name ?? ""}`));
  if (chosenId) {
    const account = expenseAccounts.find((a) => String(a._id) === String(chosenId));
    if (!account) throw new RecordBoxError("INVALID_EXPENSE_ACCOUNT", 422, "The chosen account is not an active expense account.");
    return { account, why: "You chose this account", matches };
  }
  const why = `"${category}" in your sentence matches this account`;
  if (matches.length <= 1) return { account: matches[0], why, matches };
  // Several match the category: take the one whose whole name the sentence spells out ("office rent" -> Office Rent,
  // not Rent), and only when exactly one has the longest such name; otherwise ask.
  const lc = text.toLowerCase();
  const spelled = matches
    .map((a) => ({ a, w: `${a.accountName ?? ""} ${a.name ?? ""}`.toLowerCase().match(/[a-z0-9]+/g) ?? [] }))
    .filter(({ w }) => w.length > 0 && w.every((x) => new RegExp(`\\b${x}\\b`).test(lc)));
  const longest = Math.max(0, ...spelled.map(({ w }) => new Set(w).size));
  const best = spelled.filter(({ w }) => new Set(w).size === longest);
  return { account: best.length === 1 ? best[0].a : undefined, why, matches };
}

export function expenseAccountQuestion(matches: Acct[], expenseAccounts: Acct[], category: string) {
  const options = (matches.length > 1 ? matches : expenseAccounts).slice(0, 4).map((a) => ({ id: String(a._id), code: a.code, label: accountLabel(a) }));
  return new RecordBoxError(
    "EXPENSE_ACCOUNT_REQUIRED",
    422,
    matches.length > 1 ? `More than one expense account matches "${category}". Which one should be debited?` : "Which expense account should this be booked to?",
    { slot: "expenseAccountId", options },
  );
}

function buildChecks(c: {
  text: string; flow: RecordFlow; isoDate: string; taxCheck: TaxCheckDetail; duplicateWarning: string | null; counterparty: string | null; knownPayee: boolean;
  guard: ReturnType<typeof evaluateJournal> | null; periodLocked: string | null; balanceAfterMinor: number | null; payingLabel: string | null;
}): RecordCheck[] {
  const inr = (minor: number) => `₹${(minor / 100).toLocaleString("en-IN")}`;
  const period = new Date(`${c.isoDate}T00:00:00Z`).toLocaleDateString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" });
  const { tdsSection, tdsDueMinor, tdsNote, gstMinor, gstNote } = c.taxCheck;
  const askedTds = /\bTDS\b/i.test(c.text);
  const checks: RecordCheck[] = [
    c.periodLocked
      ? { id: "period", label: `Period ${period}`, status: "fail", value: "Locked", detail: c.periodLocked }
      : { id: "period", label: `Period ${period} open`, status: "pass", value: "Pass" },
    c.duplicateWarning
      ? { id: "duplicate", label: "Duplicate of an existing entry", status: "warn", value: "Possible", detail: c.duplicateWarning }
      : c.counterparty
        ? { id: "duplicate", label: "Duplicate of an existing entry", status: "pass", value: "None found" }
        : { id: "duplicate", label: "Duplicate of an existing entry", status: "info", value: "Not checked", detail: "Name the party to check for duplicates." },
    c.counterparty
      ? { id: "party", label: `Party: ${c.counterparty}`, status: c.knownPayee ? "pass" : "warn", value: c.knownPayee ? "Known" : "New" }
      : { id: "party", label: "Party", status: "warn", value: "Not named" },
  ];
  if (c.flow !== "receipt") {
    checks.push(
      { id: "tds", label: tdsSection === "none" ? "TDS" : `TDS (section ${tdsSection})`, status: tdsDueMinor > 0 ? "pass" : askedTds ? "warn" : "info", value: tdsDueMinor > 0 ? `${inr(tdsDueMinor)} deducted` : "Not deducted", detail: tdsNote },
      { id: "gst", label: "GST", status: gstMinor > 0 ? "pass" : "info", value: gstMinor > 0 ? inr(gstMinor) : "None", detail: gstNote },
    );
  }
  if (c.balanceAfterMinor !== null) {
    checks.push({ id: "balance", label: `${c.payingLabel} balance after`, status: c.balanceAfterMinor < 0 ? "warn" : "pass", value: c.balanceAfterMinor < 0 ? `-${inr(-c.balanceAfterMinor)}` : inr(c.balanceAfterMinor) });
  }
  if (!c.guard) return [...checks, { id: "rules", label: "Posting rules", status: "info", value: "Not checked" }];
  // The period row already says it when the period is locked.
  const blocked = c.guard.violations.filter((v) => v.message !== c.periodLocked);
  if (blocked.length + c.guard.flags.length === 0) checks.push({ id: "rules", label: "Posting rules", status: "pass", value: "Pass" });
  blocked.forEach((v, i) => checks.push({ id: `rule-${i}`, label: "Posting rules", status: "fail", value: "Blocked", detail: `${v.message} ${v.fix}` }));
  c.guard.flags.forEach((v, i) => checks.push({ id: `flag-${i}`, label: "Posting rules", status: "warn", value: "Needs review", detail: v.message }));
  return checks;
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
  const category = detectCategory(text, input.category);
  const flow: RecordBoxOutcome["flow"] = /\b(received|collected)\b/i.test(text)
    ? "receipt"
    : /\b(bill|invoice)\b/i.test(text)
      ? "vendor_bill"
      : "expense_payment";
  const partyHint = extractCounterparty(text, flow, input.counterparty);
  let counterparty = partyHint.name;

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
  const label = accountLabel;

  const payingCandidates = accounts.filter((a) => a.controlRole === "BANK" || a.accountClass === "bank" || a.accountClass === "cash" || a.account_type === "asset_cash");
  const paying = flow !== "vendor_bill" && payingCandidates.length > 0
    ? await resolvePayingAccount({ tenantId, text, flow, candidates: payingCandidates, chosenId: input.payingAccountId, partyIsTo: partyHint.via === "to" })
    : null;
  // "Paid office rent from HDFC": HDFC is the bank, not the payee.
  if (paying?.fromSource && partyHint.via === "from" && flow === "expense_payment") counterparty = null;
  const bankOrPayable =
    flow === "vendor_bill"
      ? pickAcct((a) => a.controlRole === "AP" || a.account_type === "liability_payable" || a.accountClass === "trade_payable")
      : paying?.account;

  // Only an expense account named for the category is taken; otherwise ask, after the missing-account checks below.
  const expenseAccounts = accounts.filter((a) => String(a._id) !== String(bankOrPayable?._id) && isExpenseAccount(a));
  const picked = pickExpenseAccount(expenseAccounts, text, category, input.expenseAccountId);
  const expenseAcct = picked.account;
  let expenseWhy = picked.why;

  const arOrIncome =
    pickAcct((a) => a.controlRole === "AR" || a.accountClass === "trade_receivable") ?? pickAcct((a) => a.element === "INCOME");

  if (!bankOrPayable || (flow === "receipt" && !arOrIncome) || (flow !== "receipt" && expenseAccounts.length === 0)) {
    throw new RecordBoxError("ACCOUNTS_NOT_CONFIGURED", 422, "Chart of accounts is missing a required bank, AP, or expense account.");
  }
  if (flow !== "receipt" && !expenseAcct) throw expenseAccountQuestion(picked.matches, expenseAccounts, category);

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

  // How this payee was booked before, from posted journals only.
  const escapedParty = counterparty?.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const partyMatch = escapedParty
    ? { $or: [{ "header.ref": new RegExp(escapedParty, "i") }, ...(resolvedCounterpartyId ? [{ "lineIds.partnerId": resolvedCounterpartyId }] : [])] }
    : null;
  if (partyMatch && expenseAcct && !input.expenseAccountId) {
    const expenseIds = new Set(expenseAccounts.map((a) => String(a._id)));
    const past = await JournalEntry.find({ tenantId, status: DOCUMENT_STATUS.POSTED, isReversed: { $ne: true }, ...partyMatch })
      .sort({ "header.date": -1 }).limit(50).select("lineIds.accountId lineIds.debit").lean<Array<{ lineIds?: Array<Record<string, any>> }>>();
    const debits = past.map((j) => (j.lineIds ?? []).filter((l) => Number(l.debit) > 0 && expenseIds.has(String(l.accountId))).map((l) => String(l.accountId))).filter((ids) => ids.length > 0);
    if (debits.length > 0) expenseWhy += `; same payee booked here ${debits.filter((ids) => ids.includes(String(expenseAcct!._id))).length} of ${debits.length} times`;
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
      narration: text,
      why: paying!.why,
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
      why: arOrIncome!.element === "INCOME" ? "No receivables account is set up, so this is booked as income" : "Money received reduces what the customer owes",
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
      why: expenseWhy,
    });
    if (taxCheck.gstMinor > 0 && gstInputAcct) {
      lines.push({
        accountId: String(gstInputAcct._id),
        accountCode: gstInputAcct.code,
        accountName: label(gstInputAcct),
        debitMinor: taxCheck.gstMinor,
        creditMinor: 0,
        narration: taxCheck.gstNote,
        why: `${taxCheck.gstRatePct}% GST you can claim back as input credit`,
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
        why: `Deducted at ${taxCheck.tdsRatePct}% under section ${taxCheck.tdsSection}, owed to the government`,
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
      ...(flow === "vendor_bill" ? { partyName: counterparty ?? undefined } : {}),
      narration: text,
      why: paying?.why ?? "The bill is not paid yet, so this is owed to the vendor",
    });
  }

  const sumDr = lines.reduce((s, l) => s + l.debitMinor, 0);
  const sumCr = lines.reduce((s, l) => s + l.creditMinor, 0);
  const balanced = sumDr === sumCr && sumDr > 0;

  const refText = `RecordBox: ${counterparty ?? category} (${text.slice(0, 60)})`;
  const week = 7 * 86_400_000;
  // A reversed entry no longer counts, so posting its replacement is not a duplicate.
  const dup = partyMatch
    ? await JournalEntry.findOne({
        tenantId,
        status: DOCUMENT_STATUS.POSTED,
        isReversed: { $ne: true },
        "header.date": { $gte: new Date(entryDate.getTime() - week), $lte: new Date(entryDate.getTime() + week) },
        "lineIds.debit": baseExpenseMinor / 100,
        ...partyMatch,
      }).sort({ "header.date": -1 }).select("header.name header.date").lean<{ _id: unknown; header?: { name?: string; date?: Date } } | null>()
    : null;
  const duplicate = dup
    ? { journalId: String(dup._id), number: dup.header?.name ?? null, date: businessDate(dup.header?.date ?? entryDate), amountMinor: baseExpenseMinor }
    : null;
  const duplicateWarning = duplicate
    ? `Similar posted entry for ${counterparty} within 7 days: ${duplicate.number ?? "a journal"} for ₹${(baseExpenseMinor / 100).toLocaleString("en-IN")} on ${formatBusinessDate(dup!.header?.date ?? entryDate)}.`
    : null;

  const priorCleanCount = knownPayee
    ? await DocumentAudit.countDocuments({
        tenantId,
        docType: "finance.journal",
        "agent.agentId": "expense-agent",
        action: { $in: ["create", "record_box"] },
      })
    : 0;

  const summary = `${flow === "receipt" ? "Receipt" : "Expense"} ₹${(totalOutMinor / 100).toLocaleString("en-IN")}${counterparty ? ` — ${counterparty}` : ""}`;
  const isoDate = businessDate(entryDate);

  const previewLines: LedgerPreviewLine[] = lines.map(({ partnerId: _pid, ...rest }) => rest);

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
  // `reasons` name the exact policy or switch for the audit trail; `approvalReasons` say the same in plain words for the screen.
  const reasons: string[] = [];
  const approvalReasons: string[] = [];
  const hold = (reason: string, plain = reason) => { reasons.push(reason); approvalReasons.push(plain); };
  if (offScope) hold(`kill switch active (${offScope})`, "Automatic posting is switched off");
  if (postKill) hold(postKill, "Automatic posting is paused");
  if (autonomy !== "execute") hold(`autonomy is ${autonomy} (opt-in required)`, "Automatic posting is not switched on for expenses");
  if (!knownPayee) hold("first-time or unmatched counterparty", counterparty ? "First entry for this party" : "No party was named");
  if (totalOutMinor > capMinor) hold(`amount ₹${totalOutMinor / 100} exceeds ₹${capMinor / 100} limit`, `Above the ₹${(capMinor / 100).toLocaleString("en-IN")} posting limit`);
  if (duplicateWarning) hold(duplicateWarning, "It may be a duplicate");
  if (policyRow?.paused || actionPolicyRow?.paused) hold("expense agent paused", "Automatic posting is paused");

  // The same rules the posting engine applies, run before anything is written.
  const draft: JournalDraft = {
    date: entryDate,
    origin: "expenses",
    voucherType: "journal",
    createdBy: actor.id,
    lines: lines.map((l) => ({ accountId: l.accountId, debitMinor: l.debitMinor, creditMinor: l.creditMinor, partyId: l.partnerId ? String(l.partnerId) : null })),
  };
  const facts = await loadGuardFacts(draft, { tenantId });
  const guard = postingGuardMode() === "off" ? null : evaluateJournal(draft, facts);
  for (const v of guard?.violations ?? []) hold(v.message);
  const checks = buildChecks({ text, flow, isoDate, taxCheck, duplicateWarning, counterparty, knownPayee, guard, periodLocked: facts.periodLockMessage,
    balanceAfterMinor: paying ? (facts.accounts.get(String(paying.account._id))?.balanceMinor ?? 0) + lines.filter((l) => l.accountId === String(paying.account._id)).reduce((n, l) => n + l.debitMinor - l.creditMinor, 0) : null,
    payingLabel: paying ? label(paying.account) : null });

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
      duplicate,
      checks,
      approvalReasons,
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
      duplicate,
      checks,
      approvalReasons,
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
    duplicate,
    checks,
    approvalReasons,
    balanced,
    lines: previewLines,
    reasons,
    proposalId: String(proposal._id),
    attentionItemId: String(attentionItem._id),
  };
}

