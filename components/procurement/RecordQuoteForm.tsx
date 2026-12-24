"use client";

import { useState } from "react";
import { toast } from "sonner";
import { ModularModal } from "@/components/dashboard/ModularModal";
import { SelectSearchAdd } from "@/components/dashboard/SelectSearchAdd";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { runDocAction, type VendorOption } from "@/lib/purchase/buyClient";

/** Types in one supplier's quote. A second quote from the same supplier replaces the first. */
export function RecordQuoteForm({ rfq, vendors, onClose, onSaved }: { rfq: any; vendors: VendorOption[]; onClose: () => void; onSaved: () => void }) {
  const invited = vendors.filter((v) => rfq.invitedPartyIds?.includes(v._id));
  const [partyId, setPartyId] = useState("");
  const [days, setDays] = useState("7");
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!partyId) return toast.error("Choose the supplier who sent the quote.");
    setSaving(true);
    try {
      await runDocAction("purchase.rfq", rfq, "record_reply", {
        partyId,
        lines: rfq.lines.map((l: any) => ({ lineRef: l._id, unitPriceMinor: Math.round(Number(prices[l._id]) * 100), leadTimeDays: Number(days) })),
      }, crypto.randomUUID()); // each quote is its own action, so a corrected price is never taken for a repeat
      toast.success("Quote recorded");
      onSaved();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not record the quote");
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModularModal
      open
      onOpenChange={(open) => !open && onClose()}
      preventOutsideClose
      className="lg:w-[640px]"
      title={`Record a quote for ${rfq.number}`}
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" form="record-quote-form" disabled={saving}>{saving ? "Saving..." : "Save quote"}</Button>
        </>
      }
    >
      <form id="record-quote-form" onSubmit={save} className="space-y-4 text-sm">
        <div className="space-y-1.5">
          <Label>Supplier</Label>
          <SelectSearchAdd items={invited.length ? invited : vendors} keyField="_id" labelField="header.name" value={partyId} onValueChange={setPartyId} placeholder="Choose supplier" />
        </div>
        {rfq.lines.map((l: any) => (
          <div key={l._id} className="space-y-1.5">
            <Label htmlFor={`quote-${l._id}`}>{l.description}: price per {l.uom} (₹), {l.qty} needed</Label>
            <Input id={`quote-${l._id}`} type="number" min="0" step="0.01" required value={prices[l._id] ?? ""} onChange={(e) => setPrices((prev) => ({ ...prev, [l._id]: e.target.value }))} />
          </div>
        ))}
        <div className="space-y-1.5">
          <Label htmlFor="quote-days">Delivery time (days)</Label>
          <Input id="quote-days" type="number" min="0" step="1" required value={days} onChange={(e) => setDays(e.target.value)} />
        </div>
      </form>
    </ModularModal>
  );
}
