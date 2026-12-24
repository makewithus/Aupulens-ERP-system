"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { signOut, useSession } from "next-auth/react";
import { Check, ExternalLink, FileSpreadsheet, PackageCheck, Plus, RefreshCw, ShieldAlert, Sparkles, X } from "lucide-react";
import { toast } from "sonner";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { Button } from "@/components/ui/button";
import { StatCard } from "@/components/admin/StatCard";
import { BuyCreateForm } from "@/components/procurement/BuyCreateForm";
import { RecordQuoteForm } from "@/components/procurement/RecordQuoteForm";
import { loadVendors, readJson, runDocAction, type VendorOption } from "@/lib/purchase/buyClient";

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
  const [vendors, setVendors] = useState<VendorOption[]>([]);
  const [notLoaded, setNotLoaded] = useState<Record<string, string>>({});
  const [creating, setCreating] = useState<"requisition" | "rfq" | null>(null);
  const [quotingRfq, setQuotingRfq] = useState<any>(null);

  const loadWorkspace = useCallback(async () => {
    setLoading(true);
    const failed: Record<string, string> = {};
    // Each part loads on its own; one that fails is named on the page instead of looking empty.
    const part = async (name: string, load: () => Promise<void>) => {
      try {
        await load();
      } catch (error) {
        failed[name] = error instanceof Error ? error.message : "Could not load";
      }
    };
    const get = async (url: string) => readJson(await fetch(url, { cache: "no-store" }), "Could not load");
    await Promise.all([
      part("Requisitions", async () => setRequisitions((await get("/api/v2/docs/purchase.requisition?limit=30")).items || [])),
      part("Requests for quotes", async () => setRfqs((await get("/api/v2/docs/purchase.rfq?limit=30")).items || [])),
      part("Purchase orders", async () => setOrders((await get("/api/v2/docs/purchase.order?limit=50")).items || [])),
      part("MSME dues", async () => setMsmeReport((await get("/api/v2/purchase/msme-dues")).report || null)),
      part("Agent inbox", async () => setInbox((await get("/api/v2/attention?module=procurement&state=open&limit=10")).items || [])),
      part("Vendors", async () => setVendors(await loadVendors())),
    ]);
    setNotLoaded(failed);
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  const supplierName = (id: unknown) => vendors.find((v) => v._id === String(id))?.header.name ?? `Supplier ${String(id).slice(-6)}`;

  async function transitionDoc(docType: string, doc: any, action: string, done: string, payload?: Record<string, unknown>) {
    setBusyId(`${doc._id}:${action}`);
    try {
      const { notice } = await runDocAction(docType, doc, action, payload);
      toast.success(done);
      if (notice) toast.info(notice);
      await loadWorkspace();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update");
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
      dashboardTitle="Procurement"
      pageName="Buy Workspace"
      breadcrumbs={[{ label: "Buy Workspace" }]}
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
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" onClick={() => setCreating("requisition")} className="rounded-none">
              <Plus className="h-3.5 w-3.5 mr-1.5" aria-hidden="true" />
              New requisition
            </Button>
            <Button type="button" size="sm" onClick={() => setCreating("rfq")} className="rounded-none">
              <Plus className="h-3.5 w-3.5 mr-1.5" aria-hidden="true" />
              Request quotes
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => void loadWorkspace()} className="rounded-none">
              <RefreshCw className="h-3.5 w-3.5 mr-1.5" aria-hidden="true" />
              Refresh
            </Button>
          </div>
        </div>

        {Object.keys(notLoaded).length > 0 ? (
          <div role="alert" className="border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
            {Object.entries(notLoaded).map(([name, why]) => <p key={name}>{name} not loaded: {why}</p>)}
          </div>
        ) : null}

        {/* KPI Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <StatCard title="Open Requisitions" value={requisitions.filter((r) => ["draft", "submitted", "approved"].includes(r.state)).length} icon={FileSpreadsheet} iconTone="info" />
          <StatCard title="Active RFQs" value={rfqs.filter((r) => ["draft", "sent", "closed"].includes(r.state)).length} icon={Sparkles} iconTone="muted" />
          <StatCard title="Purchase Orders" value={orders.length} icon={PackageCheck} iconTone="success" />
          <StatCard
            title="MSME Overdue"
            value={msmeReport ? formatInrMinor(msmeReport.totalOverdueMinor) : "Not checked"}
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
                  <tr><td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">{notLoaded["Purchase orders"] ? "Purchase orders could not be loaded." : "No purchase orders yet."}</td></tr>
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
                          <Button type="button" size="sm" variant="outline" disabled={busyId === `${po._id}:submit`} onClick={() => void transitionDoc("purchase.order", po, "submit", "Sent for approval")} className="h-7 rounded-none text-[11px]">Submit</Button>
                        ) : null}
                        {po.status === "pending_approval" ? (
                          <Button type="button" size="sm" disabled={busyId === `${po._id}:approve`} onClick={() => void transitionDoc("purchase.order", po, "approve", "Order approved")} className="h-7 rounded-none text-[11px]">Approve</Button>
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
              <p className="p-6 text-xs text-center text-muted-foreground">{loading ? "Loading requisitions..." : notLoaded.Requisitions ? "Requisitions could not be loaded." : "No requisitions yet. Use New requisition to ask for something to be bought."}</p>
            ) : requisitions.map((r) => (
              <div key={r._id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs">
                <div>
                  <span className="font-medium text-foreground mr-2">{r.number}</span>
                  <span className="border border-border px-1.5 py-0.5 text-[10px] uppercase">{r.state}</span>
                  <p className="text-[11px] text-muted-foreground mt-0.5">{r.lines?.length || 0} line(s) · Source: {r.source}</p>
                </div>
                <div className="flex gap-1.5">
                  {r.state === "draft" ? <Button type="button" size="sm" disabled={busyId === `${r._id}:submit`} onClick={() => void transitionDoc("purchase.requisition", r, "submit", "Sent for approval")} className="h-7 rounded-none text-[11px]">Submit</Button> : null}
                  {r.state === "submitted" ? <Button type="button" size="sm" disabled={busyId === `${r._id}:approve`} onClick={() => void transitionDoc("purchase.requisition", r, "approve", "Requisition approved")} className="h-7 rounded-none text-[11px]">Approve</Button> : null}
                </div>
              </div>
            ))}
          </div>
        ) : null}

        {/* RFQ Side-by-Side Comparison Tab */}
        {tab === "rfqs" ? (
          <div className="space-y-3">
            {rfqs.length === 0 ? (
              <div className="border border-border bg-card p-6 text-xs text-center text-muted-foreground">{loading ? "Loading requests for quotes..." : notLoaded["Requests for quotes"] ? "Requests for quotes could not be loaded." : "No requests for quotes yet. Use Request quotes to ask suppliers for prices."}</div>
            ) : rfqs.map((rfq) => (
              <div key={rfq._id} className="border border-border bg-card p-4 space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-foreground">{rfq.number} · <span className="uppercase text-muted-foreground">{rfq.state}</span></span>
                  <div className="flex items-center gap-2">
                    <span className="text-muted-foreground">{rfq.replies?.length || 0} supplier quote(s)</span>
                    {rfq.state === "draft" ? (
                      <Button type="button" size="sm" disabled={busyId === `${rfq._id}:send`} onClick={() => void transitionDoc("purchase.rfq", rfq, "send", "Marked as sent. Email the suppliers yourself; Aupulens does not send it.")} className="h-7 rounded-none text-[11px]">Mark as sent</Button>
                    ) : null}
                    {["sent", "closed"].includes(rfq.state) ? (
                      <Button type="button" size="sm" variant="outline" onClick={() => setQuotingRfq(rfq)} className="h-7 rounded-none text-[11px]">Record quote</Button>
                    ) : null}
                  </div>
                </div>
                {Array.isArray(rfq.replies) && rfq.replies.length > 0 ? (
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                    {rfq.replies.map((rep: any) => (
                      <div key={String(rep._id || rep.partyId)} className="border border-border bg-background p-2.5 flex items-center justify-between">
                        <div>
                          <div className="text-foreground">{supplierName(rep.partyId)}</div>
                          <div className="text-[11px] text-muted-foreground">
                            {formatInrMinor((rfq.lines || []).reduce((sum: number, l: any) => sum + Math.round(l.qty * (rep.lines?.find((q: any) => q.lineRef === l._id)?.unitPriceMinor ?? 0)), 0))} before tax · {Math.max(0, ...(rep.lines || []).map((q: any) => q.leadTimeDays))} days
                          </div>
                        </div>
                        {["sent", "closed"].includes(rfq.state) ? (
                          <Button type="button" size="sm" disabled={busyId === `${rfq._id}:award`} onClick={() => void transitionDoc("purchase.rfq", rfq, "award", "Awarded. The purchase order is saved as a draft.", { partyId: String(rep.partyId) })} className="h-7 rounded-none text-[11px]">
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
                  <tr><td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">{msmeReport ? "No open MSME vendor dues." : "Not checked."}</td></tr>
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

        {creating ? (
          <BuyCreateForm
            kind={creating}
            requisitions={requisitions.filter((r) => r.state === "approved")}
            vendors={vendors}
            onClose={() => setCreating(null)}
            onCreated={() => {
              setTab(creating === "rfq" ? "rfqs" : "requisitions");
              setCreating(null);
              void loadWorkspace();
            }}
          />
        ) : null}
        {quotingRfq ? (
          <RecordQuoteForm
            rfq={quotingRfq}
            vendors={vendors}
            onClose={() => setQuotingRfq(null)}
            onSaved={() => {
              setQuotingRfq(null);
              void loadWorkspace();
            }}
          />
        ) : null}
      </div>
    </DashboardLayout>
  );
}

