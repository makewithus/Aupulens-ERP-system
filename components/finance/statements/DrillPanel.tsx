"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { ChevronRight, Download } from "lucide-react";
import { dayLabel, drCr, money, positiveBadgeClass, selectClass, warningBannerClass, cardSurfaceClass } from "./shared";

/**
 * ACC-14 side-panel drill (PRD §66.5): L1 accounts → L2 ledger lines → L3 journal → L4 source, with a breadcrumb back.
 * Every level's total ties to what was clicked (the API says so in `matchesCell`); each level exports to xlsx.
 */
export type DrillLevel =
  | { kind: "accounts"; cellKey: string; title: string }
  | { kind: "lines"; cellKey: string; accountId: string; title: string }
  | { kind: "journal"; journalId: string; title: string }
  | { kind: "source"; originType: string; sourceId: string; title: string };

export function DrillPanel({ start, onClose, onStale }: { start: DrillLevel | null; onClose: () => void; onStale?: () => void }) {
  const [stack, setStack] = useState<DrillLevel[]>([]);
  useEffect(() => setStack(start ? [start] : []), [start]);
  const level = stack[stack.length - 1];
  const push = (l: DrillLevel) => setStack((s) => [...s, l]);

  return (
    <Sheet open={Boolean(start)} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="w-full sm:max-w-3xl overflow-y-auto font-sans">
        <SheetHeader>
          <SheetTitle>{level?.title ?? "Drill"}</SheetTitle>
          <SheetDescription asChild>
            <nav aria-label="Drill path" className="flex flex-wrap items-center gap-1 text-xs">
              {stack.map((l, i) => (
                <span key={i} className="flex items-center gap-1">
                  {i > 0 && <ChevronRight className="h-3 w-3" aria-hidden />}
                  {i < stack.length - 1 ? (
                    <button type="button" className="underline underline-offset-2" onClick={() => setStack((s) => s.slice(0, i + 1))}>
                      {l.title}
                    </button>
                  ) : (
                    <span aria-current="page">{l.title}</span>
                  )}
                </span>
              ))}
            </nav>
          </SheetDescription>
        </SheetHeader>
        <div className="mt-4">
          {level?.kind === "accounts" && <AccountsLevel key={level.cellKey} level={level} push={push} onStale={onStale} />}
          {level?.kind === "lines" && <LinesLevel key={`${level.cellKey}:${level.accountId}`} level={level} push={push} />}
          {level?.kind === "journal" && <JournalLevel key={level.journalId} journalId={level.journalId} push={push} />}
          {level?.kind === "source" && <SourceLevel key={level.sourceId} level={level} />}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function useJson<T>(url: string | null) {
  const [state, setState] = useState<{ data: T | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: true });
  useEffect(() => {
    if (!url) return;
    let live = true;
    setState((s) => ({ ...s, loading: true, error: null }));
    fetch(url)
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!live) return;
        if (!res.ok) setState({ data: null, error: body.error || `Request failed (${res.status})`, loading: false });
        else setState({ data: body, error: null, loading: false });
      })
      .catch(() => live && setState({ data: null, error: "Could not reach the server.", loading: false }));
    return () => {
      live = false;
    };
  }, [url]);
  return state;
}

function Status({ loading, error }: { loading: boolean; error: string | null }) {
  if (loading) return <div className="space-y-2"><Skeleton className="h-8 w-full" /><Skeleton className="h-8 w-full" /><Skeleton className="h-8 w-full" /></div>;
  if (error) return <p role="alert" className="text-sm text-destructive">{error}</p>;
  return null;
}

function ExportLink({ href }: { href: string }) {
  return (
    <Button asChild variant="outline" size="sm" className="rounded-none font-mono text-xs">
      <a href={href} download>
        <Download className="mr-1.5 h-3.5 w-3.5" aria-hidden /> Export xlsx
      </a>
    </Button>
  );
}

function TieBadge({ ok }: { ok: boolean }) {
  return (
    <Badge variant={ok ? "outline" : "destructive"} className={ok ? positiveBadgeClass : "rounded-none font-mono text-[11px]"}>
      {ok ? "Ties to cell" : "Does not tie"}
    </Badge>
  );
}

const num = "px-2.5 py-2 text-right font-mono text-xs tabular-nums whitespace-nowrap";
const th = "px-2.5 py-2 text-left font-mono text-[11px] uppercase tracking-wider text-muted-foreground";

