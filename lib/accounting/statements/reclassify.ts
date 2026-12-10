/**
 * §62.5.3 step 3 reporting-date reclassifications for statement runs (D17 Batch 2C, AC-COA-AD-03):
 * - current / non-current split of a split-by-maturity leaf (borrowings, leases, provisions) from the
 *   current portion a person gives for the reporting date (`currentPortions`);
 * - wrong-side balances moved to the other side per the template's `wrongSide` rules, never netted:
 *   per party for trade payables / receivables (vendor debits, customer credits), per account for an
 *   overdrawn bank and a debit Suspense;
 * - COA-AD-V04: any other asset/liability account left on the wrong side of its normal balance is
 *   listed; without a person's explanation it blocks FINAL.
 * Runs only: postings and the live ACC-12/14 views are untouched. Pure (no models).
 */
import { getAccountClass } from "@/lib/accounting/classes/registry";
import type { Placement } from "./placement";
import { leafFor, type StatementTemplate } from "./templates";

/** Part of an account's balance (debit-positive paise) shown on another leaf. */
export type Split = { lineId: string; amountMinor: number; reason: string; partyIds?: string[] };

export type ReclassResult = {
  splits: Map<string, Split[]>;
  reclassified: Array<{ accountId: string; lineId: string; amountMinor: number; partyIds?: string[] }>;
  /** Asset/liability accounts on the wrong side with no rule and no explanation (COA-AD-V04, blocks FINAL). */
  unexplained: string[];
  explained: string[];
  /** Balances on a split-by-maturity leaf with no current portion given. */
  maturityMissing: string[];
  /** Current portions larger than the balance, or given for an account not on a split-by-maturity leaf. */
  maturityInvalid: string[];
};

const wrongSide = (p: Placement, minor: number) => {
  const normal = p.classId ? getAccountClass(p.classId).normalBalance : null;
  return normal === "DEBIT" ? minor < 0 : normal === "CREDIT" ? minor > 0 : false;
};

export function reportingReclassifications(input: {
  template: StatementTemplate;
  placements: Placement[];
  balances: ReadonlyMap<string, number>;
  overrides?: ReadonlyMap<string, string>;
  /** accountId → partyId → closing balance (debit-positive paise); lines without a party are left out. */
  partyBalances?: ReadonlyMap<string, ReadonlyMap<string, number>>;
  currentPortions?: Readonly<Record<string, number>>;
  explanations?: Readonly<Record<string, string>>;
}): ReclassResult {
  const { template, placements, balances, overrides, partyBalances, currentPortions = {}, explanations = {} } = input;
  const out: ReclassResult = { splits: new Map(), reclassified: [], unexplained: [], explained: [], maturityMissing: [], maturityInvalid: [] };
  if (template.statement !== "BS") return out;
  const lineOf = new Map(template.lines.map((l) => [l.line_id, l]));
  const placed = new Set<string>();

  for (const p of placements) {
    if (!p.classId || p.element === "INCOME" || p.element === "EXPENSE") continue;
    const raw = balances.get(p.accountId) ?? 0;
    const leaf = leafFor(template, p, overrides?.get(p.accountId));
    const line = leaf ? lineOf.get(leaf) : undefined;
    if (!line || line.unmapped) continue;
    const splits: Split[] = [];
    let remaining = raw;

    if (line.maturityPair) {
      placed.add(p.accountId);
      const current = currentPortions[p.accountId];
      if (current === undefined) {
        if (raw !== 0) out.maturityMissing.push(p.accountId);
      } else if (current > Math.abs(raw)) {
        out.maturityInvalid.push(p.accountId);
      } else {
        const currentRaw = current * Math.sign(raw);
        const move = line.term === "NON_CURRENT" ? currentRaw : raw - currentRaw;
        if (move !== 0) {
          splits.push({ lineId: line.maturityPair, amountMinor: move, reason: line.term === "NON_CURRENT" ? "Current portion (due within 12 months)" : "Non-current portion (due after 12 months)" });
        }
        remaining -= move;
      }
    }

    const rule = template.wrongSide?.find((r) => r.classes.includes(p.classId!));
    if (rule) {
      let moved = 0;
      const partyIds: string[] = [];
      if (rule.perParty) {
        for (const [partyId, minor] of partyBalances?.get(p.accountId) ?? []) {
          if (wrongSide(p, minor)) {
            moved += minor;
            partyIds.push(partyId);
          }
        }
      }
      if (wrongSide(p, remaining - moved)) moved = remaining; // no-party or account-level remainder on the wrong side too
      if (moved !== 0) {
        splits.push({ lineId: rule.to, amountMinor: moved, reason: rule.reason, ...(partyIds.length ? { partyIds: partyIds.sort() } : {}) });
        out.reclassified.push({ accountId: p.accountId, lineId: rule.to, amountMinor: moved, ...(partyIds.length ? { partyIds } : {}) });
        remaining -= moved;
      }
    } else if (wrongSide(p, remaining) && !getAccountClass(p.classId).contraOf && (p.element === "ASSET" || p.element === "LIABILITY")) {
      (explanations[p.accountId]?.trim() ? out.explained : out.unexplained).push(p.accountId);
    }
    if (splits.length) out.splits.set(p.accountId, splits);
  }
  for (const id of Object.keys(currentPortions)) if (!placed.has(id)) out.maturityInvalid.push(id);
  return out;
}
