import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { financeNativeSidebarConfig, FINANCE_NATIVE_ITEM_COUNT } from "@/config/sidebar/financeNative";
import { FINANCE_SEARCH_INDEX, roleAllowsFinanceSearch, searchFinancePages } from "@/config/navigation/financeSearchIndex";

function routeExists(segments: string[], dir: string): boolean {
  if (segments.length === 0) return fs.existsSync(path.join(dir, "page.tsx"));
  const [head, ...rest] = segments;
  const direct = path.join(dir, head);
  if (fs.existsSync(direct) && routeExists(rest, direct)) return true;
  return fs.readdirSync(dir, { withFileTypes: true }).some(
    (d) => d.isDirectory() && d.name.startsWith("[") && d.name.endsWith("]") && routeExists(rest, path.join(dir, d.name)),
  );
}

describe("NAV-01 & NAV-02: unconditional 14-item Finance sidebar and complete page search", () => {
  it("always serves the 14-item Finance menu with Setup pinned bottom", () => {
    expect(financeSidebarConfig).toBe(financeNativeSidebarConfig);
    expect(FINANCE_NATIVE_ITEM_COUNT).toBe(14);
    const items = financeSidebarConfig.flatMap((s) => s.items);
    expect(items).toHaveLength(14);
    expect(items.every((i) => !i.href.includes("ai-operations"))).toBe(true);
    expect(financeSidebarConfig.filter((s) => s.pinned).flatMap((s) => s.items).map((i) => i.title)).toEqual(["Setup"]);
  });

  it("maps every FINANCE_SEARCH_INDEX entry to a real app route with unique hrefs", () => {
    const appDir = path.resolve(process.cwd(), "app");
    const seen = new Set<string>();
    for (const entry of FINANCE_SEARCH_INDEX) {
      expect(seen.has(entry.href), `Duplicate href: ${entry.href}`).toBe(false);
      seen.add(entry.href);
      const segments = entry.href.split("?")[0].replace(/^\/+/, "").split("/").filter(Boolean);
      expect(routeExists(segments, appDir), `Missing route for ${entry.title}: ${entry.href}`).toBe(true);
    }
  });

  it("finds the Buy Workspace, which has no menu item of its own", () => {
    expect(FINANCE_SEARCH_INDEX.find((e) => e.keywords.includes("requisition"))?.href).toBe("/procurement");
  });

  it("finds folded pages by common terms for finance/admin roles and hides them from non-finance roles", () => {
    expect(roleAllowsFinanceSearch("finance")).toBe(true);
    expect(roleAllowsFinanceSearch("accountant")).toBe(true);
    expect(roleAllowsFinanceSearch("admin")).toBe(true);
    expect(roleAllowsFinanceSearch("master-admin")).toBe(true);
    expect(roleAllowsFinanceSearch("auditor")).toBe(true);
    expect(roleAllowsFinanceSearch("sales")).toBe(false);
    expect(roleAllowsFinanceSearch("hr")).toBe(false);
    expect(roleAllowsFinanceSearch(undefined)).toBe(false);

    expect(searchFinancePages("general ledger", "finance").map((p) => p.href)).toContain("/finance/accounting/ledger");
    expect(searchFinancePages("purchase orders", "finance").map((p) => p.href)).toContain("/finance/purchase-orders");
    expect(searchFinancePages("fixed assets", "finance").map((p) => p.href)).toContain("/finance/accounting/fixed-assets");
    expect(searchFinancePages("balance sheet", "finance").map((p) => p.href)).toContain("/finance/accounting/statements/bs");
    expect(searchFinancePages("aged partners", "finance").map((p) => p.href)).toContain("/finance/accounting/aged-partner");
    expect(searchFinancePages("bill approvals", "admin").map((p) => p.href)).toContain("/finance/accounting/setup/journals/approvals");
    for (const term of ["record", "record payment", "record expense"]) expect(searchFinancePages(term, "finance").map((p) => p.href)).toContain("/finance/record");
    expect(searchFinancePages("general ledger", "sales")).toEqual([]);
  });

  it("leaves no remaining AccountingSubNav or useNativeFinanceNav references", () => {
    expect(fs.existsSync(path.resolve(process.cwd(), "components/finance/accounting/AccountingSubNav.tsx"))).toBe(false);
    expect(fs.existsSync(path.resolve(process.cwd(), "hooks/useNativeFinanceNav.ts"))).toBe(false);
  });
});

