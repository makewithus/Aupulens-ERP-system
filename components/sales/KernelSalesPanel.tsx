"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Check, Sparkles, ShieldAlert, TrendingUp, Receipt, FileText, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface AttentionItemRow {
  _id: string;
  workflowId: string;
  proposalId?: string;
  severity: string;
  what: string;
  why?: string;
  impactAmount?: number;
}

interface MarginData {
  orderNumber: string;
  revenueMinor: number;
  cogsMinor: number;
  marginMinor: number;
  marginPct: number;
  lines: Array<{
    lineId: string;
    name: string;
    qtyOrdered: number;
    qtyDelivered: number;
    qtyInvoiced: number;
    revenueMinor: number;
    cogsMinor: number;
    marginMinor: number;
    marginPct: number;
  }>;
}

function formatInrMinor(minor: number): string {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(
    (minor || 0) / 100,
  );
}

/**
 * SAL-06: Kernel Q2C actions, sales-desk quote drafting, credit-controller queue,
 * and live Revenue vs COGS Margin panel. Renders only when `kernel.sales.enabled` is true.
 */
export function KernelSalesPanel({
  mode,
  orderId,
  order,
  onMutated,
}: {
  mode: "quotes" | "orders" | "order-detail";
  orderId?: string;
  order?: any;
  onMutated?: () => void;
}) {
  const [kernelEnabled, setKernelEnabled] = useState(false);
  const [inbox, setInbox] = useState<AttentionItemRow[]>([]);
  const [margin, setMargin] = useState<MarginData | null>(null);
  const [draftText, setDraftText] = useState("");
  const [busy, setBusy] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    try {
      const mRes = await fetch("/api/v2/sales/migration", { cache: "no-store" });
      if (!mRes.ok) return;
      const mData = await mRes.json();
      if (!mData?.kernelEnabled) {
        setKernelEnabled(false);
        return;
      }
      setKernelEnabled(true);

      const attRes = await fetch("/api/v2/attention?module=sales&state=open&limit=8", { cache: "no-store" });
      if (attRes.ok) {
        const aData = await attRes.json();
        setInbox(Array.isArray(aData.items) ? aData.items : []);
      }

      if (mode === "order-detail" && orderId) {
        const mgRes = await fetch(`/api/v2/sales/orders/${orderId}/margin`, { cache: "no-store" });
        if (mgRes.ok) {
          const mg = await mgRes.json();
          if (mg.success) setMargin(mg);
        }
      }
    } catch {
      setKernelEnabled(false);
    }
  }, [mode, orderId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  async function handleDraftQuote() {
    if (!draftText.trim()) return;
    setBusy(true);
    try {
      const res = await fetch("/api/v2/sales/quotes/draft-from", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ emailText: draftText.trim() }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || "Could not draft quote");
      toast.success("Sales desk quote proposal drafted to inbox");
      setDraftText("");
      await loadData();
      onMutated?.();
    } catch (err: any) {
      toast.error(err?.message || "Draft failed");
    } finally {
      setBusy(false);
    }
  }

  async function handleKernelOrderAction(action: "confirm" | "release" | "cancel") {
    if (!orderId) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/v2/docs/sales.order/${orderId}/actions/${action}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": `ui-${orderId}-${action}-${Date.now()}`,
        },
        body: JSON.stringify(action === "cancel" ? { reason: "Cancelled from order workspace" } : {}),
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || `Action ${action} failed`);
      toast.success(`Order ${json.doc?.status ?? action}`);
      await loadData();
      onMutated?.();
    } catch (err: any) {
      toast.error(err?.message || "Order action failed");
    } finally {
      setBusy(false);
    }
  }

  async function handleIssueDeliveredInvoice() {
    if (!orderId) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/v2/sales/orders/${orderId}/invoice`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": `ui-inv-${orderId}-${Date.now()}`,
        },
        body: JSON.stringify({ requestIrn: true }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || "Invoice issue failed");
      const irn = json.einvoice;
      const irnNote = irn?.test ? " with a test IRN (not registered)" : irn?.irn?.irn ? " + IRN" : "";
      toast.success(`Issued invoice ${json.invoice?.number ?? ""}${irnNote}`);
      if (irn?.error) toast.warning(`No IRN was generated. ${irn.error}`);
      await loadData();
      onMutated?.();
    } catch (err: any) {
      toast.error(err?.message || "Invoice failed");
    } finally {
      setBusy(false);
    }
  }

  async function decideProposal(item: AttentionItemRow, decision: "approve" | "reject") {
    if (!item.proposalId) return;
    setBusyId(item._id);
    try {
      const res = await fetch(`/api/v2/proposals/${item.proposalId}/decide`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision, reason: decision === "reject" ? "Rejected from Sales kernel workspace" : undefined }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || "Decision failed");
      toast.success(decision === "approve" ? "Proposal approved" : "Proposal rejected");
      await loadData();
      onMutated?.();
    } catch (err: any) {
      toast.error(err?.message || "Decision failed");
    } finally {
      setBusyId(null);
    }
  }

  if (!kernelEnabled) return null;

  return (
    <div className="space-y-4 border border-border/60 bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-primary" />
          <span className="font-mono text-xs uppercase tracking-wider text-muted-foreground">
            Kernel Q2C &amp; Sales Agents
          </span>
        </div>
        {mode === "order-detail" && orderId && (
          <div className="flex flex-wrap items-center gap-2">
            {["draft", "approved"].includes(String(order?.status)) && (
              <Button
                size="sm"
                disabled={busy}
                className="rounded-none font-mono text-[11px] uppercase"
                onClick={() => void handleKernelOrderAction("confirm")}
              >
                Confirm (Credit + ATP + Delivery)
              </Button>
            )}
            {order?.status === "on_hold" && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                className="rounded-none border-amber-500/40 text-amber-500 font-mono text-[11px] uppercase"
                onClick={() => void handleKernelOrderAction("release")}
              >
                <ShieldAlert className="mr-1.5 h-3.5 w-3.5" /> Release Credit Hold
              </Button>
            )}
            {["confirmed", "partially_delivered", "delivered"].includes(String(order?.status)) && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                className="rounded-none font-mono text-[11px] uppercase"
                onClick={() => void handleIssueDeliveredInvoice()}
              >
                <Receipt className="mr-1.5 h-3.5 w-3.5" /> Issue Invoice + IRN
              </Button>
            )}
          </div>
        )}
      </div>

      {mode === "quotes" && (
        <div className="flex flex-col sm:flex-row gap-2">
          <Input
            id="sales-desk-draft-input"
            name="salesDeskDraft"
            placeholder="Paste customer email or PO (e.g. Pune Opticals — 10 x SB-10)..."
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
            className="rounded-none text-sm"
          />
          <Button
            disabled={busy || !draftText.trim()}
            className="rounded-none font-mono text-[11px] uppercase shrink-0"
            onClick={() => void handleDraftQuote()}
          >
            <FileText className="mr-1.5 h-3.5 w-3.5" /> Draft with Sales Desk
          </Button>
        </div>
      )}

      {mode === "order-detail" && margin && (
        <div className="border border-border/40 p-3 space-y-2">
          <div className="flex items-center justify-between text-xs font-mono uppercase tracking-wider text-muted-foreground">
            <span className="flex items-center gap-1.5">
              <TrendingUp className="h-3.5 w-3.5" /> Live Order Margin ({margin.orderNumber})
            </span>
            <span>
              Invoiced {formatInrMinor(margin.revenueMinor)} · COGS {formatInrMinor(margin.cogsMinor)} · Margin{" "}
              <strong className="text-foreground">
                {formatInrMinor(margin.marginMinor)} ({margin.marginPct}%)
              </strong>
            </span>
          </div>
          {margin.lines.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-border/30 text-left font-mono text-[10px] uppercase text-muted-foreground">
                    <th className="py-1.5 pr-3">Item</th>
                    <th className="py-1.5 pr-3">Ord / Del / Inv</th>
                    <th className="py-1.5 pr-3 text-right">Invoiced</th>
                    <th className="py-1.5 pr-3 text-right">COGS</th>
                    <th className="py-1.5 text-right">Margin</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/20">
                  {margin.lines.map((l) => (
                    <tr key={l.lineId}>
                      <td className="py-1.5 pr-3">{l.name}</td>
                      <td className="py-1.5 pr-3 font-mono">
                        {l.qtyOrdered} / {l.qtyDelivered} / {l.qtyInvoiced}
                      </td>
                      <td className="py-1.5 pr-3 text-right font-mono">{formatInrMinor(l.revenueMinor)}</td>
                      <td className="py-1.5 pr-3 text-right font-mono">{formatInrMinor(l.cogsMinor)}</td>
                      <td className="py-1.5 text-right font-mono">
                        {formatInrMinor(l.marginMinor)} ({l.marginPct}%)
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {inbox.length > 0 && (
        <div className="space-y-2">
          <div className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
            Open Sales Agent Proposals &amp; Credit Attention ({inbox.length})
          </div>
          <div className="grid gap-2">
            {inbox.map((item) => (
              <div key={item._id} className="flex flex-wrap items-center justify-between gap-2 border border-border/40 px-3 py-2 text-xs">
                <div className="min-w-0">
                  <div className="font-medium text-foreground">
                    <span className="font-mono text-[10px] uppercase text-muted-foreground mr-2">[{item.workflowId}]</span>
                    {item.what}
                  </div>
                  {item.why && <div className="text-muted-foreground truncate max-w-2xl">{item.why}</div>}
                </div>
                {item.proposalId && (
                  <div className="flex items-center gap-1.5 shrink-0">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busyId === item._id}
                      className="h-7 rounded-none px-2 font-mono text-[10px] uppercase"
                      onClick={() => void decideProposal(item, "approve")}
                    >
                      <Check className="mr-1 h-3 w-3" /> Approve
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busyId === item._id}
                      className="h-7 rounded-none px-2 font-mono text-[10px] uppercase text-muted-foreground"
                      onClick={() => void decideProposal(item, "reject")}
                    >
                      <X className="mr-1 h-3 w-3" /> Reject
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

