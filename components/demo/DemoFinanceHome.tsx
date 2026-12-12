"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowRight,
  Building2,
  CheckCircle2,
  Compass,
  FileCheck2,
  Landmark,
  Loader2,
  Package,
  Receipt,
  Sparkles,
  TrendingUp,
  Wallet,
} from "lucide-react";
import { StatCard } from "@/components/finance/StatCard";
import { FinancePageHeader } from "@/components/finance/FinancePageHeader";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "sonner";
import { formatInrCompact, formatInrExact } from "./demoFormat";

interface DemoOverviewData {
  kpis: {
    bankBalance: number;
    receivablesTotal: number;
    payablesTotal: number;
    inventoryTotal: number;
    openInvoicesCount: number;
    openBillsCount: number;
    totalIncome: number;
    totalExpenses: number;
    netProfit: number;
  };
  attentionItems: Array<{
    id: string;
    workflowId: string;
    priority: string;
    what: string;
    why: string;
    impactAmount: number | null;
    status: string;
  }>;
  heldPayment: {
    vendorCode: string;
    vendorName: string;
    gstin: string;
    amount: number;
    reason: string;
    status: string;
  } | null;
  bankActivity: {
    totalLines: number;
    reconciledLines: number;
    openCount: number;
    matchedCount: number;
    reviewCount: number;
    unknownCount: number;
  };
}

