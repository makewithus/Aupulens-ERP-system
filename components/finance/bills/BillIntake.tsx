"use client";

import { useId, useState } from "react";
import { Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ChecksList, QuestionCard } from "@/components/finance/RecordWorkspace";
import { alertBannerClass, cardSurfaceClass, dayLabel, infoBannerClass, inputClass, today, warningBannerClass } from "@/components/finance/statements/shared";
import { LedgerDrawer } from "@/components/patterns/LedgerDrawer";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import type { BillAnswers, BillDraft, BillProposal } from "@/lib/finance/billIntake";

const EXAMPLE = "Bill from Sharma Traders ₹12,000 for office rent";

const amount = (draft: BillDraft) => `${draft.currencyId === "INR" ? "₹" : `${draft.currencyId} `}${draft.amountTotal.toLocaleString("en-IN")}`;

/** The proposed bill: its entry with a reason per line, and the checks, before anything is saved. */
export function BillProposalView({
  proposal, busy, hideAccountCodes = false, onAnswer, onSave, onEdit,
}: {
  proposal: BillProposal;
  busy: boolean;
  hideAccountCodes?: boolean;
  onAnswer: (answers: BillAnswers) => void;
  onSave: () => void;
  onEdit: () => void;
}) {
  const { draft, lines, checks, question, problem, duplicate } = proposal;
  const blocked = !lines || checks.some((c) => c.status === "fail");
  return (
    <div className="space-y-4">
      {question ? <QuestionCard message={question.message} options={question.options} busy={busy} hideAccountCodes={hideAccountCodes} onAnswer={(id) => onAnswer({ expenseAccountId: id })} /> : null}
      {problem ? <p role="alert" className={alertBannerClass}>{problem}</p> : null}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          {lines ? (
            <LedgerDrawer
              title={`Entry when approved: ${draft.vendorName}, ${amount(draft)}`}
              postingDate={dayLabel(draft.invoiceDate)}
              lines={hideAccountCodes ? lines.map((l) => ({ ...l, accountCode: undefined })) : lines}
              defaultOpen
            />
          ) : (
            <p className="text-sm">{draft.vendorName}, {amount(draft)}, dated {dayLabel(draft.invoiceDate)}</p>
          )}
          {draft.amountTax > 0 ? (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="claimGst" checked={draft.gstInputEligible} disabled={busy} onChange={(e) => onAnswer({ claimGst: e.target.checked })} />
              Claim the GST on this bill as input credit
            </label>
          ) : null}
          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" size="sm" disabled={busy || blocked} onClick={onSave} className="rounded-none font-mono text-xs">
              {busy ? "Working..." : duplicate ? "Not a duplicate, send for approval" : "Send for approval"}
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onEdit} className="rounded-none font-mono text-xs">Edit details</Button>
            <p className="text-xs text-muted-foreground">
              {question ? "Answer the question to see the entry." : blocked ? "This cannot be sent until the problems shown are fixed." : "Nothing is posted until the bill is approved."}
            </p>
          </div>
        </div>
        <Card className={cardSurfaceClass}>
          <CardHeader className="border-b border-border pb-3">
            <CardTitle className="text-base font-medium">Checks before approval</CardTitle>
          </CardHeader>
          <CardContent className="p-4 text-sm"><ChecksList checks={checks} /></CardContent>
        </Card>
      </div>
    </div>
  );
}

