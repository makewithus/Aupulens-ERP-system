/**
 * §62.1 Schedule III templates (CP-P2): versioned trees of lines filled from the ledger through a
 * mapping. Pack data in `packs/in/templates/*.json`; each LEAF's `classes` is generated from the class
 * registry's TEMPLATE_LEAVES (`scripts/statements/generate-templates.ts`), which is mapping version 0.
 * Pure: no models, safe for tests and client code.
 */
import div2Bs from "@/packs/in/templates/IN-S3-DIV2-BS.json";
import div2Pl from "@/packs/in/templates/IN-S3-DIV2-PL.json";
import div1Bs from "@/packs/in/templates/IN-S3-DIV1-BS.json";
import div1Pl from "@/packs/in/templates/IN-S3-DIV1-PL.json";
import div2Cf from "@/packs/in/templates/IN-S3-DIV2-CF.json";
import div1Cf from "@/packs/in/templates/IN-S3-DIV1-CF.json";
import div2Soce from "@/packs/in/templates/IN-S3-DIV2-SOCE.json";
import inNotes from "@/packs/in/templates/IN-S3-NOTES.json";
import {
  ACCOUNT_CLASS_IDS,
  IND_AS_ONLY_CLASSES,
  TEMPLATE_LEAVES,
  type AccountClassId,
  type TemplateLayoutId,
} from "@/lib/accounting/classes/registry";
import type { Placement } from "./placement";

/** EPS: per-share value computed after the fill (Ind AS 33 / AS 20), outside every total. */
export type TemplateLineKind = "HEADER" | "LEAF" | "SUBTOTAL" | "TOTAL" | "EPS";
export type TemplateLine = {
  line_id: string;
  label: string;
  parent: string | null;
  level: number;
  kind: TemplateLineKind;
  /** LEAF only: natural = debit-positive (assets, expenses); reversed = credit-positive. */
  sign?: "natural" | "reversed";
  /** SUBTOTAL/TOTAL: terms joined by + and -; `sum(X)` is every LEAF and SUBTOTAL whose parent is X. */
  formula?: string;
  applicability: string[];
  /** LEAF: classes mapped here by default (generated from the registry). */
  classes?: AccountClassId[];
  /** BS LEAF that takes income/expense balances not yet closed to retained earnings. */
  unclosedProfit?: boolean;
  /** BS LEAF for accounts with no class (S3-V-001 fails while it is non-zero). */
  unmapped?: boolean;
  /** Shown but outside every total (Division I memo of Ind AS-only items). */
  memo?: boolean;
  /** BS LEAF split by maturity at the reporting date: its side and the leaf that takes the other part. */
  term?: "CURRENT" | "NON_CURRENT";
  maturityPair?: string;
  /**
   * Cash flow (`cashFlow.ts`). BS LEAF: the CF line its accounts' movements feed ("CASH" = cash and cash
   * equivalents). P&L LEAF inside profit before tax: the CF line its cash settlements move to (e.g. interest
   * paid), with the add-back on that line's `cfAdjust`; P&L LEAF outside profit before tax: its CF line
   * (tax); none = outside the cash flow (OCI). CF LEAF `cfAdjust`: the operating add-back paired with it.
   */
  cf?: string;
  cfAdjust?: string;
  /** CF LEAF filled from profit before tax or opening cash instead of movements. */
  cfSource?: "PBT" | "OPENING_CASH";
  eps?: "basic" | "diluted";
};
/** BS: balances of these classes on the wrong side of their normal balance go to `to` (per party when `perParty`). */
export type WrongSideRule = { classes: AccountClassId[]; perParty?: boolean; to: string; reason: string };
export type StatementTemplate = {
  templateId: string;
  version: number;
  packId: string;
  layoutId: TemplateLayoutId;
  statement: "BS" | "PL" | "CF";
  verify: boolean;
  source: string;
  wrongSide?: WrongSideRule[];
  /** PL: the profit for the period and OCI lines (EPS, SOCE). CF: the P&L line that is profit before tax. */
  profitLine?: string;
  ociLine?: string;
  pbtLine?: string;
  generatedFrom: string;
  lines: TemplateLine[];
};

const TEMPLATES = [div2Bs, div2Pl, div2Cf, div1Bs, div1Pl, div1Cf] as StatementTemplate[];

