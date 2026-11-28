import {
  LayoutDashboard,
  FileText,
  Package,
  ClipboardList,
  Truck,
  FileSpreadsheet,
  Settings,
  BarChart3,
  Sparkles,
  Tag,
  Users,
  GitBranch,
  Banknote,
  FileMinus,
  Repeat,
  CreditCard,
  Palette,
  CalendarDays,
  TrendingUp,
} from "lucide-react";
import { SidebarSection } from "@/components/dashboard/DashboardSidebar";

export const salesSidebarConfig: SidebarSection[] = [
  {
    title: "Overview",
    items: [
      {
        title: "Dashboard",
        href: "/sales/dashboard",
        icon: LayoutDashboard,
      },
    ],
  },
  {
    title: "Pipeline",
    items: [
      {
        title: "Q2C Pipeline",
        href: "/sales/pipeline",
        icon: GitBranch,
      },
    ],
  },
  {
    title: "Orders",
    items: [
      {
        title: "Quotes",
        href: "/sales/quotes",
        icon: ClipboardList,
      },
      {
        title: "Orders",
        href: "/sales/sales-orders",
        icon: Package,
      },
      {
        title: "Invoices",
        href: "/sales/invoices",
        icon: FileText,
      },
    ],
  },
  {
    title: "Catalog",
    items: [
      {
        title: "Products",
        href: "/sales/products",
        icon: Package,
      },
      {
        title: "Pricelists",
        href: "/sales/pricelist",
        icon: Tag,
      },
    ],
  },
  {
    title: "Relationships",
    items: [
      {
        title: "Customers",
        href: "/sales/customers",
        icon: Users,
      },
    ],
  },
  {
    title: "Logistics",
    items: [
      {
        title: "Delivery Challans",
        href: "/sales/delivery-challans",
        icon: Truck,
      },
      {
        title: "Export Docs",
        href: "/sales/export-docs",
        icon: FileSpreadsheet,
      },
    ],
  },
  {
    title: "Analytics",
    items: [
      {
        title: "Executive Summary",
        href: "/sales/summary",
        icon: TrendingUp,
      },
      {
        title: "Visualization",
        href: "/sales/visualization",
        icon: BarChart3,
      },
    ],
  },
  {
    title: "Tools",
    items: [
      {
        title: "Print-Format Builder",
        href: "/sales/print-format-builder",
        icon: Palette,
      },
      {
        title: "Calendar",
        href: "/calendar?module=sales",
        icon: CalendarDays,
      },
    ],
  },
];
