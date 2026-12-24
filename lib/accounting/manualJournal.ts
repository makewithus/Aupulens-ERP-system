/**
 * JRN-01/02: what a manual journal must say before it posts, whatever POSTING_GUARD_MODE is. The guard finds the
 * problems (`checkJournal`, the same check the screen shows); this refuses the two a person can always put right: a missing
 * or wrong party, and an adjustment that is not marked or not explained. Drafts may stay incomplete.
 */
import { checkJournal, journalOrigin } from "@/lib/accounting/posting";

const REFUSED = new Set(["ADJUSTMENT_REQUIRED", "PARTY_REQUIRED"]);

export async function manualJournalRefusal(tenantId: string, journal: Record<string, any>) {
  if (journalOrigin(journal) !== "manual") return null;
  const { violations } = await checkJournal({
    tenantId, origin: "manual", header: journal.header, lineIds: journal.lineIds, voucherType: journal.voucherType,
    isAdjustment: journal.isAdjustment, adjustmentReason: journal.adjustmentReason,
  });
  const refused = violations.filter((v) => v.code && REFUSED.has(v.code));
  if (!refused.length) return null;
  const message = refused.map((v) => `${v.line ? `Line ${v.line}: ` : ""}${v.message} ${v.fix}`).join(" ");
  return { error: message, code: "POSTING_RULE_FAILED" as const, violations: refused };
}
