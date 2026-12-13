"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { alertBannerClass, cardSurfaceClass, drCr, inputClass, money, selectClass, today } from "@/components/finance/statements/shared";

type Props = { accountId: string; partyType: "customer" | "vendor" | "employee" | null; onDone: () => void; onClose: () => void };

/** Rupees and a Dr/Cr side → debit-positive paise. */
const toDebitMinor = (rupees: string, sideDr: boolean) => {
  const n = Math.round(Number(rupees.replace(/,/g, "")) * 100);
  return Number.isFinite(n) ? (sideDr ? n : -n) : NaN;
};

/**
 * COA-09 (PRD §67.5 flow 2): "Adjust balance" on an account page. The user gives the balance it should be or the
 * change, and a reason; Preview drafts the journal (counter-account suggestion, statement effect, approval) and
 * Confirm posts it, or saves it for another user's approval.
 */
export function AdjustBalancePanel({ accountId, partyType, onDone, onClose }: Props) {
  const [mode, setMode] = useState<"target" | "delta">("target");
  const [amount, setAmount] = useState("");
  const [sideDr, setSideDr] = useState(true);
  const [date, setDate] = useState(today());
  const [reason, setReason] = useState("");
  const [partyId, setPartyId] = useState("");
  const [parties, setParties] = useState<Array<{ id: string; name: string }>>([]);
  const [counterAccountId, setCounter] = useState("");
  const [plan, setPlan] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<any>(null);

  useEffect(() => {
    if (!partyType) return;
    fetch(`/api/finance/opening-balances/parties?type=${partyType}`)
      .then((r) => (r.ok ? r.json() : { parties: [] }))
      .then((b) => setParties(b.parties ?? []))
      .catch(() => setParties([]));
  }, [partyType]);

  const body = (counter = counterAccountId) => {
    const minor = toDebitMinor(amount, sideDr);
    return {
      ...(mode === "target" ? { targetMinor: minor } : { deltaMinor: minor }),
      reason, date,
      ...(partyId ? { partyId } : {}),
      ...(counter ? { counterAccountId: counter } : {}),
    };
  };

  const send = async (preview: boolean, counter = counterAccountId) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/finance/accounts/${accountId}/adjust`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body(counter), preview }),
      });
      const b = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError([b.error || `The request failed (${res.status}).`, ...(b.issues ?? []).map((i: any) => i.message)].join(" "));
        if (b.link) setPlan({ link: b.link });
        return;
      }
      if (preview) {
        setPlan(b);
        if (!counterAccountId && b.counter) setCounter(b.counter.accountId);
      } else {
        setDone(b);
        onDone();
      }
    } catch {
      setError("Could not reach the server.");
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <section aria-label="Adjust balance" className={`${cardSurfaceClass} p-4 space-y-2 text-sm font-sans`}>
        <p role="status">
          {done.approvalRequired
            ? <>Saved as draft journal {done.name} for approval: another user approves it on the vouchers page. {done.approvalReasons?.join(" ")}</>
            : <>Posted journal {done.name}. New balance <span className="font-mono tabular-nums">{drCr(done.targetMinor)}</span>.</>}
        </p>
        <Button size="sm" variant="outline" className="rounded-none font-mono text-xs" onClick={onClose}>Close</Button>
      </section>
    );
  }

  return (
    <section aria-label="Adjust balance" className={`${cardSurfaceClass} p-4 space-y-3 text-sm font-sans`}>
      <h2 className="text-base font-medium">Adjust balance</h2>
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); send(true); }}>
        <label className="flex flex-col gap-1">Enter
          <select id="adj-mode" name="mode" className={selectClass} value={mode} onChange={(e) => { setMode(e.target.value as "target" | "delta"); setPlan(null); }}>
            <option value="target">The balance it should be</option>
            <option value="delta">The amount to change</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">Amount (₹)
          <input id="adj-amount" name="amount" className={inputClass} inputMode="decimal" required value={amount} onChange={(e) => { setAmount(e.target.value); setPlan(null); }} />
        </label>
        <label className="flex flex-col gap-1">Side
          <select id="adj-side" name="side" className={selectClass} value={sideDr ? "Dr" : "Cr"} onChange={(e) => { setSideDr(e.target.value === "Dr"); setPlan(null); }}>
            <option value="Dr">Dr</option>
            <option value="Cr">Cr</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">Date
          <input id="adj-date" name="date" type="date" className={inputClass} value={date} onChange={(e) => { if (e.target.value) { setDate(e.target.value); setPlan(null); } }} />
        </label>
        {partyType && (
          <label className="flex flex-col gap-1 capitalize">{partyType}
            <select id="adj-party" name="partyId" className={selectClass} required value={partyId} onChange={(e) => { setPartyId(e.target.value); setPlan(null); }}>
              <option value="">Pick one</option>
              {parties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
        )}
        <label className="flex min-w-[16rem] flex-1 flex-col gap-1">Reason
          <input id="adj-reason" name="reason" className={inputClass} required maxLength={300} value={reason} onChange={(e) => { setReason(e.target.value); setPlan(null); }} />
        </label>
        <Button type="submit" size="sm" variant="outline" className="rounded-none font-mono text-xs" disabled={busy}>{busy ? "Working…" : "Preview"}</Button>
        <Button type="button" size="sm" variant="outline" className="rounded-none font-mono text-xs" onClick={onClose}>Cancel</Button>
      </form>
      {partyType && <p className="text-xs text-muted-foreground">This account is adjusted per {partyType}, never in total.</p>}
      {error && <p role="alert" className={alertBannerClass}>{error}</p>}
      {plan?.link && <p><Link className="underline" href={plan.link.href}>Open {plan.link.label}</Link></p>}
      {plan?.account && (
        <div className="space-y-2">
          <p>
            Now {drCr(plan.currentMinor)} → after {drCr(plan.targetMinor)} (change {plan.deltaMinor > 0 ? "Dr" : "Cr"} {money(Math.abs(plan.deltaMinor))})
            {plan.party && <> for {plan.party.name}</>}
          </p>
          <label className="flex flex-col gap-1 max-w-md">Counter-account
            <select id="adj-counter" name="counterAccountId" className={selectClass} value={counterAccountId} onChange={(e) => { setCounter(e.target.value); send(true, e.target.value); }}>
              {plan.suggestions.map((s: any) => <option key={s.accountId} value={s.accountId}>{s.code} {s.name}</option>)}
            </select>
          </label>
          <ul className="text-xs text-muted-foreground list-disc pl-5">
            {plan.suggestions.map((s: any) => <li key={s.accountId}>{s.code} {s.name}: {s.reason}</li>)}
          </ul>
          <table className="w-full text-xs">
            <caption className="text-left text-muted-foreground">Effect on the statements</caption>
            <thead><tr><th className="text-left">Account</th><th className="text-left">Statement line</th><th className="text-right">Debit</th><th className="text-right">Credit</th></tr></thead>
            <tbody>
              {plan.effect.map((e: any) => (
                <tr key={e.accountId}>
                  <td>{e.code} {e.name}</td>
                  <td>{e.statementLine ?? "—"}</td>
                  <td className="text-right tabular-nums">{e.debitMinor > 0 ? money(e.debitMinor) : ""}</td>
                  <td className="text-right tabular-nums">{e.debitMinor < 0 ? money(-e.debitMinor) : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p>Profit for the period changes by <strong className="tabular-nums">{money(plan.profitMinor)}</strong>.</p>
          {plan.approval.required && (
            <p><Badge variant="outline">Needs approval</Badge> {plan.approval.reasons.join(" ")}</p>
          )}
          {plan.issues.length > 0 && <ul role="alert" className="text-destructive list-disc pl-5">{plan.issues.map((i: any) => <li key={i.code}>{i.message}</li>)}</ul>}
          <Button size="sm" className="rounded-none font-mono text-xs" disabled={busy || plan.issues.length > 0} onClick={() => send(false)}>
            {plan.approval.required ? "Save for approval" : "Post adjustment"}
          </Button>
        </div>
      )}
    </section>
  );
}
