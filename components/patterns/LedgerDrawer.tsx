"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { money } from "@/components/finance/statements/shared";
import { ExplainButton } from "@/components/agents/ExplainButton";

export interface LedgerPreviewLine {
  accountCode?: string;
  accountName: string;
  debitMinor: number;
  creditMinor: number;
  partyName?: string;
  narration?: string;
  /** Why this account was picked. When any line has one, the table shows Party and Why columns. */
  why?: string;
}

export interface LedgerDrawerProps {
  title?: string;
  voucherRef?: string;
  postingDate?: string;
  lines: LedgerPreviewLine[];
  explainQuestion?: string;
  defaultOpen?: boolean;
}

/** Expandable ledger posting breakdown verifying Dr === Cr in integer paise (Stage 6 shared pattern). */
export function LedgerDrawer({
  title = "Posting Preview",
  voucherRef,
  postingDate,
  lines,
  explainQuestion,
  defaultOpen = true,
}: LedgerDrawerProps) {
  const [open, setOpen] = useState(defaultOpen);
  const totalDr = lines.reduce((s, l) => s + (l.debitMinor || 0), 0);
  const totalCr = lines.reduce((s, l) => s + (l.creditMinor || 0), 0);
  const balanced = totalDr === totalCr && totalDr > 0;
  const explained = lines.some((l) => l.why);

  return (
    <section className="rounded-none border border-border bg-card">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className="text-left font-sans text-sm font-medium text-foreground hover:underline"
          >
            {open ? "▾" : "▸"} {title}
          </button>
          {voucherRef ? <span className="font-mono text-xs text-muted-foreground">{voucherRef}</span> : null}
          {postingDate ? <span className="font-mono text-xs text-muted-foreground">{postingDate}</span> : null}
        </div>
        <div className="flex items-center gap-2">
          <span
            className={`font-mono text-[11px] uppercase tracking-wider ${
              balanced ? "text-emerald-700 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400"
            }`}
          >
            {balanced ? "Balanced" : "Check totals"}
          </span>
          {explainQuestion ? <ExplainButton query={explainQuestion} /> : null}
          <Button type="button" variant="ghost" size="sm" onClick={() => setOpen((v) => !v)} className="h-7 rounded-none px-2 text-xs">
            {open ? "Hide" : "Show"}
          </Button>
        </div>
      </header>

      {open ? (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border text-muted-foreground">
                <th className="px-4 py-2 font-medium">Account</th>
                <th className="px-3 py-2 font-medium">{explained ? "Party" : "Details"}</th>
                <th className="px-3 py-2 text-right font-medium">Debit (₹)</th>
                <th className="px-4 py-2 text-right font-medium">Credit (₹)</th>
                {explained ? <th className="px-4 py-2 font-medium">Why this account</th> : null}
              </tr>
            </thead>
            <tbody>
              {lines.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-4 py-4 text-center text-muted-foreground">
                    No ledger lines staged.
                  </td>
                </tr>
              ) : (
                lines.map((line, i) => (
                  <tr key={`${line.accountCode ?? line.accountName}-${i}`} className="border-b border-border/60 last:border-b-0">
                    <td className="px-4 py-2 font-sans text-foreground">
                      {line.accountCode ? <span className="mr-1.5 font-mono text-muted-foreground">{line.accountCode}</span> : null}
                      {line.accountName}
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">{(explained ? line.partyName : line.narration ?? line.partyName) ?? "—"}</td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums text-foreground">
                      {line.debitMinor ? money(line.debitMinor) : "—"}
                    </td>
                    <td className="px-4 py-2 text-right font-mono tabular-nums text-foreground">
                      {line.creditMinor ? money(line.creditMinor) : "—"}
                    </td>
                    {explained ? <td className="px-4 py-2 text-muted-foreground">{line.why ?? "—"}</td> : null}
                  </tr>
                ))
              )}
            </tbody>
            {lines.length > 0 ? (
              <tfoot>
                <tr className="border-t border-border bg-muted/20 font-medium">
                  <td colSpan={2} className="px-4 py-2 font-sans text-muted-foreground">
                    Total
                  </td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums text-foreground">{money(totalDr)}</td>
                  <td className="px-4 py-2 text-right font-mono tabular-nums text-foreground">{money(totalCr)}</td>
                  {explained ? <td /> : null}
                </tr>
              </tfoot>
            ) : null}
          </table>
        </div>
      ) : null}
    </section>
  );
}
