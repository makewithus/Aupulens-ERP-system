"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useSession, signOut } from "next-auth/react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import {
  DASHBOARD_ACTION_BUTTON_CLASS,
  DashboardActionGroup,
  PAGE_EYEBROW_CLASS,
  PAGE_SUBTITLE_CLASS,
  PAGE_TITLE_CLASS,
} from "@/components/dashboard/DashboardActionGroup";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Download, SlidersHorizontal } from "lucide-react";
import { getAccountClass } from "@/lib/accounting/classes/registry";
import { DrillPanel, LineTable, type DrillLevel } from "@/components/finance/statements/DrillPanel";
import { AdjustBalancePanel } from "@/components/finance/accounting/AdjustBalancePanel";
import {
  PERIOD_PRESETS,
  alertBannerClass,
  cardSurfaceClass,
  dayLabel,
  drCr,
  inputClass,
  money,
  presetRange,
  selectClass,
  today,
  type PeriodPreset,
} from "@/components/finance/statements/shared";

/**
 * COA-07 account page (PRD §67.4): header (name, class, statement place, balance), period control, and the ledger
 * (date, document, party, description, debit, credit, running balance). A line opens its journal (L3) and source (L4).
 * COA-09: "Adjust balance" opens `AdjustBalancePanel` (§67.5 flow 2).
 */
