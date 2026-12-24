/** NAV-03/NAV-04 (EXP-AT-026..028): the shared header and the eight module menus. Real config, real middleware, rendered markup. */
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ path: "/", modules: null as string[] | null }));
vi.mock("@/app/fonts", () => ({ robotoMono: { className: "" } }));
vi.mock("next/navigation", () => ({ usePathname: () => h.path, useRouter: () => ({ push: vi.fn(), prefetch: vi.fn() }) }));
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: null }), signOut: vi.fn() }));
vi.mock("next-auth", () => ({ default: () => ({ auth: (fn: unknown) => fn }), AuthError: class extends Error {}, CredentialsSignin: class extends Error {} }));
vi.mock("@/components/dashboard/hooks/useEnabledModules", () => ({ useEnabledModules: () => ({ enabledModules: h.modules, loaded: true }) }));

import { DashboardHeader } from "@/components/dashboard/DashboardHeader";
import { activeSidebarHref } from "@/components/dashboard/DashboardSidebar";
import { PageTabs } from "@/components/dashboard/PageTabs";
import { ALL_PAGES, headerModules, menuForPath, MODULE_MENUS, searchablePages, visibleMenu } from "@/config/navigation/moduleMenus";
import { getManufacturingSidebarForTenant } from "@/lib/navigation/logisticsCarveout";
import { resolveNavDestination } from "@/lib/ai/navRoutes";
import middleware from "@/middleware";
import nextConfig from "@/next.config";

const menu = (id: string) => MODULE_MENUS.find((m) => m.id === id)!.sections;
const titles = (sections: ReturnType<typeof menu>) => sections.flatMap((s) => s.items.map((i) => i.title));

function pageExists(href: string): boolean {
  const walk = (segments: string[], dir: string): boolean => {
    if (!segments.length) return fs.existsSync(path.join(dir, "page.tsx"));
    const [head, ...rest] = segments;
    if (fs.existsSync(path.join(dir, head)) && walk(rest, path.join(dir, head))) return true;
    return fs.readdirSync(dir, { withFileTypes: true }).some((d) => d.isDirectory() && /^\[.+\]$/.test(d.name) && walk(rest, path.join(dir, d.name)));
  };
  return walk(href.split("?")[0].split("/").filter(Boolean), path.resolve("app"));
}

/** Every page the menus had before NAV-04 (PRD list of old routes). */
const under = (base: string, list: string) => list.split(" ").map((p) => `${base}/${p}`);
const OLD_PAGES = [
  ...under("/admin", "dashboard tasks vendors users profile activity-logs org-structure business-twin reports ai-studio security settings billing"),
  "/migration", "/migration/v2", "/integrations", "/document-intelligence", "/studio", "/calendar", "/marketplace", "/crm/automations", "/crm/ai", "/crm/ai/dashboard",
  ...under("/sales", "dashboard pipeline quotes sales-orders invoices products pricelist customers delivery-challans export-docs summary visualization print-format-builder"),
  ...under("/inventory", "dashboard analytics stock batch warehouse stock-moves orders alerts reports operations/receipts operations/deliveries operations/manufacturing operations/returns"),
  ...under("/manufacturing", "dashboard items products bom shipments freight-providers tracking customs-clearance hs-codes documentation manufacturing reports air-freight activity-logs"),
  "/logistics",
  ...under("/hr", "dashboard employees departments onboarding exit attendance leave payroll performance reports"),
  ...under("/crm", "dashboard leads accounts contacts opportunities pipeline quotes activities tasks cases campaigns contracts communications notifications onboarding handoffs support workflows documents import integrations"),
  "/projects/dashboard", "/projects",
];