/** §62.1.4 statement of changes in equity: one column per equity component, rows by movement (Division II only). */
export type SoceTemplate = {
  templateId: string;
  version: number;
  packId: string;
  layoutId: TemplateLayoutId;
  statement: "SOCE";
  verify: boolean;
  source: string;
  /** BS line the closing total must equal (S3-V-004). */
  equityLine: string;
  columns: Array<{ id: string; label: string; classes?: AccountClassId[]; roles?: string[]; profit?: boolean; oci?: boolean; bsLine?: string }>;
  rows: Array<{ id: string; label: string; kind: "OPENING" | "POLICY" | "RESTATED" | "PROFIT" | "OCI" | "DIVIDENDS" | "ISSUES" | "OTHER" | "CLOSING" }>;
};
const SOCE_TEMPLATES = [div2Soce] as SoceTemplate[];

export function listTemplates(): StatementTemplate[] {
  return TEMPLATES;
}

export function listSoceTemplates(): SoceTemplate[] {
  return SOCE_TEMPLATES;
}

/** §62.1.6 notes templates (one per pack; built by `notes.ts`). */
export function listNoteTemplates() {
  return [inNotes];
}

export function getTemplate(templateId: string): StatementTemplate | undefined {
  return TEMPLATES.find((t) => t.templateId === templateId);
}

export function templatesForLayout(layoutId: TemplateLayoutId): { BS: StatementTemplate; PL: StatementTemplate; CF: StatementTemplate; SOCE: SoceTemplate | null } {
  const pick = (s: "BS" | "PL" | "CF") => TEMPLATES.find((t) => t.layoutId === layoutId && t.statement === s)!;
  return { BS: pick("BS"), PL: pick("PL"), CF: pick("CF"), SOCE: SOCE_TEMPLATES.find((t) => t.layoutId === layoutId) ?? null };
}

/** The template with every LEAF's `classes` recomputed from the registry (the generator's output). */
export function withRegistryClasses(template: StatementTemplate): StatementTemplate {
  return {
    ...template,
    lines: template.lines.map((line) => {
      if (line.kind !== "LEAF") return line;
      const classes = ACCOUNT_CLASS_IDS.filter((c) => c !== "group" && TEMPLATE_LEAVES[c as Exclude<AccountClassId, "group">][template.layoutId] === line.line_id);
      const { classes: _old, ...rest } = line;
      return classes.length ? { ...rest, classes } : rest;
    }),
  };
}

const isPL = (p: Placement) => p.element === "INCOME" || p.element === "EXPENSE";

/** The LEAF an account fills in this template, or null when it does not appear in it. */
export function leafFor(template: StatementTemplate, p: Placement, override?: string): string | null {
  const leaves = template.lines.filter((l) => l.kind === "LEAF");
  if (override && leaves.some((l) => l.line_id === override)) return override;
  if (!p.classId || p.classBasis === "unmapped" || !p.element) {
    return template.statement === "BS" ? leaves.find((l) => l.unmapped)?.line_id ?? null : null;
  }
  if (template.statement === "BS" && isPL(p)) return leaves.find((l) => l.unclosedProfit)?.line_id ?? null;
  if ((template.statement === "PL") !== isPL(p)) return null;
  return leaves.find((l) => l.classes?.includes(p.classId!))?.line_id ?? null;
}

export type LineAccount = { accountId: string; code: string; name: string; classId: AccountClassId | null; amountMinor: number; reclass?: string; partyIds?: string[] };
export type FilledLine = TemplateLine & { amountMinor: number | null; accounts?: LineAccount[] };
export type FillResult = {
  lines: FilledLine[];
  /** Accounts with a balance and no class (S3-V-001). */
  unmappedAccountIds: string[];
  /** Accounts with a balance whose class is Ind AS-only, in a Division I layout (AC-STM-02). */
  indAsOnlyAccountIds: string[];
  /** Accounts with a balance that no line of this template takes (a mapping gap; S3-V-001). */
  unplacedAccountIds: string[];
};

/** Lines `sum(parent)` adds: LEAF and SUBTOTAL children, except memo lines and the summing line itself. */
export function sumMembers(lines: TemplateLine[], parent: string): TemplateLine[] {
  return lines.filter((l) => l.parent === parent && (l.kind === "LEAF" || l.kind === "SUBTOTAL") && !l.memo && !l.formula?.includes(`sum(${parent})`));
}

/** Evaluate a formula over already computed line amounts. */
export function evalFormula(formula: string, lines: TemplateLine[], amount: (lineId: string) => number): number {
  let total = 0;
  for (const m of formula.matchAll(/([+-])?\s*(sum\(([^)]+)\)|[A-Z0-9.]+)/g)) {
    const sign = m[1] === "-" ? -1 : 1;
    const value = m[3]
      ? sumMembers(lines, m[3]).reduce((s, l) => s + amount(l.line_id), 0)
      : amount(m[2]);
    total += sign * value;
  }
  return total;
}

