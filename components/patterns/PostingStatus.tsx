"use client";

import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";

export type PostingLifecycleState =
  | "draft"
  | "proposed"
  | "confirmed"
  | "posted"
  | "approved"
  | "paid"
  | "reversed"
  | "cancelled"
  | "rejected";

const STATE_STYLES: Record<string, string> = {
  draft: "border-border bg-muted text-muted-foreground",
  proposed: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  confirmed: "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300",
  posted: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  approved: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  paid: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  reversed: "border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300",
  cancelled: "border-border bg-muted/60 text-muted-foreground",
  rejected: "border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300",
};

export interface PostingStatusProps {
  status: string;
  label?: string;
  trailing?: ReactNode;
}

/** Displays a uniform accounting/workflow lifecycle badge with crisp square corners. */
export function PostingStatus({ status, label, trailing }: PostingStatusProps) {
  const key = status.toLowerCase();
  const cls = STATE_STYLES[key] ?? "border-border bg-muted text-foreground";
  return (
    <span className="inline-flex items-center gap-1.5">
      <Badge variant="outline" className={`rounded-none font-mono text-[11px] uppercase tracking-wider ${cls}`}>
        {label ?? status}
      </Badge>
      {trailing}
    </span>
  );
}
