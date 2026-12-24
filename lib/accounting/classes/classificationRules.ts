/**
 * §62.3.1 / §62.3.3 classificationRules (pack data `packs/<pack>/classification/rules.json`, stored copy in
 * `classification_rules` by the pack seeder). The account taxonomy (element, traditional class = `nature`,
 * subtype, statement line per layout) is derived from the account class through these rules; a person
 * overrides placement only through a mapping version. Deterministic: no model call (COA-AD-02).
 * Pure: no models, safe for the Account schema hook and client code.
 */
import inRules from "@/packs/in/classification/rules.json";
import { TEMPLATE_LAYOUT_IDS, TEMPLATE_LEAVES, getAccountClass, isAccountClassId, type AccountClassId, type TemplateLayoutId } from "./registry";

export type ClassificationRules = typeof inRules;
export const CLASSIFICATION_RULES: readonly ClassificationRules[] = [inRules];

export function classificationRules(packId = "IN"): ClassificationRules {
  const r = CLASSIFICATION_RULES.find((x) => x.packId === packId);
  if (!r) throw new Error(`No classification rules for pack ${packId}.`);
  return r;
}

export type AccountTaxonomy = {
  accountClass: AccountClassId;
  element: string | null;
  traditionalClass: string | null;
  subtype: string | null;
  statementLines: Partial<Record<TemplateLayoutId, string>>;
};

/** Taxonomy of a class (a pack row may name a finer subtype such as ROU or OCI). `group` has none: it never holds a balance. */
export function deriveTaxonomy(classId: AccountClassId, rowSubtype?: string | null, packId = "IN"): AccountTaxonomy {
  const c = getAccountClass(classId);
  const rules = classificationRules(packId);
  const leaves = classId === "group" ? undefined : TEMPLATE_LEAVES[classId];
  const finer = (rules.rowSubtypes as Record<string, string[]>)[rowSubtype ?? ""];
  const subtype = finer?.includes(classId) ? rowSubtype! : (rules.subtypes as Record<string, string>)[classId] ?? null;
  return {
    accountClass: classId,
    element: c.element,
    traditionalClass: c.nature,
    subtype,
    statementLines: leaves ? Object.fromEntries(TEMPLATE_LAYOUT_IDS.map((l) => [l, leaves[l]])) : {},
  };
}

/** COA-AD-V02: what a non-group account lacks (empty when complete). */
export function taxonomyGaps(t: Pick<AccountTaxonomy, "element" | "subtype" | "statementLines">): string[] {
  const gaps: string[] = [];
  if (!t.element) gaps.push("element");
  if (!t.subtype) gaps.push("subtype");
  if (TEMPLATE_LAYOUT_IDS.some((l) => !t.statementLines?.[l])) gaps.push("statementLines");
  return gaps;
}

/** COA-20 (§67.11.7b): below this a class is asked about, never suggested. */
export const SURE = 0.8;

export type Classification = AccountTaxonomy & { confidence: number; reasons: string[] };

/** Lower case, "a/c" as account, no punctuation: what the name rules match on. */
export const normalizeAccountName = (name: string) =>
  name.toLowerCase().replace(/\ba\s*\/\s*c\b/g, "account").replace(/['’]/g, "").replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();

/** One pack name rule: a class, or (COA-20) a question when the name fits more than one class. */
export type NameRuleMatch =
  | { matched: string; accountClass: AccountClassId; confidence: number; reason: string }
  | { matched: string; question: string; options: Array<{ label: string; accountClass: AccountClassId }> };

/** The first pack name rule that fits; the order in rules.json matters (specific names before the words inside them). */
export function matchNameRule(text: string, packId = "IN"): NameRuleMatch | null {
  const normalized = normalizeAccountName(text);
  for (const rule of classificationRules(packId).nameRules) {
    const m = new RegExp(rule.pattern).exec(normalized);
    if (m) return { ...rule, matched: m[0].trim() } as NameRuleMatch;
  }
  return null;
}

/** §62.3.3 / coa.classify_account: a name (and optional context) → class with confidence and reasons; null when no rule fits or the name fits two classes (a person decides). */
export function classifyAccountName(name: string, context = "", packId = "IN"): Classification | null {
  const rule = matchNameRule(`${name} ${context}`, packId);
  if (!rule || "question" in rule) return null;
  const t = deriveTaxonomy(rule.accountClass, null, packId);
  return { ...t, confidence: rule.confidence, reasons: [`"${rule.matched}" in the name: ${rule.reason}`, `Placed on ${Object.entries(t.statementLines).map(([l, id]) => `${l} ${id}`).join(", ")} by mapping version 0.`] };
}
