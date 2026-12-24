/**
 * Posting guard (PRD §66.3, ticket ACC-04): one check for every journal from every module.
 * Hard rules H-01..H-12 block the post; soft rules S-01..S-07 send it to review, where a user other
 * than the creator clears each flag with a reason (the replacement for `allowNonStandard`).
 *
 * `evaluateJournal` is pure (rules only). `guardJournal` loads the facts inside the caller's
 * transaction, evaluates, and applies POSTING_GUARD_MODE:
 *   observe (default) – evaluate and log, never block;
 *   enforce           – hard violations block (caller returns `postingRuleError`);
 *   off               – skip (emergency only).
 * Money is integer minor units (paise, §37A).
 */
import mongoose, { type ClientSession } from "mongoose";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import Employee from "@/models/hr/Employee";
import User from "@/models/auth/User";
import Payroll from "@/models/hr/Payroll";
import Organization from "@/models/admin/Organization";
import PartyRole from "@/models/shared/PartyRole";
import { DOCUMENT_STATUS, TRANSACTION_LOCK_MODULE } from "@/lib/constants/statuses";
import { assertTransactionNotLocked, TransactionLockError } from "./transactionLock";
import { AccountRoleError, resolveRoleAccounts } from "./accountRoles";
import {
  getAccountClass,
  isAccountClassId,
  type AccountClassId,
  type PartyType,
  type SourceModule,
} from "./classes/registry";

export type PostingGuardMode = "observe" | "enforce" | "off";
export type JournalOrigin = SourceModule;
export type HardRule = `H-${"01" | "02" | "03" | "04" | "05" | "06" | "07" | "08" | "09" | "10" | "11" | "12"}`;
export type SoftRule = `S-0${1 | 2 | 3 | 4 | 5 | 6 | 7}`;

export interface DraftLine {
  accountId: string;
  debitMinor: number;
  creditMinor: number;
  currency?: string; // defaults to INR
  partyId?: string | null;
  dimensions?: Record<string, string>;
}

export interface RuleAcknowledgement {
  rule: SoftRule;
  line: number | null;
  clearedBy: string;
  reason: string;
  clearedAt: Date;
}

export interface JournalDraft {
  date: Date;
  origin: JournalOrigin;
  lines: DraftLine[];
  voucherType?: string;
  isAdjustment?: boolean;
  reason?: string;
  createdBy?: string;
  /** §67.10 D2: the payroll run (`Payroll._id`) a payroll journal posts; lets employee_payable lines go without an employee. */
  payrollRunId?: string | null;
  /** Status of the stored journal this draft would change; "posted" means an edit of a posted journal (H-12). */
  existingStatus?: string;
  acknowledgements?: RuleAcknowledgement[];
}

export interface GuardAccount {
  id: string;
  name: string;
  accountClass?: AccountClassId; // missing class blocks posting (H-04)
  active: boolean;
  isPosting: boolean;
  overdraftLimitMinor: number;
  balanceMinor: number; // posted debit minus credit before this journal
  requiredDimensions?: string[];
  blockedDimensions?: string[];
}

export interface GuardFacts {
  accounts: Map<string, GuardAccount>;
  /** Party id → the party types it is in this tenant. */
  parties: Map<string, Set<PartyType>>;
  periodLockMessage: string | null;
  requiredDimensions: string[];
  cashLimitMinor: number;
  anomalyScore?: number;
  anomalyThreshold?: number;
  /** Account with role `rounding` (§67.10 D3), when the workspace has one. */
  roundingAccountId?: string | null;
  /** Account with role `grni` (§67.10 D4), when the workspace has one. */
  grniAccountId?: string | null;
  /** The draft's payroll run: null when it is not in this tenant; `tiesOut` when its employee rows add up to its totals. */
  payrollRun?: { tiesOut: boolean } | null;
}

export interface RuleViolation {
  rule: HardRule | SoftRule;
  /** A named refusal inside a rule, e.g. ROUNDING_OVER_CAP (H-03), CASH_BELOW_ZERO (H-09 / GT-I-03), or I_24_NO_PL_POSTING (I-24). */
  code?: "ROUNDING_OVER_CAP" | "CASH_BELOW_ZERO" | "I_24_NO_PL_POSTING" | "ADJUSTMENT_REQUIRED" | "PARTY_REQUIRED";
  line: number | null; // 1-based
  accountId?: string;
  message: string;
  fix: string;
}

