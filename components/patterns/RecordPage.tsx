"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { PostingStatus } from "@/components/patterns/PostingStatus";

export interface RecordPageProps {
  backHref: string;
  backLabel?: string;
  title: string;
  subtitle?: string;
  status?: string;
  headingLevel?: "h1" | "h2";
  headerActions?: ReactNode;
  primary: ReactNode;
  assistRail?: ReactNode;
  footer?: ReactNode;
}

/**
 * Full-screen Stage 6 RecordPage layout (replaces modal dialogs per UI-02/D48).
 * Places the form/document in the main pane and AI/audit evidence in a responsive right rail.
 */
export function RecordPage({
  backHref,
  backLabel = "Back to list",
  title,
  subtitle,
  status,
  headingLevel = "h1",
  headerActions,
  primary,
  assistRail,
  footer,
}: RecordPageProps) {
  const Heading = headingLevel;
  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-4">
        <div className="space-y-1.5">
          <Link href={backHref} className="inline-block font-sans text-xs text-muted-foreground hover:text-foreground">
            ← {backLabel}
          </Link>
          <div className="flex flex-wrap items-center gap-3">
            <Heading className="font-sans text-xl font-semibold tracking-tight text-foreground">{title}</Heading>
            {status ? <PostingStatus status={status} /> : null}
          </div>
          {subtitle ? <p className="font-sans text-sm text-muted-foreground">{subtitle}</p> : null}
        </div>
        {headerActions ? <div className="flex flex-wrap items-center gap-2">{headerActions}</div> : null}
      </header>

      <div className={`grid gap-6 ${assistRail ? "lg:grid-cols-[minmax(0,2fr)_minmax(280px,1fr)]" : "grid-cols-1"}`}>
        <div className="min-w-0 space-y-5">{primary}</div>
        {assistRail ? <aside className="min-w-0 space-y-4">{assistRail}</aside> : null}
      </div>

      {footer ? <footer className="border-t border-border pt-4">{footer}</footer> : null}
    </div>
  );
}

