import { adminSidebarConfig } from "@/config/sidebar/admin";
import { crmSidebarConfig } from "@/config/sidebar/crm";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { hrSidebarConfig } from "@/config/sidebar/hr";
import { inventorySidebarConfig } from "@/config/sidebar/inventory";
import { manufacturingSidebarConfig } from "@/config/sidebar/manufacturing";
import { projectsSidebarConfig } from "@/config/sidebar/projects";
import { salesSidebarConfig } from "@/config/sidebar/sales";
import { FINANCE_SEARCH_INDEX } from "@/config/navigation/financeSearchIndex";
import type { SidebarSection } from "@/components/dashboard/DashboardSidebar";
import { isHrefVisibleForModules } from "@/lib/modules/visibility";
import { canOpenHref } from "@/lib/navigation/roleAccess";

export interface ModuleMenu {
  id: string;
  title: string;
  sections: SidebarSection[];
}

/** The eight module menus (PRD §61.15), in header order. Admin opens from the avatar menu. */
export const MODULE_MENUS: ModuleMenu[] = [
  { id: "sales", title: "Sales", sections: salesSidebarConfig },
  { id: "finance", title: "Finance", sections: financeSidebarConfig },
  { id: "inventory", title: "Inventory", sections: inventorySidebarConfig },
  { id: "manufacturing", title: "Manufacturing", sections: manufacturingSidebarConfig },
  { id: "hr", title: "HR", sections: hrSidebarConfig },
  { id: "crm", title: "CRM", sections: crmSidebarConfig },
  { id: "projects", title: "Projects", sections: projectsSidebarConfig },
  { id: "admin", title: "Admin", sections: adminSidebarConfig },
];

export interface SearchPage {
  title: string;
  href: string;
  section: string;
  keywords?: string[];
}

/** Pages that are not a menu item or a tab, plus the words people type for pages that are. */
export const MODULE_SEARCH_INDEX: SearchPage[] = [
  { title: "Inbox", href: "/inbox", section: "Today", keywords: ["today", "approvals", "notifications", "alerts", "agents", "proposals"] },
  { title: "Calendar", href: "/calendar", section: "Today", keywords: ["calendar", "events", "schedule"] },
  { title: "Admin Dashboard", href: "/admin/dashboard", section: "Admin", keywords: ["overview", "business health"] },
  { title: "Admin Reports", href: "/admin/reports", section: "Admin", keywords: ["reports"] },
  { title: "Admin Analytics", href: "/admin/analytics", section: "Admin", keywords: ["analytics"] },
  { title: "Tasks", href: "/admin/tasks", section: "Admin", keywords: ["team tasks"] },
  { title: "Vendor Evaluation", href: "/admin/vendors", section: "Admin", keywords: ["vendors", "supplier rating"] },
  { title: "My Profile", href: "/admin/profile", section: "Admin", keywords: ["profile", "password"] },
  { title: "Business Twin", href: "/admin/business-twin", section: "Finance", keywords: ["scenario", "what if"] },
  { title: "Delivery Challans", href: "/sales/delivery-challans", section: "Sales", keywords: ["challan", "delivery note"] },
  { title: "Export Documents", href: "/sales/export-docs", section: "Sales", keywords: ["export docs", "shipping bill", "packing list"] },
  { title: "Invoice Templates", href: "/sales/invoices/templates", section: "Sales", keywords: ["print format"] },
  { title: "Stock Alerts", href: "/inventory/alerts", section: "Inventory", keywords: ["low stock", "reorder"] },
  { title: "Inventory Orders", href: "/inventory/orders", section: "Inventory", keywords: ["stock orders"] },
  { title: "Production Moves", href: "/inventory/operations/manufacturing", section: "Inventory", keywords: ["manufacturing", "material issue"] },
  { title: "CRM Documents", href: "/crm/documents", section: "CRM", keywords: ["attachments", "files"] },
  { title: "CRM Import", href: "/crm/import", section: "CRM", keywords: ["import leads", "csv"] },
  { title: "Executive View", href: "/crm/executive", section: "CRM", keywords: ["executive dashboard"] },
  { title: "Campaign Analytics", href: "/crm/campaigns/dashboard", section: "CRM", keywords: ["campaign report"] },
  { title: "Service Levels", href: "/crm/support/sla", section: "CRM", keywords: ["sla", "response time"] },
  { title: "Compliance", href: "/crm/compliance", section: "CRM", keywords: ["crm compliance"] },
  { title: "CRM Audit Log", href: "/crm/audit", section: "CRM", keywords: ["audit trail"] },
  { title: "System Health", href: "/crm/system-health", section: "CRM", keywords: ["status"] },
];