/** Leaf amounts plus every SUBTOTAL/TOTAL evaluated from them (formulas may reference earlier or later lines). */
export function computeFormulas(lines: TemplateLine[], leafAmounts: ReadonlyMap<string, number>): Map<string, number> {
  const amounts = new Map(leafAmounts);
  const formulaLines = lines.filter((l) => l.formula);
  for (let pass = 0; pass <= formulaLines.length; pass++) {
    for (const l of formulaLines) {
      if (amounts.has(l.line_id)) continue;
      const refs = [...l.formula!.matchAll(/sum\(([^)]+)\)|([A-Z0-9.]+)/g)].flatMap((m) => (m[1] ? sumMembers(lines, m[1]).map((x) => x.line_id) : [m[2]]));
      if (refs.every((r) => amounts.has(r))) amounts.set(l.line_id, evalFormula(l.formula!, lines, (id) => amounts.get(id)!) + 0);
    }
  }
  return amounts;
}

/**
 * Fill a template. `balances` are debit-positive paise per account for the statement's basis
 * (BS: closing; P&L: movement in the period). `overrides` maps accountId → LEAF line_id.
 */
export function fillTemplate(input: {
  template: StatementTemplate;
  placements: Placement[];
  balances: ReadonlyMap<string, number>;
  overrides?: ReadonlyMap<string, string>;
  /** Reporting-date reclassifications (`reclassify.ts`): parts of a balance shown on other leaves. */
  splits?: ReadonlyMap<string, ReadonlyArray<{ lineId: string; amountMinor: number; reason: string; partyIds?: string[] }>>;
}): FillResult {
  const { template, placements, balances, overrides, splits } = input;
  const byLeaf = new Map<string, LineAccount[]>();
  const unmappedAccountIds: string[] = [];
  const indAsOnlyAccountIds: string[] = [];
  const unplacedAccountIds: string[] = [];
  const signOf = new Map(template.lines.map((l) => [l.line_id, l.sign === "reversed" ? -1 : 1]));

  for (const p of placements) {
    const raw = balances.get(p.accountId) ?? 0;
    const leaf = leafFor(template, p, overrides?.get(p.accountId));
    const unmappedLeaf = !leaf || template.lines.find((l) => l.line_id === leaf)?.unmapped;
    if (raw !== 0 && (!p.classId || p.classBasis === "unmapped") && unmappedLeaf && template.statement === "BS") unmappedAccountIds.push(p.accountId);
    if (!leaf) {
      const belongsHere = template.statement === "BS" || isPL(p);
      if (raw !== 0 && belongsHere && p.classId) unplacedAccountIds.push(p.accountId);
      continue;
    }
    if (raw !== 0 && template.layoutId === "IN-S3-DIV1" && p.classId && IND_AS_ONLY_CLASSES.includes(p.classId)) indAsOnlyAccountIds.push(p.accountId);
    const add = (lineId: string, minor: number, extra?: Pick<LineAccount, "reclass" | "partyIds">) => {
      if (!signOf.has(lineId)) throw new Error(`${template.templateId} has no line ${lineId}.`);
      const list = byLeaf.get(lineId) ?? [];
      list.push({ accountId: p.accountId, code: p.code, name: p.name, classId: p.classId, amountMinor: minor * signOf.get(lineId)! + 0, ...extra });
      byLeaf.set(lineId, list);
    };
    const parts = splits?.get(p.accountId) ?? [];
    add(leaf, raw - parts.reduce((s, x) => s + x.amountMinor, 0));
    for (const x of parts) add(x.lineId, x.amountMinor, { reclass: x.reason, ...(x.partyIds ? { partyIds: x.partyIds } : {}) });
  }

  const leafAmounts = new Map<string, number>();
  for (const l of template.lines) {
    if (l.kind === "LEAF") leafAmounts.set(l.line_id, (byLeaf.get(l.line_id) ?? []).reduce((s, a) => s + a.amountMinor, 0));
  }
  const amounts = computeFormulas(template.lines, leafAmounts);

  return {
    lines: template.lines.map((l) => ({
      ...l,
      amountMinor: l.kind === "HEADER" || l.kind === "EPS" ? null : amounts.get(l.line_id) ?? 0,
      ...(l.kind === "LEAF" ? { accounts: (byLeaf.get(l.line_id) ?? []).sort((a, b) => a.code.localeCompare(b.code) || a.accountId.localeCompare(b.accountId)) } : {}),
    })),
    unmappedAccountIds,
    indAsOnlyAccountIds,
    unplacedAccountIds,
  };
}
