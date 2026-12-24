"use client";

import { useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { ModularModal } from "@/components/dashboard/ModularModal";
import { SelectSearchAdd } from "@/components/dashboard/SelectSearchAdd";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { createBuyDoc, readJson, type VendorOption } from "@/lib/purchase/buyClient";

const emptyLine = () => ({ itemId: "", description: "", qty: "1", uom: "", neededBy: "", price: "", requisitionLineId: "" });

interface BuyCreateFormProps {
  kind: "requisition" | "rfq";
  /** Approved requisitions an RFQ can start from. */
  requisitions: any[];
  vendors: VendorOption[];
  onClose: () => void;
  onCreated: () => void;
}

/** Creates a draft requisition or a draft request for quotes. The server checks every value again. */
export function BuyCreateForm({ kind, requisitions, vendors, onClose, onCreated }: BuyCreateFormProps) {
  const rfq = kind === "rfq";
  const [items, setItems] = useState<any[]>([]);
  const [lines, setLines] = useState([emptyLine()]);
  const [requisitionId, setRequisitionId] = useState("");
  const [invited, setInvited] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    fetch("/api/v2/masters/items?status=active&limit=200", { cache: "no-store" })
      .then((res) => readJson(res, "Could not load items"))
      .then((data) => setItems(data.items), (e) => toast.error(e.message));
  }, []);

  const setLine = (i: number, change: Partial<ReturnType<typeof emptyLine>>) =>
    setLines((prev) => prev.map((line, at) => (at === i ? { ...line, ...change } : line)));

  function pickItem(i: number, itemId: string) {
    const item = items.find((x) => x._id === itemId);
    setLine(i, { itemId, ...(item ? { description: item.name, uom: item.uom?.base ?? "" } : {}) });
  }

  function pickRequisition(id: string) {
    setRequisitionId(id);
    const chosen = requisitions.find((r) => r._id === id);
    if (!chosen) return;
    setLines(chosen.lines.map((l: any) => ({
      ...emptyLine(),
      itemId: l.itemId ?? "",
      description: l.description,
      qty: String(l.qty),
      uom: l.uom ?? "",
      price: l.estUnitPriceMinor === undefined ? "" : String(l.estUnitPriceMinor / 100),
      requisitionLineId: l._id,
    })));
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (rfq && !invited.length) return toast.error("Choose at least one supplier to ask.");
    setSaving(true);
    try {
      const doc = await createBuyDoc(`purchase.${kind}`, {
        ...(rfq ? { invitedPartyIds: invited, ...(requisitionId ? { requisitionIds: [requisitionId] } : {}) } : {}),
        lines: lines.map((l) => ({
          description: l.description,
          qty: Number(l.qty),
          ...(l.itemId ? { itemId: l.itemId } : {}),
          ...(l.uom ? { uom: l.uom } : {}),
          ...(l.price ? { [rfq ? "targetUnitPriceMinor" : "estUnitPriceMinor"]: Math.round(Number(l.price) * 100) } : {}),
          ...(!rfq && l.neededBy ? { neededBy: l.neededBy } : {}),
          ...(rfq && requisitionId && l.requisitionLineId ? { requisitionLineId: l.requisitionLineId } : {}),
        })),
      });
      toast.success(`${doc.number} saved as a draft`);
      onCreated();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not save");
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModularModal
      open
      onOpenChange={(open) => !open && onClose()}
      preventOutsideClose
      title={rfq ? "New request for quotes" : "New requisition"}
      description={rfq ? "Ask suppliers for prices, then award the best quote to create the purchase order." : "Ask for something to be bought. A second person approves it."}
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" form="buy-create-form" disabled={saving}>{saving ? "Saving..." : "Save draft"}</Button>
        </>
      }
    >
      <form id="buy-create-form" onSubmit={save} className="space-y-6 text-sm">
        {rfq && requisitions.length > 0 ? (
          <div className="space-y-1.5 max-w-md">
            <Label>From an approved requisition (optional)</Label>
            <SelectSearchAdd
              items={requisitions.map((r) => ({ value: r._id, label: `${r.number} · ${r.lines.length} line(s)` }))}
              value={requisitionId}
              onValueChange={pickRequisition}
              placeholder="Start from blank lines"
            />
          </div>
        ) : null}

        <div className="space-y-3">
          {lines.map((line, i) => (
            <fieldset key={i} className="grid grid-cols-2 lg:grid-cols-12 gap-3 border border-border p-3">
              <legend className="px-1 text-xs text-muted-foreground">Line {i + 1}</legend>
              <div className="col-span-2 lg:col-span-3 space-y-1.5">
                <Label>Item (optional)</Label>
                <SelectSearchAdd items={items} keyField="_id" labelField="name" value={line.itemId} onValueChange={(v) => pickItem(i, v)} placeholder="Not a stock item" />
              </div>
              <div className="col-span-2 lg:col-span-3 space-y-1.5">
                <Label htmlFor={`buy-desc-${i}`}>What is needed</Label>
                <Input id={`buy-desc-${i}`} required value={line.description} onChange={(e) => setLine(i, { description: e.target.value })} />
              </div>
              <div className="lg:col-span-1 space-y-1.5">
                <Label htmlFor={`buy-qty-${i}`}>Quantity</Label>
                <Input id={`buy-qty-${i}`} type="number" min="0" step="any" required value={line.qty} onChange={(e) => setLine(i, { qty: e.target.value })} />
              </div>
              <div className="lg:col-span-1 space-y-1.5">
                <Label htmlFor={`buy-uom-${i}`}>Unit</Label>
                <Input id={`buy-uom-${i}`} placeholder="PCS" value={line.uom} onChange={(e) => setLine(i, { uom: e.target.value })} />
              </div>
              <div className="lg:col-span-2 space-y-1.5">
                <Label htmlFor={`buy-price-${i}`}>{rfq ? "Target price (₹)" : "Estimated price (₹)"}</Label>
                <Input id={`buy-price-${i}`} type="number" min="0" step="0.01" value={line.price} onChange={(e) => setLine(i, { price: e.target.value })} />
              </div>
              {rfq ? null : (
                <div className="lg:col-span-1 space-y-1.5">
                  <Label htmlFor={`buy-date-${i}`}>Needed by</Label>
                  <Input id={`buy-date-${i}`} type="date" value={line.neededBy} onChange={(e) => setLine(i, { neededBy: e.target.value })} />
                </div>
              )}
              <div className="flex items-end">
                <Button type="button" variant="ghost" size="icon" disabled={lines.length === 1} aria-label={`Remove line ${i + 1}`} onClick={() => setLines((prev) => prev.filter((_, at) => at !== i))}>
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                </Button>
              </div>
            </fieldset>
          ))}
          <Button type="button" variant="outline" size="sm" onClick={() => setLines((prev) => [...prev, emptyLine()])}>
            <Plus className="h-3.5 w-3.5 mr-1.5" aria-hidden="true" /> Add line
          </Button>
        </div>

        {rfq ? (
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Suppliers to ask</legend>
            {vendors.length === 0 ? <p className="text-xs text-muted-foreground">No vendors to choose from. Add a vendor first.</p> : null}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2 max-h-48 overflow-y-auto">
              {vendors.map((v) => (
                <Label key={v._id} className="flex items-center gap-2 border border-border p-2 font-normal">
                  <Checkbox
                    checked={invited.includes(v._id)}
                    onCheckedChange={(on) => setInvited((prev) => (on ? [...prev, v._id] : prev.filter((id) => id !== v._id)))}
                  />
                  {v.header.name}
                </Label>
              ))}
            </div>
          </fieldset>
        ) : null}
      </form>
    </ModularModal>
  );
}
