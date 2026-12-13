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
import { Button } from "@/components/ui/button";
import { getAccountClass } from "@/lib/accounting/classes/registry";
import {
  alertBannerClass,
  cardSurfaceClass,
  inputClass,
  money,
  selectClass,
  today,
  warningBannerClass,
} from "@/components/finance/statements/shared";

/**
 * COA-08a opening balances (PRD §67.5 flow 1, owner decisions D16.8–D16.10): go-live date, trial-balance upload mapped
 * with a confidence and reason per row (below 0.9 highlighted), a grid of posting accounts with Dr/Cr, group subtotals
 * and a live difference bar, party breakdowns for receivables/payables, the 1 April retained-earnings confirmation,
 * and Post (one OPENING journal; posting again makes a new version until the first year-end close).
 */
type Acct = { id: string; code: string; name: string; accountClass: string | null; element: string | null; isPosting: boolean; isActive: boolean };
type Party = { partyId: string; ref?: string; dueDate?: string; amountMinor: number };
type Cell = { debit: string; credit: string; parties: Party[] };
type Mapped = { line: number; code: string | null; name: string; debitMinor: number; creditMinor: number; accountId: string | null; confidence: number; reason: string };
type Issue = { code: string; message: string; accountId?: string; gapMinor?: number };
type Evaluation = { debitMinor: number; creditMinor: number; differenceMinor: number; issues: Issue[]; nominalProposal: null | { amountMinor: number; targets: Array<{ code: string; name: string; amountMinor: number }> } };

const ELEMENTS: Array<[string, string]> = [
  ["ASSET", "Assets"],
  ["LIABILITY", "Liabilities"],
  ["EQUITY", "Equity"],
  ["INCOME", "Income"],
  ["EXPENSE", "Expenses"],
  ["OTHER", "Other / Unclassified"],
];
const elementOf = (a: Acct) => {
  const e = String(a.element ?? "").toUpperCase();
  return ELEMENTS.some(([k]) => k === e) ? e : "OTHER";
};
const toMinor = (s: string) => Math.round((Number(String(s).replace(/,/g, "")) || 0) * 100);
const toText = (minor: number) => (minor ? (minor / 100).toFixed(2) : "");
const fyStartDay = () => {
  const d = today();
  const y = Number(d.slice(0, 4));
  return `${Number(d.slice(5, 7)) >= 4 ? y : y - 1}-04-01`;
};
const partyTypeOf = (a: Acct) => (a.accountClass ? getAccountClass(a.accountClass)?.partyType ?? null : null);

