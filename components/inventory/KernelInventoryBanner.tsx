"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Check, CheckCircle2, AlertTriangle, Package, RefreshCw, ArrowRightLeft, X } from "lucide-react";
import { Button } from "@/components/ui/button";

export type KernelInventoryBannerMode = "overview" | "stock" | "receipts" | "deliveries";

interface QuantRow {
  itemId: string;
  warehouseId: string;
  locationId: string;
  lotId: string | null;
  onHand: number;
  reserved: number;
  available: number;
  valueMinor: number;
  avgCostMinor: number;
}

interface ValuationSummary {
  valuationTotalMinor: number;
  glTotalMinor: number;
  diffMinor: number;
  tiesOut: boolean;
}

interface KernelTransferRow {
  _id: string;
  number: string;
  operation: string;
  state: string;
  scheduledAt?: string;
  lines?: Array<{ itemCode?: string; itemName?: string; qtyDemand?: number; qtyDone?: number; uom?: string }>;
}

interface KernelMoveRow {
  _id: string;
  itemId: string;
  qty: number;
  unitCostMinor: number;
  valueMinor: number;
  at: string;
  direction?: string;
}

interface AttentionItemRow {
  _id: string;
  workflowId: string;
  proposalId?: string;
  severity: string;
  what: string;
  why?: string;
  impactAmount?: number;
}

function formatInrMinor(minor: number): string {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(
    (minor || 0) / 100,
  );
}

/**
 * INV-08: Kernel v2 inventory telemetry, move ledger, transfer state actions,
 * and inline agent inbox strip (`demand-planner` / `inventory-valuer`).
 * Renders only when `Organization.settings.kernel.inventory.enabled` is true.
 */
