import {
  ArrowDownLeft,
  ArrowUpRight,
  BookOpen,
  Bot,
  Building2,
  CalendarCheck,
  ChartColumn,
  CreditCard,
  FilePen,
  Home,
  Landmark,
  Percent,
  ReceiptText,
  Settings,
} from "lucide-react";
import type { SidebarSection } from "@/components/dashboard/DashboardSidebar";

/**
 * §61.12.5 / ui-kit `a3872e16`: 14-item Finance sidebar hierarchy (uniform mono line icons, Setup pinned bottom).
 * Enabled per-tenant when `Organization.settings.ai.nativeNav === true` (`AC-UPG-004`).
 * Legacy `config/sidebar/finance.ts` stays untouched when the flag is off.
 */
export const financeNativeSidebarConfig: SidebarSection[] = [
  {
    items: [
      { title: "Home", href: "/finance/today", icon: Home },
    ],
  },
  {
    title: "Books",
    items: [
      { title: "Ledger", href: "/finance/accounting/ledger", icon: BookOpen },
      { title: "Journals", href: "/finance/accounting/journal-entries", icon: FilePen },
      { title: "Close", href: "/finance/accounting/period-closing", icon: CalendarCheck },
    ],
  },
  {
    title: "Money",
    items: [
      { title: "Cash & bank", href: "/finance/accounting/bank-reconciliation", icon: Landmark },
      { title: "Purchases & Payables", href: "/finance/payables", icon: ArrowUpRight },
      { title: "Receivables", href: "/finance/receivables", icon: ArrowDownLeft },
      { title: "Expenses", href: "/finance/expenses", icon: CreditCard },
      { title: "Fixed assets", href: "/finance/accounting/fixed-assets", icon: Building2 },
    ],
  },
  {
    title: "Compliance",
    items: [
      { title: "GST", href: "/finance/gst", icon: Percent },
      { title: "TDS / TCS", href: "/finance/accounting/setup/direct-taxes/tds-rates", icon: ReceiptText },
    ],
  },
  {
    title: "Insight",
    items: [
      { title: "Reports", href: "/finance/accounting/statements/pl", match: "/finance/accounting/statements", icon: ChartColumn },
      { title: "Agents", href: "/inbox", icon: Bot },
    ],
  },
  {
    pinned: true,
    items: [
      { title: "Setup", href: "/finance/accounting/setup/chart-of-accounts/general", match: "/finance/accounting/setup", icon: Settings },
    ],
  },
];

export const FINANCE_NATIVE_ITEM_COUNT = financeNativeSidebarConfig.reduce(
  (sum, sec) => sum + sec.items.length,
  0,
);
