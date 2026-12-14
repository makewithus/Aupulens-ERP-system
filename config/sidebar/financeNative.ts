import {
  FileCheck,
  Inbox,
  LayoutDashboard,
  Landmark,
  BookOpen,
  Scale,
  ArrowUpRight,
  ArrowDownLeft,
  Receipt,
  Wallet,
  Percent,
  CalendarCheck,
  BarChart3,
  ShieldCheck,
} from "lucide-react";
import type { SidebarSection } from "@/components/dashboard/DashboardSidebar";

/**
 * AC-UPG-001 (Stage 6 §61): 14-item AI-native Finance navigation hierarchy.
 * Enabled per-tenant ONLY when `Organization.settings.ai.nativeNav === true` (`AC-UPG-004`).
 * Leaves legacy `config/sidebar/finance.ts` untouched when the flag is off.
 */
export const financeNativeSidebarConfig: SidebarSection[] = [
  {
    title: "Work Queue",
    items: [
      { title: "Today", href: "/finance/today", icon: FileCheck },
      { title: "Inbox & Approvals", href: "/inbox", icon: Inbox },
      { title: "Dashboard", href: "/finance/summary", icon: LayoutDashboard },
    ],
  },
  {
    title: "Ledger & Cash",
    items: [
      { title: "Accounts", href: "/finance/accounting/accounts", icon: Landmark },
      { title: "Journal Entries", href: "/finance/accounting/journal-entries", icon: BookOpen },
      { title: "Bank Reconciliation", href: "/finance/accounting/bank-reconciliation", icon: Scale },
      { title: "Receivables", href: "/finance/receivables", icon: ArrowDownLeft },
      { title: "Payables", href: "/finance/payables", icon: ArrowUpRight },
    ],
  },
  {
    title: "Operations",
    items: [
      { title: "Vendor Bills", href: "/finance/bills", icon: Receipt },
      { title: "Expenses", href: "/finance/expenses", icon: Wallet },
      { title: "GST & Tax", href: "/finance/gst", icon: Percent },
    ],
  },
  {
    title: "Close & Governance",
    items: [
      { title: "Close Cockpit", href: "/finance/accounting/period-closing", icon: CalendarCheck },
      { title: "Financial Statements", href: "/finance/accounting/statements/pl", icon: BarChart3 },
      { title: "AI Policies", href: "/admin/ai-policies", icon: ShieldCheck },
    ],
  },
];

export const FINANCE_NATIVE_ITEM_COUNT = financeNativeSidebarConfig.reduce(
  (sum, sec) => sum + sec.items.length,
  0,
);

