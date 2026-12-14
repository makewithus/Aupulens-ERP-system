"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { money } from "@/components/finance/statements/shared";
import { PostingStatus } from "@/components/patterns/PostingStatus";

export interface ActivityEntry {
  auditId: string;
  docType: string;
  docId: string;
  docNumber?: string;
  action: string;
  toState?: string;
  agentLabel?: string;
  autonomous: boolean;
  amountMinor?: number;
  undone?: boolean;
  canUndo?: boolean;
  createdAt: string;
  reason?: string;
}

export interface ActivityFeedProps {
  title?: string;
  items: ActivityEntry[];
  emptyMessage?: string;
  onUndo?: (auditId: string) => Promise<void> | void;
}

/** Timeline of agent & human postings with inline 1-click Undo where still inside the 7-day window. */
export function ActivityFeed({
  title = "Activity & Autonomous Ledger Trail",
  items,
  emptyMessage = "No recorded agent or approval actions in this window.",
  onUndo,
}: ActivityFeedProps) {
  const [busyId, setBusyId] = useState<string | null>(null);

  async function handleUndo(auditId: string) {
    if (!onUndo) return;
    setBusyId(auditId);
    try {
      await onUndo(auditId);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="rounded-none border border-border bg-card">
      <header className="flex items-center justify-between border-b border-border px-4 py-3">
        <h3 className="font-sans text-sm font-medium text-foreground">{title}</h3>
        <span className="font-mono text-xs text-muted-foreground tabular-nums">{items.length} item(s)</span>
      </header>
      {items.length === 0 ? (
        <div className="px-4 py-6 text-center font-sans text-sm text-muted-foreground">{emptyMessage}</div>
      ) : (
        <ul className="divide-y divide-border">
          {items.map((entry) => (
            <li key={entry.auditId} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <PostingStatus status={entry.undone ? "reversed" : entry.toState ?? entry.action} />
                  <span className="font-sans font-medium text-foreground">
                    {entry.docNumber ?? `${entry.docType}:${entry.docId.slice(-6)}`}
                  </span>
                  <span className="text-muted-foreground">
                    {entry.agentLabel ?? (entry.autonomous ? "Autonomous agent" : "Approved action")}
                  </span>
                </div>
                {entry.reason ? <p className="font-sans text-muted-foreground">{entry.reason}</p> : null}
              </div>
              <div className="flex items-center gap-3 font-mono tabular-nums text-muted-foreground">
                {typeof entry.amountMinor === "number" ? (
                  <span className="text-foreground">₹{money(entry.amountMinor)}</span>
                ) : null}
                <span>{entry.createdAt.slice(0, 16).replace("T", " ")}</span>
                {entry.canUndo && !entry.undone && onUndo ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busyId === entry.auditId}
                    onClick={() => handleUndo(entry.auditId)}
                    className="h-7 rounded-none px-2.5 font-sans text-xs"
                  >
                    {busyId === entry.auditId ? "Undoing..." : "Undo"}
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

