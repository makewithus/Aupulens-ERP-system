/**
 * Posting guard (PRD §66.3, ticket ACC-04).
 *
 * `guardJournal(draft, ctx)` is the one rule check every journal from every module goes through
 * before it is posted. It is pure: the caller loads accounts, balances and the period lock inside
 * its transaction and passes them in (see ACC-05 for the wiring), so the rules are unit-testable
 * with no DB and identical for the UI dry run (ACC-06), the API, payroll, AI tools and the close.
 *
 * Hard rules (H-xx) block the post. Soft rules (S-xx) let it through to review: the journal is
 * posted only once a second user acknowledges each flag with a reason.
 * Amounts are compared in integer minor units (paise), per §37A.
 */
import {
  ACCOUNT_CLASSES,
  type AccountClassDef,
  type AccountClassId,
  type JournalOrigin,
  type PartyType,
  type SoftRuleId,
} from "@/lib/accounting/classes/registry";

export type HardRuleId = "H-01" | "H-02" | "H-03" | "H-04" | "H-05" | "H-06" | "H-07" | "H-08" | "H-09" | "H-10" | "H-11" | "H-12";

export interface GuardLine {
  accountId: string;
  debit?: number | null; // major units (rupees), as stored today
  credit?: number | null;
  partyId?: string | null;
  partyType?: PartyType | null;
  dimensions?: Record<string, string | null | undefined>;
  isAdjustment?: boolean;
  adjustmentReason?: string | null;
  /** Document reference a class may demand on manual lines (dividend: board resolution). */
  reference?: string | null;
}

export interface GuardDraft {
  date: Date | string;
  origin: JournalOrigin;
  voucherType?: string | null; // journal | payment | receipt | contra | sales | purchase ...
  createdBy?: string | null;
  /** Set by payroll runs; their employee_payable lines reconcile to the payroll register instead of naming employees (§67.10 D2). */
  payrollRunId?: string | null;
  lines: GuardLine[];
  /** Soft-flag acknowledgements; valid only with a reason and from someone other than the creator. */
  acknowledgements?: { rule: SoftRuleId; reason: string; by: string }[];
}

export interface GuardAccount {
  id: string;
  name: string;
  /** null = unclassified (legacy account the ACC-07 script has not reached). */
  accountClass: AccountClassId | null;
  isGroup: boolean;
  active: boolean;
  /** Signed balance before this journal, minor units, debit positive. Needed for H-09, S-01, S-07. */
  balanceMinor?: number;
  /** Bank overdraft limit in minor units (positive number). Default 0. */
  overdraftLimitMinor?: number;
  /** Account roles (ACC-08), e.g. ROUNDING, GRNI. */
  roles?: string[];
}

export interface GuardContext {
  accounts: ReadonlyMap<string, GuardAccount>;
  /** Last locked date for this journal's module (TransactionLock / closed period). Dates on or before it are refused. */
  lockedThrough?: Date | null;
  /** Status of the stored journal this draft would change, if any. */
  existingStatus?: string | null;
  /** Dimension keys every nominal (P&L) line must carry, when the tenant turns them on. */
  requiredDimensions?: string[];
  /** Known parties, as `${type}:${id}`. When given, H-06 also checks the party exists in the tenant. */
  knownParties?: ReadonlySet<string>;
  /** S-04: tenant cash limit in minor units. Default ₹2,00,000. */
  cashLimitMinor?: number;
  /** S-06: anomaly score from the AI-15 agent and the threshold that raises a flag. */
  anomalyScore?: number;
  anomalyThreshold?: number;
}

export interface RuleResult {
  rule: HardRuleId | SoftRuleId;
  /** Specific error code where the spec names one (e.g. ROUNDING_OVER_CAP). */
  code?: string;
  line?: number; // 1-based, as a person counts lines
  accountId?: string;
  message: string;
  fix: string;
  acknowledged?: { reason: string; by: string };
}

export interface GuardResult {
  /** No hard violation. */
  ok: boolean;
  violations: RuleResult[];
  flags: RuleResult[];
  /** Some soft flag has no valid acknowledgement: the journal goes to needs_review instead of posting. */
  needsReview: boolean;
}

export const DEFAULT_CASH_LIMIT_MINOR = 2_00_000 * 100;
/** §67.10 D3: a rounding line may absorb at most ₹1 per document. */
export const ROUNDING_CAP_MINOR = 100;

export const toMinor = (amount: number | null | undefined) => Math.round((Number(amount) || 0) * 100);

const ADJUSTABLE_ORIGINS = new Set<JournalOrigin>(["manual"]);

