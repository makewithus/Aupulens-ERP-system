import {
  ArrowDownLeft,
  ArrowUpRight,
  BarChart3,
  BookOpen,
  Bot,
  Building2,
  Calculator,
  CalendarCheck,
  ChartPie,
  Clock,
  CreditCard,
  FilePen,
  FileText,
  Home,
  Landmark,
  LayoutDashboard,
  Lock,
  Package,
  Percent,
  Receipt,
  ReceiptText,
  Scale,
  Settings,
  ShieldCheck,
  Shuffle,
  TrendingUp,
  Wallet,
  Activity,
  type LucideIcon,
} from "lucide-react";

/**
 * NAV-02 (PRD §61.12.5): complete searchable index of Finance & Accounting pages,
 * including routes intentionally folded out of the 14-item sidebar so every page
 * stays one search away in both GlobalSearch and CommandBar (⌘K).
 */
export interface SearchablePageEntry {
  title: string;
  href: string;
  section: string;
  keywords: string[];
  icon: LucideIcon;
}

const FINANCE_SEARCH_ROLES = new Set(["finance", "accountant", "auditor", "admin", "master-admin"]);

export function roleAllowsFinanceSearch(role?: string | null): boolean {
  return FINANCE_SEARCH_ROLES.has(String(role ?? "").trim().toLowerCase());
}

