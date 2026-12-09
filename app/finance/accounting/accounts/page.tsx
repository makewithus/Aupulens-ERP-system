"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useSession, signOut } from "next-auth/react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ChevronDown, ChevronRight } from "lucide-react";
import { getAccountClass } from "@/lib/accounting/classes/registry";
import { YearEndControl } from "@/components/finance/accounting/YearEndControl";
import { PERIOD_PRESETS, dayLabel, drCr, inputClass, money, presetRange, selectClass, today, type PeriodPreset } from "@/components/finance/statements/shared";

/**
 * COA-07 Accounts screen (PRD §67.4, owner decision D15.3): element → group → account tree with rolled-up totals,
 * one period control (FY to date by default), hide-zero / inactive / flagged-only filters and a totals bar.
 * Backed by GET /api/finance/accounting/accounts/balances (COA-06). The old chart list stays until COA-10.
 */
type Acct = {
  id: string; code: string; name: string; accountClass: string | null; element: string | null; isActive: boolean; isPosting: boolean;
  parentAccountId: string | null; openingMinor: number; debitMinor: number; creditMinor: number; closingMinor: number;
  lastActivityAt: string | null; flags?: string[];
};
type Node = Acct & { children: Node[]; roll: { openingMinor: number; debitMinor: number; creditMinor: number; closingMinor: number }; last: string | null };

const ELEMENTS: Array<[string, string]> = [["ASSET", "Assets"], ["LIABILITY", "Liabilities"], ["EQUITY", "Equity"], ["INCOME", "Income"], ["EXPENSE", "Expenses"], ["OTHER", "Not classified"]];
const elementOf = (a: Acct) => {
  const e = String(a.element ?? "").toUpperCase();
  return ELEMENTS.some(([k]) => k === e) ? e : "OTHER";
};
const zero = (n: Node["roll"]) => !n.openingMinor && !n.debitMinor && !n.creditMinor && !n.closingMinor;

function buildTree(rows: Acct[]): Node[] {
  const nodes = new Map<string, Node>(rows.map((a) => [a.id, { ...a, children: [], roll: { openingMinor: 0, debitMinor: 0, creditMinor: 0, closingMinor: 0 }, last: null }]));
  const roots: Node[] = [];
  for (const n of nodes.values()) {
    const parent = n.parentAccountId ? nodes.get(n.parentAccountId) : undefined;
    if (parent && parent !== n) parent.children.push(n);
    else roots.push(n);
  }
  const roll = (n: Node, seen: Set<string>): Node => {
    seen.add(n.id);
    n.roll = { openingMinor: n.openingMinor, debitMinor: n.debitMinor, creditMinor: n.creditMinor, closingMinor: n.closingMinor };
    n.last = n.lastActivityAt;
    for (const c of n.children) {
      if (seen.has(c.id)) continue; // a parent loop in old data must not hang the screen
      roll(c, seen);
      for (const k of Object.keys(n.roll) as Array<keyof Node["roll"]>) n.roll[k] += c.roll[k];
      if (c.last && (!n.last || c.last > n.last)) n.last = c.last;
    }
    n.children.sort((a, b) => a.code.localeCompare(b.code));
    return n;
  };
  const seen = new Set<string>();
  return roots.map((r) => roll(r, seen)).sort((a, b) => a.code.localeCompare(b.code));
}