export function guardJournal(draft: GuardDraft, ctx: GuardContext): GuardResult {
  const violations: RuleResult[] = [];
  const flags: RuleResult[] = [];
  const hard = (r: RuleResult) => violations.push(r);
  const soft = (r: RuleResult) => flags.push(r);

  // H-12: posted journals are never edited; corrections are reversals.
  if (ctx.existingStatus === "posted") {
    hard({ rule: "H-12", message: "This journal is already posted and cannot be changed.", fix: "Post a reversal, then a new journal." });
  }

  // H-01
  if (draft.lines.length < 2) {
    hard({ rule: "H-01", message: "A journal needs at least two lines.", fix: "Add the other side of the entry." });
  }

  // H-08: open period.
  const date = new Date(draft.date);
  if (Number.isNaN(date.getTime())) {
    hard({ rule: "H-08", message: "The journal date is not a valid date.", fix: "Pick the entry date." });
  } else if (ctx.lockedThrough && date.getTime() <= new Date(ctx.lockedThrough).getTime()) {
    hard({
      rule: "H-08",
      message: `The books are locked up to ${new Date(ctx.lockedThrough).toISOString().slice(0, 10)}.`,
      fix: "Use a date in an open period, or ask an admin to reopen the period.",
    });
  }

  type Resolved = { n: number; line: GuardLine; acc?: GuardAccount; cls?: AccountClassDef; dr: number; cr: number };
  const resolved: Resolved[] = draft.lines.map((line, i) => {
    const acc = ctx.accounts.get(String(line.accountId));
    return {
      n: i + 1,
      line,
      acc,
      cls: acc?.accountClass ? ACCOUNT_CLASSES[acc.accountClass] : undefined,
      dr: toMinor(line.debit),
      cr: toMinor(line.credit),
    };
  });

  let totalDr = 0;
  let totalCr = 0;
  for (const r of resolved) {
    const at = { line: r.n, accountId: r.line.accountId };

    // H-02: exactly one side, positive.
    if (r.dr < 0 || r.cr < 0 || (r.dr > 0) === (r.cr > 0)) {
      hard({ rule: "H-02", ...at, message: `Line ${r.n} must have either a debit or a credit greater than zero, not both.`, fix: "Put the amount on one side only, or remove the line." });
    }
    totalDr += r.dr;
    totalCr += r.cr;

    // H-04: account exists, active, posting, classified.
    if (!r.acc) {
      hard({ rule: "H-04", ...at, message: `Line ${r.n} uses an account that does not exist in this company.`, fix: "Pick an account from the chart of accounts." });
      continue;
    }
    if (r.acc.isGroup) {
      hard({ rule: "H-04", ...at, message: `${r.acc.name} is a group account and holds only other accounts.`, fix: "Post to one of its child accounts." });
    }
    if (!r.acc.active) {
      hard({ rule: "H-04", ...at, message: `${r.acc.name} is inactive.`, fix: "Reactivate the account or pick another." });
    }
    if (!r.cls) {
      hard({ rule: "H-04", ...at, message: `${r.acc.name} has no account class, so its rules are unknown.`, fix: "Set the account's class in Accounts." });
      continue;
    }

    // D4: Goods received not invoiced takes only inventory receipts (credit) and the purchase bill match (debit);
    // for a GRNI account this role rule replaces the class's origin list.
    if (r.acc.roles?.includes("GRNI")) {
      if (!((draft.origin === "inventory" && r.cr > 0) || (draft.origin === "purchase" && r.dr > 0))) {
        hard({ rule: "H-05", ...at, message: `${r.acc.name} (goods received not invoiced) is posted only by inventory receipts and the bill match.`, fix: "Post the receipt in Inventory, or match the purchase bill to it." });
      }
    } else {
      // H-05 / H-11: who may post to this class.
      const isManual = ADJUSTABLE_ORIGINS.has(draft.origin);
      if (isManual) {
        if (r.cls.manualPosting === "BLOCKED") {
          hard({ rule: r.cls.nature === "SYSTEM" || r.acc.accountClass === "retained_earnings" || r.acc.accountClass === "accumulated_depreciation" ? "H-11" : "H-05", ...at, message: `${r.acc.name} (${r.cls.label}) takes no manual entries.`, fix: `It is posted by: ${r.cls.postedBy.join(", ")}.` });
        } else if (r.cls.manualPosting === "ADJUSTMENT_ONLY" && !(r.line.isAdjustment && r.line.adjustmentReason?.trim())) {
          hard({ rule: "H-05", ...at, message: `${r.acc.name} (${r.cls.label}) takes manual lines only as a tagged adjustment.`, fix: "Mark the line as an adjustment and give a reason, or post through the module that owns it." });
        } else if (r.cls.manualReference && !r.line.reference?.trim()) {
          hard({ rule: "H-05", ...at, message: `${r.acc.name} needs a ${r.cls.manualReference} on manual lines.`, fix: `Enter the ${r.cls.manualReference}.` });
        }
      } else if (!r.cls.postedBy.includes(draft.origin)) {
        hard({ rule: r.cls.manualPosting === "BLOCKED" ? "H-11" : "H-05", ...at, message: `${r.acc.name} (${r.cls.label}) cannot be posted from ${draft.origin}.`, fix: `It is posted by: ${r.cls.postedBy.join(", ")}.` });
      }
    }

    // H-06: party. Payroll runs reconcile employee payables to the register instead (§67.10 D2).
    const payrollRun = draft.origin === "payroll" && !!draft.payrollRunId && r.cls.partyRequired === "employee";
    if (r.cls.partyRequired && !payrollRun) {
      const want = r.cls.partyRequired;
      if (!r.line.partyId) {
        hard({ rule: "H-06", ...at, message: `${r.acc.name} needs a ${want} on this line.`, fix: `Pick the ${want}${want === "vendor" ? ", or post through Vendor Bills" : want === "customer" ? ", or post through Invoices" : ""}.` });
      } else if ((r.line.partyType && r.line.partyType !== want) || (ctx.knownParties && !ctx.knownParties.has(`${want}:${r.line.partyId}`))) {
        hard({ rule: "H-06", ...at, message: `Line ${r.n} must name a ${want} of this company.`, fix: `Pick an existing ${want}.` });
      }
    }

    // H-07: required dimensions on P&L lines.
    if (ctx.requiredDimensions?.length && r.cls.nature === "NOMINAL") {
      const missing = ctx.requiredDimensions.filter((k) => !r.line.dimensions?.[k]);
      if (missing.length) hard({ rule: "H-07", ...at, message: `Line ${r.n} needs ${missing.join(", ")}.`, fix: "Fill in the missing dimensions." });
    }
  }

  // H-03: balanced, in minor units. Zero-total journals are refused (AT-03).
  if (totalDr !== totalCr) {
    hard({ rule: "H-03", message: `Debits (${(totalDr / 100).toFixed(2)}) and credits (${(totalCr / 100).toFixed(2)}) differ by ${(Math.abs(totalDr - totalCr) / 100).toFixed(2)}.`, fix: "Make total debits equal total credits." });
  } else if (totalDr === 0 && draft.lines.length > 0) {
    hard({ rule: "H-03", message: "The journal total is zero.", fix: "Enter the amounts." });
  }

  // D3: the rounding line absorbs at most ₹1 per document.
  const rounding = resolved.filter((r) => r.acc?.roles?.includes("ROUNDING")).reduce((sum, r) => sum + r.dr - r.cr, 0);
  if (Math.abs(rounding) > ROUNDING_CAP_MINOR) {
    hard({ rule: "H-03", code: "ROUNDING_OVER_CAP", message: `Rounding of ${(Math.abs(rounding) / 100).toFixed(2)} is above the ₹1 limit per document.`, fix: "Correct the line amounts; rounding may only absorb up to ₹1." });
  }

  // H-10: one account debited and credited in the same journal, unless the lines differ in a dimension.
  const sides = new Map<string, { dr: Set<string>; cr: Set<string>; firstLine: number }>();
  for (const r of resolved) {
    const key = String(r.line.accountId);
    const dimKey = JSON.stringify(Object.entries(r.line.dimensions ?? {}).filter(([, v]) => v).sort());
    const s = sides.get(key) ?? { dr: new Set(), cr: new Set(), firstLine: r.n };
    if (r.dr > 0) s.dr.add(dimKey);
    if (r.cr > 0) s.cr.add(dimKey);
    sides.set(key, s);
  }
  for (const [accountId, s] of sides) {
    if ([...s.dr].some((d) => s.cr.has(d))) {
      const name = ctx.accounts.get(accountId)?.name ?? "The same account";
      hard({ rule: "H-10", line: s.firstLine, accountId, message: `${name} is both debited and credited in this journal.`, fix: "Net the lines, or split them by department or project if this is a reclass." });
    }
  }

  // Balance effects: H-09 (cash), S-07 (bank), S-01 (opposite to normal balance).
  const movement = new Map<string, number>();
  for (const r of resolved) movement.set(String(r.line.accountId), (movement.get(String(r.line.accountId)) ?? 0) + r.dr - r.cr);
  for (const [accountId, move] of movement) {
    const acc = ctx.accounts.get(accountId);
    const cls = acc?.accountClass ? ACCOUNT_CLASSES[acc.accountClass] : undefined;
    if (!acc || !cls || acc.balanceMinor === undefined || move === 0) continue;
    const after = acc.balanceMinor + move;
    const line = resolved.find((r) => String(r.line.accountId) === accountId)!.n;
    const rupees = (m: number) => (m / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 });

    if (cls.balanceFloor === "ZERO" && after < 0 && move < 0) {
      hard({ rule: "H-09", line, accountId, message: `${acc.name} would go to ${rupees(after)}. Cash cannot be negative.`, fix: "Check the amount, or record the receipt that funds this payment first." });
      continue;
    }
    if (cls.balanceFloor === "OVERDRAFT_LIMIT") {
      if (after < -(acc.overdraftLimitMinor ?? 0) && move < 0) {
        soft({ rule: "S-07", line, accountId, message: `${acc.name} would go to ${rupees(after)}, below its overdraft limit.`, fix: "Confirm the payment (e.g. a cheque issued before funds arrive) or correct the amount." });
      }
      continue;
    }
    if (cls.normalBalance === "EITHER") continue;
    const wrongSide = cls.normalBalance === "DEBIT" ? after < 0 && move < 0 : after > 0 && move > 0;
    if (wrongSide) {
      soft({ rule: "S-01", line, accountId, message: `${acc.name} would end with a ${cls.normalBalance === "DEBIT" ? "credit" : "debit"} balance of ${rupees(Math.abs(after))}, which is unusual for ${cls.label.toLowerCase()}.`, fix: "Confirm this is a correction or reclassification." });
    }
  }

  if (draft.origin !== "close" && draft.origin !== "opening") {
    const classes = resolved.map((r) => r.cls).filter((c): c is AccountClassDef => !!c);
    const nominal = classes.some((c) => c.nature === "NOMINAL");
    // S-02: nominal against equity (Dr Capital / Cr Salary).
    if (nominal && classes.some((c) => c.element === "EQUITY")) {
      soft({ rule: "S-02", message: "An income or expense account is posted against equity.", fix: "Confirm why (e.g. owner paid a business expense personally), or post against cash, bank or a party." });
    }
    // S-03: income against expense with no settlement line.
    const settles = classes.some((c) => ["cash", "bank", "trade_receivable", "trade_payable"].includes(c.id));
    if (classes.some((c) => c.element === "INCOME") && classes.some((c) => c.element === "EXPENSE") && !settles) {
      soft({ rule: "S-03", message: "Income is posted directly against an expense with no cash, bank, customer or vendor line.", fix: "Confirm this is a reclassification." });
    }
  }

  // S-04: single cash receipt or payment at or above the tenant cash limit.
  const cashLimit = ctx.cashLimitMinor ?? DEFAULT_CASH_LIMIT_MINOR;
  for (const r of resolved) {
    if (r.acc?.accountClass === "cash" && Math.max(r.dr, r.cr) >= cashLimit) {
      soft({ rule: "S-04", line: r.n, accountId: r.line.accountId, message: `Cash ${r.dr ? "receipt" : "payment"} of ${(Math.max(r.dr, r.cr) / 100).toLocaleString("en-IN")} is at or above the cash limit.`, fix: "Confirm it complies with the cash limit (s.269ST); otherwise route it through the bank." });
    }
  }

  // S-05: voucher type the person picked does not match the accounts.
  const liquid = (r: Resolved) => r.acc?.accountClass === "cash" || r.acc?.accountClass === "bank";
  const vt = draft.voucherType;
  const vtMismatch =
    (vt === "contra" && resolved.some((r) => !liquid(r))) ||
    (vt === "receipt" && !resolved.some((r) => liquid(r) && r.dr > 0)) ||
    (vt === "payment" && !resolved.some((r) => liquid(r) && r.cr > 0));
  if (vtMismatch) {
    soft({ rule: "S-05", message: `The voucher type "${vt}" does not match these accounts.`, fix: "Change the voucher type, or check the accounts." });
  }

  // S-06: AI anomaly score.
  if (ctx.anomalyScore !== undefined && ctx.anomalyScore >= (ctx.anomalyThreshold ?? 0.8)) {
    soft({ rule: "S-06", message: "This entry is unusual for these accounts and parties.", fix: "Check the amount and accounts before posting." });
  }

  // Soft-flag acknowledgements: a reason, from someone other than the creator.
  for (const f of flags) {
    const ack = draft.acknowledgements?.find((a) => a.rule === f.rule && a.reason?.trim() && a.by && a.by !== draft.createdBy);
    if (ack) f.acknowledged = { reason: ack.reason, by: ack.by };
  }

  return {
    ok: violations.length === 0,
    violations,
    flags,
    needsReview: flags.some((f) => !f.acknowledged),
  };
}

/** HTTP body for a refused post (66.3 error contract). */
export function postingRuleErrorBody(result: GuardResult) {
  return { error: "POSTING_RULE_FAILED" as const, violations: result.violations, flags: result.flags };
}
