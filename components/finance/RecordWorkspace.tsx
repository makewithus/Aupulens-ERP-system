"use client";

import { useId, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { alertBannerClass, cardSurfaceClass, dayLabel, infoBannerClass, inputClass, money, today, warningBannerClass } from "@/components/finance/statements/shared";
import { PAGE_EYEBROW_CLASS, PAGE_SUBTITLE_CLASS, PAGE_TITLE_CLASS } from "@/components/dashboard/DashboardActionGroup";
import { LedgerDrawer } from "@/components/patterns/LedgerDrawer";
import type { RecordBoxOutcome, RecordCheck } from "@/lib/agents/recordBox";

type Question = { slot: "expenseAccountId" | "payingAccountId"; message: string; options: Array<{ id: string; code?: string; label: string }> };
type Answers = Partial<Record<Question["slot"], string>>;

const EXAMPLES = [
  "Paid office rent ₹25,000 for December to Sharma Traders from bank",
  "Received ₹50,000 from Acme Traders into bank",
  "Bill from Sharma Traders ₹12,000 for office rent",
];

const STATUS_CLASS: Record<RecordCheck["status"], string> = {
  pass: "text-(--positive)",
  warn: "text-(--warning)",
  fail: "text-(--negative-text)",
  info: "text-muted-foreground",
};

export function ChecksList({ checks }: { checks: RecordCheck[] }) {
  return (
    <ul className="divide-y divide-border">
      {checks.map((c) => (
        <li key={c.id} className="space-y-0.5 py-2 first:pt-0">
          <div className="flex items-baseline justify-between gap-3">
            <span>{c.label}</span>
            <span className={`shrink-0 font-mono text-xs tabular-nums ${STATUS_CLASS[c.status]}`}>{c.value}</span>
          </div>
          {c.detail ? <p className="text-xs text-muted-foreground">{c.detail}</p> : null}
        </li>
      ))}
    </ul>
  );
}

export function QuestionCard({ message, options, busy, hideAccountCodes, onAnswer }: Pick<Question, "message" | "options"> & { busy: boolean; hideAccountCodes: boolean; onAnswer: (id: string) => void }) {
  return (
    <div role="group" aria-label={message} className={`${cardSurfaceClass} space-y-3 p-4`}>
      <p className="text-sm">{message}</p>
      <div className="flex flex-wrap gap-2">
        {options.map((o) => (
          <Button key={o.id} type="button" size="sm" variant="outline" disabled={busy} onClick={() => onAnswer(o.id)} className="rounded-none text-xs">
            {!hideAccountCodes && o.code ? `${o.code} ` : ""}{o.label}
          </Button>
        ))}
      </div>
    </div>
  );
}

/** The proposed entry, its checks and the duplicate warning, all shown before anything is posted (SCR-02). */
export function RecordPreview({
  preview,
  busy,
  hideAccountCodes = false,
  onPost,
}: {
  preview: RecordBoxOutcome;
  busy: boolean;
  hideAccountCodes?: boolean;
  onPost: () => void;
}) {
  const blocked = !preview.balanced || preview.checks.some((c) => c.status === "fail");
  const needsApproval = preview.approvalReasons.length > 0;
  const lines = hideAccountCodes ? preview.lines.map((l) => ({ ...l, accountCode: undefined })) : preview.lines;
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
      <div className="space-y-4 lg:col-span-2">
        <LedgerDrawer title={`Proposed entry: ${preview.summary}`} postingDate={dayLabel(preview.date)} lines={lines} defaultOpen />
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" size="sm" disabled={busy || blocked} onClick={onPost} className="rounded-none font-mono text-xs">
            {busy ? "Working..." : needsApproval ? "Send for approval" : preview.duplicate ? "Post anyway" : "Post"}
          </Button>
          <p className="text-xs text-muted-foreground">
            {blocked
              ? "This cannot be posted until the blocked checks are fixed."
              : needsApproval
                ? `Needs approval: ${preview.approvalReasons.join("; ")}.`
                : "Within your posting limit. It posts at once and can be undone."}
          </p>
        </div>
      </div>
      <Card className={cardSurfaceClass}>
        <CardHeader className="border-b border-border pb-3">
          <CardTitle className="text-base font-medium">Checks before posting</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4 p-4 text-sm">
          {/* The duplicate has its own banner below. */}
          <ChecksList checks={preview.checks.map((c) => (c.id === "duplicate" ? { ...c, detail: undefined } : c))} />
          {preview.duplicate ? (
            <div role="alert" className={warningBannerClass}>
              Possible duplicate:{" "}
              <Link className="underline underline-offset-2" href="/finance/accounting/journal-entries">
                {preview.duplicate.number ?? "a posted journal"}
              </Link>{" "}
              for ₹{money(preview.duplicate.amountMinor)} on {dayLabel(preview.duplicate.date)}. Check it before you continue.
            </div>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}

export function RecordWorkspace({ hideAccountCodes = false }: { hideAccountCodes?: boolean }) {
  const textId = useId();
  const dateId = useId();
  const [text, setText] = useState("");
  const [date, setDate] = useState(today);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [question, setQuestion] = useState<Question | null>(null);
  const [answers, setAnswers] = useState<Answers>({});
  const [preview, setPreview] = useState<RecordBoxOutcome | null>(null);
  /** One key per preview, so a repeated click or retry cannot post the entry twice. */
  const [postKey, setPostKey] = useState("");
  const [done, setDone] = useState<RecordBoxOutcome | null>(null);

  /** Any change to the input throws the preview away: only what was shown can be posted. */
  function reset(next: { text?: string; date?: string }) {
    if (next.text !== undefined) setText(next.text);
    if (next.date !== undefined) setDate(next.date);
    setAnswers({});
    setQuestion(null);
    setPreview(null);
    setDone(null);
    setError(null);
  }

  async function run(mode: "preview" | "submit", given: Answers = answers) {
    if (!text.trim()) {
      setError("Describe what happened in one sentence first.");
      return;
    }
    setBusy(true);
    setError(null);
    setQuestion(null);
    setDone(null);
    try {
      const res = await fetch("/api/assist/record", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, date, mode, ...given, ...(mode === "submit" ? { idempotencyKey: postKey } : {}) }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (mode === "preview") setPreview(null);
        if (body.details?.slot && body.details.options?.length) setQuestion({ slot: body.details.slot, message: body.error, options: body.details.options });
        else setError(body.error || `Request failed (${res.status}).`);
        return;
      }
      if (mode === "preview") {
        setPreview(body);
        setPostKey(crypto.randomUUID());
      } else {
        setPreview(null);
        setAnswers({});
        setText("");
        setDone(body);
      }
    } catch {
      setError(mode === "submit" ? "No answer from the server. Check Journals before you try again." : "Could not reach the server.");
    } finally {
      setBusy(false);
    }
  }

  function answer(slot: Question["slot"], id: string) {
    const next = { ...answers, [slot]: id };
    setAnswers(next);
    void run("preview", next);
  }

  return (
    <div className="min-w-0 max-w-full space-y-6 p-4 font-sans sm:p-6 lg:p-8">
      <div>
        <div className={PAGE_EYEBROW_CLASS}>Record · natural language</div>
        <h1 className={PAGE_TITLE_CLASS}>Tell Aupulens what happened.</h1>
        <p className={PAGE_SUBTITLE_CLASS}>One sentence is enough. You see the entry and every check before anything is posted.</p>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run("preview");
        }}
        className="flex flex-col gap-2 sm:flex-row"
      >
        <label htmlFor={textId} className="sr-only">What happened</label>
        <input
          id={textId}
          name="recordText"
          value={text}
          onChange={(e) => reset({ text: e.target.value })}
          placeholder={EXAMPLES[0]}
          disabled={busy}
          className={`${inputClass} min-w-0 flex-1`}
        />
        <label htmlFor={dateId} className="sr-only">Entry date</label>
        <input id={dateId} name="recordDate" type="date" required value={date} onChange={(e) => reset({ date: e.target.value })} disabled={busy} className={inputClass} />
        <Button type="submit" size="sm" variant={preview ? "outline" : "default"} disabled={busy} className="h-9 rounded-none font-mono text-xs">
          {busy ? "Checking..." : "Preview entry"}
        </Button>
      </form>

      {error ? <p role="alert" className={alertBannerClass}>{error}</p> : null}

      {question ? (
        <QuestionCard message={question.message} options={question.options} busy={busy} hideAccountCodes={hideAccountCodes} onAnswer={(id) => answer(question.slot, id)} />
      ) : null}

      {done ? (
        <p role="status" className={infoBannerClass}>
          {done.mode === "autonomous" ? `Posted ${done.journalNumber ?? "the entry"}. ` : "Sent for approval. Nothing is posted until someone approves it. "}
          <Link className="underline underline-offset-2" href={done.mode === "autonomous" ? "/finance/accounting/journal-entries" : "/inbox"}>
            {done.mode === "autonomous" ? "Open journals" : "Open Inbox"}
          </Link>
        </p>
      ) : null}

      {preview ? <RecordPreview preview={preview} busy={busy} hideAccountCodes={hideAccountCodes} onPost={() => void run("submit")} /> : null}

      {!preview ? (
        <div className="space-y-2">
          <h2 className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">The same box also takes</h2>
          <div className="flex flex-wrap gap-2">
            {EXAMPLES.map((e) => (
              <Button key={e} type="button" size="sm" variant="outline" disabled={busy} onClick={() => reset({ text: e })} className="h-auto whitespace-normal rounded-none py-1.5 text-left text-xs">
                {e}
              </Button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