/** SCR-03: vendor bills start here, from a file or one sentence. The form is only for corrections. */
export function BillIntake({ hideAccountCodes = false, onSaved, onEdit }: { hideAccountCodes?: boolean; onSaved: () => void; onEdit: (draft: BillDraft) => void }) {
  const id = useId();
  const [text, setText] = useState("");
  const [date, setDate] = useState(today);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; warn?: boolean } | null>(null);
  const [proposal, setProposal] = useState<BillProposal | null>(null);
  const [answers, setAnswers] = useState<BillAnswers>({});

  function clear() {
    setProposal(null);
    setAnswers({});
    setError(null);
    setNotice(null);
  }

  async function propose(body: FormData | string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/finance/bills/intake", { method: "POST", body, ...(typeof body === "string" ? { headers: { "Content-Type": "application/json" } } : {}) });
      const json = await res.json().catch(() => ({}));
      if (res.ok) setProposal(json);
      else {
        setProposal(null);
        setError(json.error || `Request failed (${res.status}).`);
      }
    } catch {
      setError("Could not reach the server.");
    } finally {
      setBusy(false);
    }
  }

  function upload(file: File) {
    clear();
    setText("");
    const form = new FormData();
    form.set("file", file);
    void propose(form);
  }

  function answer(given: BillAnswers) {
    const next = { ...answers, ...given };
    setAnswers(next);
    const documentId = proposal?.draft.extractedDocumentId;
    void propose(JSON.stringify({ ...(documentId ? { extractedDocumentId: documentId } : { text, date }), ...next }));
  }

  async function save() {
    if (!proposal) return;
    setBusy(true);
    setError(null);
    const send = (url: string, method: string, body: unknown) => fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    let saved: { _id: string; name: string } | null = null;
    try {
      const created = await send("/api/finance/bills", "POST", proposal.draft);
      const json = await created.json().catch(() => ({}));
      if (!created.ok) {
        setError(json.error || `The bill was not saved (${created.status}).`);
        return;
      }
      saved = json.item;
      const sent = await send(`/api/finance/bills/${saved!._id}`, "PATCH", { poMatchStatus: "matched", state: DOCUMENT_STATUS.PENDING_APPROVAL });
      const refusal = sent.ok ? null : (await sent.json().catch(() => ({}))).error || `Request failed (${sent.status}).`;
      clear();
      setText("");
      setNotice(refusal ? { warn: true, text: `Saved ${saved!.name} as a draft, but it was not sent for approval: ${refusal}` } : { text: `${saved!.name} is waiting for approval. Approving it posts the entry.` });
      onSaved();
    } catch {
      if (saved) {
        clear();
        setNotice({ warn: true, text: `Saved ${saved.name} as a draft. No answer came back about sending it for approval, so check it in the list below.` });
        onSaved();
      } else setError("No answer from the server. Check the list below before you try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby={`${id}-title`} className={`${cardSurfaceClass} space-y-4 p-4 sm:p-6`}>
      <div>
        <h2 id={`${id}-title`} className="text-lg font-medium">Add a vendor bill</h2>
        <p className="text-sm text-muted-foreground">Upload the bill or describe it in one sentence. You see the entry and every check before you send it.</p>
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          clear();
          if (!text.trim()) return setError("Upload a bill or describe it in one sentence first.");
          void propose(JSON.stringify({ text, date }));
        }}
        className="flex flex-col gap-2 lg:flex-row"
      >
        <input id={`${id}-file`} name="billFile" type="file" className="peer sr-only" accept=".pdf,.docx,.txt,.csv,.png,.jpg,.jpeg,.webp" disabled={busy} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) upload(f); }} />
        <Button asChild size="sm" className="h-9 rounded-none font-mono text-xs peer-focus-visible:ring-2 peer-focus-visible:ring-ring">
          <label htmlFor={`${id}-file`} aria-disabled={busy} className="cursor-pointer"><Upload className="mr-2 h-3.5 w-3.5" />Upload bill</label>
        </Button>
        <label htmlFor={`${id}-text`} className="sr-only">Describe the bill</label>
        <input id={`${id}-text`} name="billText" value={text} placeholder={EXAMPLE} disabled={busy} onChange={(e) => { clear(); setText(e.target.value); }} className={`${inputClass} min-w-0 flex-1`} />
        <label htmlFor={`${id}-date`} className="sr-only">Bill date</label>
        <input id={`${id}-date`} name="billDate" type="date" required value={date} disabled={busy} onChange={(e) => { clear(); setDate(e.target.value); }} className={inputClass} />
        <Button type="submit" size="sm" variant="outline" disabled={busy} className="h-9 rounded-none font-mono text-xs">{busy ? "Reading..." : "Preview bill"}</Button>
      </form>
      {error ? <p role="alert" className={alertBannerClass}>{error}</p> : null}
      {notice ? <p role="status" className={notice.warn ? warningBannerClass : infoBannerClass}>{notice.text}</p> : null}
      {proposal ? <BillProposalView proposal={proposal} busy={busy} hideAccountCodes={hideAccountCodes} onAnswer={answer} onSave={() => void save()} onEdit={() => onEdit(proposal.draft)} /> : null}
    </section>
  );
}