function AccountsLevel({ level, push, onStale }: { level: Extract<DrillLevel, { kind: "accounts" }>; push: (l: DrillLevel) => void; onStale?: () => void }) {
  const q = new URLSearchParams({ cellKey: level.cellKey, level: "accounts" });
  const { data, error, loading } = useJson<any>(`/api/finance/statements/drill?${q}`);
  if (loading || error) return <Status loading={loading} error={error} />;
  return (
    <div className="space-y-4">
      {data.stale && (
        <p role="status" className={warningBannerClass}>
          The ledger changed after this statement was loaded; these are current figures.{" "}
          {onStale && <button type="button" className="underline ml-1" onClick={onStale}>Refresh the statement</button>}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span>
          {data.column.from} to {data.column.to} · cell <strong className="tabular-nums">{money(data.cellAmountMinor)}</strong>
          {data.formula && <span className="ml-2 font-mono text-xs text-muted-foreground">= {data.formula}</span>}
        </span>
        <span className="flex items-center gap-2">
          {data.totalMinor !== null && <TieBadge ok={data.matchesCell} />}
          <ExportLink href={`/api/finance/statements/drill/export?${q}`} />
        </span>
      </div>
      {data.inputs?.length > 0 && (
        <section>
          <h3 className="mb-1 text-sm font-medium">Inputs</h3>
          <table className="w-full text-sm">
            <tbody>
              {data.inputs.map((i: any) => (
                <tr key={i.cellKey} className="border-t">
                  <td className="px-2 py-1.5">
                    <button type="button" className="text-left underline underline-offset-2" onClick={() => push({ kind: "accounts", cellKey: i.cellKey, title: i.label })}>
                      {i.sign === -1 ? "less " : ""}{i.label}
                    </button>
                  </td>
                  <td className={num}>{money(i.amountMinor)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      {data.groups.length > 0 && (
        <table className="w-full text-sm">
          <thead><tr><th className={th}>Account</th><th className={th}>Class</th><th className={`${th} text-right`}>Amount</th></tr></thead>
          <tbody>
            {data.groups.map((g: any) => (
              <tr key={g.accountId} className="border-t">
                <td className="px-2 py-1.5">
                  {g.linesAvailable ? (
                    <button type="button" className="text-left underline underline-offset-2" onClick={() => push({ kind: "lines", cellKey: level.cellKey, accountId: g.accountId, title: g.accountName })}>
                      {g.accountCode ? `${g.accountCode} ` : ""}{g.accountName}
                    </button>
                  ) : (
                    <span>{g.accountCode ? `${g.accountCode} ` : ""}{g.accountName}</span>
                  )}
                  {g.classBasis === "inferred" && <Badge variant="outline" className="ml-2">inferred class</Badge>}
                  <Link href={`/finance/accounting/accounts/${g.accountId}`} className="ml-2 text-xs text-muted-foreground underline">account page</Link>
                </td>
                <td className="px-2 py-1.5 text-muted-foreground">{g.classId ?? "unmapped"}</td>
                <td className={num}>{money(g.amountMinor)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot><tr className="border-t font-medium"><td className="px-2 py-1.5" colSpan={2}>Total</td><td className={num}>{money(data.totalMinor)}</td></tr></tfoot>
        </table>
      )}
      {data.groups.length === 0 && !data.inputs?.length && <p className="text-sm text-muted-foreground">No account has an amount in this cell.</p>}
    </div>
  );
}

function LinesLevel({ level, push }: { level: Extract<DrillLevel, { kind: "lines" }>; push: (l: DrillLevel) => void }) {
  const [groupBy, setGroupBy] = useState("");
  const [extra, setExtra] = useState<any[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [moreLoading, setMoreLoading] = useState(false);
  const base = new URLSearchParams({ cellKey: level.cellKey, level: "lines", accountId: level.accountId, ...(groupBy ? { groupBy } : {}) });
  const { data, error, loading } = useJson<any>(`/api/finance/statements/drill?${base}`);
  useEffect(() => {
    setExtra([]);
    setCursor(data?.nextCursor ?? null);
  }, [data]);
  if (loading || error) return <Status loading={loading} error={error} />;
  const loadMore = async () => {
    if (!cursor) return;
    setMoreLoading(true);
    const res = await fetch(`/api/finance/statements/drill?${new URLSearchParams({ ...Object.fromEntries(base), cursor })}`);
    const body = await res.json().catch(() => null);
    setMoreLoading(false);
    if (!res.ok || !body) return;
    setExtra((x) => [...x, ...body.lines]);
    setCursor(body.nextCursor);
  };
  const lines = [...data.lines, ...extra];
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
        <Stat label="Opening" value={drCr(data.openingMinor)} />
        <Stat label="Debits" value={money(data.debitMinor)} />
        <Stat label="Credits" value={money(data.creditMinor)} />
        <Stat label="Closing" value={drCr(data.closingMinor)} />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span>
          Share of the cell <strong className="tabular-nums">{money(data.accountShareMinor)}</strong> ({data.basis}){" "}
          <TieBadge ok={data.matchesCell} />
        </span>
        <span className="flex items-center gap-2">
          <label className="flex items-center gap-1">
            Group by
            <select className={selectClass} value={groupBy} onChange={(e) => setGroupBy(e.target.value)}>
              <option value="">None</option>
              <option value="origin">Origin</option>
              <option value="party">Party</option>
              <option value="day">Day</option>
            </select>
          </label>
          <ExportLink href={`/api/finance/statements/drill/export?${new URLSearchParams({ cellKey: level.cellKey, level: "lines", accountId: level.accountId })}`} />
        </span>
      </div>
      {groupBy && (
        <table className="w-full text-sm">
          <thead><tr><th className={th}>{groupBy}</th><th className={`${th} text-right`}>Lines</th><th className={`${th} text-right`}>Debit</th><th className={`${th} text-right`}>Credit</th></tr></thead>
          <tbody>
            {data.groups.map((g: any) => (
              <tr key={String(g.key)} className="border-t">
                <td className="px-2 py-1.5">{g.key ?? "none"}</td>
                <td className={num}>{g.lineCount}</td>
                <td className={num}>{money(g.debitMinor)}</td>
                <td className={num}>{money(g.creditMinor)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <LineTable lines={lines} onOpen={(l) => push({ kind: "journal", journalId: l.journalId, title: l.journalNumber || "Journal" })} />
      {cursor && (
        <Button variant="outline" size="sm" onClick={loadMore} disabled={moreLoading}>
          {moreLoading ? "Loading…" : "Load more lines"}
        </Button>
      )}
    </div>
  );
}

/** Ledger lines; each opens its journal (L3). `balanceMinor`, when present, is the running balance. */
export function LineTable({ lines, onOpen }: { lines: any[]; onOpen: (line: any) => void }) {
  if (!lines.length) return <p className="text-sm text-muted-foreground">No lines in this period.</p>;
  const running = lines.some((l) => l.balanceMinor !== undefined);
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr>
            <th className={th}>Date</th><th className={th}>Document</th><th className={th}>Party</th><th className={th}>Description</th>
            <th className={`${th} text-right`}>Debit</th><th className={`${th} text-right`}>Credit</th>
            {running && <th className={`${th} text-right`}>Balance</th>}
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={`${l.journalId}:${l.lineIndex}`} className="border-t">
              <td className="px-2 py-1.5 whitespace-nowrap">{dayLabel(l.date)}</td>
              <td className="px-2 py-1.5">
                <button type="button" className="underline underline-offset-2" onClick={() => onOpen(l)}>{l.journalNumber || "Journal"}</button>
                {l.origin && <span className="ml-1 text-xs text-muted-foreground">{l.origin}</span>}
              </td>
              <td className="px-2 py-1.5">{l.partyName ?? ""}</td>
              <td className="px-2 py-1.5">{l.label}</td>
              <td className={num}>{l.debitMinor ? money(l.debitMinor) : ""}</td>
              <td className={num}>{l.creditMinor ? money(l.creditMinor) : ""}</td>
              {running && <td className={num}>{drCr(l.balanceMinor)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function JournalLevel({ journalId, push }: { journalId: string; push: (l: DrillLevel) => void }) {
  const { data, error, loading } = useJson<any>(`/api/finance/journals/${journalId}`);
  if (loading || error) return <Status loading={loading} error={error} />;
  const openFlags = (data.ruleFlags ?? []).filter((f: any) => !f.clearedBy);
  return (
    <div className="space-y-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>
          {dayLabel(data.date)} · {data.status} · origin {data.origin ?? "manual"}{data.ref ? ` · ref ${data.ref}` : ""}{" "}
          <Badge variant={data.balanced ? "secondary" : "destructive"}>{data.balanced ? "Balanced" : "Not balanced"}</Badge>
        </span>
        <span className="flex items-center gap-2">
          {data.source && (
            <Button variant="outline" size="sm" onClick={() => push({ kind: "source", originType: data.source.originType, sourceId: data.source.sourceId, title: "Source document" })}>
              Open source document
            </Button>
          )}
          <ExportLink href={`/api/finance/statements/drill/export?${new URLSearchParams({ level: "journal", journalId })}`} />
        </span>
      </div>
      <table className="w-full">
        <thead><tr><th className={th}>Account</th><th className={th}>Description</th><th className={`${th} text-right`}>Debit</th><th className={`${th} text-right`}>Credit</th></tr></thead>
        <tbody>
          {data.lines.map((l: any) => (
            <tr key={l.lineIndex} className="border-t">
              <td className="px-2 py-1.5">
                {l.accountId ? <Link className="underline underline-offset-2" href={`/finance/accounting/accounts/${l.accountId}`}>{l.accountCode ? `${l.accountCode} ` : ""}{l.accountName}</Link> : "Unknown account"}
              </td>
              <td className="px-2 py-1.5">{l.label}</td>
              <td className={num}>{l.debitMinor ? money(l.debitMinor) : ""}</td>
              <td className={num}>{l.creditMinor ? money(l.creditMinor) : ""}</td>
            </tr>
          ))}
        </tbody>
        <tfoot><tr className="border-t font-medium"><td className="px-2 py-1.5" colSpan={2}>Total</td><td className={num}>{money(data.debitMinor)}</td><td className={num}>{money(data.creditMinor)}</td></tr></tfoot>
      </table>
      {openFlags.length > 0 && (
        <section>
          <h3 className="mb-1 font-medium">Open rule flags</h3>
          <ul className="list-disc pl-5">{openFlags.map((f: any, i: number) => <li key={i}>{f.rule}: {f.message}</li>)}</ul>
        </section>
      )}
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <dt>Guard</dt><dd>{data.guard ? `${data.guard.mode} · ${data.guard.status}` : "not checked"}</dd>
        <dt>Approval</dt><dd>{data.approval?.approvalRequired ? "required" : "not required"}{data.approval?.validatedAt ? ` · validated ${dayLabel(String(data.approval.validatedAt))}` : ""}</dd>
        <dt>Created</dt><dd>{data.audit?.createdAt ? new Date(data.audit.createdAt).toLocaleString("en-IN") : ""}</dd>
        <dt>Reversal</dt><dd>{data.reversal?.isReversed ? "reversed" : "none"}</dd>
      </dl>
    </div>
  );
}

function SourceLevel({ level }: { level: Extract<DrillLevel, { kind: "source" }> }) {
  const { data, error, loading } = useJson<any>(`/api/finance/sources/${level.originType}/${level.sourceId}`);
  if (loading || error) return <Status loading={loading} error={error} />;
  return (
    <div className="space-y-3 text-sm">
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1">
        <dt className="text-muted-foreground">Type</dt><dd>{String(data.kind ?? data.sourceType).replace(/_/g, " ")}</dd>
        <dt className="text-muted-foreground">Number</dt><dd>{data.number ?? ""}</dd>
        <dt className="text-muted-foreground">Date</dt><dd>{dayLabel(data.date)}</dd>
        <dt className="text-muted-foreground">Status</dt><dd>{data.status ?? ""}</dd>
        {data.amountMinor !== null && data.amountMinor !== undefined && (<><dt className="text-muted-foreground">Amount</dt><dd className="tabular-nums">{money(data.amountMinor)}</dd></>)}
        {data.counterparty && (<><dt className="text-muted-foreground">Party</dt><dd>{data.counterparty.name ?? data.counterparty.id}</dd></>)}
        {data.employeeCount !== undefined && (<><dt className="text-muted-foreground">Employees</dt><dd>{data.employeeCount}</dd></>)}
      </dl>
      {data.restricted && <p className="text-xs text-muted-foreground">{data.restricted}</p>}
      {data.href && (
        <Button asChild variant="outline" size="sm"><Link href={data.href}>Open the document</Link></Button>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className={`${cardSurfaceClass} p-3`}>
      <div className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className="mt-1 font-mono text-base tabular-nums text-foreground">{value}</div>
    </div>
  );
}