export default function AccountPage() {
  const { data: session } = useSession();
  const { id } = useParams<{ id: string }>();
  const [preset, setPreset] = useState<PeriodPreset>("fy");
  const [custom, setCustom] = useState({ from: "", to: today() });
  const range = presetRange(preset, custom);
  const [data, setData] = useState<any>(null);
  const [lines, setLines] = useState<any[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [moreLoading, setMoreLoading] = useState(false);
  const [drill, setDrill] = useState<DrillLevel | null>(null);
  const [adjusting, setAdjusting] = useState(false);

  const base = `/api/finance/accounting/accounts/${id}/ledger?${new URLSearchParams({ from: range.from, to: range.to })}`;
  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(base);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error || `Could not load the ledger (${res.status}).`);
        setData(null);
      } else {
        setData(body);
        setLines(body.lines);
        setCursor(body.nextCursor);
      }
    } catch {
      setError("Could not reach the server.");
    } finally {
      setLoading(false);
    }
  }, [base]);

  useEffect(() => {
    load();
  }, [load]);

  const loadMore = async () => {
    if (!cursor || !lines.length) return;
    setMoreLoading(true);
    try {
      const res = await fetch(`${base}&${new URLSearchParams({ cursor, startBalanceMinor: String(lines[lines.length - 1].balanceMinor) })}`);
      const body = await res.json().catch(() => null);
      if (res.ok && body) {
        setLines((l) => [...l, ...body.lines]);
        setCursor(body.nextCursor);
      }
    } finally {
      setMoreLoading(false);
    }
  };

  const cls = data?.account.classId ? getAccountClass(data.account.classId) : undefined;
  const name = data ? `${data.account.accountCode ? `${data.account.accountCode} ` : ""}${data.account.accountName}` : "Account";

  return (
    <DashboardLayout
      sidebarSections={financeSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Finance"
      pageName={name}
      breadcrumbs={[{ label: "Finance", href: "/finance/summary" }, { label: "Accounts", href: "/finance/accounting/accounts" }, { label: name }]}
      userName={session?.user?.name ?? "User"}
      userEmail={session?.user?.email ?? ""}
      userRole={(session?.user as any)?.role ?? "finance"}
      onSignOut={() => signOut({ callbackUrl: "/auth/finance" })}
      onRefresh={load}
    >
      <div className="p-4 sm:p-6 lg:p-8 space-y-5 min-w-0 max-w-full font-sans">
        <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
          <div>
            <div className={PAGE_EYEBROW_CLASS}>Finance · Account Ledger</div>
            <h1 className={PAGE_TITLE_CLASS}>{name}</h1>
            {data && (
              <p className={PAGE_SUBTITLE_CLASS}>
                {cls ? cls.label : "No class (placed by inference until ACC-07)"}
                {cls?.statementLines?.IN_DIV2 && <> · {cls.statementLines.IN_DIV2}</>}
                {!data.account.isActive && <Badge variant="outline" className="ml-2 rounded-none font-mono text-[10px]">inactive</Badge>}
              </p>
            )}
          </div>
          <DashboardActionGroup count={2}>
            {data?.account.isActive && (
              <Button variant="outline" size="sm" className={DASHBOARD_ACTION_BUTTON_CLASS} onClick={() => setAdjusting(true)}>
                <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden /> Adjust balance
              </Button>
            )}
            <Button asChild variant="outline" size="sm" className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <a href={`${base}&format=xlsx`} download>
                <Download className="h-3.5 w-3.5" aria-hidden /> Export xlsx
              </a>
            </Button>
          </DashboardActionGroup>
        </div>
        {adjusting && <AdjustBalancePanel accountId={id} partyType={cls?.partyType ?? null} onDone={load} onClose={() => setAdjusting(false)} />}

        <form className={`${cardSurfaceClass} p-3.5 sm:p-4 flex flex-wrap items-end gap-3 text-sm`} aria-label="Period" onSubmit={(e) => e.preventDefault()}>
          <label className="flex flex-col gap-1">
            <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">Period</span>
            <select id="acct-detail-period" name="period" className={selectClass} value={preset} onChange={(e) => setPreset(e.target.value as PeriodPreset)}>
              {PERIOD_PRESETS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </label>
          {preset === "custom" && (
            <label className="flex flex-col gap-1">
              <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">From</span>
              <input id="acct-detail-from" name="from" type="date" className={inputClass} value={custom.from || range.from} max={custom.to} onChange={(e) => e.target.value && setCustom((c) => ({ ...c, from: e.target.value }))} />
            </label>
          )}
          {(preset === "custom" || preset === "asof") && (
            <label className="flex flex-col gap-1">
              <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">{preset === "asof" ? "As of" : "To"}</span>
              <input id="acct-detail-to" name="to" type="date" className={inputClass} value={custom.to} onChange={(e) => e.target.value && setCustom((c) => ({ ...c, to: e.target.value }))} />
            </label>
          )}
        </form>

        {loading && !data ? (
          <div className="space-y-2"><Skeleton className="h-10 w-full rounded-none" /><Skeleton className="h-10 w-full rounded-none" /><Skeleton className="h-10 w-full rounded-none" /></div>
        ) : error ? (
          <p role="alert" className={alertBannerClass}>{error}</p>
        ) : data && (
          <>
            <div className="grid grid-cols-2 gap-4 text-sm md:grid-cols-4">
              {[
                [`Opening · ${dayLabel(data.from)}`, drCr(data.openingMinor)],
                ["Debits", money(data.debitMinor)],
                ["Credits", money(data.creditMinor)],
                [`Closing · ${dayLabel(data.to)}`, drCr(data.closingMinor)],
              ].map(([label, value]) => (
                <div key={label} className={`${cardSurfaceClass} p-4`}>
                  <div className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">{label}</div>
                  <div className="mt-1 font-mono text-xl tabular-nums text-foreground">{value}</div>
                </div>
              ))}
            </div>
            <p className="font-mono text-xs text-muted-foreground">{data.lineCount} line(s) in period · {data.source === "ledger_store" ? "Ledger store" : "Posted journals"}</p>
            <div className={`${cardSurfaceClass} p-2 sm:p-3 ${loading ? "opacity-65 transition-opacity" : ""}`}>
              <LineTable lines={lines} onOpen={(l) => setDrill({ kind: "journal", journalId: l.journalId, title: l.journalNumber || "Journal" })} />
            </div>
            {cursor && <Button variant="outline" size="sm" className="rounded-none font-mono text-xs" onClick={loadMore} disabled={moreLoading}>{moreLoading ? "Loading…" : "Load more lines"}</Button>}
            {!cursor && lines.length > 0 && (
              <p className="text-sm">Closing balance <strong className="font-mono tabular-nums ml-1">{drCr(data.closingMinor)}</strong></p>
            )}
          </>
        )}
        <p className="text-xs font-mono"><Link className="underline text-muted-foreground hover:text-foreground" href="/finance/accounting/accounts">← Back to accounts</Link></p>
      </div>
      <DrillPanel start={drill} onClose={() => setDrill(null)} />
    </DashboardLayout>
  );
}
