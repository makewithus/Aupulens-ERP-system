"use client";

import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useSession, signOut } from "next-auth/react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { ChevronDown, ChevronRight, Download, RefreshCw } from "lucide-react";
import { DrillPanel, type DrillLevel } from "@/components/finance/statements/DrillPanel";
import { dayLabel, inputClass, money, selectClass, today } from "@/components/finance/statements/shared";
import { fiscalYearStartDay } from "@/lib/accounting/statements/periods";

/**
 * ACC-14 statement screen (PRD §66.5; owner decision D15.1: new pages beside the old P&L / Balance Sheet / Trial
 * Balance, which stay reachable until COA-10). Long form, every number opens the side-panel drill (ACC-13).
 */
const TYPES = [
  ["pl", "Profit & Loss"],
  ["bs", "Balance Sheet"],
  ["cf", "Cash Flow"],
  ["tb", "Trial Balance"],
] as const;
// Keys of BREAKDOWN_DIMENSIONS in lib/accounting/statements/engine.ts (the engine is server-only).
const DIMENSIONS = ["department", "branch", "project", "cost_center", "location", "segment", "warehouse"];

type Cell = { cellKey: string; amountMinor: number | null; amount: number | null };
type Row = { id: string; label: string; level: number; kind: "section" | "line" | "account" | "total"; formula?: string; accountId?: string; cells: Cell[] };
type Statement = {
  stamp: { ledgerRevision: string; mappingVersion: string; source: string; basis: string; from: string; to: string };
  status: "OK" | "FAILED";
  columns: Array<{ id: string; label: string; kind: string }>;
  rows: Row[];
  validations: Array<{ code: string; level: "error" | "warning" | "info"; message: string; columnId?: string; accountIds?: string[] }>;
};

