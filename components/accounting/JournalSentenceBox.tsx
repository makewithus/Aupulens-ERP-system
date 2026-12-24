"use client";

import * as React from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { alertBannerClass, inputClass, selectClass } from "@/components/finance/statements/shared";
import { reversalDay, splitReversal } from "@/lib/finance/journalForm";

type Question = { slot: string; prompt: string; options?: Array<{ id: string; label: string }>; targetHref?: string };
type Run = {
  _id: string;
  frame?: { commands?: Array<{ commandId: string }> };
  questions?: Question[];
  draft?: { date?: string };
  preview?: { lines?: Array<{ accountId: string; partnerId?: string; debitMinor: number; creditMinor: number; narration?: string }> };
};
export type SentenceFill = { date: string; label: string; reverseOn?: string; lineIds: Array<{ accountId: string; partnerId: string; label: string; debit: number; credit: number }> };

/** What a journal can hold. A payment, receipt or bill also settles a document, so it belongs on Record. */
const FILLS_A_JOURNAL = new Set(["fin.accrual.create", "fin.journal.reclass", "fin.transfer.bank"]);

/** The form values for an understood sentence, or a plain reason why there are none. */
export function fillFromRun(run: Run, sentence: string, reversal: string | null, now = new Date()): { fill: SentenceFill } | { problem: string } {
  const lines = run.preview?.lines ?? [];
  const date = run.draft?.date;
  if (lines.length < 2 || !date) return { problem: "No journal lines came out of that sentence. Fill in the lines below." };
  const reverseOn = reversal ? reversalDay(reversal, date, now) : undefined;
  if (reverseOn === null) return { problem: `The reversal date "${reversal}" could not be read. Write it like 1 December 2026.` };
  return {
    fill: {
      date, label: sentence, ...(reverseOn ? { reverseOn } : {}),
      lineIds: lines.map((l) => ({ accountId: String(l.accountId), partnerId: l.partnerId ? String(l.partnerId) : "", label: l.narration || sentence, debit: l.debitMinor / 100, credit: l.creditMinor / 100 })),
    },
  };
}

/** JRN-03: describe the entry in a sentence; it fills the form below and posts nothing. */
export function JournalSentenceBox({ onFill }: { onFill: (fill: SentenceFill) => void }) {
  const [text, setText] = React.useState("");
  const [run, setRun] = React.useState<Run | null>(null);
  const [answers, setAnswers] = React.useState<Record<string, string>>({});
  const [busy, setBusy] = React.useState(false);
  const [problem, setProblem] = React.useState<{ text: string; toRecord?: boolean } | null>(null);
  const questions = run?.questions ?? [];

  const send = async (url: string, body: object) => {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || data.message || "The sentence could not be read. Fill in the lines below.");
    return data;
  };
  // The journal form posts the entry, so the described command is closed first and can never post a second one.
  const close = (r: Run) => send(`/api/v2/commands/${r._id}/reject`, { reason: "Filled the journal form instead" });

  const next = async (data: any) => {
    const r: Run | undefined = data.run;
    const commandId = r?.frame?.commands?.[0]?.commandId;
    if (!r || data.outcome === "unsupported" || data.outcome === "executed") {
      setRun(null);
      return setProblem({ text: "That does not read as a journal. Try “Accrue ₹45,000 audit fee” or “Reclassify ₹25,000 from Office supplies to Software”, or fill in the lines below." });
    }
    if (commandId && !FILLS_A_JOURNAL.has(commandId)) {
      await close(r);
      setRun(null);
      return setProblem({ text: "That is a payment, receipt or bill. Record it there, so the document is settled too.", toRecord: true });
    }
    if (data.outcome === "asking" && r.questions?.length) {
      setAnswers({});
      return setRun(r);
    }
    const { text: sentence, reversal } = splitReversal(text);
    const result = fillFromRun(r, sentence, reversal);
    await close(r);
    setRun(null);
    if ("problem" in result) return setProblem({ text: result.problem });
    onFill(result.fill);
  };
  const act = async (work: () => Promise<any>) => {
    setBusy(true);
    setProblem(null);
    try {
      await next(await work());
    } catch (e) {
      setProblem({ text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <form
        className="space-y-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (text.trim()) void act(() => send("/api/v2/commands", { text: splitReversal(text).text }));
        }}
      >
        <Label htmlFor="journal-sentence" className="text-sm">Describe the entry</Label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <input
            id="journal-sentence"
            className={`${inputClass} w-full font-sans`}
            value={text}
            disabled={busy}
            onChange={(e) => { setText(e.target.value); setRun(null); }}
            placeholder="Accrue ₹45,000 audit fee, reverse on 1 April"
          />
          <Button type="submit" variant="outline" className="rounded-none" disabled={busy || !text.trim()}>{busy ? "Reading…" : "Fill the entry"}</Button>
        </div>
      </form>
      {run && questions.length > 0 && (
        <form
          className="space-y-3 border border-border p-3"
          onSubmit={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const given = Object.fromEntries(questions.filter((q) => answers[q.slot]).map((q) => [q.slot, q.options?.length ? { targetId: answers[q.slot] } : { text: answers[q.slot] }]));
            void act(() => send(`/api/v2/commands/${run._id}/answer`, { answers: given }));
          }}
        >
          {questions.map((q) => (
            <div key={q.slot} className="space-y-1.5">
              <Label htmlFor={`journal-q-${q.slot}`} className="text-sm">{q.prompt}</Label>
              {q.targetHref ? (
                <Link id={`journal-q-${q.slot}`} className="text-sm underline" href={q.targetHref}>Open the form</Link>
              ) : q.options?.length ? (
                <select id={`journal-q-${q.slot}`} className={`${selectClass} w-full`} value={answers[q.slot] ?? ""} onChange={(e) => setAnswers({ ...answers, [q.slot]: e.target.value })}>
                  <option value="">Choose…</option>
                  {q.options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                </select>
              ) : (
                <input id={`journal-q-${q.slot}`} className={`${inputClass} w-full font-sans`} value={answers[q.slot] ?? ""} onChange={(e) => setAnswers({ ...answers, [q.slot]: e.target.value })} />
              )}
            </div>
          ))}
          <Button type="submit" variant="outline" className="rounded-none" disabled={busy || questions.some((q) => !answers[q.slot])}>Continue</Button>
        </form>
      )}
      {problem && (
        <p role="alert" className={alertBannerClass}>
          {problem.text} {problem.toRecord && <Link className="underline" href="/finance/record">Open Record</Link>}
        </p>
      )}
    </div>
  );
}
