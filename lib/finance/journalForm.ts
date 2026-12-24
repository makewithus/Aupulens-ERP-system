/**
 * What the journal screen and the posting code both need to know about a manual journal: which party a class asks for,
 * and whether the entry is an adjustment. Client-safe: no models here.
 */
import { getAccountClass, isAccountClassId, type PartyType } from "@/lib/accounting/classes/registry";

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
