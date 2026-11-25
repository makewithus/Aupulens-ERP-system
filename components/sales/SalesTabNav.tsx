"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { ChevronDown } from "lucide-react";
import { motion } from "framer-motion";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

interface SalesTab {
  key: string;
  label: string;
  href: string;
  dropdown?: { label: string; href: string }[];
}

const SALES_TABS: SalesTab[] = [
  { key: "customers", label: "Customers", href: "/sales/customers" },
  { key: "quotes", label: "Quotes", href: "/sales/quotes" },
  { key: "subscriptions", label: "Subscriptions", href: "/sales/subscriptions" },
  {
    key: "sales-orders",
    label: "Sales Orders",
    href: "/sales/sales-orders",
    dropdown: [
      { label: "All Sales Orders", href: "/sales/sales-orders" },
      { label: "+ New Sales Order", href: "/sales/sales-orders/new" },
    ],
  },
  {
    key: "invoices",
    label: "Invoices",
    href: "/sales/invoices",
    dropdown: [
      { label: "All Invoices", href: "/sales/invoices" },
      { label: "+ New Invoice", href: "/sales/invoices/new" },
      { label: "Templates", href: "/sales/invoices/templates" },
    ],
  },
  {
    key: "payments",
    label: "Payments",
    href: "/sales/payments",
    dropdown: [
      { label: "All Payments", href: "/sales/payments" },
      { label: "+ New Payment", href: "/sales/payments/new" },
    ],
  },
  { key: "e-invoices", label: "E-Invoicing", href: "/sales/e-invoices" },
];

export function SalesTabNav() {
  const pathname = usePathname();

  return (
    <nav
      aria-label="Sales Navigation Tabs"
      className="flex w-full min-w-0 max-w-full items-stretch gap-1 border-b border-border/60 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {SALES_TABS.map((tab) => {
        const isActive = pathname === tab.href || pathname?.startsWith(tab.href + "/");

        if (!tab.dropdown) {
          return (
            <Link
              key={tab.key}
              href={tab.href}
              className={cn(
                "group relative flex h-11 items-center px-4 text-sm font-medium whitespace-nowrap transition-colors duration-200",
                isActive
                  ? "text-blue-500 font-semibold"
                  : "text-muted-foreground hover:text-foreground hover:bg-muted/30"
              )}
            >
              <span className="relative z-10">{tab.label}</span>
              {isActive && (
                <motion.div
                  layoutId="sales-tab-nav-indicator"
                  className="absolute inset-x-0 bottom-0 h-[2px] bg-blue-500 rounded-full z-20"
                  transition={{
                    type: "spring",
                    stiffness: 450,
                    damping: 36,
                    mass: 0.7,
                  }}
                />
              )}
            </Link>
          );
        }

        return (
          <div
            key={tab.key}
            className={cn(
              "group relative flex h-11 items-center whitespace-nowrap transition-colors duration-200",
              isActive
                ? "text-blue-500 font-semibold"
                : "text-muted-foreground hover:text-foreground hover:bg-muted/30"
            )}
          >
            <Link
              href={tab.href}
              className="flex h-full items-center pl-4 pr-1 text-sm font-medium relative z-10"
            >
              {tab.label}
            </Link>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  className="group/trigger relative z-10 flex h-full items-center justify-center pl-1 pr-3 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                  aria-label={`${tab.label} options`}
                >
                  <ChevronDown className="h-3.5 w-3.5 opacity-70 group-hover/trigger:opacity-100 transition-transform duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] group-data-[state=open]/trigger:rotate-180" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="min-w-[180px]">
                {tab.dropdown.map((item) => (
                  <DropdownMenuItem key={item.href + item.label} asChild>
                    <Link href={item.href}>{item.label}</Link>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            {isActive && (
              <motion.div
                layoutId="sales-tab-nav-indicator"
                className="absolute inset-x-0 bottom-0 h-[2px] bg-blue-500 rounded-full z-20"
                transition={{
                  type: "spring",
                  stiffness: 450,
                  damping: 36,
                  mass: 0.7,
                }}
              />
            )}
          </div>
        );
      })}
    </nav>
  );
}
