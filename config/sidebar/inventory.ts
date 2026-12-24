import { ArrowDownToLine, ArrowLeftRight, Calculator, ChartColumn, ClipboardCheck, Package, Truck } from "lucide-react";
import type { SidebarSection } from "@/components/dashboard/DashboardSidebar";

/** NAV-04 (PRD §61.15): Inventory, 7 items. */
export const inventorySidebarConfig: SidebarSection[] = [
  {
    items: [
      {
        title: "Stock",
        href: "/inventory/stock",
        icon: Package,
        tabs: [
          { title: "Stock", href: "/inventory/stock" },
          { title: "Batches and lots", href: "/inventory/batch" },
          { title: "Warehouses", href: "/inventory/warehouse" },
        ],
      },
      { title: "Receipts", href: "/inventory/operations/receipts", icon: ArrowDownToLine },
      { title: "Deliveries", href: "/inventory/operations/deliveries", icon: Truck },
      {
        title: "Transfers",
        href: "/inventory/stock-moves",
        icon: ArrowLeftRight,
        tabs: [
          { title: "Stock moves", href: "/inventory/stock-moves" },
          { title: "Returns", href: "/inventory/operations/returns" },
        ],
      },
      { title: "Counts", href: "/inventory/counts", icon: ClipboardCheck },
      { title: "Valuation", href: "/inventory/valuation", icon: Calculator },
      {
        title: "Reports",
        href: "/inventory/reports",
        icon: ChartColumn,
        tabs: [
          { title: "Reports", href: "/inventory/reports" },
          { title: "Dashboard", href: "/inventory/dashboard" },
          { title: "Charts", href: "/inventory/analytics" },
        ],
      },
    ],
  },
];
