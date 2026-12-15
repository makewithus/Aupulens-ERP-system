"use client";

import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useSession, signOut } from "next-auth/react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import {
  DASHBOARD_ACTION_BUTTON_CLASS,
  DashboardActionGroup,
  PAGE_EYEBROW_CLASS,
  PAGE_TITLE_CLASS,
} from "@/components/dashboard/DashboardActionGroup";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { AlertTriangle, ChevronDown, ChevronRight, Download, RefreshCw } from "lucide-react";
import { DrillPanel, type DrillLevel } from "@/components/finance/statements/DrillPanel";
import {
  alertBannerClass,
  cardSurfaceClass,
  dayLabel,
  inputClass,
  money,
  selectClass,
  today,
  warningBannerClass,
} from "@/components/finance/statements/shared";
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
  const [view, setView] = useState<"management" | "statutory">("management");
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
    const v = q.get("view");
    const day = /^\d{4}-\d{2}-\d{2}$/;
    if (f && day.test(f)) setFrom(f);
    if (tt && day.test(tt)) setTo(tt);
    if (v === "management" || v === "statutory") {
      setView(v);
    } else {
      try {
        const saved = window.localStorage.getItem("aupulens.statement.view");
        if (saved === "management" || saved === "statutory") setView(saved);
      } catch {
        // ignore storage errors
      }
    }
  }, []);

  const changeView = (next: "management" | "statutory") => {
    setView(next);
    try {
      window.localStorage.setItem("aupulens.statement.view", next);
    } catch {
      // ignore storage errors
    }
  };

  const query = useMemo(() => {
    const q = new URLSearchParams({ from: asAt ? fiscalYearStartDay(to) : from, to, columns, view });
    if (compare) q.set("compare", compare);
    const b = breakdown.filter(Boolean);
    if (b.length) q.set("breakdown", [...new Set(b)].join(","));
    return q.toString();
  }, [asAt, from, to, columns, view, compare, breakdown]);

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
      <div className="p-1 sm:p-4 lg:p-6 space-y-5 min-w-0 max-w-full overflow-x-hidden font-sans">
        <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
          <div className="min-w-0">
            <div className={PAGE_EYEBROW_CLASS}>Finance · Schedule III Statements</div>
            <h1 className={PAGE_TITLE_CLASS}>{title}</h1>
            <nav aria-label="Statements" className="mt-3 flex w-full sm:w-auto sm:inline-flex flex-wrap border border-border bg-card p-0.5 gap-0.5">
              {TYPES.map(([id, label]) => (
                <Link
                  key={id}
                  href={`/finance/accounting/statements/${id}`}
                  aria-current={id === type ? "page" : undefined}
                  className={`px-3 py-1.5 font-mono text-xs transition-colors ${
                    id === type
                      ? "bg-foreground text-background font-medium"
                      : "text-muted-foreground hover:text-foreground hover:bg-muted/50"
                  }`}
                >
                  {label}
                </Link>
              ))}
            </nav>
            <div
              role="group"
              aria-label="Statement view"
              data-testid="statement-view-toggle"
              className="mt-2 sm:mt-3 sm:ml-2 inline-flex border border-border bg-card p-0.5 gap-0.5"
            >
              {(
                [
                  ["management", "Management"],
                  ["statutory", "Statutory (Schedule III)"],
                ] as const
              ).map(([vKey, vLabel]) => (
                <button
                  key={vKey}
                  type="button"
                  aria-pressed={view === vKey}
                  onClick={() => changeView(vKey)}
                  className={`px-2.5 py-1 font-mono text-xs transition-colors ${
                    view === vKey
                      ? "bg-foreground text-background font-medium"
                      : "text-muted-foreground hover:text-foreground hover:bg-muted/50"
                  }`}
                >
                  {vLabel}
                </button>
              ))}
            </div>
          </div>
          <DashboardActionGroup count={2}>
            <Button variant="outline" size="sm" onClick={load} disabled={loading} className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden />
              Refresh
            </Button>
            <Button asChild variant="outline" size="sm" className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <a href={`/api/finance/statements/${type}/export?${query}`} download>
                <Download className="h-3.5 w-3.5" aria-hidden />
                Export xlsx
              </a>
            </Button>
          </DashboardActionGroup>
        </div>

        <form
          className={`${cardSurfaceClass} p-3 sm:p-4 grid grid-cols-1 sm:flex sm:flex-wrap items-end gap-3 text-sm`}
          onSubmit={(e) => e.preventDefault()}
          aria-label="Statement options"
        >
          {!asAt && (
            <label className="flex flex-col gap-1 min-w-0">
              <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">From</span>
              <input id="stmt-from" name="from" type="date" className={`${inputClass} w-full sm:w-auto min-w-0`} value={from} max={to} onChange={(e) => e.target.value && setFrom(e.target.value)} />
            </label>
          )}
          <label className="flex flex-col gap-1 min-w-0">
            <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">{asAt ? "As at" : "To"}</span>
            <input id="stmt-to" name="to" type="date" className={`${inputClass} w-full sm:w-auto min-w-0`} value={to} min={asAt ? undefined : from} onChange={(e) => e.target.value && setTo(e.target.value)} />
          </label>
          {!asAt && (
            <label className="flex flex-col gap-1">
              <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">Columns</span>
              <select id="stmt-columns" name="columns" className={selectClass} value={columns} onChange={(e) => setColumns(e.target.value)}>
                <option value="total">Total</option>
                <option value="month">Month</option>
                <option value="quarter">Quarter</option>
                <option value="year">Year</option>
              </select>
            </label>
          )}
          <label className="flex flex-col gap-1">
            <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">Compare with</span>
            <select id="stmt-compare" name="compare" className={selectClass} value={compare} onChange={(e) => setCompare(e.target.value)}>
              <option value="">Nothing</option>
              <option value="prior_period">Prior period</option>
              <option value="prior_year">Prior year</option>
              {type === "pl" && <option value="budget">Budget</option>}
            </select>
          </label>
          {[0, 1].map((i) => (
            <label key={i} className="flex flex-col gap-1">
              <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                {i === 0 ? "Break down by" : "Then by"}
              </span>
              <select
                id={`stmt-dim-${i}`}
                name={`dim-${i}`}
                className={selectClass}
                value={breakdown[i]}
                disabled={i === 1 && !breakdown[0]}
                onChange={(e) =>
                  setBreakdown((b) => (i === 0 ? [e.target.value, e.target.value ? b[1] : ""] : [b[0], e.target.value]))
                }
              >
                <option value="">None</option>
                {DIMENSIONS.filter((d) => i === 0 || d !== breakdown[0]).map((d) => (
                  <option key={d} value={d}>
                    {d.replace("_", " ")}
                  </option>
                ))}
              </select>
            </label>
          ))}
          <label className="flex flex-col gap-1">
            <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">Detail level</span>
            <select id="stmt-depth" name="depth" className={selectClass} value={depth} onChange={(e) => setDepth(Number(e.target.value))}>
              <option value={99}>Everything</option>
              <option value={2}>Down to lines</option>
              <option value={1}>Groups</option>
              <option value={0}>Totals only</option>
            </select>
          </label>
          {collapsed.size > 0 && (
            <Button type="button" variant="outline" size="sm" className="h-9 rounded-none font-mono text-xs" onClick={() => setCollapsed(new Set())}>
              Expand all
            </Button>
          )}
        </form>

        {data && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-foreground">
                {asAt ? `As at ${dayLabel(data.stamp.to)}` : `${dayLabel(data.stamp.from)} – ${dayLabel(data.stamp.to)}`}
              </span>
              <span>·</span>
              <span>{data.stamp.source === "ledger_store" ? "Ledger store" : "Posted entries only"}</span>
              {loadedAt && (
                <>
                  <span>·</span>
                  <span>Updated {loadedAt.toLocaleTimeString("en-IN")}</span>
                </>
              )}
              {loading && <span className="font-mono text-foreground">Updating…</span>}
            </div>
            <details className="font-mono text-[11px]">
              <summary className="cursor-pointer select-none hover:text-foreground">Audit stamp</summary>
              <span className="ml-2">
                rev {data.stamp.ledgerRevision} · {data.stamp.mappingVersion}
              </span>
            </details>
          </div>
        )}

        {data?.validations.map((v, i) => (
          <div
            key={`${v.code}-${i}`}
            role={v.level === "error" ? "alert" : "status"}
            className={`${v.level === "error" ? alertBannerClass : warningBannerClass} flex flex-wrap items-center justify-between gap-3`}
          >
            <div className="flex items-start gap-2.5 min-w-0">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden />
              <div className="min-w-0 break-words">
                <span className="font-mono text-xs uppercase tracking-wider opacity-80 mr-2">{v.code}</span>
                <span>{v.message}</span>
              </div>
            </div>
            {v.accountIds?.length ? (
              <Button asChild variant="outline" size="sm" className="rounded-none font-mono text-xs border-current/40 hover:bg-background/40">
                <Link href={v.code === "INFERRED_CLASS" ? "/finance/accounting/accounts?unclassifiedOnly=1" : "/finance/accounting/accounts?flaggedOnly=1"}>Review accounts →</Link>
              </Button>
            ) : null}
          </div>
        ))}
        {data?.status === "FAILED" && <Badge variant="destructive" className="rounded-none font-mono text-xs">Not final: fix the errors above</Badge>}

        {loading && !data ? (
          <div className="space-y-2">
            <Skeleton className="h-10 w-full rounded-none" />
            <Skeleton className="h-10 w-full rounded-none" />
            <Skeleton className="h-10 w-full rounded-none" />
          </div>
        ) : error ? (
          <p role="alert" className={alertBannerClass}>
            {error}
          </p>
        ) : (
          data && (
            <div className={`${cardSurfaceClass} w-full max-w-full max-h-[72vh] overflow-auto ${loading ? "opacity-65 transition-opacity" : ""}`}>
              <table className="w-full text-sm border-collapse">
                <thead className="sticky top-0 z-20 bg-muted border-b border-border">
                  <tr>
                    <th scope="col" className="sticky left-0 top-0 z-30 bg-card border-r border-border shadow-[4px_0_8px_-4px_rgba(0,0,0,0.45)] px-2.5 sm:px-4 py-2.5 text-left font-mono text-[11px] uppercase tracking-wider text-muted-foreground w-[150px] min-w-[150px] max-w-[155px] sm:w-auto sm:min-w-[340px] sm:max-w-none">
                      Particulars
                    </th>
                    {data.columns.map((c) => {
                      const colLabel = asAt && c.label === `${data.stamp.from} to ${data.stamp.to}` ? `As at ${dayLabel(data.stamp.to)}` : c.label;
                      return (
                        <th key={c.id} scope="col" className="bg-muted px-2.5 sm:px-4 py-2.5 text-right font-mono text-[11px] uppercase tracking-wider text-muted-foreground whitespace-nowrap">
                          {colLabel}
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/60">
                  {visibleRows.map((r) => {
                    const rowSurface =
                      r.kind === "total"
                        ? "bg-muted font-semibold text-foreground"
                        : r.kind === "section"
                          ? "bg-card font-medium text-foreground"
                          : "bg-card text-foreground";
                    const stickySurface = r.kind === "total" ? "bg-muted" : "bg-card";
                    return (
                      <Fragment key={r.id}>
                        <tr className={`${rowSurface} hover:bg-muted/40 transition-colors`}>
                          <th
                            scope="row"
                            className={`sticky left-0 z-[1] ${stickySurface} border-r border-border/70 shadow-[4px_0_8px_-4px_rgba(0,0,0,0.45)] px-2.5 sm:px-4 py-2 text-left font-[inherit] w-[150px] min-w-[150px] max-w-[155px] sm:w-auto sm:min-w-[340px] sm:max-w-none`}
                            style={{ paddingLeft: `${0.625 + r.level * 0.7}rem` }}
                          >
                            <span className="flex items-start gap-1.5 min-w-0 whitespace-normal break-words [overflow-wrap:anywhere]">
                              {hasChildren.has(r.id) && (
                                <button
                                  type="button"
                                  className="text-muted-foreground hover:text-foreground shrink-0"
                                  aria-expanded={!collapsed.has(r.id)}
                                  aria-label={`${collapsed.has(r.id) ? "Expand" : "Collapse"} ${r.label}`}
                                  onClick={() => setCollapsed((s) => toggle(s, r.id))}
                                >
                                  {collapsed.has(r.id) ? <ChevronRight className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                                </button>
                              )}
                              {r.kind === "account" && r.accountId ? (
                                <Link href={`/finance/accounting/accounts/${r.accountId}`} className="min-w-0 text-muted-foreground hover:text-foreground hover:underline underline-offset-2">
                                  {r.label}
                                </Link>
                              ) : r.formula ? (
                                <button
                                  type="button"
                                  className="min-w-0 text-left hover:underline underline-offset-2"
                                  title={`= ${r.formula}`}
                                  aria-expanded={formulaShown.has(r.id)}
                                  onClick={() => setFormulaShown((s) => toggle(s, r.id))}
                                >
                                  {r.label}
                                </button>
                              ) : (
                                <span className="min-w-0">{r.label}</span>
                              )}
                            </span>
                            {formulaShown.has(r.id) && (
                              <span className="mt-0.5 block font-mono text-xs font-normal text-muted-foreground">= {r.formula}</span>
                            )}
                          </th>
                          {r.cells.map((c, ci) => {
                            const kind = data.columns[ci].kind;
                            const text = kind === "variance_pct" ? (c.amount === null ? "" : `${c.amount.toFixed(2)}%`) : money(c.amountMinor);
                            return (
                              <td key={ci} className="px-2.5 sm:px-4 py-2 text-right font-mono text-[13px] tabular-nums whitespace-nowrap">
                                {text === "" ? (
                                  ""
                                ) : (
                                  <button
                                    type="button"
                                    className="hover:underline underline-offset-2 hover:text-foreground px-1 py-0.5 -mx-1 cursor-pointer"
                                    aria-label={`${r.label}, ${data.columns[ci].label}: ${text}. Open the lines behind it`}
                                    onClick={() => openCell(r, ci)}
                                  >
                                    {text}
                                  </button>
                                )}
                              </td>
                            );
                          })}
                        </tr>
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )
        )}
      </div>
      <DrillPanel start={drill} onClose={() => setDrill(null)} onStale={() => { setDrill(null); load(); }} />
    </DashboardLayout>
  );
}