export const FINANCE_SEARCH_INDEX: SearchablePageEntry[] = [
  { title: "Home", href: "/finance/today", section: "Finance", keywords: ["today", "work queue", "home", "brief"], icon: Home },
  { title: "Record", href: "/finance/record", section: "Finance", keywords: ["record", "record a transaction", "record payment", "record receipt", "record expense", "new transaction", "sentence", "natural language"], icon: FilePen },
  { title: "Dashboard", href: "/finance/summary", section: "Finance", keywords: ["summary", "overview", "finance dashboard"], icon: LayoutDashboard },
  { title: "Financial Analytics", href: "/finance/analytics", section: "Finance", keywords: ["analytics", "metrics", "charts", "ratios"], icon: BarChart3 },
  { title: "General Ledger", href: "/finance/accounting/ledger", section: "Books", keywords: ["ledger", "general ledger", "gl", "account ledger"], icon: BookOpen },
  { title: "Accounts", href: "/finance/accounting/accounts", section: "Books", keywords: ["accounts", "chart of accounts", "coa", "ledgers"], icon: FileText },
  { title: "Transactions", href: "/finance/accounting/vouchers", section: "Books", keywords: ["transactions", "vouchers", "day book"], icon: FileText },
  { title: "Journal Entries", href: "/finance/accounting/journal-entries", section: "Books", keywords: ["journals", "journal entries", "jv", "manual journal"], icon: FilePen },
  { title: "Payment made", href: "/finance/accounting/journal-entries?new=payment_made", section: "Money", keywords: ["payment made", "make payment", "pay vendor", "pay bill"], icon: ArrowUpRight },
  { title: "Payment received", href: "/finance/accounting/journal-entries?new=payment_received", section: "Money", keywords: ["payment received", "receive payment", "customer receipt"], icon: ArrowDownLeft },
  { title: "Bank transfer", href: "/finance/accounting/journal-entries?new=bank_transfer", section: "Money", keywords: ["bank transfer", "contra", "transfer between accounts"], icon: Shuffle },
  { title: "Journal Templates", href: "/finance/accounting/journals/templates", section: "Books", keywords: ["templates", "recurring journals"], icon: FilePen },
  { title: "Currency Adjustments", href: "/finance/accounting/journals/currency-adjustments", section: "Books", keywords: ["fx", "foreign exchange", "revaluation", "currency adjustments"], icon: Calculator },
  { title: "Close Cockpit", href: "/finance/accounting/period-closing", section: "Books", keywords: ["close", "period closing", "year end", "month end"], icon: CalendarCheck },
  { title: "Transaction Locking", href: "/finance/accounting/transaction-locking", section: "Books", keywords: ["lock", "transaction locking", "period lock", "lock dates"], icon: Lock },
  { title: "Opening Balances", href: "/finance/accounting/opening-balances", section: "Books", keywords: ["opening balances", "cutover", "opening"], icon: Scale },
  { title: "Budgets", href: "/finance/accounting/budgets", section: "Books", keywords: ["budgets", "budget vs actual"], icon: BarChart3 },
  { title: "Bank Reconciliation", href: "/finance/accounting/bank-reconciliation", section: "Money", keywords: ["cash & bank", "bank reconciliation", "reconcile", "statement"], icon: Landmark },
  { title: "Bank Accounts", href: "/finance/accounting/banking", section: "Money", keywords: ["banking", "bank accounts", "cash accounts"], icon: Landmark },
  { title: "Banking Rules", href: "/finance/accounting/banking/rules", section: "Money", keywords: ["banking rules", "auto match", "bank rules"], icon: Landmark },
  { title: "Payables", href: "/finance/payables", section: "Money", keywords: ["payables", "ap", "accounts payable", "vendor dues"], icon: ArrowUpRight },
  { title: "Vendor Bills", href: "/finance/bills", section: "Money", keywords: ["vendor bills", "bills", "supplier invoices", "purchases"], icon: Receipt },
  { title: "Purchase Orders", href: "/finance/purchase-orders", section: "Money", keywords: ["purchase orders", "po", "procurement", "buy"], icon: Package },
  { title: "Buy Workspace", href: "/procurement", section: "Money", keywords: ["buy workspace", "requisition", "purchase requisition", "rfq", "request for quotes", "supplier quotes"], icon: Package },
  { title: "Receivables", href: "/finance/receivables", section: "Money", keywords: ["receivables", "ar", "accounts receivable", "customer dues"], icon: ArrowDownLeft },
  { title: "Expenses", href: "/finance/expenses", section: "Money", keywords: ["expenses", "employee expenses", "claims", "reimbursements"], icon: CreditCard },
  { title: "Fixed Assets", href: "/finance/accounting/fixed-assets", section: "Money", keywords: ["fixed assets", "assets", "depreciation", "register"], icon: Building2 },
  { title: "Returns", href: "/finance/returns", section: "Money", keywords: ["returns", "debit note", "credit note"], icon: Shuffle },
  { title: "GST & Input Credit", href: "/finance/gst", section: "Compliance", keywords: ["gst", "itc", "input credit", "gstr", "tax"], icon: Percent },
  { title: "TDS Rates", href: "/finance/accounting/setup/direct-taxes/tds-rates", section: "Compliance", keywords: ["tds", "tds / tcs", "tds rates", "withholding"], icon: ReceiptText },
  { title: "TCS Rates", href: "/finance/accounting/setup/direct-taxes/tcs-rates", section: "Compliance", keywords: ["tcs", "tcs rates"], icon: ReceiptText },
  { title: "TDS Settings", href: "/finance/accounting/setup/direct-taxes/tds-settings", section: "Compliance", keywords: ["tds settings", "tan"], icon: ReceiptText },
  { title: "Tax Rates", href: "/finance/accounting/setup/taxes/tax-rates", section: "Compliance", keywords: ["tax rates", "gst rates", "hsn"], icon: Percent },
  { title: "Tax Settings", href: "/finance/accounting/setup/taxes/tax-settings", section: "Compliance", keywords: ["tax settings", "gstin"], icon: Percent },
  { title: "Profit & Loss", href: "/finance/accounting/statements/pl", section: "Reports", keywords: ["reports", "profit & loss", "p&l", "income statement"], icon: TrendingUp },
  { title: "Balance Sheet", href: "/finance/accounting/statements/bs", section: "Reports", keywords: ["balance sheet", "bs", "financial position"], icon: ChartPie },
  { title: "Cash Flow", href: "/finance/accounting/statements/cf", section: "Reports", keywords: ["cash flow", "cf", "cashflow"], icon: Activity },
  { title: "Trial Balance", href: "/finance/accounting/statements/tb", section: "Reports", keywords: ["trial balance", "tb"], icon: Scale },
  { title: "Aged Partners", href: "/finance/accounting/aged-partner", section: "Reports", keywords: ["aged partners", "ageing", "aged ar", "aged ap", "overdue"], icon: Clock },
  { title: "Agents & Inbox", href: "/inbox", section: "Insight", keywords: ["agents", "inbox", "approvals", "proposals", "ai operations"], icon: Bot },
  { title: "AI Policies", href: "/admin/ai-policies", section: "Insight", keywords: ["ai policies", "autonomy", "kill switch"], icon: ShieldCheck },
  { title: "Accounting Setup", href: "/finance/accounting/setup/chart-of-accounts/general", section: "Setup", keywords: ["setup", "accounting setup", "coa setup", "settings"], icon: Settings },
  { title: "Account Mapping", href: "/finance/accounting/setup/chart-of-accounts/account-mapping", section: "Setup", keywords: ["account mapping", "role mapping", "default accounts"], icon: Settings },
  { title: "Account Custom Fields", href: "/finance/accounting/setup/chart-of-accounts/custom-fields", section: "Setup", keywords: ["account custom fields", "custom fields"], icon: Settings },
  { title: "Currencies", href: "/finance/accounting/setup/currencies/currency", section: "Setup", keywords: ["currencies", "exchange rates", "fx", "usd"], icon: Settings },
  { title: "Journal Setup", href: "/finance/accounting/setup/journals/general", section: "Setup", keywords: ["journal setup", "journal settings"], icon: Settings },
  { title: "Bill Approvals", href: "/finance/accounting/setup/journals/approvals", section: "Setup", keywords: ["bill approvals", "approvals", "maker checker", "limit"], icon: Settings },
  { title: "Journal Validation Rules", href: "/finance/accounting/setup/journals/validation-rules", section: "Setup", keywords: ["validation rules", "journal rules"], icon: Settings },
  { title: "Journal Custom Fields", href: "/finance/accounting/setup/journals/custom-fields", section: "Setup", keywords: ["journal custom fields"], icon: Settings },
];

export function searchFinancePages(query: string, role?: string | null): SearchablePageEntry[] {
  if (!roleAllowsFinanceSearch(role)) return [];
  const q = query.trim().toLowerCase();
  if (!q) return FINANCE_SEARCH_INDEX;
  return FINANCE_SEARCH_INDEX.filter(
    (p) =>
      p.title.toLowerCase().includes(q) ||
      p.section.toLowerCase().includes(q) ||
      p.keywords.some((k) => k.toLowerCase().includes(q)),
  );
}