describe("EXP-AT-026: module menus", () => {
  it("shows exactly the 66 items of the spec, in order", () => {
    const expected: Record<string, string[]> = {
      sales: ["Quotes", "Orders", "Invoices", "Customers", "Price Lists", "Reports", "Settings"],
      inventory: ["Stock", "Receipts", "Deliveries", "Transfers", "Counts", "Valuation", "Reports"],
      manufacturing: ["Production Orders", "BOMs and Routings", "Work Centres", "Planning", "Quality", "Shipping and Trade", "Reports"],
      hr: ["People", "Attendance and Leave", "Payroll", "Hiring and Onboarding", "Exit", "Performance", "Reports", "Settings"],
      crm: ["Leads", "Opportunities", "Customers", "Contacts", "Activities", "Cases", "Campaigns", "Contracts", "Reports"],
      projects: ["Projects", "Board", "Timesheets", "Billing", "Resources", "Reports"],
      admin: ["Users and Roles", "Entities and Org", "Agents and Rules", "Integrations", "Data Migration", "Audit", "Billing", "Settings"],
    };
    for (const [id, list] of Object.entries(expected)) expect(titles(menu(id)), id).toEqual(list);
    expect(titles(menu("finance"))).toHaveLength(14);
    expect(MODULE_MENUS.flatMap((m) => titles(m.sections))).toHaveLength(66);
  });

  it("gives every item one icon, none repeated inside a module, and every link a real page", () => {
    for (const m of MODULE_MENUS) {
      const items = m.sections.flatMap((s) => s.items);
      expect(new Set(items.map((i) => i.icon)).size, m.id).toBe(items.length);
    }
    for (const p of ALL_PAGES) expect(pageExists(p.href), p.href).toBe(true);
  });

  it("filters menus and tabs by role and by the company's modules", () => {
    expect(headerModules("sales").map((m) => m.id)).toEqual(["sales", "crm"]);
    expect(headerModules("project").map((m) => m.id)).toEqual(["projects"]);
    expect(headerModules("employee")).toEqual([]);
    expect(headerModules("admin", ["admin", "sales", "project"]).map((m) => m.id)).toEqual(["sales", "projects"]);
    // Finance approves payroll and sees nothing else in HR.
    expect(titles(visibleMenu(menu("hr"), "finance"))).toEqual(["Payroll"]);
    expect(headerModules("finance").find((m) => m.id === "hr")?.href).toBe("/hr/payroll");
    expect(visibleMenu(menu("admin"), "sales")).toEqual([]);
    const agents = visibleMenu(menu("admin"), "admin", ["admin"]).flatMap((s) => s.items).find((i) => i.title === "Agents and Rules");
    expect(agents?.tabs?.some((t) => t.href.startsWith("/crm"))).toBe(false);
  });

  it("never offers a role a page the server turns them away from", async () => {
    const orgFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ tier: "enterprise", enabledModules: [], subscriptionStatus: "trial" }));
    const open = async (role: string, href: string) => {
      const req = Object.assign(new NextRequest(`http://localhost:3000${href}`), { auth: { user: { id: "u1", role, tenantId: "t-nav" } } });
      return (await (middleware as any)(req)).headers.get("location") === null;
    };
    const bounced: string[] = [];
    let checked = 0;
    for (const role of ["admin", "finance", "accountant", "auditor", "sales", "crm", "inventory", "manufacturing", "hr", "project", "employee"]) {
      for (const p of searchablePages(role)) {
        checked += 1;
        if (!(await open(role, p.href))) bounced.push(`${role} ${p.href}`);
      }
    }
    expect(await open("sales", "/finance/today")).toBe(false); // the middleware really is refusing
    orgFetch.mockRestore();
    expect(checked).toBeGreaterThan(200);
    expect(bounced).toEqual([]);
  });
});

