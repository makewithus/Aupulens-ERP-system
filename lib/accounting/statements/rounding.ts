/**
 * §62.1.7 / §62.5.3 step 7: present a filled template in a rounding unit. Every leaf is rounded
 * (half away from zero) and every subtotal and total is computed from the rounded leaves, so the
 * statement always foots; each TOTAL is then made equal to its exactly rounded value by pushing the
 * difference into its largest leaf (one not already used by an earlier total), and logged.
 * Pure. Statutory units only: live ACC-12/14 views stay in exact rupees (D17(5)).
 */
import type { StatementRunUnit } from "@/models/finance/StatementRun";
import { computeFormulas, sumMembers, type FilledLine, type TemplateLine } from "./templates";

export const UNIT_STEPS: Record<StatementRunUnit, { stepMinor: number; decimals: number; label: string }> = {
  rupees: { stepMinor: 100, decimals: 0, label: "₹" },
  hundreds: { stepMinor: 10_000, decimals: 0, label: "₹ in hundreds" },
  thousands: { stepMinor: 1_000, decimals: 2, label: "₹ in thousands" },
  lakhs: { stepMinor: 100_000, decimals: 2, label: "₹ in lakhs" },
  crores: { stepMinor: 10_000_000, decimals: 2, label: "₹ in crores" },
};
export const DEFAULT_RUN_UNIT: StatementRunUnit = "lakhs";

/** Whole steps of the unit, half away from zero. */
export function roundSteps(minor: number, stepMinor: number): number {
  const q = Math.round(Math.abs(minor) / stepMinor);
  return q === 0 ? 0 : Math.sign(minor) * q;
}

/** Leaves under a line with their coefficient (+1/-1) in it. */
export function leafCoefficients(lines: TemplateLine[], lineId: string, coef = 1, out = new Map<string, number>()): Map<string, number> {
  const line = lines.find((l) => l.line_id === lineId);
  if (!line) return out;
  if (line.kind === "LEAF") {
    out.set(lineId, (out.get(lineId) ?? 0) + coef);
    return out;
  }
  for (const m of (line.formula ?? "").matchAll(/([+-])?\s*(sum\(([^)]+)\)|[A-Z0-9.]+)/g)) {
    const c = coef * (m[1] === "-" ? -1 : 1);
    const refs = m[3] ? sumMembers(lines, m[3]).map((l) => l.line_id) : [m[2]];
    for (const r of refs) leafCoefficients(lines, r, c, out);
  }
  return out;
}

export type RoundingEntry = { totalLineId: string; leafLineId: string; adjustmentUnits: number };

/** Presented value per line (in the unit, e.g. 2791.6 lakhs) and the rounding log. */
export function presentLines(filled: FilledLine[], unit: StatementRunUnit): { presented: Map<string, number | null>; log: RoundingEntry[] } {
  const { stepMinor, decimals } = UNIT_STEPS[unit];
  const exact = new Map(filled.map((l) => [l.line_id, l.amountMinor ?? 0]));
  const steps = new Map<string, number>();
  for (const l of filled) if (l.kind === "LEAF") steps.set(l.line_id, roundSteps(exact.get(l.line_id)!, stepMinor));

  const log: RoundingEntry[] = [];
  const used = new Set<string>();
  for (const total of filled.filter((l) => l.kind === "TOTAL")) {
    const coefs = leafCoefficients(filled, total.line_id);
    const diff = roundSteps(exact.get(total.line_id)!, stepMinor) - computeFormulas(filled, steps).get(total.line_id)!;
    if (diff !== 0) {
      const fresh = [...coefs.keys()].filter((id) => !used.has(id) && coefs.get(id) !== 0);
      const pool = fresh.length ? fresh : [...coefs.keys()].filter((id) => coefs.get(id) !== 0);
      const leaf = pool.reduce((best, id) => (Math.abs(exact.get(id)!) > Math.abs(exact.get(best)!) ? id : best), pool[0]);
      const adjustment = diff * Math.sign(coefs.get(leaf)!);
      steps.set(leaf, steps.get(leaf)! + adjustment);
      log.push({ totalLineId: total.line_id, leafLineId: leaf, adjustmentUnits: adjustment / 10 ** decimals });
    }
    for (const id of coefs.keys()) used.add(id);
  }

  const all = computeFormulas(filled, steps);
  return {
    // EPS is per share in rupees and paise whatever the unit (Ind AS 33 / AS 20).
    presented: new Map(filled.map((l) => [l.line_id, l.kind === "HEADER" ? null : l.kind === "EPS" ? (l.amountMinor === null ? null : l.amountMinor / 100) : (all.get(l.line_id) ?? 0) / 10 ** decimals + 0])),
    log,
  };
}
