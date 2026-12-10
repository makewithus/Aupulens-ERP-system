/** §62.3 classificationRules: every class derives a complete taxonomy (COA-AD-V02); finer subtypes stay on their own class. */
import { describe, expect, it } from "vitest";
import { ACCOUNT_CLASS_IDS } from "@/lib/accounting/classes/registry";
import { classificationRules, deriveTaxonomy, taxonomyGaps } from "@/lib/accounting/classes/classificationRules";

describe("classificationRules taxonomy", () => {
  it("gives every non-group class an element, subtype and a line in both Schedule III layouts", () => {
    for (const id of ACCOUNT_CLASS_IDS.filter((c) => c !== "group")) {
      const t = deriveTaxonomy(id);
      expect(taxonomyGaps(t), id).toEqual([]);
      expect(t.traditionalClass, id).toMatch(/^(REAL|PERSONAL|NOMINAL|SYSTEM)$/);
    }
    expect(Object.keys(classificationRules().subtypes).sort()).toEqual(ACCOUNT_CLASS_IDS.filter((c) => c !== "group").sort());
  });

  it("keeps ROU / OCI only on their class and resets anything else to the class default", () => {
    expect(deriveTaxonomy("ppe", "ROU").subtype).toBe("ROU");
    expect(deriveTaxonomy("reserves", "OCI").subtype).toBe("OCI");
    expect(deriveTaxonomy("revenue", "ROU").subtype).toBe("OPERATING_REVENUE");
    expect(deriveTaxonomy("ppe", "MADE_UP").subtype).toBe("PPE");
  });

  it("says what is missing", () => {
    expect(taxonomyGaps({ element: null, subtype: null, statementLines: {} })).toEqual(["element", "subtype", "statementLines"]);
  });
});
