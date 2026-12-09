"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useSession, signOut } from "next-auth/react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { Button } from "@/components/ui/button";
import { getAccountClass } from "@/lib/accounting/classes/registry";
import { inputClass, money, selectClass, today } from "@/components/finance/statements/shared";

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

const ELEMENTS: Array<[string, string]> = [["ASSET", "Assets"], ["LIABILITY", "Liabilities"], ["EQUITY", "Equity"], ["INCOME", "Income"], ["EXPENSE", "Expenses"]];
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
    const res = await fetch("/api/finance/opening-balances/draft", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body()) });
    const b = await res.json();
    if (res.ok) setEvaluation(b.evaluation);
    else setMessage(b.error ?? "Check failed.");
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
      <div className="p-4 sm:p-6 lg:p-8 space-y-4 min-w-0 max-w-full">
        <div>
          <h1 className="font-sans text-3xl sm:text-4xl font-normal leading-tight tracking-[-0.04em] text-foreground">Opening balances</h1>
          <p className="text-xs sm:text-sm text-muted-foreground">
            Balances on the go-live date, posted once as an opening journal.{" "}
            {status?.current ? `Version ${status.current.version} (${status.current.name}) is in force.` : "Nothing posted yet."}{" "}
            {status?.locked ? "A year has been closed, so this is locked; use Adjust balance on an account." : ""}
          </p>
        </div>

        <div className="flex flex-wrap items-end gap-3 text-sm">
          <label className="flex flex-col gap-1">Go-live date
            <input type="date" className={inputClass} value={goLive} onChange={(e) => e.target.value && setGoLive(e.target.value)} />
          </label>
          <label className="flex flex-col gap-1">Last year&apos;s trial balance (Excel or CSV)
            <input type="file" accept=".xlsx,.csv" disabled={busy} onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} />
          </label>
          <Button size="sm" variant="outline" onClick={check} disabled={busy}>Check</Button>
          <Button size="sm" onClick={post} disabled={busy || status?.locked}>Post opening balances</Button>
          <Link href="/finance/accounting/accounts" className="text-muted-foreground underline">Back to Accounts</Link>
        </div>

        <div role="status" className={`flex flex-wrap gap-4 rounded-md border p-3 text-sm ${difference ? "border-amber-300 bg-amber-50" : ""}`}>
          <span>Debits {money(totals.debit)}</span>
          <span>Credits {money(totals.credit)}</span>
          <span className="font-medium">{difference ? `Difference ${money(difference)}: posts to Opening balance difference (999920) and blocks the first close` : "Balanced"}</span>
        </div>
        {message && <p role="status" className="text-sm text-muted-foreground">{message}</p>}

        {evaluation?.nominalProposal && (
          <label className="flex items-start gap-2 rounded-md border p-3 text-sm">
            <input type="checkbox" checked={confirmNominal} onChange={(e) => setConfirmNominal(e.target.checked)} />
            <span>
              Go-live is 1 April, so income and expense balances move to{" "}
              {evaluation.nominalProposal.targets.map((t) => `${t.code} ${t.name} (${money(-t.amountMinor)})`).join(", ")}. Confirm this proposed line.
            </span>
          </label>
        )}
        {evaluation && evaluation.issues.filter((i) => !i.accountId).length > 0 && (
          <ul className="list-disc pl-5 text-sm text-destructive">
            {evaluation.issues.filter((i) => !i.accountId).map((i) => <li key={i.code}>{i.message}</li>)}
          </ul>
        )}

        {mapped.length > 0 && (
          <section aria-label="Uploaded lines" className="space-y-1">
            <h2 className="text-lg">Uploaded lines</h2>
            <table className="w-full text-sm">
              <thead><tr className="text-left text-muted-foreground"><th>Line</th><th>Old ledger</th><th className="text-right">Amount</th><th>Account</th><th>Confidence</th><th>Why</th></tr></thead>
              <tbody>
                {mapped.map((m) => (
                  <tr key={m.line} className={`border-t ${!m.accountId || m.confidence < 0.9 ? "bg-amber-50" : ""}`}>
                    <td>{m.line}</td>
                    <td>{m.code ? `${m.code} ` : ""}{m.name}</td>
                    <td className="text-right tabular-nums">{money(m.debitMinor - m.creditMinor)}</td>
                    <td>
                      <select className={selectClass} value={m.accountId ?? ""} onChange={(e) => remap(m, e.target.value)} aria-label={`Account for ${m.name}`}>
                        <option value="">Not placed</option>
                        {accounts.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
                      </select>
                    </td>
                    <td className="tabular-nums">{m.confidence.toFixed(2)}</td>
                    <td className="text-muted-foreground">{m.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}

        {ELEMENTS.map(([el, label]) => {
          const rows = accounts.filter((a) => a.element === el);
          if (!rows.length) return null;
          const g = totals.groups[el] ?? { debit: 0, credit: 0 };
          return (
            <section key={el} aria-label={label}>
              <h2 className="text-lg">{label} <span className="text-sm text-muted-foreground">Dr {money(g.debit)} · Cr {money(g.credit)}</span></h2>
              <table className="w-full text-sm">
                <thead><tr className="text-left text-muted-foreground"><th>Account</th><th className="text-right">Debit (₹)</th><th className="text-right">Credit (₹)</th><th /></tr></thead>
                <tbody>
                  {rows.map((a) => {
                    const c = grid[a.id] ?? { debit: "", credit: "", parties: [] };
                    const pt = partyTypeOf(a);
                    const problems = issuesFor(a.id);
                    return (
                      <tr key={a.id} className={`border-t align-top ${problems.length ? "bg-red-50" : ""}`}>
                        <td>
                          {a.code} {a.name}
                          {problems.map((p) => <div key={p.code} className="text-xs text-destructive">{p.message}</div>)}
                          {pt && openParty === a.id && (
                            <div className="mt-1 space-y-1">
                              {c.parties.map((p, i) => (
                                <div key={i} className="flex flex-wrap gap-1">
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
                              <Button size="sm" variant="outline" onClick={() => setCell(a.id, { parties: [...c.parties, { partyId: "", amountMinor: 0 }] })}>Add {pt}</Button>
                              <div className="text-xs text-muted-foreground">Breakdown {money(c.parties.reduce((s, p) => s + p.amountMinor, 0))} of {money(toMinor(c.debit) - toMinor(c.credit))} (debit positive)</div>
                            </div>
                          )}
                        </td>
                        <td><input className={`${inputClass} w-32 text-right`} aria-label={`Debit ${a.name}`} value={c.debit} onChange={(e) => setCell(a.id, { debit: e.target.value, credit: e.target.value ? "" : c.credit })} /></td>
                        <td><input className={`${inputClass} w-32 text-right`} aria-label={`Credit ${a.name}`} value={c.credit} onChange={(e) => setCell(a.id, { credit: e.target.value, debit: e.target.value ? "" : c.debit })} /></td>
                        <td>{pt && <Button size="sm" variant="ghost" onClick={() => { setOpenParty(openParty === a.id ? null : a.id); loadParties(pt); }}>By {pt}</Button>}</td>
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
