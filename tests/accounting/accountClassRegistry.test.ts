import { describe, expect, it } from "vitest";
import {
  ACCOUNT_CLASSES,
  ACCOUNT_CLASS_IDS,
  getAccountClass,
  isAccountClassId,
  type AccountClassDef,
  type AccountElement,
} from "@/lib/accounting/classes/registry";

// ACC-01 (PRD §66.6): unit tests cover every class. Invariants come from §66.1, §67.2b and §67.3.

const CODE_BLOCKS_BY_ELEMENT: Record<AccountElement, string[]> = {
  ASSET: ["11", "12"],
  LIABILITY: ["21", "22"],
  EQUITY: ["31"],
  INCOME: ["41", "42"],
  EXPENSE: ["51", "61", "71", "81", "82", "91", "92"],
};

const NORMAL_SIDE: Record<AccountElement, "DEBIT" | "CREDIT"> = {
  ASSET: "DEBIT",
  EXPENSE: "DEBIT",
  LIABILITY: "CREDIT",
  EQUITY: "CREDIT",
  INCOME: "CREDIT",
};

const posting = ACCOUNT_CLASS_IDS.filter((id) => id !== "group").map((id) => ACCOUNT_CLASSES[id]);

describe("account class registry", () => {
  it("holds the 52 posting classes (§67.2b + §67.11.6) plus the group header", () => {
    expect(ACCOUNT_CLASS_IDS).toHaveLength(53);
    expect(posting).toHaveLength(52);
    for (const id of ACCOUNT_CLASS_IDS) expect(ACCOUNT_CLASSES[id].id).toBe(id);
  });

  it.each(posting.map((c) => [c.id, c] as const))("%s: complete, consistent profile", (_id, c: AccountClassDef) => {
    expect(c.label.length).toBeGreaterThan(0);
    expect(c.element).not.toBeNull();
    expect(c.nature).not.toBeNull();
    expect(c.isPosting).toBe(true);
    expect(c.postedBy.length).toBeGreaterThan(0);
    expect(c.statementLines.IN_DIV2.length).toBeGreaterThan(0);

    const element = c.element!;
    // Normal balance: DEBIT or CREDIT only; the element's side unless the class is a contra account.
    expect(["DEBIT", "CREDIT"]).toContain(c.normalBalance);
    if (c.nature !== "SYSTEM") {
      expect(c.normalBalance).toBe(c.contraOf ? (NORMAL_SIDE[element] === "DEBIT" ? "CREDIT" : "DEBIT") : NORMAL_SIDE[element]);
    }

    // Code blocks (§67.3): system classes use 99, everything else a block of its element.
    expect(c.codeBlocks.length).toBeGreaterThan(0);
    for (const block of c.codeBlocks) {
      expect(c.nature === "SYSTEM" ? ["99"] : CODE_BLOCKS_BY_ELEMENT[element]).toContain(block);
    }

    // Manual posting must agree with postedBy: BLOCKED never lists manual; ALLOWED/ADJUSTMENT_ONLY always do.
    expect(c.postedBy.includes("manual")).toBe(c.manualPosting !== "BLOCKED");

    // Year end (§66.1, §67.2b): nominal classes close to retained earnings (OCI items to the OCI reserve),
    // system classes must be zero, drawings closes to capital, dividend to retained earnings, the rest carries forward.
    if (c.id === "oci_item") expect(c.yearEnd).toBe("CLOSE_TO_OCI_RESERVE");
    else if (c.id === "dividend") expect(c.yearEnd).toBe("CLOSE_TO_RETAINED_EARNINGS");
    else if (c.nature === "NOMINAL") expect(c.yearEnd).toBe("CLOSE_TO_RETAINED_EARNINGS");
    else if (c.nature === "SYSTEM") expect(c.yearEnd).toBe("MUST_BE_ZERO");
    else expect(c.yearEnd).toBe(c.id === "drawings" ? "CLOSE_TO_CAPITAL" : "CARRY_FORWARD");

    // AT-38 (§67.11.3) & §67.11.5: every balance-sheet class has a term rule; every P&L class has a plLayer.
    if (element === "ASSET" || element === "LIABILITY") {
      if (c.nature === "SYSTEM") expect(c.defaultTerm).toBe("CURRENT");
      else expect(["CURRENT", "NON_CURRENT", "SPLIT_BY_MATURITY"]).toContain(c.defaultTerm);
    } else if (element === "INCOME" || element === "EXPENSE") {
      expect(["REVENUE", "COGS", "OPEX", "D_AND_A", "OTHER_INCOME", "FINANCE", "EXCEPTIONAL", "TAX", "OCI"]).toContain(c.plLayer);
    } else {
      expect(c.defaultTerm).toBe("NA");
    }
  });

  it("contra classes point at a real class on the opposite side", () => {
    const contras = posting.filter((c) => c.contraOf);
    expect(contras.map((c) => c.id).sort()).toEqual(["accumulated_depreciation", "dividend", "drawings", "ecl_allowance"]);
    for (const c of contras) {
      const parent = ACCOUNT_CLASSES[c.contraOf!];
      expect(parent.element).toBe(c.element);
      expect(parent.normalBalance).not.toBe(c.normalBalance);
    }
  });

  it("control accounts need a party and accept manual lines only as tagged adjustments (§66.1)", () => {
    expect(getAccountClass("trade_receivable")).toMatchObject({ controlRole: "AR", partyType: "customer", manualPosting: "ADJUSTMENT_ONLY" });
    expect(getAccountClass("trade_payable")).toMatchObject({ controlRole: "AP", partyType: "vendor", manualPosting: "ADJUSTMENT_ONLY" });
  });

  it("balance floors: cash never below zero, bank only soft-flagged past the overdraft limit (§66.1, H-09, S-07)", () => {
    expect(posting.filter((c) => c.balanceFloor).map((c) => [c.id, c.balanceFloor])).toEqual([
      ["cash", "ZERO"],
      ["bank", "OVERDRAFT_LIMIT"],
    ]);
    expect(getAccountClass("bank").softRules).toContain("S-07");
    expect(getAccountClass("cash").softRules).toContain("S-04");
  });

  it("owning-origin classes accept only their own service (§66.3 H-11)", () => {
    expect(getAccountClass("retained_earnings").postedBy).toEqual(["year_end_close"]);
    expect(getAccountClass("suspense").postedBy).toEqual(["posting_guard"]);
    expect(getAccountClass("accumulated_depreciation").postedBy).toEqual(["depreciation", "fixed_assets"]);
    expect(getAccountClass("inventory").postedBy).not.toContain("manual");
  });

  it("§67.10 D1: deferred tax, dividend and OCI classes sit in their §67.8 code blocks", () => {
    expect(getAccountClass("deferred_tax_asset")).toMatchObject({ element: "ASSET", normalBalance: "DEBIT", codeBlocks: ["12"], postedBy: ["period_close"] });
    expect(getAccountClass("deferred_tax_liability")).toMatchObject({ element: "LIABILITY", normalBalance: "CREDIT", codeBlocks: ["22"] });
    expect(getAccountClass("dividend")).toMatchObject({ element: "EQUITY", normalBalance: "DEBIT", codeBlocks: ["31"], manualNeedsApproval: true });
    expect(getAccountClass("oci_item")).toMatchObject({ codeBlocks: ["92"], softRules: [], yearEnd: "CLOSE_TO_OCI_RESERVE" });
  });

  it("group is the only non-posting class and takes its parent's side", () => {
    const g = getAccountClass("group");
    expect(g).toMatchObject({ isPosting: false, normalBalance: "PARENT", element: null, postedBy: [] });
    expect(posting.every((c) => c.normalBalance !== "PARENT")).toBe(true);
  });

  it("rejects unknown ids, including prototype keys (AT-12/13 inputs)", () => {
    for (const bad of ["Banana", "toString", "__proto__", "", undefined, null, 42]) {
      expect(isAccountClassId(bad)).toBe(false);
    }
    expect(getAccountClass("Banana")).toBeUndefined();
    expect(getAccountClass("cash")?.id).toBe("cash");
  });

  it("is immutable at runtime", () => {
    expect(Object.isFrozen(ACCOUNT_CLASSES)).toBe(true);
    expect(Object.isFrozen(ACCOUNT_CLASSES.cash)).toBe(true);
    expect(() => {
      (ACCOUNT_CLASSES.cash as { normalBalance: string }).normalBalance = "CREDIT";
    }).toThrow();
  });
});
