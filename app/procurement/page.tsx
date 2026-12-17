"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { signOut, useSession } from "next-auth/react";
import { Check, ExternalLink, FileSpreadsheet, PackageCheck, RefreshCw, ShieldAlert, Sparkles, X } from "lucide-react";
import { toast } from "sonner";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { Button } from "@/components/ui/button";
import { StatCard } from "@/components/admin/StatCard";

function formatInrMinor(minor: number): string {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(
    (minor || 0) / 100,
  );
}

/**
 * PRC-06 (Cross-module 05 pp. 1-4, 7): Buy Workspace — Requisition Queue, RFQ Comparison,
 * PO List w/ Receipt & Bill progress bars + 3-way match inspection, MSME 45-day dues, and Agent Inbox.
 */
export default function ProcurementWorkspacePage() {
  const { data: session } = useSession();
  const [tab, setTab] = useState<"requisitions" | "rfqs" | "orders" | "msme">("orders");
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [requisitions, setRequisitions] = useState<any[]>([]);
  const [rfqs, setRfqs] = useState<any[]>([]);
  const [orders, setOrders] = useState<any[]>([]);
  const [msmeReport, setMsmeReport] = useState<any>(null);
  const [inbox, setInbox] = useState<any[]>([]);
  const [matchPreview, setMatchPreview] = useState<any>(null);

  const loadWorkspace = useCallback(async () => {
    setLoading(true);
    try {
      const [reqR, rfqR, poR, msmeR, attR] = await Promise.all([
        fetch("/api/v2/docs/purchase.requisition?limit=30", { cache: "no-store" }),
        fetch("/api/v2/docs/purchase.rfq?limit=30", { cache: "no-store" }),
        fetch("/api/v2/docs/purchase.order?limit=50", { cache: "no-store" }),
        fetch("/api/v2/purchase/msme-dues", { cache: "no-store" }),
        fetch("/api/v2/attention?module=procurement&state=open&limit=10", { cache: "no-store" }),
      ]);
      if (reqR.ok) setRequisitions((await reqR.json()).items || []);
      if (rfqR.ok) setRfqs((await rfqR.json()).items || []);
      if (poR.ok) setOrders((await poR.json()).items || []);
      if (msmeR.ok) setMsmeReport((await msmeR.json()).report || null);
      if (attR.ok) setInbox((await attR.json()).items || []);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  async function transitionDoc(docType: string, id: string, action: string, payload?: Record<string, unknown>) {
    setBusyId(`${id}:${action}`);
    try {
      const res = await fetch(`/api/v2/docs/${docType}/${id}/actions/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idempotencyKey: `ui:${docType}:${id}:${action}:${Date.now()}`, ...(payload ? { payload } : {}) }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(d.error || `Failed to run ${action}`);
        return;
      }
      toast.success(`Updated (${action})`);
      await loadWorkspace();
    } finally {
      setBusyId(null);
    }
  }

  async function decideProposal(item: any, decision: "approve" | "reject") {
    if (!item.proposalId) return;
    setBusyId(item._id);
    try {
      const res = await fetch(`/api/v2/proposals/${item.proposalId}/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision }),
      });
      if (!res.ok) {
        toast.error((await res.json().catch(() => ({}))).error || "Proposal action failed");
        return;
      }
      toast.success(decision === "approve" ? "Proposal approved" : "Proposal rejected");
      await loadWorkspace();
    } finally {
      setBusyId(null);
    }
  }

  async function inspectMatch(poId: string) {
    const res = await fetch(`/api/v2/purchase/orders/${poId}/match`, { cache: "no-store" });
    if (res.ok) setMatchPreview((await res.json()).match || null);
    else toast.error("Could not load 3-way match snapshot");
  }

  return (
    <DashboardLayout
      sidebarSections={financeSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Procurement · Buy Workspace"
      pageName="Buy Workspace"
      breadcrumbs={[{ label: "Procurement", href: "/procurement" }, { label: "Buy Workspace" }]}
      userName={session?.user?.name || "Buyer"}
      userEmail={session?.user?.email || ""}
      userRole={(session?.user as any)?.role || "procurement"}
      onSignOut={() => signOut({ callbackUrl: "/auth" })}
      onRefresh={loadWorkspace}
    >
      <div className="p-4 sm:p-6 lg:p-8 space-y-6 font-mono min-w-0 max-w-full">
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-border pb-4">
          <div>
            <p className="text-[11px] uppercase tracking-widest text-muted-foreground">Procurement · P2P</p>
            <h1 className="font-sans text-3xl font-normal tracking-tight text-foreground">Buy Workspace</h1>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => void loadWorkspace()} className="rounded-none">
            <RefreshCw className="h-3.5 w-3.5 mr-1.5" aria-hidden="true" />
            Refresh
          </Button>
        </div>

        {/* KPI Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <StatCard title="Open Requisitions" value={requisitions.filter((r) => ["draft", "submitted", "approved"].includes(r.state)).length} icon={FileSpreadsheet} iconTone="info" />
          <StatCard title="Active RFQs" value={rfqs.filter((r) => ["draft", "sent", "closed"].includes(r.state)).length} icon={Sparkles} iconTone="muted" />
          <StatCard title="Purchase Orders" value={orders.length} icon={PackageCheck} iconTone="success" />
          <StatCard
            title="MSME Overdue"
            value={formatInrMinor(msmeReport?.totalOverdueMinor ?? 0)}
            icon={ShieldAlert}
            iconTone={(msmeReport?.totalOverdueMinor ?? 0) > 0 ? "warning" : "success"}
          />
        </div>

        {/* Buyer & Spend Auditor Inbox */}
        {inbox.length > 0 ? (
          <section aria-label="Procurement Agent Inbox" className="border border-border bg-card p-4 space-y-2">
            <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Buyer &amp; Spend Auditor Inbox ({inbox.length})</p>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              {inbox.slice(0, 6).map((item) => (
                <div key={item._id} className="flex items-center justify-between gap-2 border border-border bg-background px-3 py-2 text-xs">
                  <div className="min-w-0">
                    <span className="inline-block border border-border px-1.5 py-0.5 text-[10px] uppercase mr-2 text-muted-foreground">
                      {item.workflowId}
                    </span>
                    <span className="font-medium text-foreground">{item.what}</span>
                    {item.why ? <p className="truncate text-[11px] text-muted-foreground mt-0.5">{item.why}</p> : null}
                  </div>
                  {item.proposalId ? (
                    <div className="flex shrink-0 gap-1">
                      <Button type="button" size="sm" disabled={busyId === item._id} onClick={() => void decideProposal(item, "approve")} className="h-7 rounded-none px-2 text-[11px]">
                        <Check className="h-3 w-3 mr-1" aria-hidden="true" /> Approve
                      </Button>
                      <Button type="button" variant="outline" size="sm" disabled={busyId === item._id} onClick={() => void decideProposal(item, "reject")} aria-label={`Reject ${item.what}`} className="h-7 rounded-none px-2 text-[11px]">
                        <X className="h-3 w-3" aria-hidden="true" />
                      </Button>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          </section>
        ) : null}

        {/* Navigation Tabs */}
        <div role="tablist" aria-label="Procurement Workspace Sections" className="flex flex-wrap gap-2 border-b border-border pb-2">
          {([
            ["orders", `Purchase Orders (${orders.length})`],
            ["requisitions", `Requisitions (${requisitions.length})`],
            ["rfqs", `RFQ Comparison (${rfqs.length})`],
            ["msme", `MSME 45-Day Dues (${msmeReport?.count ?? 0})`],
          ] as const).map(([key, label]) => (
            <Button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              variant={tab === key ? "default" : "outline"}
              size="sm"
              onClick={() => setTab(key)}
              className="rounded-none text-xs"
            >
              {label}
            </Button>
          ))}
        </div>

        {/* Orders Table w/ Receipt & Bill Progress Bars */}
        {tab === "orders" ? (
          <div className="border border-border bg-card overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-border bg-muted/40 text-[11px] uppercase text-muted-foreground">
                <tr>
                  <th className="px-3 py-2">PO Number</th>
                  <th className="px-3 py-2">Status</th>
                  <th className="px-3 py-2">Received</th>
                  <th className="px-3 py-2">Billed</th>
                  <th className="px-3 py-2 text-right">Total</th>
                  <th className="px-3 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {loading ? (
                  <tr><td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">Loading orders...</td></tr>
                ) : orders.length === 0 ? (
                  <tr><td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">No purchase orders yet.</td></tr>
                ) : orders.map((po) => {
                  const lines = Array.isArray(po.orderLines) ? po.orderLines : [];
                  const ordered = lines.reduce((s: number, l: any) => s + Number(l.productQty || 0), 0);
                  const received = lines.reduce((s: number, l: any) => s + Number(l.receivedQty || 0), 0);
                  const billed = lines.reduce((s: number, l: any) => s + Number(l.billedQty || 0), 0);
                  const recPct = ordered > 0 ? Math.min(100, Math.round((received / ordered) * 100)) : 0;
                  const billPct = ordered > 0 ? Math.min(100, Math.round((billed / ordered) * 100)) : 0;
                  return (
                    <tr key={po._id}>
                      <td className="px-3 py-2 font-medium text-foreground">
                        <div>{po.name}</div>
                        {po.partyId || po.partnerId ? (
                          <Link href={`/procurement/suppliers/${String(po.partyId ?? po.partnerId)}`} className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:underline">
                            Supplier 360 <ExternalLink className="h-3 w-3" aria-hidden="true" />
                          </Link>
                        ) : null}
                      </td>
                      <td className="px-3 py-2"><span className="border border-border px-1.5 py-0.5 text-[10px] uppercase">{po.status}</span></td>
                      <td className="px-3 py-2 w-36">
                        <div className="flex justify-between text-[11px] mb-1"><span>{received}/{ordered}</span><span>{recPct}%</span></div>
                        <div className="h-1.5 bg-muted"><div className="h-full bg-emerald-500" style={{ width: `${recPct}%` }} /></div>
                      </td>
                      <td className="px-3 py-2 w-36">
                        <div className="flex justify-between text-[11px] mb-1"><span>{billed}/{ordered}</span><span>{billPct}%</span></div>
                        <div className="h-1.5 bg-muted"><div className="h-full bg-blue-500" style={{ width: `${billPct}%` }} /></div>
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">{new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" }).format(po.totals?.amountTotal || 0)}</td>
                      <td className="px-3 py-2 text-right space-x-1">
                        {po.status === "draft" ? (
                          <Button type="button" size="sm" variant="outline" disabled={busyId === `${po._id}:submit`} onClick={() => void transitionDoc("purchase.order", po._id, "submit")} className="h-7 rounded-none text-[11px]">Submit</Button>
                        ) : null}
                        {po.status === "pending_approval" ? (
                          <Button type="button" size="sm" disabled={busyId === `${po._id}:approve`} onClick={() => void transitionDoc("purchase.order", po._id, "approve")} className="h-7 rounded-none text-[11px]">Approve</Button>
                        ) : null}
                        <Button type="button" size="sm" variant="ghost" onClick={() => void inspectMatch(po._id)} className="h-7 rounded-none text-[11px]">3-Way Match</Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}

        {/* Requisitions Tab */}
        {tab === "requisitions" ? (
          <div className="border border-border bg-card divide-y divide-border">
            {requisitions.length === 0 ? (
              <p className="p-6 text-xs text-center text-muted-foreground">No requisitions in queue.</p>
            ) : requisitions.map((r) => (
              <div key={r._id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs">
                <div>
                  <span className="font-medium text-foreground mr-2">{r.number}</span>
                  <span className="border border-border px-1.5 py-0.5 text-[10px] uppercase">{r.state}</span>
                  <p className="text-[11px] text-muted-foreground mt-0.5">{r.lines?.length || 0} line(s) · Source: {r.source}</p>
                </div>
                <div className="flex gap-1.5">
                  {r.state === "draft" ? <Button type="button" size="sm" onClick={() => void transitionDoc("purchase.requisition", r._id, "submit")} className="h-7 rounded-none text-[11px]">Submit</Button> : null}
                  {r.state === "submitted" ? <Button type="button" size="sm" onClick={() => void transitionDoc("purchase.requisition", r._id, "approve")} className="h-7 rounded-none text-[11px]">Approve</Button> : null}
                </div>
              </div>
            ))}
          </div>
        ) : null}

        {/* RFQ Side-by-Side Comparison Tab */}
        {tab === "rfqs" ? (
          <div className="space-y-3">
            {rfqs.length === 0 ? (
              <div className="border border-border bg-card p-6 text-xs text-center text-muted-foreground">No RFQs active.</div>
            ) : rfqs.map((rfq) => (
              <div key={rfq._id} className="border border-border bg-card p-4 space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-foreground">{rfq.number} · <span className="uppercase text-muted-foreground">{rfq.state}</span></span>
                  <span className="text-muted-foreground">{rfq.replies?.length || 0} supplier quote(s)</span>
                </div>
                {Array.isArray(rfq.replies) && rfq.replies.length > 0 ? (
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                    {rfq.replies.map((rep: any) => (
                      <div key={String(rep._id || rep.partyId)} className="border border-border bg-background p-2.5 flex items-center justify-between">
                        <div>
                          <div className="text-foreground">Supplier {String(rep.partyId).slice(-6)}</div>
                          <div className="text-[11px] text-muted-foreground">
                            {formatInrMinor(rep.lines?.[0]?.unitPriceMinor || 0)} · {rep.lines?.[0]?.leadTimeDays ?? 7}d
                          </div>
                        </div>
                        {rfq.state !== "awarded" ? (
                          <Button type="button" size="sm" onClick={() => void transitionDoc("purchase.rfq", rfq._id, "award", { partyId: String(rep.partyId) })} className="h-7 rounded-none text-[11px]">
                            Award
                          </Button>
                        ) : String(rfq.awardedPartyId) === String(rep.partyId) ? (
                          <span className="text-[10px] uppercase border border-emerald-500/40 bg-emerald-500/10 text-emerald-500 px-1.5 py-0.5">Winner</span>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}

        {/* MSME 45-Day Dues Tab */}
        {tab === "msme" ? (
          <div className="border border-border bg-card overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-border bg-muted/40 text-[11px] uppercase text-muted-foreground">
                <tr>
                  <th className="px-3 py-2">Bill</th>
                  <th className="px-3 py-2">MSME Supplier</th>
                  <th className="px-3 py-2">Statutory Due</th>
                  <th className="px-3 py-2 text-right">Due Amount</th>
                  <th className="px-3 py-2">43B(h)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {(msmeReport?.rows || []).length === 0 ? (
                  <tr><td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">No open MSME vendor dues.</td></tr>
                ) : (msmeReport?.rows || []).map((row: any) => (
                  <tr key={row.billId}>
                    <td className="px-3 py-2 text-foreground">{row.billNumber}</td>
                    <td className="px-3 py-2">{row.supplierName} ({row.msmeCategory})</td>
                    <td className="px-3 py-2">{new Date(row.statutoryDueDate).toLocaleDateString("en-IN")}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{formatInrMinor(row.amountResidualMinor)}</td>
                    <td className="px-3 py-2">
                      {row.disallowed43Bh ? (
                        <span className="border border-destructive/40 bg-destructive/10 text-destructive px-1.5 py-0.5 text-[10px] uppercase">Disallowed</span>
                      ) : row.overdue ? (
                        <span className="border border-amber-500/40 bg-amber-500/10 text-amber-500 px-1.5 py-0.5 text-[10px] uppercase">Overdue</span>
                      ) : (
                        <span className="text-muted-foreground">{row.daysUntilStatutoryDue}d left</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}

        {/* 3-Way Match Drawer Box */}
        {matchPreview ? (
          <section aria-label="PO Three-Way Match Details" className="border border-border bg-card p-4 space-y-2 text-xs">
            <div className="flex items-center justify-between border-b border-border pb-2">
              <span className="font-medium text-foreground">3-Way Match · {matchPreview.poNumber} ({matchPreview.status})</span>
              <Button type="button" size="sm" variant="ghost" onClick={() => setMatchPreview(null)} className="h-6 rounded-none">Close</Button>
            </div>
            {(matchPreview.lines || []).map((l: any) => (
              <div key={l.lineId} className="flex flex-wrap justify-between gap-2 py-1 border-b border-border/50 last:border-b-0">
                <span>{l.name}</span>
                <span className="tabular-nums text-muted-foreground">
                  Ordered: {l.qtyOrdered} · Received: {l.qtyReceived} · Billed: {l.qtyBilled}
                </span>
              </div>
            ))}
          </section>
        ) : null}
      </div>
    </DashboardLayout>
  );
}

