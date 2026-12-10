/**
 * §62.1.4 statement of changes in equity for statement runs (Division II). Columns are equity components
 * (by account role, then class); rows are movements in the period read from posted journals with the
 * year-end close left out, so a closed year still shows its profit, OCI and dividends. Opening balances
 * include profit and OCI not yet closed (retained earnings and OCI reserve columns), which is why the
 * closing row equals the balance sheet whether or not the year is closed (S3-V-004).
 * shortcut: "changes in accounting policy or prior period errors" is always nil and other reserves are one
 * column (no equity movement tags on journals yet); upgrade when journals carry an equity movement type.
 * Pure (no models).
 */
import type { JournalLegs } from "./cashFlow";
import type { Placement } from "./placement";
import { leafCoefficients } from "./rounding";
import { leafFor, type SoceTemplate, type StatementTemplate } from "./templates";

export type SoceLine = { line_id: string; label: string; kind: string; cells: Record<string, number>; amountMinor: number };

export function fillSoce(input: {
  template: SoceTemplate;
  pl: StatementTemplate;
  placements: Placement[];
  overrides?: ReadonlyMap<string, string>;
  /** role → accountId (e.g. oci_reserve). */
  roleAccounts: ReadonlyMap<string, string>;
  /** Balances at the start of the period, year-end close left out (debit-positive paise). */
  opening: ReadonlyMap<string, number>;
  journals: JournalLegs[];
  /** Credit-positive P&L amounts of the period: profit for the period and OCI. */
  profitMinor: number;
  ociMinor: number;
}): SoceLine[] {
  const { template, pl, placements, overrides, roleAccounts, opening, journals, profitMinor, ociMinor } = input;
  const cols = template.columns;
  const profitCol = cols.find((c) => c.profit)!.id;
  const ociCol = cols.find((c) => c.oci)!.id;
  const fallbackCol = cols[cols.length - 1].id;
  const ociLeaves = pl.ociLine ? leafCoefficients(pl.lines, pl.ociLine) : new Map<string, number>();
  const byId = new Map(placements.map((p) => [p.accountId, p]));

  const columnOf = (accountId: string): string | null => {
    const p = byId.get(accountId);
    if (!p?.element) return null;
    if (p.element === "INCOME" || p.element === "EXPENSE") {
      const leaf = leafFor(pl, p, overrides?.get(accountId));
      return leaf && ociLeaves.get(leaf) ? ociCol : profitCol;
    }
    if (p.element !== "EQUITY") return null;
    for (const c of cols) if (c.roles?.some((r) => roleAccounts.get(r) === accountId)) return c.id;
    return cols.find((c) => p.classId && c.classes?.includes(p.classId))?.id ?? fallbackCol;
  };
  const rowOf = (accountId: string) => {
    const cls = byId.get(accountId)?.classId;
    return cls === "dividend" ? "DIVIDENDS" : cls === "share_capital" ? "ISSUES" : "OTHER";
  };

  const cells = new Map(template.rows.map((r) => [r.kind, Object.fromEntries(cols.map((c) => [c.id, 0])) as Record<string, number>]));
  for (const [accountId, minor] of opening) {
    const col = columnOf(accountId);
    if (col && minor) cells.get("OPENING")![col] -= minor;
  }
  for (const j of journals) {
    for (const l of j) {
      if (byId.get(l.accountId)?.element !== "EQUITY") continue;
      cells.get(rowOf(l.accountId))![columnOf(l.accountId)!] -= l.minor;
    }
  }
  cells.get("PROFIT")![profitCol] = profitMinor;
  cells.get("OCI")![ociCol] = ociMinor;
  for (const c of cols) {
    const v = (k: SoceTemplate["rows"][number]["kind"]) => cells.get(k)![c.id];
    cells.get("RESTATED")![c.id] = v("OPENING") + v("POLICY");
    cells.get("CLOSING")![c.id] = v("RESTATED") + v("PROFIT") + v("OCI") + v("DIVIDENDS") + v("ISSUES") + v("OTHER");
  }
  return template.rows.map((r) => {
    const rowCells = Object.fromEntries(cols.map((c) => [c.id, cells.get(r.kind)![c.id] + 0]));
    return { line_id: r.id, label: r.label, kind: r.kind, cells: rowCells, amountMinor: Object.values(rowCells).reduce((s, x) => s + x, 0) + 0 };
  });
}
