"use client";

import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { ExplainButton } from "@/components/agents/ExplainButton";
import { alertBannerClass, cardSurfaceClass, money } from "@/components/finance/statements/shared";
import { formatAccountForDisplay } from "@/lib/finance/displayLabels";
import { getAgent, PROPOSAL_KIND_LABELS, type ProposalKind } from "@/lib/agents/registry";

/**
 * PLT-10 (CM03 p. 14): the shared inline proposal card. Approve, edit (then approve) or reject,
 * with the agent's evidence and, when the proposal carries one, the posting preview. Approval
 * runs on the server under the signed-in user's authority (POST /api/v2/proposals/:id/decide).
 */
export interface ProposalView {
  _id: string;
  agentId?: string;
  actionType: string;
  status: string;
  params: Record<string, unknown>;
  preview: {
    summary?: string;
    reason?: string;
    notAutomaticReason?: string;
    evidence?: Array<{ label: string; ref?: string }>;
    posting?: Array<{ account?: string; accountName?: string; debitMinor?: number; creditMinor?: number }>;
  };
  confidence?: number;
  lastError?: string;
  resultRef?: string;
}

const STATUS_LABEL: Record<string, string> = { proposed: "Waiting for you", confirmed: "Running", executed: "Approved", rejected: "Rejected", expired: "Expired" };

export function ProposalCard({
  proposal,
  onDecided,
  hideAccountCodes = false,
}: {
  proposal: ProposalView;
  onDecided?: (p: ProposalView) => void;
  hideAccountCodes?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(proposal.lastError ? `Last attempt failed: ${proposal.lastError}` : null);
  const [editing, setEditing] = useState(false);
  const [rememberPattern, setRememberPattern] = useState(false);
  const [draft, setDraft] = useState(() => JSON.stringify(proposal.params, null, 2));
  const [current, setCurrent] = useState(proposal);
  const openedAtRef = useRef<number>(Date.now());
  const agent = current.agentId ? getAgent(current.agentId) : undefined;
  const open = current.status === "proposed";
  const posting = current.preview?.posting ?? [];
  const canRemember = open && (current.agentId === "ap-clerk" || current.agentId === "expense-agent" || current.agentId === "bank-matcher");
  const confidenceBand =
    typeof current.confidence === "number"
      ? current.confidence >= 0.85
        ? "HIGH"
        : current.confidence >= 0.65
          ? "MEDIUM"
          : "LOW"
      : null;

  async function decide(decision: "approve" | "reject") {
    setError(null);
    let edits: Record<string, unknown> | undefined;
    if (decision === "approve" && editing) {
      try {
        edits = JSON.parse(draft);
      } catch {
        setError("The edited values are not valid JSON.");
        return;
      }
    }
    setBusy(true);
    try {
      const res = await fetch(`/api/v2/proposals/${current._id}/decide`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision, ...(edits ? { edits } : {}), ...(decision === "approve" && rememberPattern ? { rememberPattern: true } : {}), reviewMs: Math.max(0, Date.now() - openedAtRef.current) }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error ?? `Request failed (${res.status})`);
        return;
      }
      setCurrent(body.proposal);
      setEditing(false);
      onDecided?.(body.proposal);
    } catch {
      setError("Network error. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Agent proposal" className={`${cardSurfaceClass} space-y-3 p-4 sm:p-5 font-sans`}>
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-sans text-lg font-normal tracking-[-0.04em] text-foreground">{current.preview?.summary ?? "Proposal"}</h3>
        <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
          {agent?.label ?? current.agentId ?? "Agent"} · {PROPOSAL_KIND_LABELS[current.actionType as ProposalKind] ?? current.actionType} · {STATUS_LABEL[current.status] ?? current.status}
        </span>
      </header>
      {current.preview?.reason && <p className="text-sm text-muted-foreground">{current.preview.reason}</p>}
      {(current.preview?.notAutomaticReason || error) && (
        <p data-testid="proposal-failed-gate" className="font-mono text-xs text-(--warning)">
          {current.preview?.notAutomaticReason ? `Not automatic: ${current.preview.notAutomaticReason}` : error}
        </p>
      )}
      {typeof current.confidence === "number" && (
        <p data-testid="proposal-confidence" className="font-mono text-xs text-muted-foreground">
          {confidenceBand} confidence · {Math.round(current.confidence * 100)} / 100
        </p>
      )}
      {(current.preview?.evidence?.length ?? 0) > 0 && (
        <div data-testid="proposal-evidence">
          <h4 className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">Evidence</h4>
          <ul className="mt-1 list-disc pl-5 text-sm space-y-0.5">
            {current.preview.evidence!.map((e, i) => (
              <li key={i}>{e.ref ? <a className="underline underline-offset-2" href={e.ref}>{e.label}</a> : e.label}</li>
            ))}
          </ul>
        </div>
      )}
      {posting.length > 0 && (
        <div data-testid="proposal-consequence">
          <h4 className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">Posting preview</h4>
          <table className="mt-1 w-full text-sm">
            <thead><tr className="text-left font-mono text-[11px] uppercase tracking-wider text-muted-foreground"><th className="py-1.5 font-normal">Account</th><th className="text-right font-normal">Debit</th><th className="text-right font-normal">Credit</th></tr></thead>
            <tbody>
              {posting.map((l, i) => (
                <tr key={i} className="border-t border-border/60">
                  <td className="py-1.5">{formatAccountForDisplay(l, { hideAccountCodes })}</td>
                  <td className="text-right font-mono tabular-nums">{l.debitMinor ? money(l.debitMinor) : ""}</td>
                  <td className="text-right font-mono tabular-nums">{l.creditMinor ? money(l.creditMinor) : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing && (
        <label className="block">
          <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">Edit values</span>
          <textarea
            id={`proposal-edits-${current._id}`}
            name="proposalEdits"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={8}
            spellCheck={false}
            className="mt-1 w-full rounded-none border border-border bg-background p-2.5 font-mono text-xs"
          />
        </label>
      )}
      {error && <p role="alert" className={alertBannerClass}>{error}</p>}
      {current.resultRef && current.status === "executed" && <p className="font-mono text-xs text-muted-foreground">Done: {current.resultRef}</p>}
      {open && canRemember && (
        <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer select-none pt-1">
          <input
            type="checkbox"
            checked={rememberPattern}
            onChange={(e) => setRememberPattern(e.target.checked)}
            className="h-3.5 w-3.5 rounded-none border-border accent-foreground"
          />
          <span>Do this automatically next time (within policy limits)</span>
        </label>
      )}
      {open ? (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button size="sm" className="rounded-none font-mono text-xs" disabled={busy} onClick={() => decide("approve")}>{editing ? "Approve with edits" : "Approve"}</Button>
          <Button size="sm" variant="outline" className="rounded-none font-mono text-xs" disabled={busy} onClick={() => setEditing((v) => !v)}>{editing ? "Cancel edit" : "Edit"}</Button>
          <Button size="sm" variant="ghost" className="rounded-none font-mono text-xs" disabled={busy} onClick={() => decide("reject")}>Reject</Button>
          <ExplainButton query={`Explain agent proposal: ${current.preview?.summary ?? current.actionType}`} label="Explain" />
        </div>
      ) : (
        <div className="pt-1">
          <ExplainButton query={`Explain agent proposal: ${current.preview?.summary ?? current.actionType}`} label="Explain" />
        </div>
      )}
    </section>
  );
}