export default function StatementPage() {
  const { data: session } = useSession();
  const params = useParams<{ type: string }>();
  const type = (TYPES.find(([t]) => t === params?.type)?.[0] ?? "pl") as (typeof TYPES)[number][0];
  const title = TYPES.find(([t]) => t === type)![1];
  const asAt = type === "bs" || type === "tb";

  const t = today();
  const [from, setFrom] = useState(fiscalYearStartDay(t));
  const [to, setTo] = useState(t);
  const [columns, setColumns] = useState("total");
  const [compare, setCompare] = useState("");
  const [breakdown, setBreakdown] = useState<[string, string]>(["", ""]);
  const [data, setData] = useState<Statement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadedAt, setLoadedAt] = useState<Date | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [depth, setDepth] = useState(99);
  const [formulaShown, setFormulaShown] = useState<Set<string>>(new Set());
  const [drill, setDrill] = useState<DrillLevel | null>(null);

  // CH-06: a chart bar links here with ?from=&to= (its bucket), so the statement opens on that period.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const f = q.get("from");
    const tt = q.get("to");
    const day = /^\d{4}-\d{2}-\d{2}$/;
    if (f && day.test(f)) setFrom(f);
    if (tt && day.test(tt)) setTo(tt);
  }, []);

  const query = useMemo(() => {
    const q = new URLSearchParams({ from: asAt ? fiscalYearStartDay(to) : from, to, columns });
    if (compare) q.set("compare", compare);
    const b = breakdown.filter(Boolean);
    if (b.length) q.set("breakdown", [...new Set(b)].join(","));
    return q.toString();
  }, [asAt, from, to, columns, compare, breakdown]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/finance/statements/${type}?${query}`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setData(null);
        setError(body.error || `Could not load the statement (${res.status}).`);
      } else {
        setData(body);
        setLoadedAt(new Date());
      }
    } catch {
      setError("Could not reach the server.");
    } finally {
      setLoading(false);
    }
  }, [type, query]);

  useEffect(() => {
    load();
  }, [load]);

  const hasChildren = useMemo(() => {
    const out = new Set<string>();
    data?.rows.forEach((r, i) => {
      if (data.rows[i + 1] && data.rows[i + 1].level > r.level) out.add(r.id);
    });
    return out;
  }, [data]);

  const visibleRows = useMemo(() => {
    if (!data) return [];
    const out: Row[] = [];
    let hideBelow: number | null = null;
    for (const r of data.rows) {
      if (hideBelow !== null && r.level > hideBelow) continue;
      hideBelow = null;
      if (r.level > depth && r.kind !== "total") continue;
      out.push(r);
      if (collapsed.has(r.id)) hideBelow = r.level;
    }
    return out;
  }, [data, collapsed, depth]);

  const toggle = (set: Set<string>, id: string) => {
    const next = new Set(set);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  };

  const openCell = (row: Row, ci: number) => {
    const cell = row.cells[ci];
    const col = data!.columns[ci];
    setDrill({ kind: "accounts", cellKey: cell.cellKey, title: `${row.label} · ${col.label}` });
  };

  return (
    <DashboardLayout
      sidebarSections={financeSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Finance"
      pageName={title}
      breadcrumbs={[{ label: "Finance", href: "/finance/summary" }, { label: "Statements" }, { label: title }]}
      userName={session?.user?.name ?? "User"}
      userEmail={session?.user?.email ?? ""}
      userRole={(session?.user as any)?.role ?? "finance"}
      onSignOut={() => signOut({ callbackUrl: "/auth/finance" })}
      onRefresh={load}
    >
      <div className="p-4 sm:p-6 lg:p-8 space-y-4 min-w-0 max-w-full">
        <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
          <div>
            <h1 className="font-sans text-3xl sm:text-4xl font-normal leading-tight tracking-[-0.04em] text-foreground">{title}</h1>
            <nav aria-label="Statements" className="mt-2 flex flex-wrap gap-3 text-sm">
              {TYPES.map(([id, label]) => (
                <Link key={id} href={`/finance/accounting/statements/${id}`} aria-current={id === type ? "page" : undefined} className={id === type ? "font-semibold underline underline-offset-4" : "text-muted-foreground hover:text-foreground"}>
                  {label}
                </Link>
              ))}
            </nav>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" onClick={load} disabled={loading}>
              <RefreshCw className="mr-2 h-4 w-4" aria-hidden /> Refresh
            </Button>
            <Button asChild variant="outline">
              <a href={`/api/finance/statements/${type}/export?${query}`} download>
                <Download className="mr-2 h-4 w-4" aria-hidden /> Export xlsx
              </a>
            </Button>
          </div>
        </div>

        <form className="flex flex-wrap items-end gap-3 text-sm" onSubmit={(e) => e.preventDefault()} aria-label="Statement options">
          {!asAt && (
            <label className="flex flex-col gap-1">From<input type="date" className={inputClass} value={from} max={to} onChange={(e) => e.target.value && setFrom(e.target.value)} /></label>
          )}
          <label className="flex flex-col gap-1">{asAt ? "As at" : "To"}<input type="date" className={inputClass} value={to} min={asAt ? undefined : from} onChange={(e) => e.target.value && setTo(e.target.value)} /></label>
          {!asAt && (
            <label className="flex flex-col gap-1">Columns
              <select className={selectClass} value={columns} onChange={(e) => setColumns(e.target.value)}>
                <option value="total">Total</option><option value="month">Month</option><option value="quarter">Quarter</option><option value="year">Year</option>
              </select>
            </label>
          )}
          <label className="flex flex-col gap-1">Compare with
            <select className={selectClass} value={compare} onChange={(e) => setCompare(e.target.value)}>
              <option value="">Nothing</option><option value="prior_period">Prior period</option><option value="prior_year">Prior year</option>
              {type === "pl" && <option value="budget">Budget</option>}
            </select>
          </label>
          {[0, 1].map((i) => (
            <label key={i} className="flex flex-col gap-1">{i === 0 ? "Break down by" : "Then by"}
              <select className={selectClass} value={breakdown[i]} disabled={i === 1 && !breakdown[0]} onChange={(e) => setBreakdown((b) => (i === 0 ? [e.target.value, e.target.value ? b[1] : ""] : [b[0], e.target.value]))}>
                <option value="">None</option>
                {DIMENSIONS.filter((d) => i === 0 || d !== breakdown[0]).map((d) => <option key={d} value={d}>{d.replace("_", " ")}</option>)}
              </select>
            </label>
          ))}
          <label className="flex flex-col gap-1">Show
            <select className={selectClass} value={depth} onChange={(e) => setDepth(Number(e.target.value))}>
              <option value={99}>Everything</option><option value={2}>Down to lines</option><option value={1}>Groups</option><option value={0}>Totals only</option>
            </select>
          </label>
          {collapsed.size > 0 && <Button type="button" variant="ghost" size="sm" onClick={() => setCollapsed(new Set())}>Expand all</Button>}
        </form>

        {data && (
          <p className="text-xs text-muted-foreground">
            {dayLabel(data.stamp.from)} to {dayLabel(data.stamp.to)} · as of {loadedAt?.toLocaleString("en-IN")} · ledger revision {data.stamp.ledgerRevision} · mapping {data.stamp.mappingVersion} · {data.stamp.source === "ledger_store" ? "ledger store" : "posted journals"} · posted entries only
          </p>
        )}

        {data?.validations.map((v, i) => (
          <p key={`${v.code}-${i}`} role={v.level === "error" ? "alert" : "status"} className={`rounded-md border p-3 text-sm ${v.level === "error" ? "border-red-300 bg-red-50 text-red-900" : "border-amber-300 bg-amber-50 text-amber-900"}`}>
            <strong>{v.code}</strong>: {v.message}
            {v.accountIds?.length ? <> <Link className="underline" href="/finance/accounting/accounts?flaggedOnly=1">Review accounts</Link></> : null}
          </p>
        ))}
        {data?.status === "FAILED" && <Badge variant="destructive">Not final: fix the errors above</Badge>}

        {loading ? (
          <div className="space-y-2"><Skeleton className="h-10 w-full" /><Skeleton className="h-10 w-full" /><Skeleton className="h-10 w-full" /></div>
        ) : error ? (
          <p role="alert" className="text-sm text-destructive">{error}</p>
        ) : data && (
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50">
                <tr>
                  <th scope="col" className="sticky left-0 bg-muted/50 px-3 py-2 text-left font-medium">Particulars</th>
                  {data.columns.map((c) => <th key={c.id} scope="col" className="px-3 py-2 text-right font-medium whitespace-nowrap">{c.label}</th>)}
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((r) => (
                  <Fragment key={r.id}>
                    <tr className={`border-t ${r.kind === "total" ? "bg-muted/30 font-semibold" : r.kind === "section" ? "font-semibold" : ""}`}>
                      <th scope="row" className="sticky left-0 bg-background px-3 py-1.5 text-left font-[inherit]" style={{ paddingLeft: `${0.75 + r.level * 1.25}rem` }}>
                        <span className="flex items-center gap-1">
                          {hasChildren.has(r.id) && (
                            <button type="button" aria-expanded={!collapsed.has(r.id)} aria-label={`${collapsed.has(r.id) ? "Expand" : "Collapse"} ${r.label}`} onClick={() => setCollapsed((s) => toggle(s, r.id))}>
                              {collapsed.has(r.id) ? <ChevronRight className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                            </button>
                          )}
                          {r.kind === "account" && r.accountId ? (
                            <Link href={`/finance/accounting/accounts/${r.accountId}`} className="hover:underline">{r.label}</Link>
                          ) : r.formula ? (
                            <button type="button" className="text-left" title={`= ${r.formula}`} aria-expanded={formulaShown.has(r.id)} onClick={() => setFormulaShown((s) => toggle(s, r.id))}>{r.label}</button>
                          ) : (
                            <span>{r.label}</span>
                          )}
                        </span>
                        {formulaShown.has(r.id) && <span className="block font-mono text-xs font-normal text-muted-foreground">= {r.formula}</span>}
                      </th>
                      {r.cells.map((c, ci) => {
                        const kind = data.columns[ci].kind;
                        const text = kind === "variance_pct" ? (c.amount === null ? "" : `${c.amount.toFixed(2)}%`) : money(c.amountMinor);
                        return (
                          <td key={ci} className="px-3 py-1.5 text-right tabular-nums whitespace-nowrap">
                            {text === "" ? "" : (
                              <button type="button" className="hover:underline underline-offset-2" aria-label={`${r.label}, ${data.columns[ci].label}: ${text}. Open the lines behind it`} onClick={() => openCell(r, ci)}>{text}</button>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <DrillPanel start={drill} onClose={() => setDrill(null)} onStale={() => { setDrill(null); load(); }} />
    </DashboardLayout>
  );
}
