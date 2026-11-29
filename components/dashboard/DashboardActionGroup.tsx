"use client";

import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** Shared styling for dashboard header CTA buttons so height, spacing, typography, and alignment stay uniform across all modules. */
export const DASHBOARD_ACTION_BUTTON_CLASS =
  "h-9 w-full justify-center gap-1.5 rounded-none px-3 text-xs font-mono whitespace-nowrap xl:w-auto";

/** Canonical page header eyebrow styling across ERP modules. */
export const PAGE_EYEBROW_CLASS =
  "font-mono text-[11px] uppercase tracking-wider text-muted-foreground";

/** Canonical page display heading styling matching Sales Dashboard / Quotes clarity and prominent scale. */
export const PAGE_TITLE_CLASS =
  "mt-1 font-sans text-3xl sm:text-4xl font-normal leading-tight tracking-[-0.04em] text-foreground";

/** Canonical page subheading styling across ERP modules. */
export const PAGE_SUBTITLE_CLASS =
  "mt-1.5 font-mono text-sm leading-relaxed text-muted-foreground";

/** Canonical section heading styling within dashboards and analytics pages. */
export const SECTION_TITLE_CLASS =
  "mt-1 font-sans text-xl sm:text-2xl font-normal tracking-[-0.04em] text-foreground";

interface DashboardActionGroupProps {
  children: ReactNode;
  /** Number of action buttons to choose clean equal-column grids on mobile/tablet while keeping one sleek right-aligned row on desktop. */
  count?: number;
  className?: string;
}

/**
 * Responsive action toolbar used in module dashboard and analytics headers.
 * Renders balanced equal-width columns on mobile/tablet and one clean right-aligned horizontal row on desktop.
 */
export function DashboardActionGroup({
  children,
  count = 3,
  className,
}: DashboardActionGroupProps) {
  const mobileTabletGrid =
    count <= 1
      ? "grid-cols-1 sm:w-auto sm:inline-grid"
      : count === 2
      ? "grid-cols-1 min-[420px]:grid-cols-2 sm:w-auto sm:inline-grid"
      : count === 3
      ? "grid-cols-1 sm:grid-cols-3"
      : "grid-cols-1 sm:grid-cols-2 lg:grid-cols-4";

  return (
    <div
      className={cn(
        "grid w-full shrink-0 items-center gap-2 xl:flex xl:w-auto xl:flex-nowrap xl:items-center xl:justify-end",
        mobileTabletGrid,
        className,
      )}
    >
      {children}
    </div>
  );
}