export interface GuardResult {
  status: "clear" | "needs_review" | "rejected";
  violations: RuleViolation[]; // hard
  flags: RuleViolation[]; // soft, not yet cleared
  acknowledged: RuleAcknowledgement[]; // soft, cleared by a second user
}

/** ₹2,00,000 cash receipt/payment (s.269ST). shortcut: fixed default until the tenant cash limit setting exists. */
export const DEFAULT_CASH_LIMIT_MINOR = 2_00_000 * 100;
const DEFAULT_ANOMALY_THRESHOLD = 0.8;
const CASH_OR_BANK = new Set<AccountClassId>(["cash", "bank"]);
const SETTLEMENT = new Set<AccountClassId>(["cash", "bank", "trade_receivable", "trade_payable"]);
const OWNED_ONLY = new Set<AccountClassId>(["retained_earnings", "suspense", "accumulated_depreciation"]);
const CLOSE_ORIGINS = new Set<JournalOrigin>(["period_close", "year_end_close"]);
/** ACC-15: accounts the year-end close credits (CLOSE_TO_RETAINED_EARNINGS / CLOSE_TO_CAPITAL / CLOSE_TO_OCI_RESERVE). */
const YEAR_END_TARGETS = new Set<string>(["retained_earnings", "share_capital", "reserves"]);
/** §67.10 D3: rounding is at most ₹1 per document. */
export const ROUNDING_CAP_MINOR = 100;
/** §67.10 D4: only inventory receipts (credit) and the purchase bill match (debit) post to GRNI. */
const GRNI_ORIGINS = new Set<JournalOrigin>(["inventory", "purchase"]);

export const toMinor = (rupees: number) => Math.round((Number(rupees) || 0) * 100);
const rupees = (minor: number) => `₹${(minor / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`;

export function postingGuardMode(value = process.env.POSTING_GUARD_MODE): PostingGuardMode {
  return value === "enforce" || value === "off" ? value : "observe";
}

/**
 * §67.14 / CMP-06 (Decision A1): resolves posting guard mode with per-tenant opt-in & preview defaults.
 * Precedence: explicit `mode` > emergency env `off` > `Organization.settings.ledger.guardMode` > env `enforce`
 * > `VERCEL_ENV === "preview"` (`enforce`) > `"observe"` fallback for un-rebuilt modules until Stage 7.
 */
export async function resolveTenantGuardMode(
  tenantId: string,
  opts: { mode?: PostingGuardMode; session?: ClientSession | null; isAgent?: boolean } = {},
): Promise<PostingGuardMode> {
  if (opts.mode) return opts.mode;
  const envRaw = process.env.POSTING_GUARD_MODE;
  if (envRaw === "off") return "off";
  if (opts.isAgent) return "enforce";
  if (tenantId) {
    const org = await Organization.findOne({ subdomain: tenantId })
      .select("settings.ledger.guardMode")
      .session(opts.session ?? null)
      .lean<{ settings?: { ledger?: { guardMode?: string } } } | null>();
    const tenantMode = org?.settings?.ledger?.guardMode;
    if (tenantMode === "enforce" || tenantMode === "observe") return tenantMode;
  }
  if (envRaw === "enforce") return "enforce";
  if (process.env.VERCEL_ENV === "preview") return "enforce";
  return postingGuardMode(envRaw);
}

/** The error contract of §66.3. */
export function postingRuleError(result: Pick<GuardResult, "violations">) {
  return { error: "POSTING_RULE_FAILED" as const, violations: result.violations };
}

/** A second user clears a soft flag with a reason; the creator cannot clear their own. */
export function acknowledgeFlag(
  flag: Pick<RuleViolation, "rule" | "line">,
  opts: { actorId: string; creatorId?: string; reason: string; at?: Date },
): RuleAcknowledgement {
  if (!flag.rule.startsWith("S-")) throw new Error("Only soft rules can be cleared");
  if (!opts.reason?.trim()) throw new Error("A reason is required to clear a review flag");
  if (opts.creatorId && String(opts.creatorId) === String(opts.actorId)) {
    throw new Error("The journal's creator cannot clear its own review flag");
  }
  return { rule: flag.rule as SoftRule, line: flag.line, clearedBy: String(opts.actorId), reason: opts.reason.trim(), clearedAt: opts.at ?? new Date() };
}

