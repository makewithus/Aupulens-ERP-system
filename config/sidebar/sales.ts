import { ChartColumn, ClipboardList, FileText, Package, Settings, Tag, Users } from "lucide-react";
import type { SidebarSection } from "@/components/dashboard/DashboardSidebar";

/** NAV-04 (PRD §61.15): Sales, 7 items. */
export const salesSidebarConfig: SidebarSection[] = [
  {
    items: [
      { title: "Quotes", href: "/sales/quotes", icon: ClipboardList },
      { title: "Orders", href: "/sales/sales-orders", icon: Package },
      {
        title: "Invoices",
        href: "/sales/invoices",
        icon: FileText,
        ownTabs: true,
        tabs: [
          { title: "Payments received", href: "/sales/payments" },
          { title: "Subscriptions", href: "/sales/subscriptions" },
          { title: "E-invoices", href: "/sales/e-invoices" },
        ],
      },
      { title: "Customers", href: "/sales/customers", icon: Users },
      {
        title: "Price Lists",
        href: "/sales/pricelist",
        icon: Tag,
        tabs: [
          { title: "Price Lists", href: "/sales/pricelist" },
          { title: "Products", href: "/sales/products" },
        ],
      },
      {
        title: "Reports",
        href: "/sales/dashboard",
        icon: ChartColumn,
        tabs: [
          { title: "Dashboard", href: "/sales/dashboard" },
          { title: "Pipeline", href: "/sales/pipeline" },
          { title: "Executive summary", href: "/sales/summary" },
          { title: "Charts", href: "/sales/visualization" },
        ],
      },
      {
        title: "Settings",
        href: "/sales/document-settings",
        icon: Settings,
        tabs: [
          { title: "Documents", href: "/sales/document-settings" },
          { title: "Print formats", href: "/sales/print-format-builder" },
        ],
      },
    ],
  },
];
