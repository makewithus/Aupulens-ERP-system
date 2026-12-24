/**
 * What the journal screen and the posting code both need to know about a manual journal: which party a class asks for,
 * and whether the entry is an adjustment. Client-safe: no models here.
 */
import { getAccountClass, isAccountClassId, type PartyType } from "@/lib/accounting/classes/registry";
import { businessDate, isValidDateOnly } from "@/lib/accounting/reportDate";
import { resolveDate } from "@/lib/resolvers/date";

/** COA-09: `header.ref` tag of a tagged adjustment (§66.2 ADJUSTMENT_ONLY): "Adjustment: <reason>". */
export const ADJUSTMENT_REF_PREFIX = "Adjustment: ";
export const isAdjustmentRef = (ref: unknown): ref is string =>
  typeof ref === "string" && ref.startsWith(ADJUSTMENT_REF_PREFIX) && ref.trim().length > ADJUSTMENT_REF_PREFIX.trim().length;

/** The fields say it; an entry made before them says it in its reference. */
export function journalAdjustment(j: { isAdjustment?: unknown; adjustmentReason?: unknown; header?: { ref?: unknown } } | null | undefined): { isAdjustment: boolean; reason: string } {
  if (j?.isAdjustment === true) return { isAdjustment: true, reason: typeof j.adjustmentReason === "string" ? j.adjustmentReason.trim().slice(0, 500) : "" };
  const ref = j?.header?.ref;
  return isAdjustmentRef(ref) ? { isAdjustment: true, reason: ref.slice(ADJUSTMENT_REF_PREFIX.length).trim() } : { isAdjustment: false, reason: "" };
}

/** The party a line on this class must name; null when it takes none; undefined when the account has no class to decide by. */
export function linePartyType(accountClass: unknown): PartyType | null | undefined {
  return isAccountClassId(accountClass) ? getAccountClass(accountClass).partyType : undefined;
}

/** Classes that take a manual line only as an adjustment with a reason. */
export function needsAdjustment(accountClass: unknown): boolean {
  return isAccountClassId(accountClass) && getAccountClass(accountClass).manualPosting === "ADJUSTMENT_ONLY";
}

type AmountLine = { debit?: unknown; credit?: unknown };
const paise = (v: unknown) => Math.round((Number(v) || 0) * 100);
/** Debits less credits, in paise. */
export const journalDifference = (lines: AmountLine[] = []) => lines.reduce((sum, l) => sum + paise(l.debit) - paise(l.credit), 0);

type Side = "debit" | "credit";
export type GridLine = AmountLine & { accountId?: any; /** JRN-06: the side the screen filled, not the person. */ auto?: Side } & Record<string, any>;
/** GST and TDS amounts come from the tax rules, never from what is missing. */
export const isTaxLine = (accountClass: unknown) => accountClass === "tax_input" || accountClass === "tax_output";
const signed = (minor: number) => ({ debit: Math.max(minor, 0) / 100, credit: Math.max(-minor, 0) / 100 });

/** JRN-06: puts the balancing amount on the last line with no amount typed, marked Auto. Fills nothing else. */
export function fillOtherSide(lines: GridLine[], on: boolean, classOf: (line: GridLine) => unknown): GridLine[] {
  if (!on) return lines;
  const next = lines.map((l) => (l.auto ? { ...l, debit: 0, credit: 0, auto: undefined } : l));
  const difference = journalDifference(next);
  const at = next.findLastIndex((l) => !paise(l.debit) && !paise(l.credit) && !isTaxLine(classOf(l)));
  if (difference && at >= 0) next[at] = { ...next[at], ...signed(-difference), auto: difference > 0 ? "credit" : "debit" };
  return next;
}

/** An amount the person types is theirs; typing on an Auto line replaces what the screen filled. */
export function typeAmount(line: GridLine, side: Side, value: number): GridLine {
  return { ...line, ...(line.auto ? { debit: 0, credit: 0 } : {}), [side]: value, auto: undefined };
}

/** "Put it on this line": changes that line by the difference, so the entry balances. */
export function putDifferenceOn(lines: GridLine[], index: number): GridLine[] {
  const own = journalDifference([lines[index]]) - journalDifference(lines);
  return lines.map((l, i) => (i === index ? { ...l, ...signed(own), auto: undefined } : l));
}

const dayOf = (date: unknown) => (date ? businessDate(date as Date | string) : null) ?? "";
const dmy = (day: string) => day.split("-").reverse().join("/");