export function DemoFinanceHome() {
  const [data, setData] = useState<DemoOverviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [approving, setApproving] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/demo/finance", { cache: "no-store" });
      if (!res.ok) throw new Error("Could not load Kaveri demo overview");
      const json = (await res.json()) as DemoOverviewData;
      setData(json);
    } catch {
      toast.error("Failed to load live demo workspace data.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const onUpdated = () => {
      void load();
    };
    window.addEventListener("aupulens:demo-data-updated", onUpdated);
    return () => window.removeEventListener("aupulens:demo-data-updated", onUpdated);
  }, [load]);

  const handleApproveHeld = async () => {
    if (approving) return;
    setApproving(true);
    try {
      const res = await fetch("/api/demo/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve_payment" }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Approval failed");
      toast.success(json.message || "Payment released");
      await load();
    } catch (err: any) {
      toast.error(err?.message || "Failed to approve payment");
    } finally {
      setApproving(false);
    }
  };

  const handleOpenTour = (step = 0) => {
    window.dispatchEvent(new CustomEvent("aupulens:demo-tour-open", { detail: { step } }));
  };

  const stopTargetForWorkflow = (wf: string) => {
    if (wf === "payment_approval") return null;
    if (wf === "dunning") return "/finance/demo/receivables";
    if (wf === "bank_match_review") return "/finance/demo/activity";
    return "/finance/expenses";
  };

  return (
    <div className="space-y-6 pb-28 sm:pb-24">
      <FinancePageHeader
        category="Morning Brief · Kaveri Precision Industries Pvt Ltd"
        title="Finance Control Tower"
        description="Live 24-month manufacturing ledger · Coimbatore (GSTIN 33AAKCK7342M1Z5) · All Trial Balance numbers reconcile to ₹0.00."
        actions={
          <>
            <Button variant="outline" size="sm" className="whitespace-nowrap" onClick={() => handleOpenTour(0)}>
              <Compass className="mr-1.5 h-4 w-4" />
              Guided Tour (6 stops)
            </Button>
            <Button asChild size="sm" className="whitespace-nowrap">
              <Link href="/finance/demo/pnl">
                <TrendingUp className="mr-1.5 h-4 w-4" />
                Schedule III P&amp;L
              </Link>
            </Button>
          </>
        }
      />

      {loading || !data ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[0, 1, 2, 3].map((idx) => (
            <Skeleton key={idx} className="h-28 w-full rounded-xl" />
          ))}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard
              title="HDFC Bank Closing"
              value={formatInrCompact(data.kpis.bankBalance)}
              subtitle={formatInrExact(data.kpis.bankBalance)}
              icon={Landmark}
              accentColor="primary"
            />
            <StatCard
              title="Trade Receivables"
              value={formatInrCompact(data.kpis.receivablesTotal)}
              subtitle={`${data.kpis.openInvoicesCount} open customer invoices`}
              icon={Receipt}
              accentColor="warning"
            />
            <StatCard
              title="Trade Payables"
              value={formatInrCompact(data.kpis.payablesTotal)}
              subtitle={`${data.kpis.openBillsCount} open vendor bills`}
              icon={Wallet}
              accentColor="destructive"
            />
            <StatCard
              title="Closing Inventory"
              value={formatInrCompact(data.kpis.inventoryTotal)}
              subtitle="Raw materials, FG & consumables"
              icon={Package}
              accentColor="success"
            />
          </div>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
            <Card className="lg:col-span-2">
              <CardHeader className="flex flex-row items-center justify-between gap-2 border-b pb-4">
                <div>
                  <CardTitle className="flex items-center gap-2 text-base font-bold">
                    <AlertTriangle className="h-4 w-4 text-amber-500" />
                    <span>Needs You Today</span>
                  </CardTitle>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Exceptions &amp; policy holds surfaced across payables, collections, and bank feeds
                  </p>
                </div>
                <Badge variant="outline">
                  {data.attentionItems.filter((i) => i.status === "open").length} Open
                </Badge>
              </CardHeader>
              <CardContent className="divide-y p-0">
                {data.attentionItems.map((item) => {
                  const isResolved = item.status !== "open";
                  const isPaymentHold = item.workflowId === "payment_approval";
                  const linkTarget = stopTargetForWorkflow(item.workflowId);
                  return (
                    <div
                      key={item.id}
                      className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold">{item.what}</span>
                          <Badge
                            variant="outline"
                            className={
                              isResolved
                                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-600"
                                : item.priority === "high"
                                  ? "border-amber-500/40 bg-amber-500/10 text-amber-600"
                                  : "border-border text-muted-foreground"
                            }
                          >
                            {isResolved ? "approved" : item.priority}
                          </Badge>
                        </div>
                        <p className="text-xs text-muted-foreground">{item.why}</p>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {isPaymentHold ? (
                          <Button
                            size="sm"
                            variant={isResolved ? "outline" : "default"}
                            disabled={isResolved || approving}
                            onClick={handleApproveHeld}
                          >
                            {approving ? (
                              <>
                                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                                <span>Releasing...</span>
                              </>
                            ) : isResolved ? (
                              <>
                                <CheckCircle2 className="mr-1.5 h-3.5 w-3.5 text-emerald-600" />
                                <span>Approved</span>
                              </>
                            ) : (
                              <span>Approve ₹4.8 L Payment</span>
                            )}
                          </Button>
                        ) : linkTarget ? (
                          <Button asChild size="sm" variant="outline">
                            <Link href={linkTarget}>
                              <span>Inspect</span>
                              <ArrowRight className="ml-1.5 h-3.5 w-3.5" />
                            </Link>
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="border-b pb-4">
                <CardTitle className="flex items-center gap-2 text-base font-bold">
                  <Sparkles className="h-4 w-4 text-blue-600" />
                  <span>Guided Walkthrough Stops</span>
                </CardTitle>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Jump directly to any screen in the interactive CFO walkthrough
                </p>
              </CardHeader>
              <CardContent className="space-y-2.5 p-4">
                <Link
                  href="/finance/demo/bill/sri-lakshmi"
                  className="flex items-center justify-between rounded-lg border p-3 transition hover:bg-muted/40"
                >
                  <div className="min-w-0">
                    <p className="flex items-center gap-2 text-sm font-semibold">
                      <FileCheck2 className="h-4 w-4 text-blue-600" />
                      <span>1. Sri Lakshmi Bill Match</span>
                    </p>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      3-way PO/GRN + CGST/SGST extraction
                    </p>
                  </div>
                  <ArrowRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                </Link>

                <Link
                  href="/finance/demo/receivables"
                  className="flex items-center justify-between rounded-lg border p-3 transition hover:bg-muted/40"
                >
                  <div className="min-w-0">
                    <p className="flex items-center gap-2 text-sm font-semibold">
                      <Building2 className="h-4 w-4 text-amber-600" />
                      <span>2. Overdue AR Follow-up</span>
                    </p>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      Kalinga Mining (&gt;90d) &amp; Nilgiri Pumps
                    </p>
                  </div>
                  <ArrowRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                </Link>

                <Link
                  href="/finance/demo/activity"
                  className="flex items-center justify-between rounded-lg border p-3 transition hover:bg-muted/40"
                >
                  <div className="min-w-0">
                    <p className="flex items-center gap-2 text-sm font-semibold">
                      <Landmark className="h-4 w-4 text-emerald-600" />
                      <span>3. Bank Recon ({data.bankActivity.openCount} open)</span>
                    </p>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      {data.bankActivity.matchedCount} matched · {data.bankActivity.reviewCount}{" "}
                      TDS review · {data.bankActivity.unknownCount} unknown
                    </p>
                  </div>
                  <ArrowRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                </Link>

                <Link
                  href="/finance/demo/pnl"
                  className="flex items-center justify-between rounded-lg border p-3 transition hover:bg-muted/40"
                >
                  <div className="min-w-0">
                    <p className="flex items-center gap-2 text-sm font-semibold">
                      <TrendingUp className="h-4 w-4 text-purple-600" />
                      <span>4. Schedule III P&amp;L</span>
                    </p>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      Click any line to inspect posted journals
                    </p>
                  </div>
                  <ArrowRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                </Link>
              </CardContent>
            </Card>
          </div>

          <div className="grid grid-cols-1 gap-6 pb-8 lg:grid-cols-3">
            <Card className="lg:col-span-2">
              <CardHeader className="border-b pb-4">
                <CardTitle className="flex flex-wrap items-center justify-between gap-2 text-base font-bold">
                  <span>Books Health &amp; Close Readiness</span>
                  <Badge variant="outline" className="border-positive/40 text-positive font-mono text-[11px] whitespace-nowrap">
                    Trial Balance Balanced · ₹0.00 Variance
                  </Badge>
                </CardTitle>
              </CardHeader>
              <CardContent className="grid grid-cols-1 gap-3 p-4 font-mono sm:grid-cols-2 md:grid-cols-4">
                <div className="min-w-0 border border-border bg-background p-3">
                  <p className="text-[11px] text-muted-foreground">POSTED JOURNALS</p>
                  <p className="mt-1 text-base font-semibold">4,317</p>
                  <p className="text-[11px] text-muted-foreground">53 Schedule III COA</p>
                </div>
                <div className="min-w-0 border border-border bg-background p-3">
                  <p className="text-[11px] text-muted-foreground">UNRECONCILED BANK</p>
                  <p className="mt-1 text-base font-semibold">{data.bankActivity.openCount} lines</p>
                  <p className="text-[11px] text-muted-foreground">{data.bankActivity.matchedCount} auto-match ready</p>
                </div>
                <div className="min-w-0 border border-border bg-background p-3">
                  <p className="text-[11px] text-muted-foreground">PRODUCTION / BOMs</p>
                  <p className="mt-1 text-base font-semibold">361 MOs</p>
                  <p className="text-[11px] text-muted-foreground">12 BOMs · 2 warehouses</p>
                </div>
                <div className="min-w-0 border border-border bg-background p-3">
                  <p className="text-[11px] text-muted-foreground">PAYROLL &amp; CRM</p>
                  <p className="mt-1 text-base font-semibold">24 Runs</p>
                  <p className="text-[11px] text-muted-foreground">44 staff · 311 leads</p>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="border-b pb-4">
                <CardTitle className="text-base font-bold">Explore Connected Modules</CardTitle>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Every screen below reads the same live Kaveri database
                </p>
              </CardHeader>
              <CardContent className="flex flex-wrap gap-2 p-4 font-mono">
                {[
                  { label: "Sales Invoices", href: "/sales/invoices" },
                  { label: "Sales Orders", href: "/sales/sales-orders" },
                  { label: "Inventory Stock", href: "/inventory/dashboard" },
                  { label: "Manufacturing MOs", href: "/manufacturing/dashboard" },
                  { label: "HR Payroll", href: "/hr/payroll" },
                  { label: "CRM Pipeline", href: "/crm/pipeline" },
                  { label: "Projects", href: "/projects" },
                ].map((m) => (
                  <Link
                    key={m.href}
                    href={m.href}
                    className="border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-foreground transition hover:bg-accent"
                  >
                    {m.label}
                  </Link>
                ))}
              </CardContent>
            </Card>
          </div>
        </>
      )}
    </div>
  );
}

