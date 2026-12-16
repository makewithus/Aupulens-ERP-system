/**
 * ACC-07 dry run (pure): class proposals, confidence, duplicate groups and the script's safety refusals.
 * The DB version (a real signup workspace, read-only proof) is classifyAccounts.testdb.test.ts.
 */
import { describe, it, expect } from "vitest";
import { classifyAccounts, type AccountInput, type AccountUsage } from "@/lib/accounting/classifyAccounts";
import { PAYROLL_NAME_MAP, SEEDER_ALIASES } from "@/lib/accounting/classes/m1Targets";
import { IN_COA_PACK, inStartingChart } from "@/lib/accounting/startingChart";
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
    expect(row(r, "assets")).toMatchObject({ proposedClass: "group", proposedCode: null, confidence: 0.9, action: "classify" });
    expect(row(r, "ar")).toMatchObject({ proposedClass: "trade_receivable", proposedCode: "112110", confidence: 0.95, action: "merge" });
    expect(row(r, "tds")).toMatchObject({ proposedClass: "tax_input", proposedCode: "113310", confidence: 0.9, action: "merge" });
    expect(row(r, "misc")).toMatchObject({ proposedClass: "other_receivable", confidence: 0.9, action: "classify" }); // owner Q-A
    expect(row(r, "grp")).toMatchObject({ proposedClass: "other_receivable", confidence: 0.5, action: "review" });
    expect(row(r, "none")).toMatchObject({ proposedClass: null, proposedCode: "999910", confidence: 0, action: "review" });
    expect(row(r, "none").flags).toContain("unclassifiable: route to Suspense 999910 with controller alert (no guessing)");
    expect(r.summary).toMatchObject({ accounts: 6, keep: 0, classify: 2, merge: 2, review: 2, unclassifiable: 1, suspenseRouted: 1 });
    expect(r).toMatchObject({ mode: "dry-run", codes: "m1-dry-run" });
  });

  it("keeps a stored explicit class; reclassifies a stored inferred class to today's confident inference (Q-C); headers become groups (Q-B)", () => {
    const r = report([
      { id: "rent", code: "610310", name: "Rent", accountClass: "other_expense", classSource: "explicit" },
      { id: "x", code: "1300", name: "Stock", account_type: "asset_current", accountClass: "other_receivable", classSource: "inferred_type" },
      { id: "hdr", code: "1000", name: "Assets", account_type: "asset_current", accountClass: "other_receivable", classSource: "inferred_type" },
      { id: "kid", code: "1100", name: "Petty cash", account_type: "asset_cash", parentCode: "1000", accountClass: "cash", classSource: "inferred_name" },
    ]);
    expect(row(r, "rent")).toMatchObject({ proposedClass: "other_expense", confidence: 1, action: "keep" });
    expect(row(r, "x")).toMatchObject({ currentClass: "other_receivable", proposedClass: "inventory" });
    expect(row(r, "x").flags[0]).toMatch(/reclassified: stored other_receivable \(inferred_type\) becomes inventory/);
    expect(row(r, "hdr")).toMatchObject({ proposedClass: "group", action: "classify" });
    expect(row(r, "hdr").flags).toContain("parent of other accounts but classed as a posting class");
    expect(row(r, "kid")).toMatchObject({ proposedClass: "cash", proposedCode: "110110", action: "merge" });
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
    // Owner Q-A: the broad default is accepted, so s1 merges (survivor s2, §67 target 410210)
    expect(row(r, "s1")).toMatchObject({ action: "merge", mergeInto: "s2", proposedCode: "410210" });
    // shared code: not merged automatically (different accounts), sent to review for D10
    expect(row(r, "p2")).toMatchObject({ action: "review", mergeInto: null });
    expect(row(r, "p2").flags.join()).toMatch(/shares code Payroll-005/);
  });
});

