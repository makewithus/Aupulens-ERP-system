'use client';

import { useState, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import QuoteBuilder from "@/components/crm/QuoteBuilder";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import Link from "next/link";
import { ChevronLeft, Search, Loader2 } from "lucide-react";
import { useAiPrefill } from "@/lib/hooks/useAiPrefill";

interface SelectOption {
  _id: string;
  label: string;
}

function SearchSelect({
  label,
  required,
  value,
  onChange,
  fetchUrl,
  labelKey,
  placeholder,
}: {
  label: string;
  required?: boolean;
  value: string;
  onChange: (id: string) => void;
  fetchUrl: string;
  labelKey: string | ((item: any) => string);
  placeholder: string;
}) {
  const [options, setOptions] = useState<SelectOption[]>([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setLoading(true);
    const url = search ? `${fetchUrl}&search=${encodeURIComponent(search)}` : fetchUrl;
    fetch(url)
      .then((r) => r.json())
      .then((d) => {
        if (d.success) {
          let arrayData = [];
          if (Array.isArray(d.data)) {
            arrayData = d.data;
          } else if (d.data && typeof d.data === 'object') {
            const key = Object.keys(d.data).find((k) => Array.isArray(d.data[k]));
            if (key) arrayData = d.data[key];
          }
          
          setOptions(
            arrayData.slice(0, 20).map((item: any) => ({
              _id: item._id,
              label:
                typeof labelKey === "function" ? labelKey(item) : item[labelKey],
            }))
          );
        }
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, [search, fetchUrl]);

  const selected = options.find((o) => o._id === value);

  return (
    <div className="relative">
      <label className="text-sm font-medium block mb-1">
        {label} {required && <span className="text-red-400">*</span>}
      </label>
      <div
        className="flex items-center border border-border rounded bg-background cursor-pointer px-3 h-9"
        onClick={() => setOpen((v) => !v)}
      >
        <span className={`flex-1 text-sm ${selected ? "" : "text-muted-foreground"}`}>
          {selected ? selected.label : placeholder}
        </span>
        <Search className="w-3.5 h-3.5 text-muted-foreground" />
      </div>

      {open && (
        <div className="absolute z-20 top-full left-0 right-0 mt-1 bg-card border border-border rounded shadow-xl">
          <div className="p-2 border-b border-border">
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={`Search ${label.toLowerCase()}...`}
              className="h-7 text-sm bg-background border-border"
              autoFocus
            />
          </div>
          <div className="max-h-48 overflow-y-auto">
            {loading && (
              <div className="flex justify-center p-2"><Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" /></div>
            )}
            {!loading && options.length === 0 && (
              <div className="text-xs text-muted-foreground p-2">No results.</div>
            )}
            {options.map((opt) => (
              <div
                key={opt._id}
                className={`px-3 py-2 text-sm cursor-pointer hover:bg-accent ${
                  value === opt._id ? "bg-primary/20 text-primary" : ""
                }`}
                onClick={() => {
                  onChange(opt._id);
                  setOpen(false);
                }}
              >
                {opt.label}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export default function NewQuotePage() {
  const [oppId, setOppId] = useState("");
  const [accId, setAccId] = useState("");
  const [quoteNum, setQuoteNum] = useState(
    `QT-${Date.now().toString(36).toUpperCase().slice(-6)}`
  );
  // AI-native pre-fill: the assistant extracted a quote (line items, validity,
  // etc.) — hand it to QuoteBuilder as initialData. `prefillKey` bumps so the
  // builder remounts with the new data (its state is seeded from initialData).
  const [prefill, setPrefill] = useState<any>(null);
  const [prefillKey, setPrefillKey] = useState(0);
  useAiPrefill("quote", (p) => {
    const d: any = p.data || {};
    if (d.quote_number) setQuoteNum(String(d.quote_number));
    if (d.account_id) setAccId(String(d.account_id));
    if (d.opportunity_id) setOppId(String(d.opportunity_id));
    setPrefill({
      line_items: Array.isArray(d.line_items)
        ? d.line_items
            .filter((li: any) => li && String(li.item_name || "").trim())
            .map((li: any) => ({
              item_name: String(li.item_name || ""),
              description: String(li.description || ""),
              quantity: Number(li.quantity) > 0 ? Number(li.quantity) : 1,
              unit_price: Number(li.unit_price) || 0,
              discount_percent: Number(li.discount_percent) || 0,
              tax_percent: li.tax_percent !== undefined && li.tax_percent !== "" ? Number(li.tax_percent) : 18,
            }))
        : [],
      validity_date: d.validity_date || "",
      notes: d.notes || "",
      terms_and_conditions: d.terms_and_conditions || "",
    });
    setPrefillKey((k) => k + 1);
    if (p.suggestions && p.suggestions.length) {
      toast.info("Review before saving", { description: p.suggestions.join("  •  "), duration: 10000 });
    }
  });
  const router = useRouter();

  const handleSave = async (data: any) => {
    if (!oppId || !accId) {
      toast.error("Please select an Opportunity and Account.");
      return;
    }

    const payload = {
      quote_number: quoteNum,
      opportunity_id: oppId,
      account_id: accId,
      ...data,
    };

    const res = await fetch("/api/crm/quotes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    const result = await res.json();
    if (res.ok) {
      toast.success(data.submitForApproval ? "Quote submitted for approval!" : "Draft saved!");
      router.push(`/crm/quotes/${result.data._id}`);
    } else {
      toast.error(result.message || "Failed to create quote");
    }
  };

  return (
    <div className="p-6 max-w-5xl mx-auto space-y-6">
      {/* Back nav */}
      <Link href="/crm/quotes">
        <Button variant="ghost" size="sm" className="h-8 text-xs -ml-2">
          <ChevronLeft className="w-4 h-4 mr-1" />
          Back to Quotes
        </Button>
      </Link>

      <div>
        <h1 className="font-sans text-3xl sm:text-4xl font-normal leading-tight tracking-[-0.04em] text-foreground">Create New Quote</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Build a quote with line items, discounts, and submit for approval.
        </p>
      </div>

      {/* Meta fields */}
      <div className="bg-card border border-border rounded-lg p-4 space-y-4">
        <h2 className="font-semibold">Quote Details</h2>
        <div className="grid grid-cols-3 gap-4">
          <div>
            <label className="text-sm font-medium block mb-1">Quote Number</label>
            <Input
              value={quoteNum}
              onChange={(e) => setQuoteNum(e.target.value)}
              className="bg-background border-border"
            />
          </div>
          <SearchSelect
            label="Opportunity"
            required
            value={oppId}
            onChange={setOppId}
            fetchUrl="/api/crm/opportunities?"
            labelKey={(item) =>
              `${item.deal_name} — ₹${item.amount?.toLocaleString() || 0}`
            }
            placeholder="Select opportunity..."
          />
          <SearchSelect
            label="Account"
            required
            value={accId}
            onChange={setAccId}
            fetchUrl="/api/crm/accounts?"
            labelKey="company_name"
            placeholder="Select account..."
          />
        </div>
      </div>

      {/* Quote builder */}
      <QuoteBuilder key={prefillKey} initialData={prefill} onSave={handleSave} oppId={oppId} accountId={accId} />
    </div>
  );
}
