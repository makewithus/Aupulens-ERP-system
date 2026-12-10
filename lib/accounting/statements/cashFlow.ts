/**
 * §62.1.4 / §62.5.3 step 5: Schedule III cash flow (indirect method) for statement runs, built from the
 * period's posted journals (year-end close left out). Each account's legs feed one CF line: BS accounts
 * through their BS leaf's `cf` tag, P&L accounts inside profit before tax through profit before tax (and,
 * when settled in cash, their reclass line such as interest paid, with the add-back on that line's
 * `cfAdjust`). A mapping override may name a CF leaf for an account (e.g. interest income → interest received).
 *
 * Non-cash journals (no leg on a cash and cash equivalents account) never move investing or financing:
 * their investing, financing and OCI legs are dropped; if what remains has a profit-before-tax leg, the
 * remainder is added back on that leg's adjustment line (depreciation of right-of-use assets, interest
 * accrued on a lease liability), otherwise the whole journal is dropped (new lease: ROU against lease
 * liability; OCI remeasurement against a provision; CWIP transferred to PPE).
 * shortcut: a capital purchase on credit (PPE against trade payables) is dropped and its later payment
 * shows in working capital; upgrade with per-document cash-flow tags (§62.1.4 "each journal source type
 * a default classification").
 * Pure (no models).
 */
import type { Placement } from "./placement";
import { leafCoefficients } from "./rounding";
import { computeFormulas, leafFor, type FilledLine, type LineAccount, type StatementTemplate } from "./templates";

export type JournalLegs = Array<{ accountId: string; minor: number }>;

const OTHER_LINE = "CF.A.X";
const OTHER_ADJUST = "CF.A.1.d";
const isPL = (p: Placement) => p.element === "INCOME" || p.element === "EXPENSE";

type Info =
  | { kind: "CASH" }
  | { kind: "PBT"; cash?: string; adjust: string }
  | { kind: "LINE"; line: string; operating: boolean }
  | { kind: "OUTSIDE" };