/**
 * A menu for one person: only what their role can open and their company has (`modules` null = not limited).
 * Tabs are filtered the same way.
 */
export function visibleMenu(sections: SidebarSection[], role?: string | null, modules?: readonly string[] | null): SidebarSection[] {
  const ok = (href: string) => canOpenHref(role, href) && (!modules || isHrefVisibleForModules(href, modules));
  return sections
    .map((s) => ({ ...s, items: s.items.filter((i) => ok(i.href)).map((i) => (i.tabs ? { ...i, tabs: i.tabs.filter((t) => ok(t.href)) } : i)) }))
    .filter((s) => s.items.length > 0);
}

/** Header modules for one person, each with the first page they can open. Admin is not a header module. */
export function headerModules(role?: string | null, modules?: readonly string[] | null) {
  return MODULE_MENUS.filter((m) => m.id !== "admin").flatMap((m) => {
    const sections = visibleMenu(m.sections, role, modules);
    // Finance's Agents item is the shared inbox, which everyone can open, so it alone doesn't grant the module.
    const first = sections.flatMap((s) => s.items).find((i) => i.href.startsWith(`/${m.id}`));
    return first ? [{ id: m.id, title: m.title, href: first.href, sections }] : [];
  });
}

/**
 * The menu to show beside `pathname`. Some tabs live in another module's folder (Admin's Automations is `/crm/automations`);
 * there, the menu that owns the tab wins over the folder's own, for people who can open it.
 */
export function menuForPath(pathname: string, own: SidebarSection[], role?: string | null, modules?: readonly string[] | null): SidebarSection[] {
  const has = (sections: SidebarSection[]) => sections.some((s) => s.items.some((i) => i.href === pathname || i.tabs?.some((t) => t.href === pathname)));
  if (has(own)) return own;
  for (const m of MODULE_MENUS) {
    const sections = visibleMenu(m.sections, role, modules);
    if (sections.some((s) => s.items.some((i) => i.tabs?.some((t) => t.href === pathname)))) return sections;
  }
  return own;
}

/** Every page, for search: menu items, their tabs, the Finance index and the pages with no menu place. First title wins. */
export const ALL_PAGES: SearchPage[] = (() => {
  const seen = new Set<string>();
  const out: SearchPage[] = [];
  const add = (p: SearchPage) => {
    if (!seen.has(p.href)) out.push(p);
    seen.add(p.href);
  };
  MODULE_SEARCH_INDEX.forEach(add);
  for (const e of FINANCE_SEARCH_INDEX) add({ title: e.title, href: e.href, section: e.section, keywords: e.keywords });
  for (const m of MODULE_MENUS) {
    for (const i of m.sections.flatMap((s) => s.items)) {
      add({ title: i.title, href: i.href, section: m.title });
      for (const t of i.tabs ?? []) add({ title: t.title, href: t.href, section: m.title, keywords: [i.title] });
    }
  }
  return out;
})();

export function searchablePages(role?: string | null, modules?: readonly string[] | null): SearchPage[] {
  return ALL_PAGES.filter((p) => canOpenHref(role, p.href) && (!modules || isHrefVisibleForModules(p.href, modules)));
}
