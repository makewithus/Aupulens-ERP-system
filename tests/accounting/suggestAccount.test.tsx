/** COA-20 (§67.11.7b): the built-in names on the 200-name list, codes, and what the panel shows. No DB, no model. */
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { SURE, matchNameRule } from "@/lib/accounting/classes/classificationRules";
import { nextFreeCode } from "@/lib/accounting/suggestAccount";
import { SuggestionPanel, codeFor } from "@/components/finance/accounting/AccountSuggestion";
import { COMMON_ACCOUNT_NAMES } from "./fixtures/commonAccountNames";

describe("built-in Indian account names", () => {
  it("suggests no wrong class at 0.8 or above on at least 200 common names, and asks about the two-meaning ones", () => {
    expect(new Set(COMMON_ACCOUNT_NAMES.map((n) => n.name)).size).toBeGreaterThanOrEqual(200);
    const got = COMMON_ACCOUNT_NAMES.map(({ name, expected }) => {
      const rule = matchNameRule(name);
      const answer = !rule ? "unknown" : "question" in rule ? "ask" : rule.confidence >= SURE ? rule.accountClass : "unsure";
      return { name, expected, answer };
    });
    const sure = (a: string) => !["unknown", "ask", "unsure"].includes(a);
    expect(got.filter((g) => sure(g.answer) && g.answer !== g.expected)).toEqual([]);
    // Not by staying silent: nearly every name is known, and every two-meaning name gets a question.
    expect(got.filter((g) => g.expected === "ask" && g.answer !== "ask")).toEqual([]);
    expect(got.filter((g) => g.expected !== "ask" && !sure(g.answer)).map((g) => g.name)).toEqual([]);
  });

  it("does not guess at names that only contain a known word", () => {
    for (const name of ["Insurance claim received", "Dividend payable", "Scrap sales", "Partner current account", "Stock written off", "Sale of old car"]) {
      const rule = matchNameRule(name);
      expect(rule && "confidence" in rule ? rule.confidence : 0, name).toBeLessThan(SURE);
    }
  });
});

describe("codes", () => {
  it("takes the next free ten after the class's own accounts, and skips codes other accounts hold", () => {
    const chart = [
      { _id: 1, code: "611310", accountClass: "other_expense" }, { _id: 2, code: "619940", accountClass: "other_expense" },
      { _id: 3, accountCode: "611320", accountClass: "exceptional_item", isActive: false },
    ];
    expect(nextFreeCode("other_expense", chart)).toBe("611330");
    expect(nextFreeCode("group", chart)).toBeNull();
  });

  it("keeps a typed code that fits the class and replaces one that does not", () => {
    const c = { accountCode: "611330" } as Parameters<typeof codeFor>[1];
    expect(codeFor("615000", c, ["61"])).toBe("615000");
    expect(codeFor("400005", c, ["61"])).toBe("611330");
  });
});

describe("suggestion panel", () => {
  it("offers the existing account before the new type, and a question offers answers with no type chosen", () => {
    const onPick = vi.fn();
    const base = { classLabel: "Other expenses", accountClass: "other_expense" as const, statementLine: "Profit and loss", accountCode: "611330" };
    const known = renderToStaticMarkup(<SuggestionPanel onPick={onPick} onUseExisting={() => {}} data={{ ...base, existingAccountId: "a1", existingAccount: { name: "Telephone and internet", code: "611010" }, confidence: 0.9, reason: "A running cost." }} />);
    expect(known.indexOf("611010 Telephone and internet")).toBeGreaterThan(-1);
    expect(known.indexOf("611010")).toBeLessThan(known.indexOf("Other expenses"));
    const asked = renderToStaticMarkup(<SuggestionPanel onPick={onPick} data={{ confidence: 0.5, reason: "Two meanings.", question: "Paid or received?", options: [{ label: "Paid", ...base }] }} />);
    expect(asked).toContain("Paid or received?");
    expect(asked).not.toContain("Use this type");
    expect(onPick).not.toHaveBeenCalled();
  });
});