const dimsKey = (d?: Record<string, string>) =>
  JSON.stringify(Object.entries(d ?? {}).filter(([, v]) => v).sort(([a], [b]) => a.localeCompare(b)));

export const DIM_ALIAS_TO_LINE_KEY: Record<string, string> = {
  branch: "branchId",
  branchId: "branchId",
  department: "departmentId",
  departmentId: "departmentId",
  costCentre: "costCenterId",
  costCenterId: "costCenterId",
  project: "projectId",
  projectId: "projectId",
  warehouse: "warehouseId",
  warehouseId: "warehouseId",
  location: "locationId",
  locationId: "locationId",
  segment: "segment",
};

const normalizePolicyDims = (dims?: string[]) =>
  dims?.map((d) => DIM_ALIAS_TO_LINE_KEY[d] ?? d).filter(Boolean);

export function evaluateJournal(draft: JournalDraft, facts: GuardFacts): GuardResult {
  const hard: RuleViolation[] = [];
  const soft: RuleViolation[] = [];
  const lines = draft.lines ?? [];
  const at = (i: number) => i + 1;

  // H-12: posted journals are never edited; corrections are reversals.
  if (draft.existingStatus === DOCUMENT_STATUS.POSTED) {
    hard.push({ rule: "H-12", line: null, message: "This journal is posted and cannot be changed.", fix: "Post a reversal, then a corrected journal." });
  }
  // H-01: at least two lines.
  if (lines.length < 2) {
    hard.push({ rule: "H-01", line: null, message: "A journal needs at least two lines.", fix: "Add the other side of the entry." });
  }
  // H-02: each line has exactly one side, a positive whole number of paise.
  lines.forEach((l, i) => {
    const dr = l.debitMinor ?? 0;
    const cr = l.creditMinor ?? 0;
    const sides = [dr, cr].filter((v) => v !== 0).length;
    if (sides !== 1 || dr < 0 || cr < 0 || !Number.isSafeInteger(dr) || !Number.isSafeInteger(cr)) {
      hard.push({
        rule: "H-02", line: at(i), accountId: l.accountId,
        message: sides === 2 ? "A line cannot have both a debit and a credit." : "Each line needs a debit or a credit greater than zero.",
        fix: "Enter one positive amount on each line; split a two-sided line into two lines.",
      });
    }
  });
  // H-03: debits equal credits, per currency.
  const byCurrency = new Map<string, number>();
  for (const l of lines) {
    const c = l.currency || "INR";
    byCurrency.set(c, (byCurrency.get(c) ?? 0) + (l.debitMinor || 0) - (l.creditMinor || 0));
  }
  for (const [currency, diff] of byCurrency) {
    if (diff !== 0) {
      hard.push({ rule: "H-03", line: null, message: `Debits and credits differ by ${rupees(Math.abs(diff))} (${currency}).`, fix: "Make the debit total equal the credit total." });
    }
  }
  // H-03 ROUNDING_OVER_CAP (§67.10 D3): the rounding line of one document is at most ₹1.
  if (facts.roundingAccountId) {
    const rounding = lines
      .filter((l) => String(l.accountId) === String(facts.roundingAccountId))
      .reduce((sum, l) => sum + (l.debitMinor || 0) + (l.creditMinor || 0), 0);
    if (rounding > ROUNDING_CAP_MINOR) {
      hard.push({
        rule: "H-03", code: "ROUNDING_OVER_CAP", line: lines.findIndex((l) => String(l.accountId) === String(facts.roundingAccountId)) + 1,
        accountId: String(facts.roundingAccountId),
        message: `Rounding of ${rupees(rounding)} is over the ₹1 limit for one document.`,
        fix: "Correct the amounts; only a difference of up to ₹1 may go to Rounding off.",
      });
    }
  }
  // H-08: open period.
  if (facts.periodLockMessage) {
    hard.push({ rule: "H-08", line: null, message: facts.periodLockMessage, fix: "Date the journal in an open period, or ask an admin to reopen the period." });
  }

  // Per-line account rules.
  const netByAccount = new Map<string, number>();
  lines.forEach((l, i) => {
    netByAccount.set(String(l.accountId), (netByAccount.get(String(l.accountId)) ?? 0) + (l.debitMinor || 0) - (l.creditMinor || 0));
    const account = facts.accounts.get(String(l.accountId));
    // H-04: the account exists in this tenant, is active and takes lines.
    if (!account) {
      hard.push({ rule: "H-04", line: at(i), accountId: l.accountId, message: "This account does not exist in this workspace.", fix: "Pick an account from this workspace's chart." });
      return;
    }
    if (!account.active) {
      hard.push({ rule: "H-04", line: at(i), accountId: account.id, message: `${account.name} is inactive.`, fix: "Reactivate the account or pick another one." });
    }
    if (!account.isPosting) {
      hard.push({ rule: "H-04", line: at(i), accountId: account.id, message: `${account.name} is a group account and takes no lines.`, fix: "Pick one of the accounts inside the group." });
    }
    if (!account.accountClass) {
      hard.push({
        rule: "H-04",
        line: at(i),
        accountId: account.id,
        message: `${account.name} has no account class and cannot take postings.`,
        fix: "Classify this account (ACC-07) before posting to it.",
      });
      return;
    }
    const cls = getAccountClass(account.accountClass);

    // I-24 (§67.18.1): tax demand/pre-deposit/DRC-03 entries never hit P&L accounts.
    if (draft.origin === "tax" && (cls.element === "EXPENSE" || cls.element === "INCOME")) {
      hard.push({
        rule: "H-05",
        code: "I_24_NO_PL_POSTING",
        line: at(i),
        accountId: account.id,
        message: `Guard I-24: tax demand entry cannot post to ${cls.element.toLowerCase()} account ${account.name}.`,
        fix: "Post pre-deposits to a deposit asset account or DRC-03 to a provision/liability account.",
      });
    }

    // H-05 (§67.10 D4): the GRNI account takes only inventory receipts and purchase bills, whatever its class allows.
    // shortcut: the side (receipt credits, bill debits) is not checked; receipt reversals and bill credit notes
    // turn it over and neither guide specifies them yet. Check it when INV-04/PRC-04 define those postings.
    const isGrni = facts.grniAccountId != null && String(l.accountId) === String(facts.grniAccountId);
    const isRounding = facts.roundingAccountId != null && String(l.accountId) === String(facts.roundingAccountId);
    if (isGrni) {
      if (!GRNI_ORIGINS.has(draft.origin)) {
        hard.push({
          rule: "H-05", line: at(i), accountId: account.id,
          message: `${account.name} (goods received not invoiced) does not take ${draft.origin.replace(/_/g, " ")} entries.`,
          fix: "Only stock receipts and purchase bills post to GRNI.",
        });
      }
    } else if (isRounding && draft.origin === "sales") {
      // §67.10 D3: invoices round too; the rounding account takes them on top of its class's origins.
    } else if (draft.origin === "opening_balance") {
      // COA-08 (§67.5 flow 1): the opening journal brings every balance in once, whatever the class's usual origins.
    } else if (draft.origin === "year_end_close" && (cls.yearEnd.startsWith("CLOSE_TO_") || YEAR_END_TARGETS.has(account.accountClass))) {
      // ACC-15: the closing journal zeroes every class that closes and credits its target (retained earnings, capital, OCI reserve).
    } else if (!cls.postedBy.includes(draft.origin)) {
      // H-11 / H-05: only the class's owning origins post to it.
      const owned = OWNED_ONLY.has(account.accountClass);
      hard.push({
        rule: owned ? "H-11" : "H-05", line: at(i), accountId: account.id,
        message: `${account.name} does not take ${draft.origin.replace(/_/g, " ")} entries.`,
        fix: cls.postedBy.length ? `Post through ${cls.postedBy.join(", ").replace(/_/g, " ")}.` : "Pick a posting account.",
      });
    } else if (draft.origin === "manual" && cls.manualPosting === "ADJUSTMENT_ONLY") {
      const missing = [!draft.isAdjustment && "mark it as an adjustment", !draft.reason?.trim() && "give a reason", cls.partyType && !l.partyId && `name the ${cls.partyType}`].filter(Boolean);
      if (missing.length) {
        hard.push({ rule: "H-05", code: "ADJUSTMENT_REQUIRED", line: at(i), accountId: account.id, message: `${account.name} takes manual lines only as adjustments.`, fix: `To adjust it, ${missing.join(", ")}.` });
      }
    }
    // H-06: party-tracked accounts name a party of that type in this tenant.
    // §67.10 D2: a payroll journal for a run in this tenant whose employee rows tie to its totals needs no employee.
    if (cls.partyType === "employee" && draft.origin === "payroll" && draft.payrollRunId) {
      if (!facts.payrollRun?.tiesOut) {
        hard.push({
          rule: "H-06", line: at(i), accountId: account.id,
          message: facts.payrollRun ? "The payroll run's employee rows do not add up to its totals." : "The payroll run on this journal is not in this workspace.",
          fix: "Recompute the payroll run, then post it again.",
        });
      }
    } else if (cls.partyType) {
      const types = l.partyId ? facts.parties.get(String(l.partyId)) : undefined;
      if (!types?.has(cls.partyType)) {
        const source = cls.partyType === "customer" ? "Invoices" : cls.partyType === "vendor" ? "Vendor Bills" : "Payroll";
        hard.push({
          rule: "H-06", code: "PARTY_REQUIRED", line: at(i), accountId: account.id,
          message: l.partyId ? `The ${cls.partyType} on this line is not in this workspace.` : `${account.name} needs ${cls.partyType === "employee" ? "an" : "a"} ${cls.partyType} on this line.`,
          fix: `Pick the ${cls.partyType}, or post through ${source}.`,
        });
      }
    }
    // H-07: required/blocked dimensions present (tenant global + per-account FIN-E08 rules).
    const requiredDims = new Set([...facts.requiredDimensions, ...(account.requiredDimensions ?? [])]);
    for (const dim of requiredDims) {
      if (!l.dimensions?.[dim]) {
        hard.push({ rule: "H-07", line: at(i), accountId: account.id, message: `This line needs a ${dim}.`, fix: `Pick the ${dim}.` });
      }
    }
    for (const dim of account.blockedDimensions ?? []) {
      if (l.dimensions?.[dim]) {
        hard.push({ rule: "H-07", line: at(i), accountId: account.id, message: `${account.name} blocks the ${dim} dimension.`, fix: `Remove the ${dim} dimension from this line.` });
      }
    }
    // S-04: large cash movement.
    if (cls.softRules.includes("S-04") && Math.max(l.debitMinor || 0, l.creditMinor || 0) >= facts.cashLimitMinor) {
      soft.push({ rule: "S-04", line: at(i), accountId: account.id, message: `Cash of ${rupees(Math.max(l.debitMinor || 0, l.creditMinor || 0))} is at or above the cash limit.`, fix: "Check that this was really cash; large amounts usually go through the bank." });
    }
  });

  // H-10: one account both debited and credited, unless the lines differ in a dimension.
  const seen = new Map<string, { dr: Set<string>; cr: Set<string>; line: number }>();
  lines.forEach((l, i) => {
    const key = String(l.accountId);
    const entry = seen.get(key) ?? { dr: new Set<string>(), cr: new Set<string>(), line: at(i) };
    (l.debitMinor > 0 ? entry.dr : entry.cr).add(dimsKey(l.dimensions));
    seen.set(key, entry);
  });
  for (const [accountId, { dr, cr, line }] of seen) {
    if ([...dr].some((k) => cr.has(k))) {
      hard.push({ rule: "H-10", line, accountId, message: "The same account is debited and credited in one journal.", fix: "Use two different accounts, or tag the lines with different dimensions for a reclass." });
    }
  }

  // Balance rules: H-09 cash floor, S-07 bank overdraft, S-01 opposite of normal balance.
  for (const [accountId, net] of netByAccount) {
    const account = facts.accounts.get(accountId);
    if (!account?.accountClass || net === 0) continue;
    const cls = getAccountClass(account.accountClass);
    const after = account.balanceMinor + net;
    const line = lines.findIndex((l) => String(l.accountId) === accountId) + 1;
    if (cls.balanceFloor === "ZERO" && net < 0 && after < 0) {
      hard.push({
        rule: "H-09",
        code: "CASH_BELOW_ZERO",
        line,
        accountId,
        message: `${account.name} would go to ${rupees(after)}; cash cannot be negative.`,
        fix: "Record the cash receipt first, or pay from the bank.",
      });
      continue;
    }
    if (cls.balanceFloor === "OVERDRAFT_LIMIT" && net < 0 && after < -account.overdraftLimitMinor) {
      soft.push({ rule: "S-07", line, accountId, message: `${account.name} would go to ${rupees(after)}, beyond its overdraft limit.`, fix: "Check the bank balance, or set the overdraft limit on the account." });
      continue;
    }
    const opposite = cls.normalBalance === "DEBIT" ? net < 0 && after < 0 : cls.normalBalance === "CREDIT" ? net > 0 && after > 0 : false;
    // Rounding off is debited or credited by nature; the ₹1 cap above governs it, not S-01.
    if (opposite && cls.softRules.includes("S-01") && accountId !== String(facts.roundingAccountId)) {
      soft.push({ rule: "S-01", line, accountId, message: `${account.name} would end with a ${after < 0 ? "credit" : "debit"} balance, the opposite of its normal side.`, fix: "Check the sides of the entry." });
    }
  }

  // Journal-shape soft rules.
  const classes = lines.map((l) => facts.accounts.get(String(l.accountId))?.accountClass);
  const elementAt = (i: number) => (classes[i] ? getAccountClass(classes[i]!).element : null);
  const firstLine = (pred: (i: number) => boolean) => lines.findIndex((_, i) => pred(i)) + 1;
  const nominal = (i: number) => elementAt(i) === "INCOME" || elementAt(i) === "EXPENSE";
  if (!CLOSE_ORIGINS.has(draft.origin) && draft.origin !== "opening_balance" && lines.some((_, i) => nominal(i)) && lines.some((_, i) => elementAt(i) === "EQUITY")) {
    soft.push({ rule: "S-02", line: firstLine((i) => elementAt(i) === "EQUITY"), message: "An income or expense account is posted against equity.", fix: "Confirm this is intended (for example, the owner paid a business expense personally) or post against cash, bank or a payable." });
  }
  const hasSettlement = classes.some((c) => c && SETTLEMENT.has(c));
  if (lines.some((_, i) => elementAt(i) === "INCOME") && lines.some((_, i) => elementAt(i) === "EXPENSE") && !hasSettlement) {
    soft.push({ rule: "S-03", line: firstLine((i) => elementAt(i) === "INCOME"), message: "Income is posted against an expense with no cash, bank, receivable or payable line.", fix: "Confirm the netting is intended." });
  }
  const vt = draft.voucherType?.toLowerCase();
  const cashLike = (i: number) => Boolean(classes[i] && CASH_OR_BANK.has(classes[i]!));
  if ((vt === "contra" && lines.some((_, i) => classes[i] && !cashLike(i))) || ((vt === "payment" || vt === "receipt") && !lines.some((_, i) => cashLike(i)))) {
    soft.push({ rule: "S-05", line: null, message: `The voucher type "${draft.voucherType}" does not match the accounts used.`, fix: vt === "contra" ? "A contra moves money between cash and bank accounts only." : "A payment or receipt needs a cash or bank line." });
  }
  if (facts.anomalyScore != null && facts.anomalyScore >= (facts.anomalyThreshold ?? DEFAULT_ANOMALY_THRESHOLD)) {
    soft.push({ rule: "S-06", line: null, message: "This entry looks unusual for these accounts and parties.", fix: "Check the amount and the party." });
  }

  // Cleared flags: by someone other than the creator, with a reason.
  const valid = (draft.acknowledgements ?? []).filter(
    (a) => a.reason?.trim() && a.clearedBy && String(a.clearedBy) !== String(draft.createdBy ?? ""),
  );
  const cleared = (f: RuleViolation) => valid.find((a) => a.rule === f.rule && a.line === f.line);
  const acknowledged = soft.map(cleared).filter((a): a is RuleAcknowledgement => Boolean(a));
  const flags = soft.filter((f) => !cleared(f));

  return {
    status: hard.length ? "rejected" : flags.length ? "needs_review" : "clear",
    violations: hard,
    flags,
    acknowledged,
  };
}

