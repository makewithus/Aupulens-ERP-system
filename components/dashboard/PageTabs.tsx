"use client";

import Link from "next/link";
import { cn } from "@/lib/utils";
import { activeSidebarHref, type SidebarSection } from "./DashboardSidebar";

/** NAV-04: the pages folded into the current menu item, as a tab row above the page. */
export function PageTabs({ sections, pathname }: { sections: SidebarSection[]; pathname: string }) {
  const activeHref = activeSidebarHref(sections, pathname);
  const item = sections.flatMap((s) => s.items).find((i) => i.href === activeHref);
  const tabs = item?.tabs ?? [];
  if (!item || item.ownTabs || tabs.length < 2) return null;

  const current = tabs.filter((t) => pathname === t.href || pathname.startsWith(`${t.href}/`)).sort((a, b) => b.href.length - a.href.length)[0]?.href;
  return (
    <nav aria-label={`${item.title} pages`} className="flex gap-1 overflow-x-auto border-b border-border/60 px-3 sm:px-4 md:px-6 lg:px-8">
      {tabs.map((t) => (
        <Link
          key={t.href}
          href={t.href}
          aria-current={t.href === current ? "page" : undefined}
          className={cn(
            "whitespace-nowrap border-b-2 px-3 py-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
            t.href === current ? "border-foreground font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
          )}
        >
          {t.title}
        </Link>
      ))}
    </nav>
  );
}
