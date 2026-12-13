"use client";

import React from "react";
import type { LucideIcon } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { cn } from "@/lib/utils";

export type StatCardIconTone =
  | "primary"
  | "success"
  | "info"
  | "warning"
  | "destructive"
  | "purple"
  | "muted";

const ICON_TONE_CLASSES: Record<StatCardIconTone, string> = {
  primary: "border-primary/30 bg-primary/10 text-primary",
  success: "border-emerald-500/30 bg-emerald-500/10 text-emerald-500",
  info: "border-sky-500/30 bg-sky-500/10 text-sky-400",
  warning: "border-amber-500/30 bg-amber-500/10 text-amber-500",
  destructive: "border-red-500/30 bg-red-500/10 text-red-500",
  purple: "border-purple-500/30 bg-purple-500/10 text-purple-400",
  muted: "border-border bg-muted/50 text-muted-foreground",
};

export interface StatCardChange {
  value: string;
  isPositive: boolean;
  label?: string | null;
}

interface StatCardProps {
  title: string;
  value: React.ReactNode;
  subtitle?: string;
  change?: StatCardChange;
  visual?: React.ReactNode;
  icon?: LucideIcon;
  iconTone?: StatCardIconTone;
  rightContent?: React.ReactNode;
  bottomRight?: React.ReactNode;
  footer?: React.ReactNode;
  className?: string;
}

export function StatCard({
  title,
  value,
  subtitle,
  change,
  visual,
  icon: Icon,
  iconTone = "primary",
  rightContent,
  bottomRight,
  footer,
  className,
}: StatCardProps) {
  // Keep KPI value typography uniform across all cards on a row so short values ("11")
  // and formatted currency amounts ("₹88,11,700") share the same balanced scale and equal card height;
  // only step down slightly for unusually wide strings (> 14 chars).
  const valueLen =
    typeof value === "string" ? value.length : typeof value === "number" ? String(value).length : 0;
  const valueSize =
    valueLen > 16
      ? "text-xl sm:text-2xl"
      : valueLen > 13
      ? "text-2xl sm:text-[26px]"
      : "text-2xl sm:text-[30px]";

  const renderedVisual =
    React.isValidElement(visual) && rightContent
      ? React.cloneElement(visual as React.ReactElement<{ className?: string }>, {
          className: cn(
            (visual.props as { className?: string })?.className,
            "!h-12 !w-12 sm:!h-14 sm:!w-14"
          ),
        })
      : visual;

  const iconNode = Icon ? (
    <div
      className={cn(
        "flex h-9 w-9 shrink-0 items-center justify-center rounded-none border",
        ICON_TONE_CLASSES[iconTone]
      )}
    >
      <Icon className="h-[18px] w-[18px]" aria-hidden="true" />
    </div>
  ) : null;

  return (
    <Card
      className={cn(
        "group h-full flex flex-col overflow-hidden rounded-none border border-border bg-card shadow-none transition-all duration-300 hover:border-foreground/25",
        className
      )}
    >
      <CardContent className="p-5 sm:p-6 relative flex-1 flex flex-col justify-between gap-2">
        <div className="flex-1 flex flex-col justify-between">
          <div className="flex items-start justify-between gap-3 sm:gap-4 relative z-10">
            <div className="min-w-0 flex-1 space-y-2">
              <p className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                {title}
              </p>

              <h2 className={cn(
                "font-sans tabular-nums font-medium leading-[1.15] tracking-[-0.04em] text-foreground transition-opacity duration-300 group-hover:opacity-80 min-h-[2.15rem] flex items-center",
                valueSize,
              )}>
                {value}
              </h2>
            </div>

            {(iconNode || rightContent) && (
              <div className="flex items-center gap-2 relative z-10 shrink-0">
                {rightContent}
                {iconNode}
              </div>
            )}
          </div>

          {(subtitle || bottomRight) && (
            <div className="mt-3 pt-2.5 border-t border-border/40 flex items-center justify-between gap-2 relative z-10">
              {subtitle ? (
                <p className="font-mono text-xs text-muted-foreground line-clamp-2 leading-snug min-w-0" title={subtitle}>
                  {subtitle}
                </p>
              ) : (
                <span />
              )}
              {bottomRight && <div className="shrink-0">{bottomRight}</div>}
            </div>
          )}

          {change && (
            <div
              className={cn(
                "flex items-center justify-between gap-2 relative z-10",
                !(subtitle || bottomRight) && "mt-3 pt-2.5 border-t border-border/40"
              )}
            >
              {(change.label === undefined ? "vs Last Month" : change.label) ? (
                <span className="font-mono text-xs text-muted-foreground truncate min-w-0">
                  {change.label === undefined ? "vs Last Month" : change.label}
                </span>
              ) : (
                <span />
              )}
              <span
                className={cn(
                  "shrink-0 inline-flex items-center border border-current/25 font-mono text-[11px] font-medium px-2 py-0.5 rounded-none whitespace-nowrap",
                  change.isPositive
                    ? "bg-emerald-500/15 text-emerald-500"
                    : "bg-red-500/15 text-red-500"
                )}
              >
                {change.value}
              </span>
            </div>
          )}
        </div>
        
        {visual && (
          <div
            className={cn(
              "absolute pointer-events-none opacity-100 transition-opacity duration-500 group-hover:opacity-70 z-0",
              rightContent
                ? "bottom-2 right-2 sm:bottom-2.5 sm:right-3 [&_svg]:!h-12 [&_svg]:!w-12 sm:[&_svg]:!h-14 sm:[&_svg]:!w-14"
                : "right-0 top-1/2 -translate-y-1/2 sm:-right-2"
            )}
          >
            {renderedVisual}
          </div>
        )}

        {footer && (
          <div className="mt-3 relative z-10">
            {footer}
          </div>
        )}
      </CardContent>
    </Card>
  );
}