describe("classify-accounts script safety (checked before connecting)", () => {
  const local = { MONGODB_URI: "mongodb://127.0.0.1:27183/aupulens_test_x" };
  it("refuses renumber and write flags; allows --apply locally (owner approval Q-A..Q-F) but never on production", () => {
    for (const flag of ["--renumber", "--write"]) {
      expect(refuseUnsafeRun(local, ["node", "s", "--all-tenants", flag])).toMatch(/renumbering is not part/);
    }
    expect(refuseUnsafeRun(local, ["node", "s", "--tenant=t1", "--apply"])).toBeNull();
    expect(refuseUnsafeRun({ MONGODB_URI: "mongodb+srv://u:p@aupulens-erp.uchpvpd.mongodb.net/x" }, ["node", "s", "--tenant=t1", "--apply"])).toMatch(/production cluster/);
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

describe("M1 retarget (§67 chart targets, payroll map, +10 codes, Suspense 999910)", () => {
  it("merges legacy/feature accounts into §67 starting chart codes, maps payroll by name, allocates +10 codes, and routes unknown to 999910", () => {
    const r = report([
      { id: "cash", code: "1110", name: "Main Cash", account_type: "asset_cash" },
      { id: "ar", code: "1200", name: "Accounts Receivable", account_type: "asset_receivable" },
      { id: "sales", code: "4100", name: "Sales Revenue", account_type: "income" },
      { id: "salExp", code: "5200", name: "Salary Expense", account_type: "expense" },
      { id: "pf", accountName: "Employer PF & ESI", typeName: "Staff Cost" },
      { id: "salPay", code: "Payroll-005", name: "Net Salary Payable", account_type: "liability_current" },
      { id: "statPay", code: "Payroll-003", name: "Statutory Deductions Payable", typeName: "Other Current Liability" },
      { id: "dedPay", code: "Payroll-004", name: "Deductions Payable", typeName: "Other Current Liability" },
      { id: "tdsContr", code: "1211", name: "TDS Receivable - Contractors", account_type: "asset_current" },
      { id: "customExp", accountName: "Generator Fuel", typeName: "Cost Of Goods Sold" },
      { id: "mystery", code: "9999", name: "Mystery" },
    ]);

    expect(row(r, "cash")).toMatchObject({ proposedClass: "cash", proposedCode: "110110", action: "merge" });
    expect(row(r, "ar")).toMatchObject({ proposedClass: "trade_receivable", proposedCode: "112110", action: "merge" });
    // Owner Q-A: broad type default accepted; merges to the §67 M1 alias target
    expect(row(r, "sales")).toMatchObject({ proposedClass: "revenue", proposedCode: "410210", action: "merge" });
    expect(row(r, "salExp")).toMatchObject({ proposedClass: "employee_cost", proposedCode: "710110", action: "merge" });
    expect(row(r, "pf")).toMatchObject({ proposedClass: "employee_cost", proposedCode: "710210", action: "merge" });
    expect(row(r, "salPay")).toMatchObject({ proposedClass: "employee_payable", proposedCode: "212110", action: "merge" });
    expect(row(r, "statPay")).toMatchObject({ proposedClass: "tax_output", proposedCode: "211410", action: "merge" });
    // Unmerged classified accounts step +10 right after their class's non-tail §67 chart rows
    expect(row(r, "dedPay")).toMatchObject({ proposedClass: "employee_payable", proposedCode: "212120", action: "classify" });
    expect(row(r, "tdsContr")).toMatchObject({ proposedClass: "tax_input", proposedCode: "113330", action: "classify" });
    // customExp has no §67.8 match -> allocated next free 6-digit code in block 51 stepping by 10
    expect(row(r, "customExp")).toMatchObject({ action: "classify" });
    expect(row(r, "customExp").proposedCode).toMatch(/^51\d{3}0$/);
    // Unclassifiable account goes to Suspense 999910 with controller alert (no guessing)
    expect(row(r, "mystery")).toMatchObject({ proposedClass: null, proposedCode: "999910", action: "review" });
    expect(row(r, "mystery").flags.join()).toMatch(/999910|Suspense|controller/i);
    // accountIdMapPreview lists every starting-chart merge target and Suspense fallback
    expect(r.accountIdMapPreview).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ oldAccountId: "ar", targetCode: "112110", via: "seeder_alias" }),
        expect.objectContaining({ oldAccountId: "salExp", targetCode: "710110", via: "payroll_name_map" }),
        expect.objectContaining({ oldAccountId: "mystery", targetCode: "999910", via: "unclassifiable_suspense" }),
      ]),
    );
  });

  it("reads the legacy `type` field on unclassed expense accounts (6000/6100/6200) instead of routing them to Suspense", () => {
    const r = report([
      { id: "e6000", code: "6000", name: "Employee Salaries & Allowances", type: "expense" },
      { id: "e6100", code: "6100", name: "AWS Cloud & Azure Infrastructure", type: "Expense" },
      { id: "e6200", code: "6200", name: "Corporate Office Rent & Utilities", type: "expense" },
    ]);
    expect(row(r, "e6000")).toMatchObject({ proposedClass: "employee_cost", legacyType: "expense" });
    expect(row(r, "e6100")).toMatchObject({ proposedClass: "other_expense", legacyType: "Expense" });
    expect(row(r, "e6200")).toMatchObject({ proposedClass: "other_expense", legacyType: "expense" });
    expect(r.summary.unclassifiable).toBe(0);
  });

  it("strips possessive 's in nameKey and prefers non-SYS codes on tie-breaks", () => {
    const r = report([
      { id: "own1", accountName: "Owner's Equity", code: "SYS-1", typeName: "Equity", createdAt: "2026-01-01" },
      { id: "own2", accountName: "Owner Equity", code: "3100", account_type: "equity", createdAt: "2026-01-02" },
    ]);
    const grp = r.duplicates.find((g) => g.kind === "similar_name" || g.kind === "name");
    expect(grp).toBeTruthy();
    expect(grp!.survivorId).toBe("own2");
  });

  it("prefers active starting-chart codes for pack overrides and validates every M1 target code against packs/in/coa", () => {
    const servicesReport = classifyAccounts(
      "t-services",
      [{ id: "s", code: "4100", name: "Sales Revenue", account_type: "income" }],
      usage({}),
      new Map(),
      undefined,
      { targetChart: inStartingChart(["services"]) },
    );
    expect(row(servicesReport, "s")).toMatchObject({ proposedClass: "revenue", proposedCode: "410110", action: "merge" });

    // Every target code referenced by PAYROLL_NAME_MAP and SEEDER_ALIASES exists in at least one §67 pack with the same class
    const allPackRows = new Map<string, string>();
    for (const r of inStartingChart()) allPackRows.set(r.code, r.accountClass);
    for (const id of Object.keys(IN_COA_PACK.additions) as Array<keyof typeof IN_COA_PACK.additions>) {
      for (const r of inStartingChart([id])) allPackRows.set(r.code, r.accountClass);
    }
    for (const rule of PAYROLL_NAME_MAP) {
      for (const code of rule.codes) {
        expect(allPackRows.get(code), `PAYROLL_NAME_MAP ${code}`).toBe(rule.classId);
      }
    }
    for (const [alias, entries] of Object.entries(SEEDER_ALIASES)) {
      for (const entry of entries) {
        for (const code of entry.codes) {
          expect(allPackRows.get(code), `SEEDER_ALIASES "${alias}" -> ${code}`).toBe(entry.classId);
        }
      }
    }
  });
});
