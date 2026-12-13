"use client";

import Link from "next/link";
import { ChevronRight } from "lucide-react";
import type { BreadcrumbItem } from "@/lib/navigation/breadcrumbs";

interface DashboardBreadcrumbsProps {
  items: ReadonlyArray<BreadcrumbItem>;
}

/** Clean borderless ERP breadcrumb trail integrated cleanly above the page header without extra divider lines or icons. */
export function DashboardBreadcrumbs({ items }: DashboardBreadcrumbsProps) {
  if (!items || items.length === 0) return null;

  return (
    <div className="px-3 pt-3 pb-0.5 sm:px-4 sm:pt-3.5 md:px-6 lg:px-8">
      <nav
        aria-label="Breadcrumb"
        className="flex min-w-0 items-center gap-1.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden font-sans text-xs tracking-normal"
      >
        {items.map((item, idx) => {
          const isLast = idx === items.length - 1;

          return (
            <span key={`${item.label}-${idx}`} className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
              {idx > 0 && (
                <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground/45" aria-hidden="true" />
              )}
              {!isLast && item.href ? (
                <Link
                  href={item.href}
                  className="text-muted-foreground/75 transition-colors hover:text-foreground"
                >
                  {item.label}
                </Link>
              ) : isLast ? (
                <span aria-current="page" className="font-medium text-foreground max-w-[180px] sm:max-w-none truncate">
                  {item.label}
                </span>
              ) : (
                <span className="text-muted-foreground/75">{item.label}</span>
              )}
            </span>
          );
        })}
      </nav>
    </div>
  );
}

