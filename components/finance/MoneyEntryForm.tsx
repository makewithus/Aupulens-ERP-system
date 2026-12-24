"use client";

import { useEffect, useId, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { SelectSearchAdd } from "@/components/dashboard/SelectSearchAdd";
import { LedgerDrawer } from "@/components/patterns/LedgerDrawer";
import { alertBannerClass, cardSurfaceClass, dayLabel, drCr, infoBannerClass, inputClass, money, selectClass, today, warningBannerClass } from "@/components/finance/statements/shared";
import { getAccountClass, isAccountClassId } from "@/lib/accounting/classes/registry";
import { invalidateCache } from "@/lib/api/cachedFetch";
import { linePartyType } from "@/lib/finance/journalForm";
import { ENTRY_KINDS, typedMinor, type EntryKind, type MoneyKind, type MoneyParty, type MoneyPrefill, type MoneyPreview } from "@/lib/finance/moneyEntryForm";
import { paymentRateProblem } from "@/lib/sales/paymentForm";
import { useAccountingCurrencyStore } from "@/store/useAccountingCurrencyStore";

/** JRN-05: the four choices of the New screen. */
export function EntryKindTabs({ kind, onChange }: { kind: EntryKind; onChange: (kind: EntryKind) => void }) {
  return (
    <div role="group" aria-label="What are you entering?" className="flex flex-wrap gap-2">
      {ENTRY_KINDS.map(([id, label]) => (
        <Button key={id} type="button" size="sm" variant={kind === id ? "default" : "outline"} aria-pressed={kind === id} className="rounded-none" onClick={() => onChange(id)}>{label}</Button>
      ))}
    </div>
  );
}

const LABELS: Record<MoneyKind, { party?: string; bank: string; date: string; post: string }> = {
  payment_made: { party: "Paid to", bank: "Paid from", date: "Date paid", post: "Post payment" },
  payment_received: { party: "Received from", bank: "Received in", date: "Date received", post: "Post receipt" },
  bank_transfer: { bank: "From", date: "Date", post: "Post transfer" },
};
const PARTY_LISTS: Record<MoneyKind, Array<"vendor" | "employee" | "customer">> = { payment_made: ["vendor", "employee"], payment_received: ["customer"], bank_transfer: [] };
const TYPE_LABEL: Record<MoneyParty, string> = { vendor: "Vendor", employee: "Employee", customer: "Customer", account: "Account" };
type Item = { _id: string; name: string; kind?: string };
const accountItem = (a: any): Item => ({ _id: String(a._id), name: a.name || a.accountName || "(unnamed account)", kind: a.code || a.accountCode });

export type MoneyPosted = { journalNumber: string; paymentNumber?: string; heldForReview: boolean };

export function MoneyEntryForm({ kind, prefill, onDone }: { kind: MoneyKind; prefill?: MoneyPrefill; onDone: (posted: MoneyPosted) => void }) {
  const id = useId();
  const labels = LABELS[kind];
  const [accounts, setAccounts] = useState<any[]>([]);
  const [banks, setBanks] = useState<any[]>([]);
  const [parties, setParties] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<string[]>([]);

  const [party, setParty] = useState(prefill?.party ? `${prefill.party.type}:${prefill.party.id}` : "");
  const [bankId, setBankId] = useState(prefill?.bankAccountId ?? "");
  const [toId, setToId] = useState(prefill?.toAccountId ?? "");
  const [amount, setAmount] = useState(prefill ? (prefill.amountMinor / 100).toFixed(2) : "");
  const [tds, setTds] = useState("");
  const [date, setDate] = useState(prefill?.date || today());
  const [reference, setReference] = useState(prefill?.reference ?? "");
  const [currency, setCurrency] = useState("INR");
  const [rate, setRate] = useState("");
  /** Amounts the person changed; null means oldest first. */
  const [applied, setApplied] = useState<Record<string, string> | null>(null);

  /** The last answer, the inputs it was for, and the key that lets those inputs post once. */
  const [preview, setPreview] = useState<{ for: string; data: MoneyPreview; key: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [posting, setPosting] = useState(false);
  const { enabledCurrencies, fetchCurrency } = useAccountingCurrencyStore();

  useEffect(() => {
    let live = true;
    const problems: string[] = [];
    const list = async (url: string, name: string, field: string): Promise<any[]> => {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(String(res.status));
        return (await res.json())[field] ?? [];
      } catch {
        problems.push(name);
        return [];
      }
    };
    void fetchCurrency();
    void Promise.all([
      list("/api/accounting/accounts", "account", "items"),
      list("/api/accounting/accounts?type=bank", "bank account", "items"),
      ...PARTY_LISTS[kind].map(async (type) =>
        (await list(`/api/finance/opening-balances/parties?type=${type}&all=1`, type, "parties")).map((p) => ({ _id: `${type}:${p.id}`, name: p.name, kind: TYPE_LABEL[type] }))),
    ]).then(([all, bank, ...people]) => {
      if (!live) return;
      setAccounts(all);
      setBanks(bank);
      setParties(people.flat());
      setFailed(problems);
      setLoading(false);
    });
    return () => { live = false; };
  }, [kind, fetchCurrency]);

  // An account from a converted journal stays selectable even when the bank list leaves it out.
  const bankItems = useMemo(() => {
    const listed = new Set(banks.map((b) => String(b._id)));
    return [...banks, ...accounts.filter((a) => !listed.has(String(a._id)) && [prefill?.bankAccountId, prefill?.toAccountId].includes(String(a._id)))].map(accountItem);
  }, [banks, accounts, prefill]);
  const partyItems = useMemo(() => [
    ...parties,
    ...accounts
      .filter((a) => a.isActive !== false && a.isPosting !== false && a.accountClass !== "bank" && a.accountClass !== "cash" && !linePartyType(a.accountClass) && !(isAccountClassId(a.accountClass) && getAccountClass(a.accountClass).element === "EQUITY"))
      .map((a) => ({ _id: `account:${a._id}`, name: accountItem(a).name, kind: TYPE_LABEL.account })),
  ], [parties, accounts]);

  const [partyType, partyId] = party.split(":") as [MoneyParty, string];
  const settles = partyType === "vendor" || partyType === "customer";
  const showTds = kind === "payment_received" && partyType === "customer";
  const amountMinor = typedMinor(amount);
  const tdsMinor = showTds && tds.trim() ? typedMinor(tds) : 0;
  const appliedMinor = applied ? Object.entries(applied).map(([itemId, v]) => ({ id: itemId, amountMinor: v.trim() ? typedMinor(v) : 0 })) : null;
  const typedProblem =
    amount.trim() && !amountMinor ? "Enter an amount greater than zero, with at most two decimals."
      : tdsMinor === null ? "Enter the TDS amount with at most two decimals."
      : appliedMinor?.some((a) => a.amountMinor === null) ? "Enter each amount with at most two decimals."
      : settles && rate.trim() ? paymentRateProblem(currency, rate) : null;
  const ready = Boolean(bankId && amountMinor && date && (kind === "bank_transfer" ? toId : partyId) && !typedProblem && (!settles || currency === "INR" || rate.trim()));
  const request = {
    kind, bankAccountId: bankId, amountMinor, date, reference,
    ...(kind === "bank_transfer" ? { toAccountId: toId } : { party: { type: partyType, id: partyId }, tdsMinor }),
    ...(settles && currency !== "INR" ? { currencyId: currency, exchangeRate: rate } : {}),
    ...(settles && appliedMinor ? { allocations: appliedMinor } : {}),
    ...(prefill?.replacesJournalId ? { replacesJournalId: prefill.replacesJournalId } : {}),
  };
  const requestKey = ready ? JSON.stringify(request) : "";

  useEffect(() => {
    setError(null);
    if (!requestKey) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch("/api/finance/money-entries", { method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal, body: JSON.stringify({ ...JSON.parse(requestKey), mode: "preview" }) });
        const body = await res.json().catch(() => ({}));
        if (controller.signal.aborted) return;
        if (res.ok) setPreview({ for: requestKey, data: body, key: crypto.randomUUID() });
        else setError(body.error || `The entry could not be prepared (${res.status}).`);
      } catch {
        if (!controller.signal.aborted) setError("Could not reach the server.");
      }
    }, 400);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [requestKey]);

  const current = Boolean(preview && preview.for === requestKey);
  const data = preview?.data;
  const items = settles ? data?.items ?? [] : [];
  const canPost = current && !posting && !data!.problems.length;

  async function post() {
    if (!preview || !canPost) return;
    setPosting(true);
    setError(null);
    try {
      const res = await fetch("/api/finance/money-entries", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": preview.key },
        // The amounts shown are the amounts posted, even if another bill arrived meanwhile.
        body: JSON.stringify({ ...request, ...(settles ? { allocations: items.map((i) => ({ id: i.id, amountMinor: i.appliedMinor })) } : {}), mode: "post" }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error || `The entry was not posted (${res.status}).`);
        return;
      }
      invalidateCache();
      onDone(body);
    } catch {
      setError("No answer from the server. Check Journal Entries before you try again.");
    } finally {
      setPosting(false);
    }
  }

  const chooseParty = (value: string) => {
    setParty(value);
    setApplied(null);
    setPreview(null);
  };
  const setItem = (itemId: string, value: string) => setApplied({ ...Object.fromEntries(items.map((i) => [i.id, (i.appliedMinor / 100).toFixed(2)])), ...applied, [itemId]: value });
  const picker = (label: string, list: Item[], value: string, onChange: (v: string) => void) => (
    <div role="group" aria-label={label} className="space-y-1.5">
      <span className="block text-sm">{label}</span>
      <SelectSearchAdd items={list} value={value} onValueChange={onChange} placeholder={loading ? "Loading..." : "Select"} disabled={loading || posting} keyField="_id" labelField="name" secondaryField="kind" />
    </div>
  );
  const field = (name: string, label: string, value: string, onChange: (v: string) => void, props: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <div className="space-y-1.5">
      <label htmlFor={`${id}-${name}`} className="block text-sm">{label}</label>
      <input id={`${id}-${name}`} name={name} value={value} disabled={posting} onChange={(e) => onChange(e.target.value)} className={`${inputClass} w-full`} {...props} />
    </div>
  );
  const symbol = currency === "INR" || !settles ? "₹" : `${currency} `;

  return (
    <div className="space-y-6 py-4">
      {failed.length > 0 && <p role="alert" className={alertBannerClass}>The {failed.join(" and ")} list did not load. Close and open this screen to try again.</p>}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {labels.party && picker(labels.party, partyItems, party, chooseParty)}
            {picker(labels.bank, bankItems, bankId, setBankId)}
            {kind === "bank_transfer" && picker("To", bankItems, toId, setToId)}
            {field("amount", `Amount (${symbol.trim()})`, amount, setAmount, { inputMode: "decimal", placeholder: "0.00" })}
            {field("date", labels.date, date, setDate, { type: "date" })}
            {showTds && field("tds", `TDS deducted (${symbol.trim()})`, tds, setTds, { inputMode: "decimal", placeholder: "0.00" })}
            {settles && enabledCurrencies.length > 1 && (
              <div className="space-y-1.5">
                <label htmlFor={`${id}-currency`} className="block text-sm">Currency</label>
                <select id={`${id}-currency`} className={`${selectClass} w-full`} value={currency} disabled={posting} onChange={(e) => { setCurrency(e.target.value); setRate(""); setApplied(null); setPreview(null); }}>
                  {enabledCurrencies.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}
                </select>
              </div>
            )}
            {settles && currency !== "INR" && field("rate", `Rupees for 1 ${currency} on this date`, rate, setRate, { inputMode: "decimal" })}
            {field("reference", "Reference (optional)", reference, setReference, { maxLength: 200 })}
          </div>

          {settles && data && (
            <div className={cardSurfaceClass}>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5 text-sm">
                <span className="font-medium">{kind === "payment_made" ? "Open bills, oldest first" : "Open invoices, oldest first"}</span>
                {applied && <Button type="button" size="sm" variant="outline" className="rounded-none" disabled={posting} onClick={() => setApplied(null)}>Settle oldest first</Button>}
              </div>
              {items.length ? (
                <ul className="divide-y divide-border">
                  {items.map((i) => (
                    <li key={i.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-sm">
                      <span>{i.number} <span className="text-muted-foreground">{dayLabel(i.date)}, {symbol}{money(i.dueMinor)} open</span></span>
                      <span className="flex items-center gap-3">
                        <span className="text-xs text-muted-foreground">{i.appliedMinor === i.dueMinor ? "Settled" : `${symbol}${money(i.dueMinor - i.appliedMinor)} left`}</span>
                        <input aria-label={`Amount for ${i.number}`} inputMode="decimal" disabled={posting} className={`${inputClass} w-32 text-right`} value={applied?.[i.id] ?? (i.appliedMinor / 100).toFixed(2)} onChange={(e) => setItem(i.id, e.target.value)} />
                      </span>
                    </li>
                  ))}
                </ul>
              ) : <p className="px-4 py-3 text-sm text-muted-foreground">Nothing is open with {data.partyName} in {data.currencyId}.</p>}
              {data.advanceMinor > 0 && <p className="border-t border-border px-4 py-2.5 text-sm">Kept as an advance: {symbol}{money(data.advanceMinor)}</p>}
              {data.otherCurrencies.length > 0 && <p className="border-t border-border px-4 py-2.5 text-sm text-muted-foreground">Also open in {data.otherCurrencies.join(", ")}. Change the currency to settle those.</p>}
            </div>
          )}
        </div>

        <div className="space-y-4" aria-live="polite" aria-busy={ready && !current && !error}>
          {typedProblem || error ? <p role="alert" className={alertBannerClass}>{typedProblem || error}</p> : null}
          {!data ? (
            <p className={infoBannerClass}>{ready && !error ? "Preparing the entry..." : "Fill in the form to see the entry and the balances after it."}</p>
          ) : (
            <div className={`space-y-4 ${current ? "" : "opacity-50"}`}>
              <LedgerDrawer title="Entry" postingDate={dayLabel(date)} lines={data.lines} />
              <div className={cardSurfaceClass}>
                <p className="border-b border-border px-4 py-2.5 text-sm font-medium">Balances after posting</p>
                <ul className="divide-y divide-border">
                  {data.balances.map((b, n) => (
                    <li key={n} className="flex flex-wrap justify-between gap-3 px-4 py-2 text-sm">
                      <span>{b.name}</span>
                      <span className="font-mono tabular-nums"><span className="text-muted-foreground">{drCr(b.beforeMinor)} to </span>{drCr(b.afterMinor)}</span>
                    </li>
                  ))}
                </ul>
              </div>
              {data.problems.map((p) => <p key={p} role="alert" className={alertBannerClass}>{p}</p>)}
              {data.warnings.map((w) => <p key={w} className={warningBannerClass}>{w}</p>)}
            </div>
          )}
          {prefill?.replacesJournalId && <p className="text-sm text-muted-foreground">Posting this removes the draft journal it came from.</p>}
          <Button type="button" disabled={!canPost} onClick={() => void post()}>{posting ? "Posting..." : labels.post}</Button>
        </div>
      </div>
    </div>
  );
}
