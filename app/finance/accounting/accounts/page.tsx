"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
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
import { ChevronDown, ChevronRight, Plus, RefreshCw } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { NewAccountFields, type NewAccount } from "@/components/finance/accounting/NewAccountFields";
import { toast } from "sonner";
import { getAccountClass } from "@/lib/accounting/classes/registry";
import { YearEndControl } from "@/components/finance/accounting/YearEndControl";
import {
  PERIOD_PRESETS,
  alertBannerClass,
  cardSurfaceClass,
  dayLabel,
  drCr,
  inputClass,
  money,
  positiveBadgeClass,
  presetRange,
  selectClass,
  today,
  type PeriodPreset,
} from "@/components/finance/statements/shared";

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
  const [unclassifiedOnly, setUnclassifiedOnly] = useState(false);
  const [data, setData] = useState<{ accounts: Acct[]; totals: any; source: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [addOpen, setAddOpen] = useState(false);
  const [savingAccount, setSavingAccount] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [draftAccount, setDraftAccount] = useState<NewAccount>({ code: "", name: "" });

  const openAddAccount = () => {
    setDraftAccount({ code: "", name: "" });
    setAddError(null);
    setAddOpen(true);
  };

  const createAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draftAccount.name.trim() || !draftAccount.code.trim() || (!draftAccount.account_type && !draftAccount.accountClass)) {
      setAddError("Name, code, and account type (or a picked suggestion) are required.");
      return;
    }
    setSavingAccount(true);
    setAddError(null);
    try {
      const res = await fetch("/api/accounting/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: draftAccount.code.trim(),
          name: draftAccount.name.trim(),
          ...(draftAccount.account_type ? { account_type: draftAccount.account_type } : {}),
          ...(draftAccount.accountClass ? { accountClass: draftAccount.accountClass } : {}),
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAddError(body.error || `Could not create account (${res.status}).`);
        return;
      }
      const created = body.account ?? body;
      toast.success(`Created account ${created.code ?? draftAccount.code.trim()} ${created.name ?? draftAccount.name.trim()}`);
      setAddOpen(false);
      // Show the new zero-balance account right away instead of hiding it behind the default filter.
      setHideZero(false);
      await load();
    } catch {
      setAddError("Could not reach the server.");
    } finally {
      setSavingAccount(false);
    }
  };

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("flaggedOnly") === "1") setFlaggedOnly(true);
    if (params.get("unclassifiedOnly") === "1") {
      setUnclassifiedOnly(true);
      setHideZero(false);
    }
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
    const pool = unclassifiedOnly ? data.accounts.filter((a) => !a.accountClass) : data.accounts;
    return ELEMENTS.map(([key, label]) => {
      const roots = buildTree(pool.filter((a) => elementOf(a) === key));
      const total = roots.reduce((s, r) => ({ openingMinor: s.openingMinor + r.roll.openingMinor, debitMinor: s.debitMinor + r.roll.debitMinor, creditMinor: s.creditMinor + r.roll.creditMinor, closingMinor: s.closingMinor + r.roll.closingMinor }), { openingMinor: 0, debitMinor: 0, creditMinor: 0, closingMinor: 0 });
      return { key, label, roots, total };
    }).filter((s) => s.roots.some((r) => !hideZero || !zero(r.roll)));
  }, [data, hideZero, unclassifiedOnly]);

  const toggle = (id: string) => setCollapsed((s) => {
    const n = new Set(s);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    return n;
  });

  const num = "px-3 py-2 text-right font-mono text-[13px] tabular-nums whitespace-nowrap";
  const renderNode = (n: Node, depth: number): React.ReactNode[] => {
    if (hideZero && zero(n.roll)) return [];
    const cls = n.accountClass ? getAccountClass(n.accountClass) : undefined;
    const open = !collapsed.has(n.id);
    const own = (
      <tr key={n.id} className={`border-t border-border/60 hover:bg-muted/40 transition-colors ${n.children.length ? "font-medium" : ""} ${n.isActive ? "" : "text-muted-foreground"}`}>
        <th scope="row" className="px-3 py-2 text-left font-[inherit]" style={{ paddingLeft: `${0.75 + depth * 1.25}rem` }}>
          <span className="flex items-center gap-1.5">
            {n.children.length > 0 && (
              <button type="button" className="text-muted-foreground hover:text-foreground shrink-0" aria-expanded={open} aria-label={`${open ? "Collapse" : "Expand"} ${n.name}`} onClick={() => toggle(n.id)}>
                {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
              </button>
            )}
            <Link href={`/finance/accounting/accounts/${n.id}`} className="hover:underline underline-offset-2">
              {/* D15.4: finance, admin and master-admin (the roles that reach this screen) see codes. */}
              <span className="font-mono text-xs text-muted-foreground mr-2">{n.code}</span>{" "}{n.name}
            </Link>
            {!n.isActive && <Badge variant="outline" className="rounded-none font-mono text-[10px]">inactive</Badge>}
            {n.flags?.map((f) => <Badge key={f} variant="destructive" className="rounded-none font-mono text-[10px]" title={f}>{f === "OPPOSITE_BALANCE" ? "opposite balance" : f.replace("OPEN_RULE_FLAG:", "flag ")}</Badge>)}
          </span>
        </th>
        <td className="px-3 py-2 text-xs text-muted-foreground">{cls?.label ?? (n.accountClass || "No class")}</td>
        <td className={num}>{drCr(n.roll.openingMinor)}</td>
        <td className={num}>{money(n.roll.debitMinor)}</td>
        <td className={num}>{money(n.roll.creditMinor)}</td>
        <td className={num}>{drCr(n.roll.closingMinor)}</td>
        <td className="px-3 py-2 font-mono text-xs text-muted-foreground whitespace-nowrap">{n.last ? dayLabel(n.last.slice(0, 10)) : ""}</td>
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
      <div className="p-4 sm:p-6 lg:p-8 space-y-5 min-w-0 max-w-full font-sans">
        <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
          <div>
            <div className={PAGE_EYEBROW_CLASS}>Finance · Chart of Accounts</div>
            <h1 className={PAGE_TITLE_CLASS}>Accounts</h1>
            <p className={PAGE_SUBTITLE_CLASS}>Hierarchical balances across assets, liabilities, equity, income, and expenses.</p>
          </div>
          <DashboardActionGroup count={4}>
            <Button size="sm" onClick={openAddAccount} className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <Plus className="h-3.5 w-3.5" aria-hidden />
              Add account
            </Button>
            <Button asChild variant="outline" size="sm" className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <Link href="/finance/accounting/opening-balances">Opening balances</Link>
            </Button>
            <Button asChild variant="outline" size="sm" className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <Link href="/finance/accounting/statements/tb">Trial balance</Link>
            </Button>
            <Button variant="outline" size="sm" onClick={load} disabled={loading} className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden />
              Refresh
            </Button>
          </DashboardActionGroup>
        </div>

        <YearEndControl isAdmin={["admin", "master-admin"].includes((session?.user as any)?.role)} onChanged={load} />

        <form className={`${cardSurfaceClass} p-3.5 sm:p-4 flex flex-wrap items-end gap-4 text-sm`} aria-label="Accounts options" onSubmit={(e) => e.preventDefault()}>
          <label className="flex flex-col gap-1">
            <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">Period</span>
            <select id="acct-period" name="period" className={selectClass} value={preset} onChange={(e) => setPreset(e.target.value as PeriodPreset)}>
              {PERIOD_PRESETS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </label>
          {preset === "custom" && (
            <label className="flex flex-col gap-1">
              <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">From</span>
              <input id="acct-from" name="from" type="date" className={inputClass} value={custom.from || range.from} max={custom.to} onChange={(e) => e.target.value && setCustom((c) => ({ ...c, from: e.target.value }))} />
            </label>
          )}
          {(preset === "custom" || preset === "asof") && (
            <label className="flex flex-col gap-1">
              <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">{preset === "asof" ? "As of" : "To"}</span>
              <input id="acct-to" name="to" type="date" className={inputClass} value={custom.to} onChange={(e) => e.target.value && setCustom((c) => ({ ...c, to: e.target.value }))} />
            </label>
          )}
          <label className="flex items-center gap-2 h-9 cursor-pointer select-none">
            <input id="acct-hide-zero" name="hideZero" type="checkbox" className="accent-foreground" checked={hideZero} onChange={(e) => setHideZero(e.target.checked)} />
            <span>Hide zero balances</span>
          </label>
          <label className="flex items-center gap-2 h-9 cursor-pointer select-none">
            <input id="acct-include-inactive" name="includeInactive" type="checkbox" className="accent-foreground" checked={includeInactive} onChange={(e) => setIncludeInactive(e.target.checked)} />
            <span>Show inactive</span>
          </label>
          <label className="flex items-center gap-2 h-9 cursor-pointer select-none">
            <input id="acct-flagged-only" name="flaggedOnly" type="checkbox" className="accent-foreground" checked={flaggedOnly} onChange={(e) => setFlaggedOnly(e.target.checked)} />
            <span>Flagged only</span>
          </label>
          <label className="flex items-center gap-2 h-9 cursor-pointer select-none">
            <input id="acct-unclassified-only" name="unclassifiedOnly" type="checkbox" className="accent-foreground" checked={unclassifiedOnly} onChange={(e) => setUnclassifiedOnly(e.target.checked)} />
            <span>Unclassified</span>
          </label>
          {collapsed.size > 0 && <Button type="button" variant="outline" size="sm" className="h-9 rounded-none font-mono text-xs" onClick={() => setCollapsed(new Set())}>Expand all</Button>}
        </form>

        {totals && (
          <div role="status" className={`flex flex-wrap items-center gap-4 p-3.5 text-sm ${balanced ? cardSurfaceClass : alertBannerClass}`}>
            <span className="font-mono text-xs text-muted-foreground">{dayLabel(range.from)} – {dayLabel(range.to)}</span>
            <span>Total debits <strong className="font-mono tabular-nums ml-1">{money(totals.debitMinor)}</strong></span>
            <span>Total credits <strong className="font-mono tabular-nums ml-1">{money(totals.creditMinor)}</strong></span>
            {balanced ? <Badge variant="outline" className={positiveBadgeClass}>Debits equal credits</Badge> : (
              <>
                <Badge variant="destructive" className="rounded-none font-mono text-[11px]">Out by {money(totals.debitMinor - totals.creditMinor)}</Badge>
                <Link className="underline text-xs font-mono" href="/finance/accounting/statements/tb">Inspect in Trial Balance →</Link>
              </>
            )}
          </div>
        )}

        {loading && !data ? (
          <div className="space-y-2"><Skeleton className="h-10 w-full rounded-none" /><Skeleton className="h-10 w-full rounded-none" /><Skeleton className="h-10 w-full rounded-none" /></div>
        ) : error ? (
          <p role="alert" className={alertBannerClass}>{error}</p>
        ) : sections.length === 0 ? (
          <p className={`${cardSurfaceClass} border-dashed p-10 text-center text-sm text-muted-foreground`}>No accounts match these filters.</p>
        ) : (
          <div className={`${cardSurfaceClass} overflow-x-auto ${loading ? "opacity-65 transition-opacity" : ""}`}>
            <table className="w-full text-sm border-collapse">
              <thead className="bg-muted/70 border-b border-border font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                <tr>
                  <th scope="col" className="px-3 py-2.5 text-left font-normal">Account</th>
                  <th scope="col" className="px-3 py-2.5 text-left font-normal">Class</th>
                  <th scope="col" className="px-3 py-2.5 text-right font-normal">Opening</th>
                  <th scope="col" className="px-3 py-2.5 text-right font-normal">Debits</th>
                  <th scope="col" className="px-3 py-2.5 text-right font-normal">Credits</th>
                  <th scope="col" className="px-3 py-2.5 text-right font-normal">Closing</th>
                  <th scope="col" className="px-3 py-2.5 text-left font-normal">Last activity</th>
                </tr>
              </thead>
              <tbody>
                {sections.map((s) => {
                  const open = !collapsed.has(s.key);
                  return [
                    <tr key={s.key} className="border-t border-border bg-muted font-semibold">
                      <th scope="row" className="px-3 py-2 text-left">
                        <button type="button" className="flex items-center gap-1.5" aria-expanded={open} onClick={() => toggle(s.key)}>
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

      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className="sm:max-w-md rounded-none">
          <DialogHeader>
            <DialogTitle>Create New Account</DialogTitle>
            <DialogDescription>Enter a name to get a suggested account class, or choose a type yourself.</DialogDescription>
          </DialogHeader>
          <form onSubmit={createAccount} className="space-y-4">
            <NewAccountFields value={draftAccount} onChange={setDraftAccount} />
            {addError && <p role="alert" className={alertBannerClass}>{addError}</p>}
            <DialogFooter className="gap-2">
              <Button type="button" variant="outline" onClick={() => setAddOpen(false)} className="rounded-none">Cancel</Button>
              <Button type="submit" disabled={savingAccount} className="rounded-none">
                {savingAccount ? "Creating..." : "Create account"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </DashboardLayout>
  );
}
