"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { cardSurfaceClass, money, selectClass, today } from "@/components/finance/statements/shared";

/**
 * ACC-15 (D16.7): compact year-end close / reopen control for the Accounts screen.
 * Close: POST /api/finance/accounting/year-end/:fy/close; reopen (administrators, with a reason): …/reopen.
 */
type Gate = { gate: string; message: string; items?: Array<Record<string, unknown>> };
type State = {
  status: "open" | "closed" | "reopened";
  plan: { gates: Gate[]; profitMinor: number; lines: unknown[] } | null;
  record: { closedAt?: string; reopenReason?: string | null } | null;
};

/** The last three fiscal years that have ended, newest first ("2025-26"). */
function endedYears(day: string): string[] {
  const y = Number(day.slice(0, 4));
  const current = Number(day.slice(5, 7)) >= 4 ? y : y - 1; // the running year's start
  return [1, 2, 3].map((n) => `${current - n}-${String((current - n + 1) % 100).padStart(2, "0")}`);
}

export function YearEndControl({ isAdmin, onChanged }: { isAdmin: boolean; onChanged?: () => void }) {
  const years = endedYears(today());
  const [fy, setFy] = useState(years[0]);
  const [state, setState] = useState<State | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [gates, setGates] = useState<Gate[]>([]);

  const load = useCallback(async () => {
    setMessage(null);
    const res = await fetch(`/api/finance/accounting/year-end/${fy}`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setState(null);
      setMessage(body.error ?? "Could not read the year's status.");
      return;
    }
    setState(body);
    setGates(body.plan?.gates ?? []);
  }, [fy]);
  useEffect(() => { load(); }, [load]);

  const act = async (action: "close" | "reopen") => {
    let reason = "";
    if (action === "reopen") {
      reason = window.prompt(`Why reopen FY ${fy}? The closing journal will be reversed.`) ?? "";
      if (!reason.trim()) return;
    } else if (!window.confirm(`Close FY ${fy}? Nothing dated in it can be posted afterwards until an administrator reopens it.`)) {
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/finance/accounting/year-end/${fy}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action === "reopen" ? { reason } : {}),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setGates(body.gates ?? []);
        setMessage(body.error ?? "The request failed.");
        return;
      }
      setMessage(action === "close" ? `FY ${fy} closed.` : `FY ${fy} reopened.`);
      await load();
      onChanged?.();
    } finally {
      setBusy(false);
    }
  };

  const closed = state?.status === "closed";
  return (
    <section aria-label="Year-end close" className={`${cardSurfaceClass} p-3.5 text-sm space-y-2 font-sans`}>
      <div className="flex flex-wrap items-center gap-3">
        <span className="font-mono text-xs uppercase tracking-wider text-muted-foreground">Year-end close</span>
        <select id="year-end-fy" name="fy" className={selectClass} value={fy} onChange={(e) => setFy(e.target.value)} aria-label="Fiscal year">
          {years.map((y) => <option key={y} value={y}>FY {y}</option>)}
        </select>
        <span className="text-muted-foreground">
          {!state ? "…" : closed ? "Closed" : state.status === "reopened" ? "Reopened" : "Open"}
          {state?.plan && !closed ? <span className="font-mono text-foreground ml-1">· profit to close {money(state.plan.profitMinor)}</span> : ""}
        </span>
        {!closed && (
          <Button
            size="sm"
            className="rounded-none font-mono text-xs"
            disabled={busy || !state || gates.length > 0}
            title={!state ? "Loading…" : gates.length > 0 ? "Resolve the blocking gates below before closing the year" : undefined}
            onClick={() => act("close")}
          >
            Close year
          </Button>
        )}
        {closed && isAdmin && <Button size="sm" variant="outline" className="rounded-none font-mono text-xs" disabled={busy} onClick={() => act("reopen")}>Reopen year</Button>}
      </div>
      {message && <p role="status" className="text-muted-foreground">{message}</p>}
      {!closed && gates.length > 0 && (
        <ul className="list-disc pl-5 text-(--negative-text)">
          {gates.map((g) => <li key={g.gate}>{g.message}{g.items?.length ? ` (${g.items.length})` : ""}</li>)}
        </ul>
      )}
    </section>
  );
}
