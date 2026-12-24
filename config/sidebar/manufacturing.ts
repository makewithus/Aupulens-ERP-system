import { CalendarRange, ChartColumn, ClipboardCheck, Cog, Factory, Layers, Ship } from "lucide-react";
import type { SidebarSection } from "@/components/dashboard/DashboardSidebar";

/** NAV-04 (PRD §61.15): Manufacturing, 7 items. Shipments, freight, customs and trade papers live in Shipping and Trade. */
export const manufacturingSidebarConfig: SidebarSection[] = [
  {
    items: [
      { title: "Production Orders", href: "/manufacturing/manufacturing", icon: Factory },
      {
        title: "BOMs and Routings",
        href: "/manufacturing/bom",
        icon: Layers,
        tabs: [
          { title: "Bills of materials", href: "/manufacturing/bom" },
          { title: "Routings", href: "/manufacturing/routings" },
          { title: "Items", href: "/manufacturing/items" },
          { title: "Products", href: "/manufacturing/products" },
        ],
      },
      { title: "Work Centres", href: "/manufacturing/work-centres", icon: Cog },
      { title: "Planning", href: "/manufacturing/planning", icon: CalendarRange },
      { title: "Quality", href: "/manufacturing/quality", icon: ClipboardCheck },
      {
        title: "Shipping and Trade",
        href: "/manufacturing/shipments",
        icon: Ship,
        tabs: [
          { title: "Shipments", href: "/manufacturing/shipments" },
          { title: "Freight providers", href: "/manufacturing/freight-providers" },
          { title: "Air freight", href: "/manufacturing/air-freight" },
          { title: "Tracking", href: "/manufacturing/tracking" },
          { title: "Customs", href: "/manufacturing/customs-clearance" },
          { title: "HS codes", href: "/manufacturing/hs-codes" },
          { title: "Trade documents", href: "/manufacturing/documentation" },
          { title: "Overview", href: "/logistics" },
        ],
      },
      {
        title: "Reports",
        href: "/manufacturing/reports",
        icon: ChartColumn,
        tabs: [
          { title: "Reports", href: "/manufacturing/reports" },
          { title: "Dashboard", href: "/manufacturing/dashboard" },
          { title: "Activity log", href: "/manufacturing/activity-logs" },
        ],
      },
    ],
  },
];