export function KernelInventoryBanner({
  mode,
  onMutated,
}: {
  mode: KernelInventoryBannerMode;
  onMutated?: () => void;
}) {
  const [kernelEnabled, setKernelEnabled] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [quants, setQuants] = useState<QuantRow[]>([]);
  const [valuation, setValuation] = useState<ValuationSummary | null>(null);
  const [transfers, setTransfers] = useState<KernelTransferRow[]>([]);
  const [moves, setMoves] = useState<KernelMoveRow[]>([]);
  const [inbox, setInbox] = useState<AttentionItemRow[]>([]);
  const [showMoves, setShowMoves] = useState<boolean>(mode === "overview");

  const loadData = useCallback(async () => {
    try {
      const qRes = await fetch("/api/v2/inventory/quants", { cache: "no-store" });
      if (!qRes.ok) {
        setKernelEnabled(false);
        return;
      }
      const qData = await qRes.json();
      if (!qData?.kernelEnabled) {
        setKernelEnabled(false);
        return;
      }
      setKernelEnabled(true);
      setQuants(Array.isArray(qData.quants) ? qData.quants : []);

      const calls: Promise<Response>[] = [
        fetch("/api/v2/inventory/valuation", { cache: "no-store" }),
        fetch("/api/v2/attention?module=inventory&state=open&limit=10", { cache: "no-store" }),
        fetch("/api/v2/inventory/moves?limit=10", { cache: "no-store" }),
      ];
      if (mode === "receipts" || mode === "deliveries") {
        calls.push(fetch("/api/v2/docs/inventory.transfer?limit=25", { cache: "no-store" }));
      }
      const [valRes, attRes, mvRes, trRes] = await Promise.all(calls);

      if (valRes?.ok) {
        const v = await valRes.json();
        setValuation({
          valuationTotalMinor: Number(v.valuationTotalMinor || 0),
          glTotalMinor: Number(v.glTotalMinor || 0),
          diffMinor: Number(v.diffMinor || 0),
          tiesOut: Boolean(v.tiesOut),
        });
      }
      if (attRes?.ok) {
        const a = await attRes.json();
        setInbox(Array.isArray(a.items) ? a.items : []);
      }
      if (mvRes?.ok) {
        const m = await mvRes.json();
        setMoves(Array.isArray(m.moves) ? m.moves : []);
      }
      if (trRes?.ok) {
        const t = await trRes.json();
        const items: KernelTransferRow[] = Array.isArray(t.items) ? t.items : [];
        const allowedOps = mode === "receipts" ? new Set(["receipt", "return_in"]) : new Set(["delivery", "return_out"]);
        setTransfers(items.filter((x) => allowedOps.has(x.operation)));
      }
    } catch {
      setKernelEnabled(false);
    } finally {
      setLoading(false);
    }
  }, [mode]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  async function handleProposalDecision(item: AttentionItemRow, decision: "approve" | "reject") {
    if (!item.proposalId) return;
    setBusyId(item._id);
    try {
      const res = await fetch(`/api/v2/proposals/${item.proposalId}/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || `Failed to ${decision} proposal`);
        return;
      }
      toast.success(decision === "approve" ? "Proposal approved and applied" : "Proposal dismissed");
      await loadData();
      onMutated?.();
    } finally {
      setBusyId(null);
    }
  }

  async function handleTransferTransition(tr: KernelTransferRow, action: string) {
    setBusyId(`${tr._id}:${action}`);
    try {
      const res = await fetch(`/api/v2/docs/inventory.transfer/${tr._id}/actions/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idempotencyKey: `ui:${tr._id}:${action}:${Date.now()}` }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || `Action ${action} failed`);
        return;
      }
      toast.success(`${tr.number} transitioned (${action})`);
      await loadData();
      onMutated?.();
    } finally {
      setBusyId(null);
    }
  }

  if (loading || !kernelEnabled) return null;

  return (
    <section
      aria-label="Kernel Inventory Ledger and Agent Inbox"
      className="border border-border bg-card rounded-none p-4 space-y-4 font-mono"
    >
      {/* Top Status & Valuation / GL Tie */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5 border border-border bg-background px-2 py-0.5 text-[11px] uppercase tracking-wider text-foreground">
            <Package className="h-3.5 w-3.5" aria-hidden="true" />
            Stock Kernel v2
          </span>
          {valuation ? (
            <>
              <span className="text-xs text-muted-foreground">
                Layers: <strong className="text-foreground tabular-nums">{formatInrMinor(valuation.valuationTotalMinor)}</strong>
              </span>
              <span className="text-xs text-muted-foreground">
                GL: <strong className="text-foreground tabular-nums">{formatInrMinor(valuation.glTotalMinor)}</strong>
              </span>
              <span
                className={
                  valuation.tiesOut
                    ? "inline-flex items-center gap-1 border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] text-emerald-500"
                    : "inline-flex items-center gap-1 border border-destructive/30 bg-destructive/10 px-2 py-0.5 text-[11px] text-destructive"
                }
              >
                {valuation.tiesOut ? (
                  <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                ) : (
                  <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                )}
                {valuation.tiesOut ? "INV-GL Ties" : `GL Drift ${formatInrMinor(valuation.diffMinor)}`}
              </span>
            </>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setShowMoves((v) => !v)}
            className="h-7 rounded-none text-[11px]"
          >
            <ArrowRightLeft className="h-3 w-3 mr-1" aria-hidden="true" />
            {showMoves ? "Hide Moves" : `Stock Moves (${moves.length})`}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void loadData()}
            aria-label="Refresh Kernel Inventory Data"
            className="h-7 rounded-none text-[11px]"
          >
            <RefreshCw className="h-3 w-3" aria-hidden="true" />
          </Button>
        </div>
      </div>

      {/* Inline Agent Inbox Strip (demand-planner & inventory-valuer) */}
      {inbox.length > 0 ? (
        <div className="space-y-2">
          <p className="text-[11px] uppercase tracking-wider text-muted-foreground">
            Inventory Agent Inbox ({inbox.length})
          </p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            {inbox.slice(0, 4).map((item) => (
              <div
                key={item._id}
                className="flex items-center justify-between gap-3 border border-border bg-background px-3 py-2 text-xs"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="border border-border px-1.5 py-0.5 text-[10px] uppercase text-muted-foreground">
                      {item.workflowId}
                    </span>
                    <span className="truncate font-medium text-foreground">{item.what}</span>
                  </div>
                  {item.why ? <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{item.why}</p> : null}
                </div>
                {item.proposalId ? (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      disabled={busyId === item._id}
                      onClick={() => void handleProposalDecision(item, "approve")}
                      className="h-7 rounded-none px-2 text-[11px]"
                    >
                      <Check className="h-3 w-3 mr-1" aria-hidden="true" />
                      Approve
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busyId === item._id}
                      onClick={() => void handleProposalDecision(item, "reject")}
                      aria-label={`Reject ${item.what}`}
                      className="h-7 rounded-none px-2 text-[11px]"
                    >
                      <X className="h-3 w-3" aria-hidden="true" />
                    </Button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* Mode: Quants on /inventory/stock */}
      {mode === "stock" && quants.length > 0 ? (
        <div className="space-y-1.5">
          <p className="text-[11px] uppercase tracking-wider text-muted-foreground">
            Live Kernel Quants ({quants.length})
          </p>
          <div className="overflow-x-auto border border-border">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-border bg-muted/40 text-[11px] uppercase text-muted-foreground">
                <tr>
                  <th className="px-3 py-1.5">Item</th>
                  <th className="px-3 py-1.5 text-right">On Hand</th>
                  <th className="px-3 py-1.5 text-right">Reserved</th>
                  <th className="px-3 py-1.5 text-right">Available</th>
                  <th className="px-3 py-1.5 text-right">Avg Cost</th>
                  <th className="px-3 py-1.5 text-right">Value</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {quants.slice(0, 10).map((q) => (
                  <tr key={`${q.itemId}:${q.locationId}:${q.lotId || "default"}`}>
                    <td className="px-3 py-1.5 text-foreground">{q.itemId.slice(-6)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{q.onHand}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{q.reserved}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums font-medium">{q.available}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{formatInrMinor(q.avgCostMinor)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{formatInrMinor(q.valueMinor)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {/* Mode: Kernel Transfer Actions on Receipts / Deliveries */}
      {(mode === "receipts" || mode === "deliveries") && transfers.length > 0 ? (
        <div className="space-y-1.5">
          <p className="text-[11px] uppercase tracking-wider text-muted-foreground">
            Kernel Transfers ({transfers.length})
          </p>
          <div className="divide-y divide-border border border-border bg-background">
            {transfers.slice(0, 6).map((tr) => (
              <div key={tr._id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                <div className="flex items-center gap-3">
                  <span className="font-medium text-foreground">{tr.number}</span>
                  <span className="border border-border px-1.5 py-0.5 text-[10px] uppercase text-muted-foreground">
                    {tr.state}
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    {tr.lines?.length || 0} line(s)
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  {tr.state === "draft" && mode === "deliveries" ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busyId === `${tr._id}:reserve`}
                      onClick={() => void handleTransferTransition(tr, "reserve")}
                      className="h-7 rounded-none px-2 text-[11px]"
                    >
                      Reserve
                    </Button>
                  ) : null}
                  {tr.state !== "done" && tr.state !== "cancelled" ? (
                    <Button
                      type="button"
                      size="sm"
                      disabled={busyId === `${tr._id}:validate`}
                      onClick={() => void handleTransferTransition(tr, "validate")}
                      className="h-7 rounded-none px-2 text-[11px]"
                    >
                      Validate
                    </Button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* Expandable Stock Moves Audit Table */}
      {showMoves && moves.length > 0 ? (
        <div className="space-y-1.5">
          <p className="text-[11px] uppercase tracking-wider text-muted-foreground">
            Recent Append-Only Stock Moves ({moves.length})
          </p>
          <div className="overflow-x-auto border border-border">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-border bg-muted/40 text-[11px] uppercase text-muted-foreground">
                <tr>
                  <th className="px-3 py-1.5">Direction</th>
                  <th className="px-3 py-1.5 text-right">Qty</th>
                  <th className="px-3 py-1.5 text-right">Unit Cost</th>
                  <th className="px-3 py-1.5 text-right">Value</th>
                  <th className="px-3 py-1.5 text-right">At</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {moves.slice(0, 8).map((mv) => (
                  <tr key={mv._id}>
                    <td className="px-3 py-1.5 uppercase text-muted-foreground">{mv.direction || "move"}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{mv.qty}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{formatInrMinor(mv.unitCostMinor)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{formatInrMinor(mv.valueMinor)}</td>
                    <td className="px-3 py-1.5 text-right text-muted-foreground">
                      {mv.at ? new Date(mv.at).toLocaleDateString("en-IN") : "-"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </section>
  );
}