export default function AccountsPage() {
  const { data: session } = useSession();
  const [preset, setPreset] = useState<PeriodPreset>("fy");
  const [custom, setCustom] = useState({ from: "", to: today() });
  const [hideZero, setHideZero] = useState(true);
  const [includeInactive, setIncludeInactive] = useState(false);
  const [flaggedOnly, setFlaggedOnly] = useState(false);
  const [data, setData] = useState<{ accounts: Acct[]; totals: any; source: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("flaggedOnly") === "1") setFlaggedOnly(true);
  }, []);

  const range = presetRange(preset, custom);
  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    // Zero rows are hidden here, after the roll-up, so a group whose children move still shows.
    const q = new URLSearchParams({ from: range.from, to: range.to, flags: "1" });
    if (includeInactive) q.set("includeInactive", "1");
    if (flaggedOnly) q.set("flaggedOnly", "1");
    try {
      const res = await fetch(`/api/finance/accounting/accounts/balances?${q}`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) setError(body.error || `Could not load accounts (${res.status}).`);
      else setData(body);
    } catch {
      setError("Could not reach the server.");
    } finally {
      setLoading(false);
    }
  }, [range.from, range.to, includeInactive, flaggedOnly]);

  useEffect(() => {
    load();
  }, [load]);

  const sections = useMemo(() => {
    if (!data) return [];
    return ELEMENTS.map(([key, label]) => {
      const roots = buildTree(data.accounts.filter((a) => elementOf(a) === key));
      const total = roots.reduce((s, r) => ({ openingMinor: s.openingMinor + r.roll.openingMinor, debitMinor: s.debitMinor + r.roll.debitMinor, creditMinor: s.creditMinor + r.roll.creditMinor, closingMinor: s.closingMinor + r.roll.closingMinor }), { openingMinor: 0, debitMinor: 0, creditMinor: 0, closingMinor: 0 });
      return { key, label, roots, total };
    }).filter((s) => s.roots.some((r) => !hideZero || !zero(r.roll)));
  }, [data, hideZero]);

  const toggle = (id: string) => setCollapsed((s) => {
    const n = new Set(s);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    return n;
  });

  const num = "px-3 py-1.5 text-right tabular-nums whitespace-nowrap";
  const renderNode = (n: Node, depth: number): React.ReactNode[] => {
    if (hideZero && zero(n.roll)) return [];
    const cls = n.accountClass ? getAccountClass(n.accountClass) : undefined;
    const open = !collapsed.has(n.id);
    const own = (
      <tr key={n.id} className={`border-t ${n.children.length ? "font-medium" : ""} ${n.isActive ? "" : "text-muted-foreground"}`}>
        <th scope="row" className="px-3 py-1.5 text-left font-[inherit]" style={{ paddingLeft: `${0.75 + depth * 1.25}rem` }}>
          <span className="flex items-center gap-1">
            {n.children.length > 0 && (
              <button type="button" aria-expanded={open} aria-label={`${open ? "Collapse" : "Expand"} ${n.name}`} onClick={() => toggle(n.id)}>
                {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
              </button>
            )}
            <Link href={`/finance/accounting/accounts/${n.id}`} className="hover:underline">
              {/* D15.4: finance, admin and master-admin (the roles that reach this screen) see codes. */}
              <span className="text-muted-foreground mr-1">{n.code}</span>{n.name}
            </Link>
            {!n.isActive && <Badge variant="outline">inactive</Badge>}
            {n.flags?.map((f) => <Badge key={f} variant="destructive" title={f}>{f === "OPPOSITE_BALANCE" ? "opposite balance" : f.replace("OPEN_RULE_FLAG:", "flag ")}</Badge>)}
          </span>
        </th>
        <td className="px-3 py-1.5 text-muted-foreground">{cls?.label ?? (n.accountClass || "no class")}</td>
        <td className={num}>{drCr(n.roll.openingMinor)}</td>
        <td className={num}>{money(n.roll.debitMinor)}</td>
        <td className={num}>{money(n.roll.creditMinor)}</td>
        <td className={num}>{drCr(n.roll.closingMinor)}</td>
        <td className="px-3 py-1.5 whitespace-nowrap">{n.last ? dayLabel(n.last.slice(0, 10)) : ""}</td>
      </tr>
    );
    return [own, ...(open ? n.children.flatMap((c) => renderNode(c, depth + 1)) : [])];
  };

  const totals = data?.totals;
  const balanced = totals ? totals.debitMinor === totals.creditMinor : true;

  return (
    <DashboardLayout
      sidebarSections={financeSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Finance"
      pageName="Accounts"
      breadcrumbs={[{ label: "Finance", href: "/finance/summary" }, { label: "Accounting" }, { label: "Accounts" }]}
      userName={session?.user?.name ?? "User"}
      userEmail={session?.user?.email ?? ""}
      userRole={(session?.user as any)?.role ?? "finance"}
      onSignOut={() => signOut({ callbackUrl: "/auth/finance" })}
      onRefresh={load}
    >
      <div className="p-4 sm:p-6 lg:p-8 space-y-4 min-w-0 max-w-full">
        <div className="flex flex-col gap-2 md:flex-row md:items-end md:justify-between">
          <div>
            <h1 className="font-sans text-3xl sm:text-4xl font-normal leading-tight tracking-[-0.04em] text-foreground">Accounts</h1>
            <p className="text-xs sm:text-sm text-muted-foreground">Every account with its balance; open any row for its ledger.</p>
          </div>
          <div className="flex gap-4">
            <Link href="/finance/accounting/opening-balances" className="text-sm text-muted-foreground underline">Opening balances</Link>
            <Link href="/finance/accounting/chart-of-accounts" className="text-sm text-muted-foreground underline">Manage the chart (old screen)</Link>
          </div>
        </div>

        <YearEndControl isAdmin={["admin", "master-admin"].includes((session?.user as any)?.role)} onChanged={load} />

        <form className="flex flex-wrap items-end gap-3 text-sm" aria-label="Accounts options" onSubmit={(e) => e.preventDefault()}>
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
          <label className="flex items-center gap-2"><input type="checkbox" checked={hideZero} onChange={(e) => setHideZero(e.target.checked)} /> Hide zero balances</label>
          <label className="flex items-center gap-2"><input type="checkbox" checked={includeInactive} onChange={(e) => setIncludeInactive(e.target.checked)} /> Show inactive</label>
          <label className="flex items-center gap-2"><input type="checkbox" checked={flaggedOnly} onChange={(e) => setFlaggedOnly(e.target.checked)} /> Flagged only</label>
          {collapsed.size > 0 && <Button type="button" variant="ghost" size="sm" onClick={() => setCollapsed(new Set())}>Expand all</Button>}
        </form>

        {totals && (
          <div role="status" className={`flex flex-wrap items-center gap-4 rounded-md border p-3 text-sm ${balanced ? "" : "border-red-300 bg-red-50"}`}>
            <span>{dayLabel(range.from)} to {dayLabel(range.to)}</span>
            <span>Total debits <strong className="tabular-nums">{money(totals.debitMinor)}</strong></span>
            <span>Total credits <strong className="tabular-nums">{money(totals.creditMinor)}</strong></span>
            {balanced ? <Badge variant="secondary">Debits equal credits</Badge> : (
              <>
                <Badge variant="destructive">Out by {money(totals.debitMinor - totals.creditMinor)}</Badge>
                <Link className="underline" href="/finance/accounting/statements/tb">See the exceptions in the trial balance</Link>
              </>
            )}
          </div>
        )}

        {loading ? (
          <div className="space-y-2"><Skeleton className="h-10 w-full" /><Skeleton className="h-10 w-full" /><Skeleton className="h-10 w-full" /></div>
        ) : error ? (
          <p role="alert" className="text-sm text-destructive">{error}</p>
        ) : sections.length === 0 ? (
          <p className="rounded-md border border-dashed p-10 text-center text-muted-foreground">No accounts match these filters.</p>
        ) : (
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50">
                <tr>
                  <th scope="col" className="px-3 py-2 text-left font-medium">Account</th>
                  <th scope="col" className="px-3 py-2 text-left font-medium">Class</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Opening</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Debits</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Credits</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Closing</th>
                  <th scope="col" className="px-3 py-2 text-left font-medium">Last activity</th>
                </tr>
              </thead>
              <tbody>
                {sections.map((s) => {
                  const open = !collapsed.has(s.key);
                  return [
                    <tr key={s.key} className="border-t bg-muted/30 font-semibold">
                      <th scope="row" className="px-3 py-1.5 text-left">
                        <button type="button" className="flex items-center gap-1" aria-expanded={open} onClick={() => toggle(s.key)}>
                          {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}{s.label}
                        </button>
                      </th>
                      <td />
                      <td className={num}>{drCr(s.total.openingMinor)}</td>
                      <td className={num}>{money(s.total.debitMinor)}</td>
                      <td className={num}>{money(s.total.creditMinor)}</td>
                      <td className={num}>{drCr(s.total.closingMinor)}</td>
                      <td />
                    </tr>,
                    ...(open ? s.roots.flatMap((r) => renderNode(r, 1)) : []),
                  ];
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
