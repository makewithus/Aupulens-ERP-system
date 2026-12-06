/**
 * ACC-07 dry run (pure): class proposals, confidence, duplicate groups and the script's safety refusals.
 * The DB version (a real signup workspace, read-only proof) is classifyAccounts.testdb.test.ts.
 */
import { describe, it, expect } from "vitest";
import { classifyAccounts, type AccountInput, type AccountUsage } from "@/lib/accounting/classifyAccounts";
import { refuseUnsafeRun } from "../../scripts/accounting/classify-accounts";

const usage = (entries: Record<string, Partial<AccountUsage>>) =>
  new Map(Object.entries(entries).map(([id, u]) => [id, { postedLines: 0, draftLines: 0, debitMinor: 0, creditMinor: 0, ...u }]));
const report = (accounts: AccountInput[], u = usage({}), roles = new Map<string, string[]>()) =>
  classifyAccounts("t1", accounts, u, roles, undefined, new Date("2026-12-06T00:00:00Z"));
const row = (r: ReturnType<typeof report>, id: string) => r.accounts.find((a) => a.accountId === id)!;

describe("class proposals", () => {
  it("uses the legacy type, refines by name, spots parents, and reports what it cannot infer", () => {
    const r = report([
      { id: "assets", code: "1000", name: "Assets", account_type: "asset_current", internal_group: "asset" },
      { id: "ar", code: "1200", name: "Accounts Receivable", account_type: "asset_receivable", parentCode: "1000" },
      { id: "tds", code: "1210", name: "TDS Receivable", account_type: "asset_current", parentCode: "1000" },
      { id: "misc", code: "1290", name: "Sundry", account_type: "asset_current", parentCode: "1000" },
      { id: "grp", code: "1299", name: "Old thing", internal_group: "asset", parentCode: "1000" },
      { id: "none", code: "9999", name: "Mystery" },
    ]);
    expect(row(r, "assets")).toMatchObject({ proposedClass: "group", confidence: 0.9, action: "classify" });
    expect(row(r, "ar")).toMatchObject({ proposedClass: "trade_receivable", confidence: 0.95, action: "classify" });
    expect(row(r, "tds")).toMatchObject({ proposedClass: "tax_input", confidence: 0.9, action: "classify" });
    expect(row(r, "misc")).toMatchObject({ proposedClass: "other_receivable", confidence: 0.7, action: "review" });
    expect(row(r, "grp")).toMatchObject({ proposedClass: "other_receivable", confidence: 0.5, action: "review" });
    expect(row(r, "none")).toMatchObject({ proposedClass: null, confidence: 0, action: "review" });
    expect(row(r, "none").flags).toContain("cannot infer a class: a person must choose");
    expect(r.summary).toMatchObject({ accounts: 6, classify: 3, review: 3, unclassifiable: 1 });
    expect(r).toMatchObject({ mode: "dry-run", codes: "pending D10" });
  });

  it("keeps a stored explicit class; flags a stored inferred class that today's inference disagrees with", () => {
    const r = report([
      { id: "rent", code: "610310", name: "Rent", accountClass: "other_expense", classSource: "explicit" },
      { id: "x", code: "1300", name: "Stock", account_type: "asset_current", accountClass: "other_receivable", classSource: "inferred_type" },
      { id: "hdr", code: "1000", name: "Assets", account_type: "asset_current", accountClass: "other_receivable", classSource: "inferred_type" },
      { id: "kid", code: "1100", name: "Petty cash", account_type: "asset_cash", parentCode: "1000", accountClass: "cash", classSource: "inferred_name" },
    ]);
    expect(row(r, "rent")).toMatchObject({ proposedClass: "other_expense", confidence: 1, action: "keep" });
    expect(row(r, "x")).toMatchObject({ currentClass: "other_receivable", action: "review" });
    expect(row(r, "x").flags[0]).toMatch(/stored class other_receivable differs from today's inference inventory/);
    expect(row(r, "hdr")).toMatchObject({ proposedClass: "group", action: "review" });
    expect(row(r, "hdr").flags).toContain("parent of other accounts but classed as a posting class");
    expect(row(r, "kid")).toMatchObject({ proposedClass: "cash", action: "keep" });
  });

  it("a balance on the wrong side of the class's normal balance lowers confidence and asks for review", () => {
    const r = report(
      [{ id: "ap", code: "2100", name: "Accounts Payable", account_type: "liability_payable" }],
      usage({ ap: { postedLines: 2, debitMinor: 50_000, creditMinor: 10_000 } }),
    );
    expect(row(r, "ap")).toMatchObject({ confidence: 0.75, action: "review", usage: { hasHistory: true, netMinor: 40_000 } });
    expect(row(r, "ap").flags[0]).toMatch(/debit side, against the class's normal credit balance/);
  });
});

describe("duplicates", () => {
  const signup: AccountInput[] = [
    { id: "ar1", code: "1200", name: "Accounts Receivable", account_type: "asset_receivable", createdAt: "2026-01-01" },
    { id: "ar2", accountCode: "AR-1", accountName: "Accounts Receivable", typeName: "Accounts Receivable", createdAt: "2026-01-02" },
    { id: "cap1", code: "3100", name: "Owner/Share Capital", account_type: "equity" },
    { id: "cap2", accountName: "Capital Stock", typeName: "Equity" },
    { id: "cap3", accountName: "Owner's Equity", typeName: "Equity" },
    { id: "s1", code: "4100", name: "Sales Revenue", account_type: "income" },
    { id: "s2", accountName: "Sales", typeName: "Income" },
    { id: "p1", code: "Payroll-005", name: "Salary Payable", account_type: "liability_current" },
    { id: "p2", accountCode: "Payroll-005", accountName: "Net Salary Payable", typeName: "Other Current Liability" },
    { id: "d1", code: "5300", name: "Discount", account_type: "expense" },
    { id: "d2", accountName: "Discount", typeName: "Income" },
  ];

  it("finds two AR, three capital, two sales and a code shared across code/accountCode", () => {
    const r = report(signup, usage({ ar2: { postedLines: 3, debitMinor: 100, creditMinor: 0 } }), new Map([["s2", ["default_revenue"]]]));
    const kinds = r.duplicates.map((g) => [g.kind, g.key, [...g.accountIds].sort(), g.survivorId]);
    expect(kinds).toEqual(expect.arrayContaining([
      ["name", "accounts receivable", ["ar1", "ar2"], "ar2"], // most posted lines wins
      ["control_class", "share_capital", ["cap1", "cap2", "cap3"], "cap1"], // legacy code wins the tie
      ["similar_name", "revenue:sales", ["s1", "s2"], "s2"], // the role target wins
      ["code", "Payroll-005", ["p1", "p2"], "p1"],
    ]));
    // the exact-name AR pair is not repeated as a similar-name or control group of the same two accounts
    expect(r.duplicates.filter((g) => g.accountIds.includes("ar1"))).toHaveLength(2); // name + control_class (AR)
    expect(row(r, "ar1")).toMatchObject({ action: "merge", mergeInto: "ar2" });
    // one class shared is not sameness (Dividends Paid is equity too): flagged for a person, never merged
    for (const id of ["cap2", "cap3"]) {
      expect(row(r, id)).toMatchObject({ action: "review", mergeInto: null });
      expect(row(r, id).flags.join()).toMatch(/another share_capital account exists \(cap1\)/);
    }
    expect(row(r, "ar1").flags.join()).not.toMatch(/another trade_receivable/);
    // same name, different class: not merged
    expect(row(r, "d1").action === "merge" || row(r, "d2").action === "merge").toBe(false);
    expect([...row(r, "d1").flags, ...row(r, "d2").flags].join()).toMatch(/same name as .* but a different class/);
    expect(row(r, "s1")).toMatchObject({ action: "merge", mergeInto: "s2" });
    // shared code: not merged automatically (different accounts), sent to review for D10
    expect(row(r, "p2")).toMatchObject({ action: "review", mergeInto: null });
    expect(row(r, "p2").flags.join()).toMatch(/shares code Payroll-005/);
  });
});

describe("classify-accounts script safety (checked before connecting)", () => {
  const local = { MONGODB_URI: "mongodb://127.0.0.1:27183/aupulens_test_x" };
  it("refuses apply, renumber and write flags", () => {
    for (const flag of ["--apply", "--renumber", "--write"]) {
      expect(refuseUnsafeRun(local, ["node", "s", "--all-tenants", flag])).toMatch(/dry-run only/);
    }
  });
  it("refuses both production clusters, with or without credentials in the URI", () => {
    for (const uri of [
      "mongodb+srv://u:p@aupulens-erp.uchpvpd.mongodb.net/aupulens-erp",
      "mongodb+srv://aupulens-erp.yliw2l1.mongodb.net/x?retryWrites=true",
    ]) {
      expect(refuseUnsafeRun({ MONGODB_URI: uri }, ["node", "s", "--all-tenants"])).toMatch(/production cluster/);
    }
  });
  it("needs tenants, and lets a local run through to the target check", () => {
    expect(refuseUnsafeRun(local, ["node", "s"])).toMatch(/Choose tenants/);
    expect(refuseUnsafeRun(local, ["node", "s", "--tenant=t1"])).toBeNull();
  });
});
