/**
 * §62.3.2 coa.propose_chart (POST /api/v1/coa/proposals, AC-COA-AD-01): a business description (and an
 * optional archetype hint and facts) → the India starting chart for it, each account with its full taxonomy,
 * a reason and its place in a zero-balance statement preview. Deterministic: facts are read from the text by
 * the pack's classificationRules keywords, never by a model call. Writes nothing: a person approves the chart
 * once (the existing starting-chart apply), which is mapping version 0/1.
 * Pure: no models.
 */
import { classificationRules, deriveTaxonomy, type AccountTaxonomy } from "./classes/classificationRules";
import { TEMPLATE_LAYOUT_IDS, type AccountClassId, type TemplateLayoutId } from "./classes/registry";
import { IN_COA_PACK, StartingChartError, checkChartRows, inStartingChart, type ChartRow, type InCoaAddition } from "./startingChart";
import { templatesForLayout } from "./statements/templates";

export type ChartFacts = { archetype: string; holdsStock: boolean; gstStates: string[]; indAs: boolean; proprietorship: boolean };
export type ProposedAccount = ChartRow & Omit<AccountTaxonomy, "accountClass"> & { reason: string; exists?: boolean };

export class CoaProposalError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) {
    super(message);
  }
}

/** Facts from the description; explicit facts in the request win. Unknown archetype hints are refused. */
export function readChartFacts(input: { description?: unknown; archetype?: unknown; facts?: unknown }): ChartFacts {
  const rules = classificationRules("IN");
  const text = typeof input.description === "string" ? input.description.toLowerCase() : "";
  if (text.length > 2000) throw new CoaProposalError("INVALID_DESCRIPTION", 400, "description must be at most 2000 characters.");
  const archetypes = rules.archetypes as Record<string, { additions: string[]; keywords: string[] }>;
  let archetype = rules.defaultArchetype;
  if (input.archetype !== undefined && input.archetype !== null && input.archetype !== "") {
    if (typeof input.archetype !== "string" || !archetypes[input.archetype]) throw new CoaProposalError("UNKNOWN_ARCHETYPE", 400, `archetype must be one of ${Object.keys(archetypes).join(", ")}.`);
    archetype = input.archetype;
  } else {
    archetype = rules.archetypeOrder.find((a) => archetypes[a].keywords.some((k) => text.includes(k))) ?? archetype;
  }
  const f = (input.facts && typeof input.facts === "object" ? input.facts : {}) as Record<string, unknown>;
  const bool = (key: string, fallback: boolean) => {
    if (f[key] === undefined) return fallback;
    if (typeof f[key] !== "boolean") throw new CoaProposalError("INVALID_FACTS", 400, `facts.${key} must be true or false.`);
    return f[key] as boolean;
  };
  let gstStates: string[];
  if (f.gstStates !== undefined) {
    if (!Array.isArray(f.gstStates) || f.gstStates.some((s) => typeof s !== "string" || !rules.gstStates.includes(s))) throw new CoaProposalError("INVALID_FACTS", 400, "facts.gstStates must list Indian states or union territories by name.");
    gstStates = [...new Set(f.gstStates as string[])];
  } else {
    gstStates = rules.gstStates.filter((s) => new RegExp(`\\b${s.toLowerCase()}\\b`).test(text));
  }
  if (gstStates.length > 9) throw new CoaProposalError("TOO_MANY_STATES", 422, "At most 9 GST registrations fit the per-state account codes; add more by hand.");
  return {
    archetype,
    holdsStock: bool("holdsStock", /\b(holds?|holding|keeps?) (stock|inventory)\b|\binventory\b/.test(text) || ["TRADING", "MANUFACTURING"].includes(archetype)),
    gstStates,
    indAs: bool("indAs", /\bind ?as\b/.test(text)),
    proprietorship: bool("proprietorship", /\bproprietor(ship)?\b/.test(text)),
  };
}

const REASON: Record<string, string> = {
  services: "services businesses", saas: "software-as-a-service businesses", trading: "businesses that hold stock for resale",
  manufacturing: "manufacturers", contractor: "contractors", proprietorship: "proprietorships (no share capital)", "ind-as": "companies on Ind AS",
};

/** The chart for the facts, with a reason per account; GST accounts are split per state when there are two or more registrations. */
export function proposeChart(facts: ChartFacts, existingCodes: ReadonlySet<string> = new Set()) {
  const rules = classificationRules("IN");
  const additions = [...new Set([
    ...(rules.archetypes as Record<string, { additions: string[] }>)[facts.archetype].additions,
    ...(facts.holdsStock ? [rules.stockAddition] : []),
    ...(facts.proprietorship ? [rules.proprietorshipAddition] : []),
    ...(facts.indAs ? [rules.indAsAddition] : []),
  ])] as InCoaAddition[];
  const reasonOf = (code: string) => {
    const from = [...additions].reverse().find((a) => IN_COA_PACK.additions[a].add?.some((r) => r.code === code));
    return from ? `Added for ${REASON[from] ?? from}.` : "In every India chart (base pack).";
  };
  const gstRow = new RegExp(rules.gstRowPattern);
  const rows: Array<ChartRow & { reason: string }> = inStartingChart(additions).flatMap((r) => {
    if (facts.gstStates.length < 2 || !gstRow.test(r.name)) return [{ ...r, reason: reasonOf(r.code) }];
    // shortcut: state i takes the base code's last digit + i (base codes end in 0), so at most 9 states.
    return facts.gstStates.map((state, i) => ({ ...r, code: r.code.slice(0, 5) + String(Number(r.code[5]) + i), name: `${r.name} (${state})`, reason: `GST registration in ${state}.` }));
  });
  const problems = checkChartRows(rows);
  if (problems.length) throw new StartingChartError(problems);

  const layout: TemplateLayoutId = facts.indAs ? "IN-S3-DIV2" : "IN-S3-DIV1";
  const accounts: ProposedAccount[] = rows.map((r) => {
    const { accountClass: _c, ...t } = deriveTaxonomy(r.accountClass as AccountClassId, r.subtype ?? null);
    return { ...r, ...t, ...(existingCodes.has(r.code) ? { exists: true } : {}) };
  });
  const t = templatesForLayout(layout);
  const preview = [t.BS, t.PL].map((tpl) => ({
    templateId: tpl.templateId,
    lines: tpl.lines.map((l) => ({
      lineId: l.line_id, label: l.label, kind: l.kind, level: l.level, amountMinor: 0,
      ...(l.kind === "LEAF" ? { accounts: accounts.filter((a) => a.statementLines[layout] === l.line_id).map((a) => a.code) } : {}),
    })),
  }));
  return { facts, additions, layout, layouts: TEMPLATE_LAYOUT_IDS, accounts, preview };
}