const LOCK_MODULE: Partial<Record<JournalOrigin, Exclude<(typeof TRANSACTION_LOCK_MODULE)[keyof typeof TRANSACTION_LOCK_MODULE], "all">>> = {
  sales: TRANSACTION_LOCK_MODULE.SALES,
  revenue_recognition: TRANSACTION_LOCK_MODULE.SALES,
  purchase: TRANSACTION_LOCK_MODULE.PURCHASES,
  banking: TRANSACTION_LOCK_MODULE.BANKING,
};

export interface GuardContext {
  tenantId: string;
  session?: ClientSession | null;
  actorId?: string;
  mode?: PostingGuardMode;
  isAgent?: boolean;
  anomalyScore?: number;
}

/** Reads what the rules need, inside the caller's transaction when there is one. */
export async function loadGuardFacts(draft: JournalDraft, ctx: GuardContext): Promise<GuardFacts> {
  const { tenantId } = ctx;
  const session = ctx.session ?? null;
  const ids = [...new Set((draft.lines ?? []).map((l) => String(l.accountId)).filter((id) => mongoose.isValidObjectId(id)))];
  const objectIds = ids.map((id) => new mongoose.Types.ObjectId(id));
  const partyIds = [...new Set((draft.lines ?? []).map((l) => l.partyId).filter((id): id is string => Boolean(id) && mongoose.isValidObjectId(id)).map(String))];

  // Sequential on purpose: never run operations in parallel on one transaction session (C-40).
  const accounts = await Account.find({ _id: { $in: objectIds }, tenantId }, null, { session })
    .select("accountName name accountClass status isActive isPosting overdraftLimitMinor dimensionPolicy")
    .lean<Array<Record<string, any>>>();
  // shortcut: sums posted lines per account on every call; switch to ledger_balances when ACC-10 lands.
  const balances = await JournalEntry.aggregate<{ _id: mongoose.Types.ObjectId; net: number }>([
    { $match: { tenantId, status: DOCUMENT_STATUS.POSTED, "lineIds.accountId": { $in: objectIds } } },
    { $unwind: "$lineIds" },
    { $match: { "lineIds.accountId": { $in: objectIds } } },
    { $group: { _id: "$lineIds.accountId", net: { $sum: { $subtract: [{ $ifNull: ["$lineIds.debit", 0] }, { $ifNull: ["$lineIds.credit", 0] }] } } } },
  ]).session(session);
  const findParties = async (model: mongoose.Model<any>) =>
    partyIds.length ? model.find({ _id: { $in: partyIds }, tenantId }, "_id", { session }).lean<Array<{ _id: unknown }>>() : [];
  const customers = await findParties(Customer);
  const vendors = await findParties(Vendor);
  const employees = await findParties(Employee);
  // shortcut: Expense.employeeId references User._id (not Employee._id), so an active tenant User counts as an employee for origin=expenses.
  const expenseUsers =
    draft.origin === "expenses" && partyIds.length && mongoose.models?.User && typeof User?.find === "function"
      ? await User.find({ _id: { $in: partyIds }, tenantId }, "_id", { session }).lean<Array<{ _id: unknown }>>()
      : [];
  const partyRoles = partyIds.length
    ? await PartyRole.find({ partyId: { $in: partyIds }, tenantId, status: { $ne: "blocked" } }, "partyId role", { session }).lean<
        Array<{ partyId: unknown; role: string }>
      >()
    : [];

  // Sequential on purpose (C-40); resolve each watched role independently so one broken role never hides another.
  const roleIds: Partial<Record<"rounding" | "grni", string | null>> = {};
  for (const role of ["rounding", "grni"] as const) {
    try {
      const found = await resolveRoleAccounts(tenantId, [role], { session, persist: false });
      roleIds[role] = found.get(role) ? String(found.get(role)!._id) : null;
    } catch (error) {
      // A misconfigured role is reported where the role is used (ACC-08); here it only means "no such account".
      if (!(error instanceof AccountRoleError)) throw error;
      roleIds[role] = null;
    }
  }
  const roleId = (role: "rounding" | "grni") => roleIds[role] ?? null;
  let payrollRun: GuardFacts["payrollRun"];
  if (draft.payrollRunId) {
    const run = mongoose.isValidObjectId(draft.payrollRunId)
      ? await Payroll.findOne({ _id: draft.payrollRunId, tenantId }, "lineItems.grossSalary lineItems.netSalary totals", { session })
          .lean<{ lineItems?: Array<{ grossSalary?: number; netSalary?: number }>; totals?: { totalGross?: number; totalNet?: number } }>()
      : null;
    const sum = (key: "grossSalary" | "netSalary") => (run?.lineItems ?? []).reduce((s, li) => s + toMinor(li[key] ?? 0), 0);
    payrollRun = run
      ? { tiesOut: (run.lineItems?.length ?? 0) > 0 && sum("grossSalary") === toMinor(run.totals?.totalGross ?? 0) && sum("netSalary") === toMinor(run.totals?.totalNet ?? 0) }
      : null;
  }

  const balanceById = new Map(balances.map((b) => [String(b._id), toMinor(b.net)]));
  const accountMap = new Map<string, GuardAccount>(
    accounts.map((a) => [
      String(a._id),
      {
        id: String(a._id),
        name: a.accountName || a.name || "This account",
        accountClass: isAccountClassId(a.accountClass) ? a.accountClass : undefined,
        active: a.isActive !== false && (a.status ?? "active") === "active",
        isPosting: a.isPosting !== false && a.accountClass !== "group",
        overdraftLimitMinor: a.overdraftLimitMinor ?? 0,
        balanceMinor: balanceById.get(String(a._id)) ?? 0,
        ...(a.dimensionPolicy?.required?.length ? { requiredDimensions: normalizePolicyDims(a.dimensionPolicy.required) } : {}),
        ...(a.dimensionPolicy?.blocked?.length ? { blockedDimensions: normalizePolicyDims(a.dimensionPolicy.blocked) } : {}),
      },
    ]),
  );

  // shortcut: bills store vendors as Customer partners, so a Customer record also counts as a vendor.
  const parties = new Map<string, Set<PartyType>>();
  const add = (rows: Array<{ _id: unknown }>, types: PartyType[]) =>
    rows.forEach((r) => types.forEach((t) => (parties.get(String(r._id)) ?? parties.set(String(r._id), new Set()).get(String(r._id))!).add(t)));
  add(customers, ["customer", "vendor"]);
  add(vendors, ["vendor"]);
  add(employees, ["employee"]);
  add(expenseUsers, ["employee"]);
  for (const pr of partyRoles) {
    if (pr.role === "customer" || pr.role === "vendor" || pr.role === "employee") {
      (parties.get(String(pr.partyId)) ?? parties.set(String(pr.partyId), new Set()).get(String(pr.partyId))!).add(pr.role);
    }
  }

  let periodLockMessage: string | null = null;
  try {
    await assertTransactionNotLocked(tenantId, LOCK_MODULE[draft.origin] ?? TRANSACTION_LOCK_MODULE.ACCOUNTANT, draft.date);
  } catch (error) {
    if (!(error instanceof TransactionLockError)) throw error;
    periodLockMessage = error.message;
  }

  return {
    accounts: accountMap,
    parties,
    periodLockMessage,
    requiredDimensions: [], // shortcut: no tenant dimension settings yet (§66.3 H-07); read them when they exist
    cashLimitMinor: DEFAULT_CASH_LIMIT_MINOR,
    anomalyScore: ctx.anomalyScore,
    roundingAccountId: roleId("rounding"),
    grniAccountId: roleId("grni"),
    payrollRun,
  };
}

