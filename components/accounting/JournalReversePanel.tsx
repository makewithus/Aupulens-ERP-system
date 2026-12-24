"use client";

import * as React from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { dayLabel, inputClass, today } from "@/components/finance/statements/shared";

/** JRN-03: reverse a posted journal today, on a past day, or plan it for a later one. */
export function JournalReversePanel({ entry, onDone }: { entry: any; onDone: () => void }) {
  const [day, setDay] = React.useState<string>(entry.reverseOn || today());
  const [busy, setBusy] = React.useState(false);
  const [problem, setProblem] = React.useState("");
  if (entry.isReversed) return <p className="text-sm text-muted-foreground">This entry has been reversed.</p>;

  const send = async (date: string | null) => {
    setBusy(true);
    setProblem("");
    try {
      const res = await fetch(`/api/finance/journal-entries/${entry._id}/reverse`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ date }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "The entry could not be reversed.");
      toast.success(data.message);
      onDone();
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2">
      {entry.reverseOn && <p className="text-sm text-foreground">Reverses on {dayLabel(entry.reverseOn)}.</p>}
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1.5">
          <Label htmlFor="journal-reverse-day" className="text-sm">Reverse on</Label>
          <input id="journal-reverse-day" type="date" className={inputClass} value={day} disabled={busy} onChange={(e) => setDay(e.target.value)} />
        </div>
        <Button type="button" variant="outline" className="rounded-none" disabled={busy || !day} onClick={() => void send(day)}>{day > today() ? "Plan the reversal" : "Reverse now"}</Button>
        {entry.reverseOn && <Button type="button" variant="ghost" className="rounded-none" disabled={busy} onClick={() => void send(null)}>Cancel the planned reversal</Button>}
      </div>
      {problem && <p role="alert" className="text-sm text-(--negative-text)">{problem}</p>}
    </div>
  );
}
