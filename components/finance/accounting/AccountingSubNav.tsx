"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { motion, AnimatePresence } from "framer-motion";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Search, ChevronDown, ChevronRight } from "lucide-react";

const SETUP_GROUPS: { title: string; items: { label: string; href: string }[] }[] = [
  {
    title: "CHART OF ACCOUNTS",
    items: [
      { label: "General", href: "/finance/accounting/setup/chart-of-accounts/general" },
      { label: "Account Mapping", href: "/finance/accounting/setup/chart-of-accounts/account-mapping" },
      { label: "Custom Fields", href: "/finance/accounting/setup/chart-of-accounts/custom-fields" },
    ],
  },
  {
    title: "JOURNALS",
    items: [
      { label: "General", href: "/finance/accounting/setup/journals/general" },
      { label: "Custom Fields", href: "/finance/accounting/setup/journals/custom-fields" },
      { label: "Approvals", href: "/finance/accounting/setup/journals/approvals" },
      { label: "Validation Rules", href: "/finance/accounting/setup/journals/validation-rules" },
    ],
  },
  {
    title: "INDIRECT TAXES",
    items: [
      { label: "Tax Rates", href: "/finance/accounting/setup/taxes/tax-rates" },
      { label: "Tax Settings", href: "/finance/accounting/setup/taxes/tax-settings" },
    ],
  },
  {
    title: "DIRECT TAXES",
    items: [
      { label: "Income TDS Settings", href: "/finance/accounting/setup/direct-taxes/tds-settings" },
      { label: "Income TDS Rates", href: "/finance/accounting/setup/direct-taxes/tds-rates" },
      { label: "Income TCS Rates", href: "/finance/accounting/setup/direct-taxes/tcs-rates" },
    ],
  },
  {
    title: "CURRENCIES",
    items: [{ label: "Currency", href: "/finance/accounting/setup/currencies/currency" }],
  },
];

export function AccountingSubNav() {
  const pathname = usePathname();
  const [setupSearch, setSetupSearch] = useState("");
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());

  const filteredSetupGroups = useMemo(() => {
    if (!setupSearch.trim()) return SETUP_GROUPS;
    const q = setupSearch.trim().toLowerCase();
    return SETUP_GROUPS.map((g) => ({
      ...g,
      items: g.items.filter((i) => i.label.toLowerCase().includes(q) || g.title.toLowerCase().includes(q)),
    })).filter((g) => g.items.length > 0);
  }, [setupSearch]);

  const toggleGroup = (title: string) =>
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(title)) next.delete(title);
      else next.add(title);
      return next;
    });

  const isActive = (matcher: string) => pathname?.startsWith(matcher);

  const tabClass = (active: boolean) =>
    `relative pb-2 cursor-pointer transition-colors flex items-center gap-1 whitespace-nowrap shrink-0 ${
      active ? "font-semibold text-foreground" : "text-muted-foreground hover:text-foreground"
    }`;

  const renderActiveIndicator = (active: boolean) =>
    active ? (
      <motion.span
        layoutId="accounting-subnav-indicator"
        className="absolute inset-x-0 bottom-0 h-[2px] bg-foreground"
        transition={{ type: "spring", stiffness: 450, damping: 36, mass: 0.7 }}
      />
    ) : null;

  return (
    <div className="flex space-x-6 border-b pb-2 overflow-x-auto [&::-webkit-scrollbar]:hidden [-ms-overflow-style:none] [scrollbar-width:none] relative">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className={tabClass(isActive("/finance/accounting/chart-of-accounts"))}>
            {renderActiveIndicator(isActive("/finance/accounting/chart-of-accounts"))}
            Chart of Accounts <span className="text-xs align-middle">▾</span>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-48">
          <DropdownMenuItem asChild>
            <Link href="/finance/accounting/accounts">Accounts and balances</Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <Link href="/finance/accounting/chart-of-accounts">Chart of Accounts</Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <Link href="/finance/accounting/chart-of-accounts/account-types">Account Types</Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <Link href="/finance/accounting/chart-of-accounts/bulk-update">Bulk Update</Link>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className={tabClass(isActive("/finance/accounting/journals"))}>
            {renderActiveIndicator(isActive("/finance/accounting/journals"))}
            Journals <span className="text-xs align-middle">▾</span>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-48">
          <DropdownMenuItem asChild>
            <Link href="/finance/accounting/chart-of-accounts?tab=Journals">Manual Journals</Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <Link href="/finance/accounting/journals/templates">Journal Templates</Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <Link href="/finance/accounting/journals/currency-adjustments">Currency Adjustments</Link>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className={tabClass(isActive("/finance/accounting/banking"))}>
            {renderActiveIndicator(isActive("/finance/accounting/banking"))}
            Banking <span className="text-xs align-middle">▾</span>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-48">
          <DropdownMenuItem asChild>
            <Link href="/finance/accounting/banking">Banking</Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <Link href="/finance/accounting/banking/rules">Banking Rules</Link>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Link href="/finance/accounting/budgets" className={tabClass(isActive("/finance/accounting/budgets"))}>
        {renderActiveIndicator(isActive("/finance/accounting/budgets"))}
        Budgets
      </Link>

      <Link
        href="/finance/accounting/transaction-locking"
        className={tabClass(isActive("/finance/accounting/transaction-locking"))}
      >
        {renderActiveIndicator(isActive("/finance/accounting/transaction-locking"))}
        Transaction Locking
      </Link>

      <Link
        href="/finance/accounting/period-closing"
        className={tabClass(isActive("/finance/accounting/period-closing"))}
      >
        {renderActiveIndicator(isActive("/finance/accounting/period-closing"))}
        Period Closing
      </Link>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className={tabClass(isActive("/finance/accounting/setup"))}>
            {renderActiveIndicator(isActive("/finance/accounting/setup"))}
            Setup <span className="text-xs align-middle">▾</span>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-72 max-h-[70vh] overflow-y-auto p-2">
          <div className="flex items-center border rounded-md px-2 mb-2 bg-background">
            <Search className="h-4 w-4 text-muted-foreground mr-2 shrink-0" />
            <Input
              value={setupSearch}
              onChange={(e) => setSetupSearch(e.target.value)}
              placeholder="Search"
              className="border-0 focus-visible:ring-0 shadow-none px-0 h-9"
              onKeyDown={(e) => e.stopPropagation()}
            />
          </div>
          <div>
            {filteredSetupGroups.map((group) => {
              const isCollapsed = collapsedGroups.has(group.title);
              return (
                <div key={group.title}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      toggleGroup(group.title);
                    }}
                    className="w-full flex items-center justify-between px-2 py-2 text-xs font-semibold text-muted-foreground hover:bg-muted/50 rounded-sm cursor-pointer"
                  >
                    <span>{group.title}</span>
                    <motion.span animate={{ rotate: isCollapsed ? -90 : 0 }} transition={{ duration: 0.2 }}>
                      <ChevronDown className="h-3.5 w-3.5" />
                    </motion.span>
                  </button>
                  <AnimatePresence initial={false}>
                    {!isCollapsed && (
                      <motion.div
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: "auto", opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
                        className="overflow-hidden"
                      >
                        {group.items.map((item) => (
                          <DropdownMenuItem key={item.href} asChild className="cursor-pointer pl-6">
                            <Link href={item.href}>{item.label}</Link>
                          </DropdownMenuItem>
                        ))}
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              );
            })}
            {filteredSetupGroups.length === 0 && (
              <div className="text-sm text-muted-foreground py-4 text-center">No settings found</div>
            )}
          </div>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

export { SETUP_GROUPS };
