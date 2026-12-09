"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useSession, signOut } from "next-auth/react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Download } from "lucide-react";
import { getAccountClass } from "@/lib/accounting/classes/registry";
import { DrillPanel, LineTable, type DrillLevel } from "@/components/finance/statements/DrillPanel";
import { AdjustBalancePanel } from "@/components/finance/accounting/AdjustBalancePanel";
import { PERIOD_PRESETS, dayLabel, drCr, inputClass, money, presetRange, selectClass, today, type PeriodPreset } from "@/components/finance/statements/shared";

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
      <div className="p-4 sm:p-6 lg:p-8 space-y-4 min-w-0 max-w-full">
        <div className="flex flex-col gap-2 md:flex-row md:items-end md:justify-between">
          <div>
            <h1 className="font-sans text-3xl sm:text-4xl font-normal leading-tight tracking-[-0.04em] text-foreground">{name}</h1>
            {data && (
              <p className="text-sm text-muted-foreground">
                {cls ? cls.label : "No class (placed by inference until ACC-07)"}
                {cls?.statementLines?.IN_DIV2 && <> · on the statements: {cls.statementLines.IN_DIV2}</>}
                {!data.account.isActive && <Badge variant="outline" className="ml-2">inactive</Badge>}
              </p>
            )}
          </div>
          <div className="flex gap-2">
            {data?.account.isActive && <Button variant="outline" onClick={() => setAdjusting(true)}>Adjust balance</Button>}
            <Button asChild variant="outline">
              <a href={`${base}&format=xlsx`} download><Download className="mr-2 h-4 w-4" aria-hidden /> Export xlsx</a>
            </Button>
          </div>
        </div>
        {adjusting && <AdjustBalancePanel accountId={id} partyType={cls?.partyType ?? null} onDone={load} onClose={() => setAdjusting(false)} />}

        <form className="flex flex-wrap items-end gap-3 text-sm" aria-label="Period" onSubmit={(e) => e.preventDefault()}>
          <label className="flex flex-col gap-1">Period
            <select className={selectClass} value={preset} onChange={(e) => setPreset(e.target.value as PeriodPreset)}>
              {PERIOD_PRESETS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </label>
          {preset === "custom" && (
            <label className="flex flex-col gap-1">From<input type="date" className={inputClass} value={custom.from || range.from} max={custom.to} onChange={(e) => e.target.value && setCustom((c) => ({ ...c, from: e.target.value }))} /></label>
          )}
          {(preset === "custom" || preset === "asof") && (
            <label className="flex flex-col gap-1">{preset === "asof" ? "As of" : "To"}<input type="date" className={inputClass} value={custom.to} onChange={(e) => e.target.value && setCustom((c) => ({ ...c, to: e.target.value }))} /></label>
          )}
        </form>

        {loading ? (
          <div className="space-y-2"><Skeleton className="h-10 w-full" /><Skeleton className="h-10 w-full" /><Skeleton className="h-10 w-full" /></div>
        ) : error ? (
          <p role="alert" className="text-sm text-destructive">{error}</p>
        ) : data && (
          <>
            <div className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
              {[
                [`Opening on ${dayLabel(data.from)}`, drCr(data.openingMinor)],
                ["Debits", money(data.debitMinor)],
                ["Credits", money(data.creditMinor)],
                [`Closing on ${dayLabel(data.to)}`, drCr(data.closingMinor)],
              ].map(([label, value]) => (
                <div key={label} className="rounded-md border p-3">
                  <div className="text-xs text-muted-foreground">{label}</div>
                  <div className="text-lg tabular-nums">{value}</div>
                </div>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">{data.lineCount} line(s) in the period · {data.source === "ledger_store" ? "ledger store" : "posted journals"}</p>
            <LineTable lines={lines} onOpen={(l) => setDrill({ kind: "journal", journalId: l.journalId, title: l.journalNumber || "Journal" })} />
            {cursor && <Button variant="outline" size="sm" onClick={loadMore} disabled={moreLoading}>{moreLoading ? "Loading…" : "Load more lines"}</Button>}
            {!cursor && lines.length > 0 && (
              <p className="text-sm">Closing balance <strong className="tabular-nums">{drCr(data.closingMinor)}</strong></p>
            )}
          </>
        )}
        <p className="text-xs"><Link className="underline text-muted-foreground" href="/finance/accounting/accounts">Back to accounts</Link></p>
      </div>
      <DrillPanel start={drill} onClose={() => setDrill(null)} />
    </DashboardLayout>
  );
}
