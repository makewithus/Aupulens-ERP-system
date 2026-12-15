"use client";

import { useState } from "react";
import { ProposalCard, type ProposalView } from "@/components/agents/ProposalCard";
import { money } from "@/components/finance/statements/shared";
import { getAgent } from "@/lib/agents/registry";
import { PostingStatus } from "@/components/patterns/PostingStatus";
import { Button } from "@/components/ui/button";

export interface DecisionCardProps {
  proposal: ProposalView;
  amountMinor?: number;
  dueLabel?: string;
  priority?: "critical" | "warn" | "info";
  auditId?: string;
  canUndo?: boolean;
  hideAccountCodes?: boolean;
  onDecided?: (p: ProposalView) => void;
  onUndo?: (auditId: string) => Promise<void> | void;
}

/**
 * Shared Stage 6 decision container composing PLT-10 `ProposalCard` with urgency metadata,
 * confidence readout, and optional post-execution 1-click Undo action.
 */
export function DecisionCard({
  proposal,
  amountMinor,
  dueLabel,
  priority = "info",
  auditId,
  canUndo,
  hideAccountCodes = false,
  onDecided,
  onUndo,
}: DecisionCardProps) {
  const [undoBusy, setUndoBusy] = useState(false);
  const agent = proposal.agentId ? getAgent(proposal.agentId) : undefined;
  const borderAccent =
    priority === "critical" ? "border-l-2 border-l-rose-500" : priority === "warn" ? "border-l-2 border-l-amber-500" : "";

  async function triggerUndo() {
    if (!auditId || !onUndo) return;
    setUndoBusy(true);
    try {
      await onUndo(auditId);
    } finally {
      setUndoBusy(false);
    }
  }

  return (
    <div className={`space-y-1.5 ${borderAccent}`}>
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
        <div className="flex items-center gap-2">
          <PostingStatus status={proposal.status} />
          {agent ? <span className="font-sans text-foreground/90">{agent.label}</span> : null}
          {typeof proposal.confidence === "number" ? (
            <span className="font-mono tabular-nums">{Math.round(proposal.confidence * 100)}% conf</span>
          ) : null}
        </div>
        <div className="flex items-center gap-3 font-mono tabular-nums">
          {typeof amountMinor === "number" ? <span className="text-foreground">₹{money(amountMinor)}</span> : null}
          {dueLabel ? <span>{dueLabel}</span> : null}
          {canUndo && auditId && onUndo ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={undoBusy}
              onClick={triggerUndo}
              className="h-6 rounded-none px-2 font-sans text-[11px]"
            >
              {undoBusy ? "Undoing..." : "Undo"}
            </Button>
          ) : null}
        </div>
      </div>
      <ProposalCard proposal={proposal} hideAccountCodes={hideAccountCodes} onDecided={onDecided} />
    </div>
  );
}

