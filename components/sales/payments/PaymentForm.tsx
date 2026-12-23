"use client";

import { useState, useEffect, useMemo } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Settings, X, AlertTriangle, Loader2 } from "lucide-react";
import { useAiPrefill } from "@/lib/hooks/useAiPrefill";
import { cachedFetch } from "@/lib/api/cachedFetch";
import { currencyPrefix, formatSalesDate, formatSalesCurrency } from "@/lib/sales/formatters";
import { amountDue, autoApply, currencyOf, paymentRateProblem } from "@/lib/sales/paymentForm";
import { useAccountingCurrencyStore } from "@/store/useAccountingCurrencyStore";

interface InvoiceRow {
  _id: string;
  number: string;
  invoiceDate: string;
  currencyId?: string;
  totalAmount: number;
  taxableAmount: number;
  taxes?: { tds?: number; tcs?: number };
  payments: { amount: number }[];
}

export function PaymentForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const prefillInvoiceId = searchParams.get("invoiceId") || "";

  const [customers, setCustomers] = useState<any[]>([]);
  const [accounts, setAccounts] = useState<any[]>([]);
  const [bankAccounts, setBankAccounts] = useState<any[]>([]);
  const [modes, setModes] = useState<any[]>([]);
  const [customFieldDefs, setCustomFieldDefs] = useState<any[]>([]);
  const [saving, setSaving] = useState<"draft" | "paid" | null>(null);

  const [customerId, setCustomerId] = useState(() => searchParams.get("customerId") || "");
  const enabled = !!customerId;

  const [amountReceived, setAmountReceived] = useState("");
  const [bankCharges, setBankCharges] = useState("");
  const [paymentDate, setPaymentDate] = useState(new Date().toISOString().slice(0, 10));

  const [displayNumber, setDisplayNumber] = useState("");
  const [manualNumber, setManualNumber] = useState(false);
  const [numberModalOpen, setNumberModalOpen] = useState(false);
  const [numberMode, setNumberMode] = useState<"auto" | "manual">("auto");
  const [prefixInput, setPrefixInput] = useState("PAY-");
  const [nextNumberInput, setNextNumberInput] = useState("1");
  const [restartFiscalYear, setRestartFiscalYear] = useState(false);
  const [savingNumberSettings, setSavingNumberSettings] = useState(false);

  const [mode, setMode] = useState("Cash");
  const [depositToAccountId, setDepositToAccountId] = useState("");
  const [reference, setReference] = useState("");
  const [taxDeducted, setTaxDeducted] = useState(false);
  const [tdsAccountId, setTdsAccountId] = useState("");
  const [tdsAmount, setTdsAmount] = useState("");

  const [invoices, setInvoices] = useState<InvoiceRow[]>([]);
  const [loadingInvoices, setLoadingInvoices] = useState(false);
  const [applied, setApplied] = useState<Record<string, string>>({});
  const [exchangeRate, setExchangeRate] = useState("");
  const [notes, setNotes] = useState("");

  // One payment is in one currency: only that currency's invoices can be settled, and an advance needs none.
  const [currency, setCurrency] = useState("INR");
  const { enabledCurrencies, fetchCurrency } = useAccountingCurrencyStore();
  const currencyChoices = [...new Set(["INR", ...enabledCurrencies.map((c) => c.code), ...invoices.map(currencyOf)])];
  const changeCurrency = (next: string) => {
    setCurrency(next);
    setExchangeRate("");
    setApplied({});
    setTouchedManually(false);
  };
  const money = (amount: number) => formatSalesCurrency(amount, 2, currency);

  // AI-native pre-fill: consume an AI-prepared payment. Customer is resolved
  // server-side and selected; the user reviews and records the payment.
  useAiPrefill("payment", (p) => {
    const d: any = p.data || {};
    if (d.customerId) setCustomerId(String(d.customerId));
    if (d.amount_received !== undefined && d.amount_received !== "") setAmountReceived(String(d.amount_received));
    if (d.bank_charges !== undefined && d.bank_charges !== "") setBankCharges(String(d.bank_charges));
    if (d.payment_date) setPaymentDate(String(d.payment_date));
    if (d.payment_mode) setMode(String(d.payment_mode));
    if (d.reference) setReference(String(d.reference));
    if (p.suggestions && p.suggestions.length) {
      toast.info("Review before saving", { description: p.suggestions.join("  •  "), duration: 10000 });
    }
  });
  const [customFieldValues, setCustomFieldValues] = useState<Record<string, string>>({});
  // Guards the "Deposit To" dropdown while its bank-accounts fetch is in
  // flight, so a slow connection can't make it look permanently empty/broken.
  const [bankAccountsLoading, setBankAccountsLoading] = useState(true);

  useEffect(() => {
    fetchCurrency(false, "/api/sales/currencies").catch(() => {});
  }, [fetchCurrency]);

  useEffect(() => {
    cachedFetch("/api/sales/customers")
      .then((r) => r.json())
      .then((d) => setCustomers(d.items || []));
    cachedFetch("/api/accounting/accounts?type=tds-receivable")
      .then((r) => r.json())
      .then((d) => setAccounts(d.items || []));
    cachedFetch("/api/accounting/accounts?type=bank")
      .then((r) => r.json())
      .then((d) => setBankAccounts(d.items || []))
      .finally(() => setBankAccountsLoading(false));
    cachedFetch("/api/sales/payment-modes")
      .then((r) => r.json())
      .then((d) => d.success && setModes(d.data));
    cachedFetch("/api/sales/payments/custom-fields")
      .then((r) => r.json())
      .then((d) => d.success && setCustomFieldDefs(d.data.filter((f: any) => f.status === "active")));
    cachedFetch("/api/sales/payments/next-number")
      .then((r) => r.json())
      .then((d) => {
        if (d.success) {
          setDisplayNumber(d.data.number);
          setPrefixInput(d.data.prefix);
        }
      });
  }, []);

  useEffect(() => {
    if (prefillInvoiceId && !customerId) {
      cachedFetch(`/api/sales/invoices/${prefillInvoiceId}`)
        .then((r) => r.json())
        .then((d) => {
          if (d.success && d.data) {
            const cId = d.data.customerId?._id || d.data.customerId;
            if (cId) setCustomerId(String(cId));
          }
        })
        .catch(() => {});
    }
  }, [prefillInvoiceId, customerId]);

  useEffect(() => {
    setInvoices([]);
    changeCurrency("INR");
    if (!customerId) return;
    let current = true; // a slow answer for the previous customer must not fill this one's list
    setLoadingInvoices(true);
    cachedFetch(`/api/sales/invoices?customerId=${customerId}&status=unpaid&limit=200`)
      .then((r) => r.json())
      .then((d) => {
        if (!current || !d.success) return;
        const list: InvoiceRow[] = d.data || [];
        setInvoices(list);
        const first = list.find((inv) => inv._id === prefillInvoiceId) ?? list[0];
        if (first) changeCurrency(currencyOf(first));
      })
      .finally(() => current && setLoadingInvoices(false));
    return () => { current = false; };
  }, [customerId, prefillInvoiceId]);

  // Auto-apply: whenever Amount Received changes and the user hasn't started
  // hand-editing row amounts yet, distribute it across unpaid invoices in
  // date order up to each row's amount due (this currency's invoices only) — still fully overridable per row.
  const [touchedManually, setTouchedManually] = useState(false);
  const [prefillHandled, setPrefillHandled] = useState(false);

  // Arriving from an invoice's "Record Payment" action (row action or detail
  // page button): once that invoice's row is in the loaded list, apply its
  // whole due amount to it specifically rather than letting the generic
  // date-order auto-apply spread the received amount across an earlier invoice.
  useEffect(() => {
    if (!prefillInvoiceId || !invoices.length || prefillHandled) return;
    const target = invoices.find((inv) => inv._id === prefillInvoiceId);
    if (!target) return;
    const due = amountDue(target);
    const dueStr = due.toFixed(2);
    setAmountReceived(dueStr);
    setApplied({ [prefillInvoiceId]: dueStr });
    setTaxDeducted(false);
    setTdsAmount("");
    setTouchedManually(true);
    setPrefillHandled(true);
  }, [prefillInvoiceId, invoices, prefillHandled]);

  // Auto-apply effect: runs only when not manually touched and after prefill is handled
  useEffect(() => {
    if (touchedManually || !invoices.length) return;
    if (prefillInvoiceId && !prefillHandled) return;

    const available = (Number(amountReceived) || 0) + (Number(bankCharges) || 0) + (taxDeducted ? Number(tdsAmount) || 0 : 0);
    setApplied(autoApply(invoices, currency, available, prefillInvoiceId));
  }, [currency, amountReceived, bankCharges, taxDeducted, tdsAmount, invoices, touchedManually, prefillInvoiceId, prefillHandled]);

  const totalApplied = useMemo(
    () => Object.values(applied).reduce((acc, v) => acc + (Number(v) || 0), 0),
    [applied],
  );
  const invoiceTaxRecorded = invoices.some((inv) => Number(applied[inv._id]) > 0 && Number(inv.taxes?.tds) > 0);
  useEffect(() => {
    if (invoiceTaxRecorded) { setTaxDeducted(false); setTdsAmount(""); }
  }, [invoiceTaxRecorded]);
  const receivedNum = Number(amountReceived) || 0;
  const bankChargesNum = Number(bankCharges) || 0;
  const tdsNum = taxDeducted ? Number(tdsAmount) || 0 : 0;
  // COR-01: bank + TDS + bank charges clears the invoice (validateAllocations checks the same sum).
  const settles = receivedNum + tdsNum + bankChargesNum;
  const excess = Math.max(0, settles - totalApplied);
  const overApplied = totalApplied > settles + 0.005;

  const handleSaveNumberSettings = async () => {
    if (numberMode === "manual") {
      setManualNumber(true);
      setNumberModalOpen(false);
      return;
    }
    setSavingNumberSettings(true);
    try {
      const res = await cachedFetch("/api/sales/payments/number-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prefix: prefixInput, nextNumber: nextNumberInput, restartFiscalYear }),
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.message);
      setManualNumber(false);
      const next = await cachedFetch("/api/sales/payments/next-number").then((r) => r.json());
      if (next.success) setDisplayNumber(next.data.number);
      toast.success("Payment numbering preferences saved");
      setNumberModalOpen(false);
    } catch (e: any) {
      toast.error(e.message || "Failed to save numbering preferences");
    } finally {
      setSavingNumberSettings(false);
    }
  };

  const handleAddMode = async (value: string) => {
    setMode(value);
    if (value && !modes.some((m: any) => m.name === value)) {
      const res = await cachedFetch("/api/sales/payment-modes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: value }),
      });
      const data = await res.json();
      if (data.success) setModes((m) => [...m, data.data]);
    }
  };

  const validate = (): string | null => {
    if (!customerId) return "Customer is required";
    if (!receivedNum || receivedNum <= 0) return "Amount received must be greater than 0";
    if (!depositToAccountId) return "Deposit To account is required";
    if (taxDeducted && !tdsAccountId) return "TDS account is required when tax is deducted";
    for (const def of customFieldDefs) {
      if (def.required && !customFieldValues[def.label]) return `${def.label} is required`;
    }
    if (overApplied) return "Total applied payment cannot exceed the amount received plus TDS and bank charges";
    const rateProblem = paymentRateProblem(currency, exchangeRate);
    if (rateProblem) return rateProblem;
    for (const [invId, amtStr] of Object.entries(applied)) {
      const amt = Number(amtStr) || 0;
      if (amt <= 0) continue;
      const inv = invoices.find((i) => i._id === invId);
      if (inv) {
        const due = amountDue(inv);
        if (amt > due + 0.005) {
          return `Allocation of ${money(amt)} to invoice ${inv.number} exceeds outstanding due of ${money(due)}`;
        }
      }
    }
    return null;
  };

  const handleSave = async (status: "draft" | "paid") => {
    if (saving !== null) return;
    const error = validate();
    if (error) {
      toast.error(error);
      return;
    }
    setSaving(status);
    try {
      const allocations = Object.entries(applied)
        .map(([invoiceId, amount]) => ({ invoiceId, amount: Number(amount) || 0 }))
        .filter((a) => a.amount > 0);

      const body: any = {
        customerId,
        amountReceived: receivedNum,
        bankCharges: bankChargesNum,
        paymentDate,
        mode,
        depositToAccountId,
        reference,
        taxDeducted,
        tdsAccountId: taxDeducted ? tdsAccountId : undefined,
        tdsAmount: tdsNum,
        allocations,
        notes,
        customFieldValues,
        status,
        ...(currency !== "INR" ? { currencyId: currency, exchangeRate: Number(exchangeRate) } : {}),
      };
      if (manualNumber) body.paymentNumber = displayNumber;

      const res = await cachedFetch("/api/sales/payments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || "Failed to record payment");
      toast.success(status === "paid" ? "Payment recorded successfully" : "Payment saved as draft");
      router.push("/sales/payments");
    } catch (e: any) {
      toast.error(e.message || "Failed to record payment");
    } finally {
      setSaving(null);
    }
  };

  const customerName = (c: any) => c.header?.displayName || c.header?.name || "Unnamed";

  return (
    <div className="max-w-5xl mx-auto space-y-6">
      <div className="flex items-center justify-between border-b border-border/40 pb-4">
        <h1 className="text-4xl md:text-[56px] font-black tracking-tighter text-primary">Record Payment</h1>
        <button onClick={() => router.push("/sales/payments")} aria-label="Close" className="text-muted-foreground hover:text-foreground">
          <X className="w-5 h-5" />
        </button>
      </div>

      <div className="grid grid-cols-[200px_1fr] gap-y-4 gap-x-6 items-start max-w-3xl">
        <Label className="pt-2">
          Customer Name<span className="text-red-600">*</span>
        </Label>
        <Select value={customerId} onValueChange={setCustomerId}>
          <SelectTrigger className="max-w-sm">
            <SelectValue placeholder="Select Customer" />
          </SelectTrigger>
          <SelectContent>
            {customers.map((c: any) => (
              <SelectItem key={c._id} value={c._id}>
                {customerName(c)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Label htmlFor="payment-currency" className="pt-2">Currency</Label>
        <Select value={currency} onValueChange={changeCurrency} disabled={!enabled}>
          <SelectTrigger id="payment-currency" className="max-w-sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {currencyChoices.map((code) => (
              <SelectItem key={code} value={code}>
                {code}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Label className="pt-2">
          Amount Received<span className="text-red-600">*</span>
        </Label>
        <div className="flex max-w-sm">
          <span className="border rounded-none px-2 flex items-center text-xs bg-muted">{currencyPrefix(currency).trim()}</span>
          <Input
            type="number"
            disabled={!enabled}
            value={amountReceived}
            onChange={(e) => {
              setAmountReceived(e.target.value);
              setTouchedManually(false);
            }}
          />
        </div>

        {currency !== "INR" && (
          <>
            <Label htmlFor="payment-fx-rate" className="pt-2">
              Exchange Rate (1 {currency} = ₹)<span className="text-red-600">*</span>
            </Label>
            <Input
              id="payment-fx-rate"
              type="number"
              min="0"
              step="0.0001"
              disabled={!enabled}
              value={exchangeRate}
              onChange={(e) => setExchangeRate(e.target.value)}
              placeholder="e.g. 84.50"
              className="max-w-sm tabular-nums"
            />
          </>
        )}

        <Label className="pt-2">Bank Charges (if any)</Label>
        <Input
          type="number"
          disabled={!enabled}
          value={bankCharges}
          onChange={(e) => setBankCharges(e.target.value)}
          className="max-w-sm"
        />

        <Label className="pt-2">
          Payment Date<span className="text-red-600">*</span>
        </Label>
        <Input
          type="date"
          disabled={!enabled}
          value={paymentDate}
          onChange={(e) => setPaymentDate(e.target.value)}
          className="max-w-sm"
        />

        <Label className="pt-2">
          Payment #<span className="text-red-600">*</span>
        </Label>
        <div className="flex items-center gap-2 max-w-sm">
          <Input
            disabled={!enabled || !manualNumber}
            value={displayNumber}
            onChange={(e) => setDisplayNumber(e.target.value)}
          />
          <button
            type="button"
            disabled={!enabled}
            title="Configure Payment# Preferences"
            onClick={() => setNumberModalOpen(true)}
          >
            <Settings className="w-4 h-4 text-muted-foreground" />
          </button>
        </div>

        <Label className="pt-2">Payment Mode</Label>
        <div className="max-w-sm">
          <Input
            disabled={!enabled}
            list="payment-modes-list"
            placeholder="Choose the payment term or type to add"
            value={mode}
            onChange={(e) => handleAddMode(e.target.value)}
          />
          <datalist id="payment-modes-list">
            {modes.map((m: any) => (
              <option key={m._id} value={m.name} />
            ))}
          </datalist>
        </div>

        <Label className="pt-2">
          Deposit To<span className="text-red-600">*</span>
        </Label>
        <Select value={depositToAccountId} onValueChange={setDepositToAccountId} disabled={!enabled || bankAccountsLoading}>
          <SelectTrigger className="max-w-sm">
            <SelectValue placeholder={bankAccountsLoading ? "Loading accounts..." : "Select an account"} />
          </SelectTrigger>
          <SelectContent>
            {bankAccounts.map((a: any) => (
              <SelectItem key={a._id} value={a._id}>
                {a.name || a.accountName} {a.code ? `(${a.code})` : ""}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Label className="pt-2">Reference#</Label>
        <Input disabled={!enabled} value={reference} onChange={(e) => setReference(e.target.value)} className="max-w-sm" />

        <Label className="pt-2">Additional TDS deducted?</Label>
        <RadioGroup
          value={taxDeducted ? "yes" : "no"}
          onValueChange={(v) => setTaxDeducted(v === "yes")}
          className="space-y-2"
        >
          <label className="flex items-center gap-2 text-sm">
            <RadioGroupItem value="no" disabled={!enabled} /> No additional TDS
          </label>
          <label className="flex items-center gap-2 text-sm">
            <RadioGroupItem value="yes" disabled={!enabled || invoiceTaxRecorded} /> TDS not already recorded on the invoice
          </label>
          {taxDeducted && (
            <div className="flex gap-2 pl-6 pt-1">
              <Select value={tdsAccountId} onValueChange={setTdsAccountId} disabled={!enabled}>
                <SelectTrigger className="w-56">
                  <SelectValue placeholder="Select TDS account" />
                </SelectTrigger>
                <SelectContent>
                  {accounts.map((a: any) => (
                    <SelectItem key={a._id} value={a._id}>
                      {a.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Input
                type="number"
                placeholder="TDS amount"
                className="w-36"
                disabled={!enabled}
                value={tdsAmount}
                onChange={(e) => setTdsAmount(e.target.value)}
              />
            </div>
          )}
        </RadioGroup>

        {customFieldDefs.map((def: any) => (
          <div key={def._id} className="contents">
            <Label className="pt-2">
              {def.label}
              {def.required && <span className="text-red-600">*</span>}
            </Label>
            <Input
              disabled={!enabled}
              value={customFieldValues[def.label] || ""}
              onChange={(e) => setCustomFieldValues((v) => ({ ...v, [def.label]: e.target.value }))}
              className="max-w-sm"
            />
          </div>
        ))}
      </div>

      <div className={!enabled ? "opacity-50 pointer-events-none" : ""}>
        <div className="flex items-center justify-between mt-4">
          <h2 className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted-foreground/60">Unpaid Invoices</h2>
          <button
            className="font-mono text-[11px] uppercase tracking-wider text-primary underline"
            onClick={() => {
              setApplied({});
              setTouchedManually(true);
            }}
          >
            Clear Applied Amount
          </button>
        </div>

        <Table className="mt-2">
          <TableHeader className="border-border/40">
            <TableRow>
              <TableHead className="font-mono text-[11px] uppercase tracking-[0.1em] text-muted-foreground">Date</TableHead>
              <TableHead className="font-mono text-[11px] uppercase tracking-[0.1em] text-muted-foreground">Invoice Number</TableHead>
              <TableHead className="text-right font-mono text-[11px] uppercase tracking-[0.1em] text-muted-foreground">Invoice Amount</TableHead>
              <TableHead className="text-right font-mono text-[11px] uppercase tracking-[0.1em] text-muted-foreground">Amount Due</TableHead>
              <TableHead className="text-right font-mono text-[11px] uppercase tracking-[0.1em] text-muted-foreground">Payment</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loadingInvoices ? (
              <TableRow>
                <TableCell colSpan={5} className="text-center py-6">
                  <Loader2 className="h-4 w-4 animate-spin mx-auto text-muted-foreground" />
                </TableCell>
              </TableRow>
            ) : invoices.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="text-center text-sm text-muted-foreground py-6">
                  There are no unpaid invoices associated with this customer.
                </TableCell>
              </TableRow>
            ) : (
              invoices.map((inv) => (
                <TableRow key={inv._id}>
                  <TableCell>{formatSalesDate(inv.invoiceDate)}</TableCell>
                  <TableCell className="font-medium">{inv.number}</TableCell>
                  <TableCell className="text-right">{formatSalesCurrency(inv.totalAmount, 2, inv.currencyId)}</TableCell>
                  <TableCell className="text-right">{formatSalesCurrency(amountDue(inv), 2, inv.currencyId)}</TableCell>
                  <TableCell className="text-right">
                    <Input
                      type="number"
                      className="w-32 ml-auto text-right"
                      aria-label={`Payment for ${inv.number}`}
                      disabled={currencyOf(inv) !== currency}
                      value={applied[inv._id] || ""}
                      onChange={(e) => {
                        setTouchedManually(true);
                        setApplied((a) => ({ ...a, [inv._id]: e.target.value }));
                      }}
                    />
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
        {invoices.length > 0 && (
          <p className="text-xs text-muted-foreground mt-1">*List contains invoices with an outstanding balance</p>
        )}
        {invoices.length > 0 && (
          <div className="flex justify-end mt-2 text-sm font-semibold">
            Total: {money(totalApplied)}
          </div>
        )}
      </div>

      <div className="flex justify-end">
        <div className="w-72 space-y-1 text-sm border border-border/40 rounded-none p-4 bg-card">
          <div className="flex justify-between">
            <span className="text-muted-foreground">Amount Received:</span>
            <span>{money(receivedNum)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">Amount used for Payments:</span>
            <span>{money(totalApplied)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">Amount Refunded:</span>
            <span>{money(0)}</span>
          </div>
          <div className="flex justify-between font-semibold">
            <span className="flex items-center gap-1">
              {excess > 0 && <AlertTriangle className="w-3.5 h-3.5 text-amber-500" />}
              Amount in Excess:
            </span>
            <span>{money(excess)}</span>
          </div>
          {overApplied && (
            <p className="text-xs text-red-600 pt-1">Total applied payment cannot exceed the amount received.</p>
          )}
        </div>
      </div>

      <div className={!enabled ? "opacity-50 pointer-events-none space-y-1.5" : "space-y-1.5"}>
        <Label>Notes (Internal use. Not visible to customer)</Label>
        <Textarea disabled={!enabled} value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} />
      </div>

      <div className="flex justify-end gap-2 border-t border-border/40 pt-4">
        <Button variant="outline" className="rounded-none border-border/40 font-mono text-[11px] uppercase tracking-wider" onClick={() => router.push("/sales/payments")}>
          Cancel
        </Button>
        <Button variant="outline" className="rounded-none border-border/40 font-mono text-[11px] uppercase tracking-wider" disabled={!enabled || saving !== null} onClick={() => handleSave("draft")}>
          {saving === "draft" ? "Saving..." : "Save as Draft"}
        </Button>
        <Button
          className="font-mono text-[11px] uppercase tracking-wider"
          disabled={!enabled || saving !== null}
          onClick={() => handleSave("paid")}
        >
          {saving === "paid" ? "Saving..." : "Save as Paid"}
        </Button>
      </div>

      <Dialog open={numberModalOpen} onOpenChange={setNumberModalOpen}>
        <DialogContent className="max-w-md rounded-none">
          <h2 className="text-lg font-semibold">Configure Payment# Preferences</h2>
          <p className="text-xs text-muted-foreground">
            Changing this setting will affect all future transactions&apos; numbering.
          </p>
          <RadioGroup value={numberMode} onValueChange={(v) => setNumberMode(v as "auto" | "manual")} className="space-y-3 pt-2">
            <label className="flex items-center gap-2 text-sm">
              <RadioGroupItem value="auto" /> Continue auto-generating Payment numbers
            </label>
            {numberMode === "auto" && (
              <div className="pl-6 grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs">Prefix</Label>
                  <Input value={prefixInput} onChange={(e) => setPrefixInput(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Next Number</Label>
                  <Input value={nextNumberInput} onChange={(e) => setNextNumberInput(e.target.value)} />
                </div>
                <label className="col-span-2 flex items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={restartFiscalYear}
                    onChange={(e) => setRestartFiscalYear(e.target.checked)}
                  />
                  Restart numbering at the start of each fiscal year
                </label>
              </div>
            )}
            <label className="flex items-center gap-2 text-sm">
              <RadioGroupItem value="manual" /> Let me enter the payment numbers myself
            </label>
          </RadioGroup>
          <div className="flex justify-end gap-2 pt-4">
            <Button variant="outline" onClick={() => setNumberModalOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={handleSaveNumberSettings}
              disabled={savingNumberSettings}
            >
              {savingNumberSettings ? "Saving..." : "Save"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
