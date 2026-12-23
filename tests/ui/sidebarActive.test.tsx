/** F51: the menu highlights the parent item on its sub-pages, and only one item. Renders the real sidebar. */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { financeNativeSidebarConfig } from "@/config/sidebar/financeNative";
import { projectsSidebarConfig } from "@/config/sidebar/projects";
import { DashboardSidebar } from "@/components/dashboard/DashboardSidebar";

let path = "";
vi.mock("next/navigation", () => ({ usePathname: () => path }));

const active = (sections: any, pathname: string) => {
  path = pathname;
  const html = renderToStaticMarkup(<DashboardSidebar sections={sections} />);
  return [...html.matchAll(/<a [^>]*aria-current="(page|true)"[^>]*href="([^"]+)"|<a [^>]*href="([^"]+)"[^>]*aria-current="(page|true)"/g)]
    .map((m) => { const href = m[2] ?? m[3]; return sections.flatMap((s: any) => s.items).find((i: any) => i.href === href)?.title; });
};

describe("sidebar parent highlight", () => {
  it.each([
    ["/finance/accounting/statements/pl", "Reports"],
    ["/finance/accounting/statements/bs", "Reports"],
    ["/finance/accounting/statements/cf", "Reports"],
    ["/finance/accounting/statements/tb", "Reports"],
    ["/finance/accounting/setup/chart-of-accounts/general", "Setup"],
    ["/finance/accounting/setup/currencies", "Setup"],
    ["/finance/accounting/setup/direct-taxes/sections", "Setup"],
    ["/finance/accounting/setup/direct-taxes/tds-rates", "TDS / TCS"],
    ["/finance/today", "Home"],
    ["/finance/expenses/abc123", "Expenses"],
  ])("%s highlights %s only", (pathname, title) => {
    expect(active(financeNativeSidebarConfig, pathname)).toEqual([title]);
  });

  it("does not light an item for a page that only shares its spelling, or a module home for every page", () => {
    expect(active(financeNativeSidebarConfig, "/finance/expenses-old")).toEqual([]);
    expect(active(projectsSidebarConfig, "/projects/unlisted-page")).toEqual([]);
  });
});
