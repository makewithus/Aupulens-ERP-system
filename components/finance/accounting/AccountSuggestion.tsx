"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import type { AccountSuggestion as Suggestion, ClassChoice } from "@/lib/accounting/suggestAccount";

type Answer = { name: string; data?: Suggestion; error?: string };

/** COA-20: a typed code is kept when it already fits the class; otherwise the next free code replaces it. */
export const codeFor = (typed: string, choice: ClassChoice, blocks: string[]) =>
  /^\d{6}$/.test(typed) && blocks.includes(typed.slice(0, 2)) ? typed : choice.accountCode ?? typed;

/** What the suggestion says, and the buttons that accept it. Nothing is filled in until a person presses one. */
export function SuggestionPanel({ data, onPick, onUseExisting }: { data: Suggestion; onPick: (choice: ClassChoice) => void; onUseExisting?: (id: string) => boolean | void }) {
  const [missing, setMissing] = useState(false);
  const takeExisting = (id: string) => setMissing(onUseExisting?.(id) === false);
  const details = (c: ClassChoice) => `${c.statementLine}${c.accountCode ? ` · code ${c.accountCode}` : ""}`;
  const existingLine = (c: Partial<ClassChoice>) =>
    c.existingAccountId && c.existingAccount ? (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>Already in your chart: <strong>{`${c.existingAccount.code} ${c.existingAccount.name}`.trim()}</strong></span>
        {onUseExisting && <Button type="button" size="sm" variant="outline" onClick={() => takeExisting(c.existingAccountId!)}>Use this account</Button>}
      </div>
    ) : null;

  return (
    <>
      {existingLine(data)}
      {data.question ? (
        <>
          <p className="font-medium text-foreground">{data.question}</p>
          {data.party && (data.party.links.length
            ? <p className="flex gap-3">{data.party.links.map((l) => <Link key={l.href} className="underline" href={l.href}>{l.label}</Link>)}</p>
            : <p>Ask someone with access to Customers or Suppliers to add them.</p>)}
          {data.options?.map((o) => (
            <div key={o.accountClass} className="space-y-1">
              <Button type="button" size="sm" variant="outline" onClick={() => onPick(o)}>{o.label}</Button>
              <p className="text-muted-foreground">{o.classLabel} · {details(o)}</p>
              {existingLine(o)}
            </div>
          ))}
        </>
      ) : data.accountClass && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>{data.existingAccountId ? "Or add a separate account: " : "Suggested type: "}<strong>{data.classLabel}</strong><br /><span className="text-muted-foreground">{details(data as ClassChoice)}</span></span>
          <Button type="button" size="sm" variant="outline" onClick={() => onPick(data as ClassChoice)}>Use this type</Button>
        </div>
      )}
      <p className="text-muted-foreground">{data.reason}</p>
      {data.accountClass === "bank" && <p>To add the bank details too, use <Link className="underline" href="/finance/accounting/banking">Banking</Link>.</p>}
      {data.accountClass === "ppe" && <p className="text-muted-foreground">Its accumulated depreciation account is added when depreciation is first posted.</p>}
      {missing && <p role="alert">That account cannot be used in this field. Pick another, or add a new one.</p>}
    </>
  );
}

/** Suggests a type for the typed name. The form works the same without it: a failure only says so. */
export function AccountSuggestion({ name, onPick, onUseExisting }: { name: string; onPick: (choice: ClassChoice) => void; onUseExisting?: (id: string) => boolean | void }) {
  const [answer, setAnswer] = useState<Answer | null>(null);
  const typed = name.trim();
  const ready = typed.length >= 3 && typed.length <= 120;

  useEffect(() => {
    if (!ready) return;
    const abort = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch("/api/accounting/accounts/suggest", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: typed }),
          signal: abort.signal,
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        setAnswer({ name: typed, data });
      } catch {
        if (!abort.signal.aborted) setAnswer({ name: typed, error: "No suggestion right now. Choose the type yourself." });
      }
    }, 600);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [typed, ready]);

  if (!ready) return null;
  const current = answer?.name === typed ? answer : null;
  return (
    <div role="status" className="space-y-2 border border-border/40 bg-muted/20 p-3 text-xs">
      {!current ? <p className="text-muted-foreground">Looking for a match…</p> : current.data ? <SuggestionPanel key={typed} data={current.data} onPick={onPick} onUseExisting={onUseExisting} /> : <p>{current.error}</p>}
    </div>
  );
}