describe("EXP-AT-027: nothing is lost", () => {
  it("opens every old menu page from a menu, a tab, search or a redirect", async () => {
    const redirects = await nextConfig.redirects!();
    const reachable = new Set(searchablePages("admin").map((p) => p.href));
    for (const old of OLD_PAGES) expect(reachable.has(old) || redirects.some((r) => r.source === old), old).toBe(true);
    for (const old of OLD_PAGES) expect(pageExists(old), old).toBe(true);
  });

  it("redirects retired pages to a real page in one hop", async () => {
    const redirects = await nextConfig.redirects!();
    for (const [source, destination] of [["/sales/orders", "/sales/sales-orders"], ["/inventory/summary", "/inventory/dashboard"], ["/crm/approvals", "/inbox"], ["/crm/integrations", "/integrations"]]) {
      expect(redirects.find((r) => r.source === source)).toMatchObject({ destination, permanent: false });
    }
    const sources = new Set(redirects.map((r) => r.source));
    for (const r of redirects) {
      expect(sources.has(r.destination), `${r.source} chains`).toBe(false);
      expect(pageExists(r.destination), r.destination).toBe(true);
    }
    for (const p of ALL_PAGES) expect(sources.has(p.href), `${p.href} is offered but redirects`).toBe(false);
  });

  it("keeps the menu item lit on its folded pages and shows them as tabs", () => {
    expect(activeSidebarHref(menu("inventory"), "/inventory/batch")).toBe("/inventory/stock");
    expect(activeSidebarHref(menu("crm"), "/crm/quotes/abc")).toBe("/crm/opportunities");
    expect(activeSidebarHref(menu("manufacturing"), "/logistics")).toBe("/manufacturing/shipments");
    const html = renderToStaticMarkup(<PageTabs sections={menu("inventory")} pathname="/inventory/batch" />);
    expect(html).toMatch(/aria-current="page"[^>]*href="\/inventory\/batch"|href="\/inventory\/batch"[^>]*aria-current="page"/);
    expect(html).toContain('href="/inventory/warehouse"');
    expect(renderToStaticMarkup(<PageTabs sections={menu("sales")} pathname="/sales/payments" />)).toBe("");
  });

  it("shows Admin's menu on its tabs in the CRM folder, for admins only", () => {
    expect(titles(menuForPath("/crm/automations", menu("crm"), "admin"))).toContain("Agents and Rules");
    expect(menuForPath("/crm/automations", menu("crm"), "sales")).toBe(menu("crm"));
    expect(menuForPath("/crm/leads", menu("crm"), "admin")).toBe(menu("crm"));
  });

  it("finds folded pages by name, and purchase orders in Finance", () => {
    expect(resolveNavDestination("departments")?.href).toBe("/hr/departments");
    expect(resolveNavDestination("delivery challans")?.href).toBe("/sales/delivery-challans");
    expect(searchablePages("finance").find((p) => p.keywords?.includes("purchase orders"))?.href).toBe("/finance/purchase-orders");
    expect(searchablePages("hr").every((p) => !p.href.startsWith("/finance") && !p.href.startsWith("/admin"))).toBe(true);
  });

  it("moves shipping out of Manufacturing only when Logistics is its own module", () => {
    expect(titles(getManufacturingSidebarForTenant(false))).toContain("Shipping and Trade");
    expect(titles(getManufacturingSidebarForTenant(true))).toHaveLength(6);
  });
});

describe("EXP-AT-028: one header everywhere", () => {
  const header = (pathname: string, role = "admin") => {
    h.path = pathname;
    return renderToStaticMarkup(<DashboardHeader userName="Asha Rao" userRole={role} />);
  };
  /** Which module is lit is meant to differ; nothing else is. */
  const shape = (html: string) => html.replace(/ (class|aria-current|style)="[^"]*"/g, "").replace(/<div><\/div>/g, "");
  beforeEach(() => { h.modules = null; });

  it("is identical on every module's pages", () => {
    const first = shape(header("/sales/quotes"));
    for (const m of MODULE_MENUS) for (const i of m.sections.flatMap((s) => s.items)) {
      if (i.href !== "/finance/today") expect(shape(header(i.href)), i.href).toBe(first);
    }
  });

  it("reads logo, Today, modules, search bar, avatar", () => {
    const html = header("/sales/quotes");
    const order = ["Aupulens home", ">Today<", ">Sales<", ">Finance<", ">Inventory<", ">Manufacturing<", ">HR<", ">CRM<", ">Projects<", "Ask, do or find anything", "Account menu"].map((t) => html.indexOf(t));
    expect(order.every((n) => n > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("has a bar or a search icon, never both", () => {
    expect(header("/sales/quotes")).toContain("<span class=\"truncate\">Ask, do or find anything</span>");
    const home = header("/finance/today");
    expect(home).not.toContain(">Ask, do or find anything<");
    expect(home).toContain('aria-label="Ask, do or find anything"');
  });

  it("has none of the removed buttons and prints no shortcut", () => {
    for (const p of ["/sales/quotes", "/finance/today", "/admin/users"]) {
      expect(header(p)).not.toMatch(/Go back|>Back<|Refresh|Lens AI|Appearance|light mode|dark mode|Switch workspace|⌘|Ctrl|<kbd|<input/i);
    }
    for (const f of ["AskBar", "CommandBar", "DashboardHeader", "UserNav"]) {
      expect(fs.readFileSync(`components/dashboard/${f}.tsx`, "utf8")).not.toMatch(/⌘|Ctrl\+|<kbd|Esc to close/);
    }
  });

  it("shows only the modules the person can open", () => {
    const sales = header("/sales/quotes", "sales");
    expect(sales).toContain(">CRM<");
    expect(sales).not.toContain(">Finance<");
    h.modules = ["sales"];
    expect(header("/sales/quotes", "sales")).not.toContain(">CRM<");
  });
});