/** JRN-03: why this "Reverse on" date cannot be used, or null. Dates are business days (YYYY-MM-DD). */
export function reverseOnProblem(reverseOn: unknown, entryDate: unknown, sameDayOk = false): string | null {
  if (typeof reverseOn !== "string" || !isValidDateOnly(reverseOn)) return "The reversal date is not a valid date.";
  const entryDay = dayOf(entryDate);
  if (sameDayOk ? reverseOn < entryDay : reverseOn <= entryDay) return `The reversal date must be ${sameDayOk ? "on or " : ""}after the entry's date (${dmy(entryDay)}).`;
  return null;
}

/** Takes "…, reverse it on 1 December" off the end of a sentence, so the date is used and never dropped. */
export function splitReversal(sentence: string): { text: string; reversal: string | null } {
  const m = sentence.match(/^(.+?)[\s,;.]+(?:(?:and|then)\s+)*reverse(?:d|s)?(?:\s+(?:it|this|that))?(?:\s+on)?\s+(.+?)[\s.]*$/i);
  return m ? { text: m[1].trim(), reversal: m[2].trim() } : { text: sentence.trim(), reversal: null };
}

/** The day a reversal phrase means for this entry; null when it cannot be read. */
export function reversalDay(phrase: string, entryDate: unknown, now = new Date()): string | null {
  const found = resolveDate(phrase, now);
  if (!found.ok) return null;
  const entryDay = dayOf(entryDate);
  if (found.isoDate > entryDay || /\d{4}/.test(phrase)) return found.isoDate;
  // "1 January" on a December entry is next year's; a date just gone by is left for the person to correct.
  const next = `${Number(found.isoDate.slice(0, 4)) + 1}${found.isoDate.slice(4)}`;
  return isValidDateOnly(next) && Date.parse(next) - Date.parse(entryDay) <= 183 * 86_400_000 ? next : found.isoDate;
}

export type EffectLine = { name: string; accountClass?: unknown; party?: string; debit?: unknown; credit?: unknown };

/** JRN-03: what the entry does, in plain English, from the account classes. Says so when it cannot tell. */
export function journalEffect(lines: EffectLine[]): string[] {
  const net = new Map<string, EffectLine & { minor: number }>();
  let difference = 0;
  for (const l of lines) {
    const minor = Math.round((Number(l.debit) || 0) * 100) - Math.round((Number(l.credit) || 0) * 100);
    difference += minor;
    if (!l.name || !minor) continue;
    const key = `${l.name}|${l.party ?? ""}`;
    const row = net.get(key) ?? { ...l, minor: 0 };
    row.minor += minor;
    net.set(key, row);
  }
  if (!net.size) return [];
  const rupees = (minor: number) => `₹${(Math.abs(minor) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (difference) return [`Debits and credits differ by ${rupees(difference)}, so this cannot post yet.`];
  return [...net.values()].filter((r) => r.minor).map((r) => {
    if (!isAccountClassId(r.accountClass)) return `${r.name}: the effect is not known, because the account has no class.`;
    if (r.party && (r.accountClass === "trade_payable" || r.accountClass === "capital_creditor")) return `You owe ${r.party} ${rupees(r.minor)} ${r.minor > 0 ? "less" : "more"}.`;
    if (r.party && r.accountClass === "trade_receivable") return `${r.party} owes you ${rupees(r.minor)} ${r.minor > 0 ? "more" : "less"}.`;
    const up = (getAccountClass(r.accountClass).normalBalance === "DEBIT") === r.minor > 0;
    return `${r.name}${r.party ? ` (${r.party})` : ""} goes ${up ? "up" : "down"} by ${rupees(r.minor)}.`;
  });
}

/** JRN-04: what a person still has to do with this journal, or null. The list's "needs action" filter selects the same rows. */
export function journalNeeds(j: any, today: string): string | null {
  if (j.status === "posted" || j.voucherStatus === "posted") {
    return !j.isReversed && j.reverseOn && j.reverseOn <= today ? `The reversal planned for ${dmy(j.reverseOn)} has not posted. Check that the period is open, then reverse it.` : null;
  }
  if ([j.status, j.voucherStatus].includes("cancelled")) return null;
  if (j.voucherStatus === "rejected" || j.status === "rejected") return `Rejected${j.approvalDetails?.reason ? `: ${j.approvalDetails.reason}` : ""}. Correct it and post it again.`;
  if (j.approvalRequired && !j.approvalDetails?.approvedAt) return "Waiting for another user's approval.";
  if (j.voucherStatus === "pending_approval") return "Waiting for approval.";
  if (j.guard?.mode === "enforce" && j.guard?.status === "needs_review") return "Waiting for another user to clear its review points.";
  return j.voucherStatus === "approved" ? "Approved. Ready to post." : "Draft, not posted.";
}
