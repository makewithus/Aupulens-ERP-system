"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { RecordPage } from "@/components/patterns/RecordPage";
import { ExplainButton } from "@/components/agents/ExplainButton";
import { X } from "lucide-react";

/**
 * UI-07 / S6-EXP-09: Full-width RecordPage workspace drawer/panel for inspecting
 * Finance Bills, Expenses, and Journals with PostingStatus + "Explain this" rail.
 */
export function RecordInspectorPanel({
  title,
  subtitle,
  status,
  explainQuery,
  primary,
  assistRail,
  headerActions,
  onClose,
}: {
  title: string;
  subtitle?: string;
  status?: string;
  explainQuery: string;
  primary: ReactNode;
  assistRail?: ReactNode;
  headerActions?: ReactNode;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    // Defer until after Radix dropdown focus restoration finishes so scrollIntoView stays pinned to the panel.
    const raf = requestAnimationFrame(() => {
      panelRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    return () => cancelAnimationFrame(raf);
  }, [title, subtitle]);

  return (
    <Card
      ref={panelRef}
      className="scroll-mt-4 rounded-none border border-border bg-card p-5 shadow-none"
      onClick={(e) => {
        if ((e.target as HTMLElement)?.closest('a[href="#close-inspector"]')) {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <RecordPage
        backHref="#close-inspector"
        backLabel="Back to table"
        title={title}
        subtitle={subtitle}
        status={status}
        headingLevel="h2"
        headerActions={
          <div className="flex flex-wrap items-center gap-2">
            <ExplainButton query={explainQuery} label="Explain this" />
            {headerActions}
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={onClose}
              className="rounded-none h-8 font-mono text-xs cursor-pointer"
            >
              <X className="h-3.5 w-3.5 mr-1" /> Close
            </Button>
          </div>
        }
        primary={primary}
        assistRail={
          assistRail ?? (
            <div className="border border-border/50 p-4 space-y-2 text-xs font-sans">
              <p className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
                AI Evidence & Audit
              </p>
              <p className="text-muted-foreground">
                Use &ldquo;Explain this&rdquo; above to ask Aupulens how this voucher affects your general ledger and statements.
              </p>
            </div>
          )
        }
      />
    </Card>
  );
}