export default function OpeningBalancesPage() {
  const { data: session } = useSession();
  const [accounts, setAccounts] = useState<Acct[]>([]);
  const [goLive, setGoLive] = useState(fyStartDay());
  const [grid, setGrid] = useState<Record<string, Cell>>({});
  const [mapped, setMapped] = useState<Mapped[]>([]);
  const [confirmNominal, setConfirmNominal] = useState(false);
  const [evaluation, setEvaluation] = useState<Evaluation | null>(null);
  const [status, setStatus] = useState<{ locked: boolean; current: { version: number; name: string } | null } | null>(null);
  const [parties, setParties] = useState<Record<string, Array<{ id: string; name: string }>>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [openParty, setOpenParty] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [acc, st] = await Promise.all([
      fetch("/api/finance/accounting/accounts/balances?range=all").then((r) => r.json()),
      fetch("/api/finance/opening-balances").then((r) => r.json()),
    ]);
    setAccounts((acc.accounts ?? []).filter((a: Acct) => a.isPosting !== false && a.isActive !== false && !["suspense", "opening_difference"].includes(a.accountClass ?? "")));
    setStatus(st);
    if (st.goLiveDate) setGoLive(st.goLiveDate);
    if (st.current) {
      const g: Record<string, Cell> = {};
      for (const l of st.current.lines) g[l.accountId] = { debit: toText(l.debitMinor), credit: toText(l.creditMinor), parties: (l.parties ?? []).map((p: Party) => ({ ...p })) };
      setGrid(g);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const lines = useMemo(() => Object.entries(grid)
    .map(([accountId, c]) => ({ accountId, debitMinor: toMinor(c.debit), creditMinor: toMinor(c.credit), ...(c.parties.length ? { parties: c.parties } : {}) }))
    .filter((l) => l.debitMinor || l.creditMinor || l.parties), [grid]);
  const totals = useMemo(() => {
    const out = { debit: 0, credit: 0, groups: {} as Record<string, { debit: number; credit: number }> };
    for (const a of accounts) {
      const c = grid[a.id];
      if (!c) continue;
      const g = (out.groups[a.element ?? "OTHER"] ??= { debit: 0, credit: 0 });
      g.debit += toMinor(c.debit);
      g.credit += toMinor(c.credit);
      out.debit += toMinor(c.debit);
      out.credit += toMinor(c.credit);
    }
    return out;
  }, [accounts, grid]);

  const setCell = (id: string, patch: Partial<Cell>) => setGrid((g) => ({ ...g, [id]: { debit: "", credit: "", parties: [], ...g[id], ...patch } }));
  const body = () => ({ goLiveDate: goLive, lines, confirmNominalToRetained: confirmNominal });

  const check = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch("/api/finance/opening-balances/draft", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body()) });
      const b = await res.json();
      if (res.ok) {
        setEvaluation(b.evaluation);
        const count = b.evaluation?.issues?.length ?? 0;
        if (count > 0) setMessage(`Check found ${count} issue${count === 1 ? "" : "s"} to resolve.`);
        else if (lines.length === 0) setMessage("No opening balances entered yet.");
        else setMessage("Check passed: balanced with no issues.");
      } else {
        setMessage(b.error ?? "Check failed.");
      }
    } finally {
      setBusy(false);
    }
  };

  const upload = async (file: File) => {
    setBusy(true);
    setMessage(null);
    try {
      const form = new FormData();
      form.set("goLiveDate", goLive);
      form.set("file", file);
      const res = await fetch("/api/finance/opening-balances/draft", { method: "POST", body: form });
      const b = await res.json();
      if (!res.ok) return setMessage(b.error ?? "The file could not be read.");
      setMapped(b.mapping.rows);
      const g: Record<string, Cell> = {};
      for (const l of b.lines) g[l.accountId] = { debit: toText(l.debitMinor), credit: toText(l.creditMinor), parties: [] };
      setGrid(g);
      setEvaluation(b.evaluation);
      setMessage(`${b.mapping.rows.length} lines read; ${Math.round(b.mapping.confidentShare * 100)}% mapped with confidence 0.9 or more.`);
    } finally {
      setBusy(false);
    }
  };

  /** Moving an uploaded line to another account moves its amount in the grid. */
  const remap = (row: Mapped, accountId: string) => {
    const net = row.debitMinor - row.creditMinor;
    setGrid((g) => {
      const next = { ...g };
      const add = (id: string | null, sign: number) => {
        if (!id) return;
        const c = next[id] ?? { debit: "", credit: "", parties: [] };
        const value = toMinor(c.debit) - toMinor(c.credit) + sign * net;
        next[id] = { ...c, debit: toText(Math.max(value, 0)), credit: toText(Math.max(-value, 0)) };
      };
      add(row.accountId, -1);
      add(accountId || null, 1);
      return next;
    });
    setMapped((m) => m.map((x) => (x === row ? { ...x, accountId: accountId || null, confidence: 1, reason: "Chosen by you." } : x)));
  };

  const loadParties = async (type: string) => {
    if (parties[type]) return;
    const r = await fetch(`/api/finance/opening-balances/parties?type=${type}`).then((x) => x.json());
    setParties((p) => ({ ...p, [type]: r.parties ?? [] }));
  };

  const post = async () => {
    if (!window.confirm(status?.current ? `Post a new version? Version ${status.current.version} is reversed and kept on record.` : "Post the opening balances?")) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch("/api/finance/opening-balances/post", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body()) });
      const b = await res.json();
      if (!res.ok) {
        if (b.issues) setEvaluation((e) => (e ? { ...e, issues: b.issues } : e));
        return setMessage(b.error ?? "Posting failed.");
      }
      setMessage(`Posted ${b.name} (version ${b.version}).`);
      await load();
    } finally {
      setBusy(false);
    }
  };

  const difference = totals.debit - totals.credit;
  const issuesFor = (id: string) => (evaluation?.issues ?? []).filter((i) => i.accountId === id);
  return (
    <DashboardLayout
      sidebarSections={financeSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Finance"
      pageName="Opening balances"
      breadcrumbs={[{ label: "Finance", href: "/finance/summary" }, { label: "Accounting" }, { label: "Accounts", href: "/finance/accounting/accounts" }, { label: "Opening balances" }]}
      userName={session?.user?.name ?? "User"}
      userEmail={session?.user?.email ?? ""}
      userRole={(session?.user as any)?.role ?? "finance"}
      onSignOut={() => signOut({ callbackUrl: "/auth/finance" })}
      onRefresh={load}
    >
      <div className="p-4 sm:p-6 lg:p-8 space-y-5 min-w-0 max-w-full font-sans">
        <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
          <div>
            <div className={PAGE_EYEBROW_CLASS}>Finance · Cut-over Journal</div>
            <h1 className={PAGE_TITLE_CLASS}>Opening balances</h1>
            <p className={PAGE_SUBTITLE_CLASS}>
              Balances on the go-live date, posted once as an opening journal.{" "}
              {status?.current ? `Version ${status.current.version} (${status.current.name}) is in force.` : "Nothing posted yet."}{" "}
              {status?.locked ? "A year has been closed, so this is locked; use Adjust balance on an account." : ""}
            </p>
          </div>
          <DashboardActionGroup count={3}>
            <Button asChild size="sm" variant="outline" className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <Link href="/finance/accounting/accounts">Back to Accounts</Link>
            </Button>
            <Button size="sm" variant="outline" className={DASHBOARD_ACTION_BUTTON_CLASS} onClick={check} disabled={busy}>Check</Button>
            <Button size="sm" className={`${DASHBOARD_ACTION_BUTTON_CLASS} bg-foreground text-background hover:bg-foreground/90 disabled:opacity-40`} onClick={post} disabled={busy || status?.locked || lines.length === 0}>
              Post opening balances
            </Button>
          </DashboardActionGroup>
        </div>

        <form className={`${cardSurfaceClass} p-3.5 sm:p-4 flex flex-wrap items-end gap-4 text-sm`} aria-label="Opening balances setup" onSubmit={(e) => e.preventDefault()}>
          <label className="flex flex-col gap-1">
            <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">Go-live date</span>
            <input id="ob-golive" name="goLiveDate" type="date" className={inputClass} value={goLive} onChange={(e) => e.target.value && setGoLive(e.target.value)} />
          </label>
          <div className="flex flex-col gap-1">
            <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">Last year&apos;s trial balance (.xlsx / .csv)</span>
            <label htmlFor="ob-file" className={`inline-flex h-9 items-center gap-2 border border-border bg-background px-3 font-mono text-xs text-foreground transition-colors ${busy ? "opacity-50 cursor-not-allowed" : "cursor-pointer hover:bg-muted"}`}>
              <span>Choose .xlsx / .csv file</span>
              <input id="ob-file" name="file" type="file" className="sr-only" accept=".xlsx,.csv" disabled={busy} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) upload(f); }} />
            </label>
          </div>
        </form>

        <div role="status" className={`flex flex-wrap items-center gap-4 p-3.5 text-sm ${difference ? warningBannerClass : cardSurfaceClass}`}>
          <span>Debits <strong className="font-mono tabular-nums ml-1">{money(totals.debit)}</strong></span>
          <span>Credits <strong className="font-mono tabular-nums ml-1">{money(totals.credit)}</strong></span>
          <span className="font-medium">{difference ? `Difference ${money(difference)}: posts to Opening balance difference (999920) and blocks the first close` : "Balanced"}</span>
        </div>
        {message && <p role="status" className="font-mono text-xs text-muted-foreground">{message}</p>}

        {evaluation?.nominalProposal && (
          <label className={`${cardSurfaceClass} flex items-start gap-2.5 p-3.5 text-sm cursor-pointer`}>
            <input type="checkbox" className="mt-1 accent-foreground" checked={confirmNominal} onChange={(e) => setConfirmNominal(e.target.checked)} />
            <span>
              Go-live is 1 April, so income and expense balances move to{" "}
              {evaluation.nominalProposal.targets.map((t) => `${t.code} ${t.name} (${money(-t.amountMinor)})`).join(", ")}. Confirm this proposed line.
            </span>
          </label>
        )}
        {evaluation && evaluation.issues.filter((i) => !i.accountId).length > 0 && (
          <ul className={`${alertBannerClass} list-disc pl-6 space-y-1`}>
            {evaluation.issues.filter((i) => !i.accountId).map((i) => <li key={i.code}>{i.message}</li>)}
          </ul>
        )}

        {mapped.length > 0 && (
          <section aria-label="Uploaded lines" className={`${cardSurfaceClass} overflow-x-auto`}>
            <div className="px-4 py-3 border-b border-border flex items-center justify-between">
              <h2 className="text-base font-medium">Uploaded lines</h2>
            </div>
            <table className="w-full text-sm">
              <thead className="bg-muted/50 border-b border-border font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                <tr><th className="px-3 py-2 text-left font-normal">Line</th><th className="px-3 py-2 text-left font-normal">Old ledger</th><th className="px-3 py-2 text-right font-normal">Amount</th><th className="px-3 py-2 text-left font-normal">Account</th><th className="px-3 py-2 text-right font-normal">Confidence</th><th className="px-3 py-2 text-left font-normal">Why</th></tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {mapped.map((m) => (
                  <tr key={m.line} className={!m.accountId || m.confidence < 0.9 ? "bg-(--warning)/10" : ""}>
                    <td className="px-3 py-2 font-mono text-xs">{m.line}</td>
                    <td className="px-3 py-2">{m.code ? <span className="font-mono text-xs text-muted-foreground mr-1">{m.code}</span> : null}{m.name}</td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums">{money(m.debitMinor - m.creditMinor)}</td>
                    <td className="px-3 py-2">
                      <select className={selectClass} value={m.accountId ?? ""} onChange={(e) => remap(m, e.target.value)} aria-label={`Account for ${m.name}`}>
                        <option value="">Not placed</option>
                        {accounts.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
                      </select>
                    </td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums">{m.confidence.toFixed(2)}</td>
                    <td className="px-3 py-2 text-xs text-muted-foreground">{m.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}

        {ELEMENTS.map(([el, label]) => {
          const rows = accounts.filter((a) => elementOf(a) === el);
          if (!rows.length) return null;
          const g = totals.groups[el] ?? { debit: 0, credit: 0 };
          return (
            <section key={el} aria-label={label} className={`${cardSurfaceClass} overflow-x-auto`}>
              <div className="px-4 py-3 border-b border-border bg-muted/40 flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-base font-medium">{label}</h2>
                <span className="font-mono text-xs text-muted-foreground">Dr {money(g.debit)} · Cr {money(g.credit)}</span>
              </div>
              <table className="w-full text-sm">
                <thead className="border-b border-border font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                  <tr><th className="px-3 py-2 text-left font-normal">Account</th><th className="px-3 py-2 text-right font-normal">Debit (₹)</th><th className="px-3 py-2 text-right font-normal">Credit (₹)</th><th /></tr>
                </thead>
                <tbody className="divide-y divide-border/60">
                  {rows.map((a) => {
                    const c = grid[a.id] ?? { debit: "", credit: "", parties: [] };
                    const pt = partyTypeOf(a);
                    const problems = issuesFor(a.id);
                    return (
                      <tr key={a.id} className={`align-top ${problems.length ? "bg-(--negative)/10" : "hover:bg-muted/20"}`}>
                        <td className="px-3 py-2">
                          <span className="font-mono text-xs text-muted-foreground mr-1.5">{a.code}</span>{" "}{a.name}
                          {problems.map((p) => <div key={p.code} className="text-xs text-(--negative-text) mt-0.5">{p.message}</div>)}
                          {pt && openParty === a.id && (
                            <div className="mt-2 space-y-1.5">
                              {c.parties.map((p, i) => (
                                <div key={i} className="flex flex-wrap gap-1.5">
                                  <select className={selectClass} value={p.partyId} aria-label={`${pt} ${i + 1}`}
                                    onChange={(e) => setCell(a.id, { parties: c.parties.map((x, k) => (k === i ? { ...x, partyId: e.target.value } : x)) })}>
                                    <option value="">Pick a {pt}</option>
                                    {(parties[pt] ?? []).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                                  </select>
                                  <input className={inputClass} placeholder="Invoice / bill no." value={p.ref ?? ""} onChange={(e) => setCell(a.id, { parties: c.parties.map((x, k) => (k === i ? { ...x, ref: e.target.value } : x)) })} />
                                  <input type="date" className={inputClass} aria-label="Due date" value={p.dueDate ?? ""} onChange={(e) => setCell(a.id, { parties: c.parties.map((x, k) => (k === i ? { ...x, dueDate: e.target.value } : x)) })} />
                                  <input className={`${inputClass} text-right`} aria-label="Amount, debit positive" value={toText(p.amountMinor)} onChange={(e) => setCell(a.id, { parties: c.parties.map((x, k) => (k === i ? { ...x, amountMinor: toMinor(e.target.value) } : x)) })} />
                                </div>
                              ))}
                              <Button size="sm" variant="outline" className="rounded-none font-mono text-xs" onClick={() => setCell(a.id, { parties: [...c.parties, { partyId: "", amountMinor: 0 }] })}>Add {pt}</Button>
                              <div className="font-mono text-xs text-muted-foreground">Breakdown {money(c.parties.reduce((s, p) => s + p.amountMinor, 0))} of {money(toMinor(c.debit) - toMinor(c.credit))} (debit positive)</div>
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-1.5 text-right"><input name={`ob-dr-${a.id}`} className={`${inputClass} w-32 text-right`} aria-label={`Debit ${a.name}`} value={c.debit} onChange={(e) => setCell(a.id, { debit: e.target.value, credit: e.target.value ? "" : c.credit })} /></td>
                        <td className="px-3 py-1.5 text-right"><input name={`ob-cr-${a.id}`} className={`${inputClass} w-32 text-right`} aria-label={`Credit ${a.name}`} value={c.credit} onChange={(e) => setCell(a.id, { credit: e.target.value, debit: e.target.value ? "" : c.debit })} /></td>
                        <td className="px-3 py-1.5 text-right">{pt && <Button size="sm" variant="ghost" className="rounded-none font-mono text-xs" onClick={() => { setOpenParty(openParty === a.id ? null : a.id); loadParties(pt); }}>By {pt}</Button>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </section>
          );
        })}
      </div>
    </DashboardLayout>
  );
}
