import {
  LayoutDashboard,
  Receipt,
  TrendingUp,
  CreditCard,
  FileText,
  Building,
  CircleDollarSign,
  Wallet,
  Settings,
  Activity,
  Sparkles,
  BookOpen,
  PieChart,
  BarChart3,
  History,
  Clock,
  Landmark,
  Shuffle,
  FileCheck,
  CalendarDays,
  Scale,
  Package,
} from "lucide-react";
import { SidebarSection } from "@/components/dashboard/DashboardSidebar";

export const financeSidebarConfig: SidebarSection[] = [
  {
    title: "Overview",
    items: [
      // COA-10 (PRD §67.6): Finance opens here.
      { title: "Today", href: "/finance/today", icon: FileCheck },
      {
        title: "Dashboard",
        href: "/finance/summary",
        icon: LayoutDashboard,
      },
      {
        title: "Financial Analytics",
        href: "/finance/analytics",
        icon: BarChart3,
      },
    ],
  },
  {
    title: "Accounting",
    items: [
      { title: "GST & Input Credit", href: "/finance/gst", icon: Scale },
      {
        // ACC-14/COA-07 (D15.1): the menu opens the new Accounts screen; the old chart list stays reachable until COA-10.
        title: "Accounts",
        href: "/finance/accounting/accounts",
        icon: FileText,
      },
      {
        title: "Transactions",
        href: "/finance/accounting/vouchers",
        icon: FileCheck,
      },
      {
        title: "Journal Entries",
        href: "/finance/accounting/journal-entries",
        icon: BookOpen,
      },
      {
        title: "General Ledger",
        href: "/finance/accounting/ledger",
        icon: FileText,
      },
      {
        title: "Bank Reconciliation",
        href: "/finance/accounting/bank-reconciliation",
        icon: Landmark,
      },
      {
        title: "Receivables",
        href: "/finance/receivables",
        icon: CircleDollarSign,
      },
      {
        title: "Payables",
        href: "/finance/payables",
        icon: Wallet,
      },
      {
        title: "Period Closing",
        href: "/finance/accounting/period-closing",
        icon: CalendarDays,
      },
      {
        title: "Fixed Assets",
        href: "/finance/accounting/fixed-assets",
        icon: Building,
      },
    ],
  },
  {
    title: "Financial Reports",
    items: [
      {
        title: "Profit & Loss",
        href: "/finance/accounting/statements/pl",
        icon: TrendingUp,
      },
      {
        title: "Balance Sheet",
        href: "/finance/accounting/statements/bs",
        icon: PieChart,
      },
      {
        title: "Cash Flow",
        href: "/finance/accounting/statements/cf",
        icon: Activity,
      },
      {
        title: "Trial Balance",
        href: "/finance/accounting/statements/tb",
        icon: Scale,
      },
      {
        title: "Aged Partners",
        href: "/finance/accounting/aged-partner",
        icon: Clock,
      },
    ],
  },
  {
    title: "Purchases",
    items: [
      {
        title: "Purchase Orders",
        href: "/finance/purchase-orders",
        icon: Package,
      },
      {
        title: "Vendor Bills",
        href: "/finance/bills",
        icon: Receipt,
      },
    ],
  },
  {
    title: "Others",
    items: [
      {
        title: "Employee Expenses",
        href: "/finance/expenses",
        icon: CreditCard,
      },
      {
        title: "Returns",
        href: "/finance/returns",
        icon: Shuffle,
      },
      {
        title: "AI Operations",
        href: "/finance/ai-operations",
        icon: Sparkles,
      },
    ],
  },
];