export async function guardJournal(draft: JournalDraft, ctx: GuardContext): Promise<GuardResult & { mode: PostingGuardMode; blocking: boolean }> {
  const mode = await resolveTenantGuardMode(ctx.tenantId, { mode: ctx.mode, session: ctx.session, isAgent: ctx.isAgent });
  if (mode === "off") return { status: "clear", violations: [], flags: [], acknowledged: [], mode, blocking: false };

  let result: GuardResult;
  try {
    result = evaluateJournal(draft, await loadGuardFacts(draft, ctx));
  } catch (error) {
    // Observe mode must never break a posting; a transient transaction error still propagates so the retry runs.
    const transient = (error as { hasErrorLabel?: (l: string) => boolean })?.hasErrorLabel?.("TransientTransactionError");
    if (mode === "enforce" || transient) throw error;
    console.error("[posting-guard] check failed, posting continues (observe):", (error as Error)?.message);
    return { status: "clear", violations: [], flags: [], acknowledged: [], mode, blocking: false };
  }
  if (result.status !== "clear") {
    // Observe-mode evidence for ACC-09; never logs amounts or names beyond the rule messages.
    console.warn("[posting-guard]", JSON.stringify({
      mode, tenantId: ctx.tenantId, origin: draft.origin, status: result.status,
      rules: [...result.violations, ...result.flags].map((v) => `${v.rule}${v.line ? `@${v.line}` : ""}`),
    }));
  }
  return { ...result, mode, blocking: mode === "enforce" && result.status === "rejected" };
}
