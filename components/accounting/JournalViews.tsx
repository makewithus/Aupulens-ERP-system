"use client";

import * as React from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { alertBannerClass, cardSurfaceClass, dayLabel, infoBannerClass } from "@/components/finance/statements/shared";
import { businessDate } from "@/lib/accounting/reportDate";

export type JournalView = "action" | "all" | "templates" | "recurring";
export const JOURNAL_VIEWS: Array<[JournalView, string]> = [["action", "Needs action"], ["all", "All"], ["templates", "Templates"], ["recurring", "Recurring"]];

export function JournalViewTabs({ view, onChange }: { view: JournalView; onChange: (v: JournalView) => void }) {
  return (
    <div role="group" aria-label="Journal views" className="flex flex-wrap gap-2">
      {JOURNAL_VIEWS.map(([id, label]) => (
        <Button key={id} type="button" size="sm" variant={view === id ? "default" : "outline"} aria-pressed={view === id} className="rounded-none" onClick={() => onChange(id)}>{label}</Button>
      ))}
    </div>
  );
}

const TYPE: Record<string, string> = { prepaid: "Prepaid expense", deferred_revenue: "Deferred revenue", depreciation: "Depreciation", accrual_reversal: "Accrual reversal" };
const STATUS: Record<string, string> = { draft: "Waiting for approval", approved: "Running", suspended: "Paused" };
const rupees = (n: unknown) => `₹${(Number(n) || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Nobody approved it yet, so nothing posts on its own. */
const waits = (s: any) => ["prepaid", "depreciation"].includes(s.scheduleType) && ["draft", "approved"].includes(s.status) && !s.approvedBy;

export function RecurringSchedules({ schedules, onChanged }: { schedules: any[]; onChanged: () => void }) {
  const [busy, setBusy] = React.useState("");
  const approve = async (id: string) => {
    setBusy(id);
    try {
      const res = await fetch(`/api/finance/schedules/${id}/approve`, { method: "POST" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "The schedule was not approved.");
      toast.success(json.posted ? `Approved. ${json.posted} due entries posted.` : "Approved. Entries post on their dates.");
      if (json.held?.length) toast.warning(`Not posted: ${json.held[0]}`);
      onChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The schedule was not approved.");
    } finally {
      setBusy("");
    }
  };
  if (!schedules.length) return <p className={infoBannerClass}>No recurring schedules. Prepaid and deferred amounts spread over months appear here.</p>;
  return (
    <ul className={`${cardSurfaceClass} divide-y divide-border`} aria-label="Recurring schedules">
      {schedules.map((s) => (
        <li key={s._id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
          <span>{TYPE[s.scheduleType] ?? s.scheduleType}, {s.frequency}, {rupees(s.totalAmount)}</span>
          <span className="flex items-center gap-3">
            <span className="text-muted-foreground">{waits(s) ? STATUS.draft : STATUS[s.status] ?? s.status}{s.nextRunDate ? `. Next on ${dayLabel(businessDate(s.nextRunDate))}` : ""}</span>
            {waits(s) && <Button type="button" size="sm" variant="outline" className="rounded-none" disabled={busy === String(s._id)} onClick={() => approve(String(s._id))}>Approve</Button>}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The saved journal templates; "Use" opens a new entry with the template's lines and no amounts. */
export function JournalTemplates({ onUse }: { onUse: (form: { ref: string; lineIds: any[] }) => void }) {
  const [templates, setTemplates] = React.useState<any[] | null>(null);
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => {
    fetch("/api/finance/accounting/journal-templates")
      .then(async (r) => (r.ok ? setTemplates((await r.json()).data ?? []) : setFailed(true)))
      .catch(() => setFailed(true));
  }, []);
  if (failed) return <p role="alert" className={alertBannerClass}>The templates did not load. Refresh to try again.</p>;
  if (!templates) return <p className={infoBannerClass}>Loading templates…</p>;
  const manage = <Link href="/finance/accounting/journals/templates" className="text-sm underline">Create or edit templates</Link>;
  if (!templates.length) return <div className={`${infoBannerClass} space-y-1`}><p>No templates yet.</p>{manage}</div>;
  return (
    <div className="space-y-3">
      <ul className={`${cardSurfaceClass} divide-y divide-border`} aria-label="Journal templates">
        {templates.map((t) => (
          <li key={t._id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
            <span><span className="font-medium">{t.templateName}</span> <span className="text-muted-foreground">{t.notes}</span></span>
            <Button
              type="button" size="sm" variant="outline" className="rounded-none" aria-label={`Use template ${t.templateName}`}
              onClick={() => onUse({
                ref: t.referenceNumber ?? "",
                lineIds: (t.lines ?? []).map((l: any) => ({ accountId: String(l.accountId?._id ?? l.accountId ?? ""), partnerId: l.contactId ? String(l.contactId) : "", label: l.description || t.notes || "", debit: 0, credit: 0 })),
              })}
            >
              Use
            </Button>
          </li>
        ))}
      </ul>
      {manage}
    </div>
  );
}