export function fillCashFlow(input: {
  cf: StatementTemplate;
  bs: StatementTemplate;
  pl: StatementTemplate;
  placements: Placement[];
  overrides?: ReadonlyMap<string, string>;
  journals: JournalLegs[];
  /** Balances (debit-positive paise) at the start and end of the period, for opening and closing cash. */
  opening: ReadonlyMap<string, number>;
  closing: ReadonlyMap<string, number>;
}): { lines: FilledLine[]; cashAccountIds: string[]; closingCashMinor: number; errors: string[] } {
  const { cf, bs, pl, placements, overrides, journals, opening, closing } = input;
  const cfLines = new Map(cf.lines.map((l) => [l.line_id, l]));
  const bsLines = new Map(bs.lines.map((l) => [l.line_id, l]));
  const plLines = new Map(pl.lines.map((l) => [l.line_id, l]));
  const section = (lineId: string) => {
    let l = cfLines.get(lineId);
    while (l?.parent) l = cfLines.get(l.parent);
    return l?.line_id;
  };
  const operatingSection = section(OTHER_LINE);
  const pbtCoefs = leafCoefficients(pl.lines, cf.pbtLine!);
  const pbtLine = cf.lines.find((l) => l.cfSource === "PBT")!.line_id;
  const openingLine = cf.lines.find((l) => l.cfSource === "OPENING_CASH")!.line_id;
  const byId = new Map(placements.map((p) => [p.accountId, p]));

  const infoCache = new Map<string, Info>();
  const info = (accountId: string): Info => {
    const hit = infoCache.get(accountId);
    if (hit) return hit;
    const p = byId.get(accountId);
    const override = overrides?.get(accountId);
    const o = override ? cfLines.get(override) : undefined;
    const cfOverride = o && o.kind === "LEAF" && !o.cfSource ? o.line_id : undefined;
    const line = (id: string): Info => ({ kind: "LINE", line: id, operating: section(id) === operatingSection });
    let out: Info;
    if (!p || !p.element || !p.classId || p.classBasis === "unmapped") {
      out = line(OTHER_LINE);
    } else if (isPL(p)) {
      const leaf = leafFor(pl, p, override);
      const pLine = leaf ? plLines.get(leaf) : undefined;
      if (!leaf || !pLine) out = line(OTHER_LINE);
      else if (pbtCoefs.get(leaf)) {
        const cash = cfOverride ?? pLine.cf;
        out = { kind: "PBT", ...(cash ? { cash } : {}), adjust: (cash && cfLines.get(cash)?.cfAdjust) || pLine.cfAdjust || OTHER_ADJUST };
      } else {
        const home = cfOverride ?? pLine.cf;
        out = home ? line(home) : { kind: "OUTSIDE" };
      }
    } else {
      const leaf = leafFor(bs, p, override);
      const tag = leaf ? bsLines.get(leaf)?.cf : undefined;
      out = tag === "CASH" && !cfOverride ? { kind: "CASH" } : line(cfOverride ?? tag ?? OTHER_LINE);
    }
    infoCache.set(accountId, out);
    return out;
  };

  const byLine = new Map<string, Map<string, number>>();
  const add = (lineId: string, accountId: string, minor: number) => {
    if (!cfLines.has(lineId)) throw new Error(`${cf.templateId} has no line ${lineId}.`);
    const m = byLine.get(lineId) ?? new Map<string, number>();
    m.set(accountId, (m.get(accountId) ?? 0) + minor);
    byLine.set(lineId, m);
  };
  // A leg's cash effect is minus its debit-positive amount.
  const normal = (accountId: string, minor: number, reclassToCash: boolean) => {
    const i = info(accountId);
    const c = -minor;
    if (i.kind === "PBT") {
      add(pbtLine, accountId, c);
      if (reclassToCash && i.cash) {
        add(i.cash, accountId, c);
        add(i.adjust, accountId, -c);
      }
    } else if (i.kind === "LINE") add(i.line, accountId, c);
    else if (i.kind === "OUTSIDE") add(OTHER_LINE, accountId, c);
  };

  for (const j of journals) {
    const cashJournal = j.some((l) => info(l.accountId).kind === "CASH");
    const legs = j.filter((l) => info(l.accountId).kind !== "CASH");
    if (cashJournal) {
      for (const l of legs) normal(l.accountId, l.minor, true);
      continue;
    }
    const operating = (l: { accountId: string }) => {
      const i = info(l.accountId);
      return i.kind === "PBT" || (i.kind === "LINE" && i.operating);
    };
    const kept = legs.filter(operating);
    if (kept.length === legs.length) {
      for (const l of legs) normal(l.accountId, l.minor, false);
      continue;
    }
    const pbtLegs = kept.filter((l) => info(l.accountId).kind === "PBT");
    if (!pbtLegs.length) continue;
    for (const l of kept) normal(l.accountId, l.minor, false);
    const remainder = kept.reduce((s, l) => s - l.minor, 0);
    const anchor = pbtLegs.reduce((a, b) => (Math.abs(b.minor) > Math.abs(a.minor) ? b : a));
    add((info(anchor.accountId) as Extract<Info, { kind: "PBT" }>).adjust, anchor.accountId, -remainder);
  }

  const cashAccountIds = placements.filter((p) => info(p.accountId).kind === "CASH").map((p) => p.accountId);
  const sumOf = (m: ReadonlyMap<string, number>) => cashAccountIds.reduce((s, id) => s + (m.get(id) ?? 0), 0);
  const openingCash = sumOf(opening);
  const closingCashMinor = sumOf(closing);
  for (const id of cashAccountIds) if (opening.get(id)) add(openingLine, id, opening.get(id)!);

  const leafAmounts = new Map<string, number>();
  const accountsOf = (lineId: string): LineAccount[] =>
    [...(byLine.get(lineId) ?? [])]
      .filter(([, minor]) => minor !== 0)
      .map(([accountId, minor]) => {
        const p = byId.get(accountId);
        return { accountId, code: p?.code ?? "", name: p?.name ?? "", classId: p?.classId ?? null, amountMinor: minor + 0 };
      })
      .sort((a, b) => a.code.localeCompare(b.code) || a.accountId.localeCompare(b.accountId));
  for (const l of cf.lines) if (l.kind === "LEAF") leafAmounts.set(l.line_id, [...(byLine.get(l.line_id)?.values() ?? [])].reduce((s, x) => s + x, 0) + 0);
  leafAmounts.set(openingLine, openingCash);
  const amounts = computeFormulas(cf.lines, leafAmounts);

  const closingLine = cf.lines.find((l) => l.kind === "TOTAL" && l.formula?.includes(openingLine))!.line_id;
  const errors =
    amounts.get(closingLine) === closingCashMinor
      ? []
      : [`Opening cash ${openingCash / 100} plus the net change ${(amounts.get(closingLine)! - openingCash) / 100} is not closing cash and cash equivalents ${closingCashMinor / 100}.`];

  return {
    lines: cf.lines.map((l) => ({
      ...l,
      amountMinor: l.kind === "HEADER" ? null : amounts.get(l.line_id) ?? 0,
      ...(l.kind === "LEAF" ? { accounts: accountsOf(l.line_id) } : {}),
    })),
    cashAccountIds,
    closingCashMinor,
    errors,
  };
}
