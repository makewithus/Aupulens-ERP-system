"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { FinancePageHeader } from "@/components/finance/FinancePageHeader";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ArrowLeft, ArrowRight, CheckCircle2, Landmark, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { formatInrExact } from "@/components/demo/demoFormat";

interface BankLine {
  id: string;
  date: string;
  narration: string;
  amount: number;
  kind: string;
  bucket: "matched" | "review" | "unknown";
  matchReason: string;
}

interface BankActivityData {
  accountName: string;
  openingBalance: number;
  closingBalance: number;
  totalLines: number;
  reconciledLines: number;
  openCount: number;
  matchedCount: number;
  reviewCount: number;
  unknownCount: number;
  openLines: BankLine[];
}

export default function DemoActivityPage() {
  const [bank, setBank] = useState<BankActivityData | null>(null);
  const [filter, setFilter] = useState<"all" | "matched" | "review" | "unknown">("all");
  const [loading, setLoading] = useState(true);
  const [reconciling, setReconciling] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/demo/finance", { cache: "no-store" });
      const json = await res.json();
      setBank(json.bankActivity || null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleAcceptMatched = async () => {
    if (reconciling) return;
    setReconciling(true);
    try {
      const res = await fetch("/api/demo/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reconcile_matched_batch" }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to reconcile batch");
      toast.success(json.message || "Reconciled matched lines");
      await load();
    } catch (err: any) {
      toast.error(err?.message || "Reconciliation failed");
    } finally {
      setReconciling(false);
    }
  };

  const filteredLines = (bank?.openLines || []).filter(
    (l) => filter === "all" || l.bucket === filter,
  );

  return (
    <DashboardLayout
      sidebarConfig={financeSidebarConfig}
      dashboardTitle="Finance · Demo Tour"
      pageName="Bank Activity & Reconciliation"
      companyName="Kaveri Precision"
    >
      <div className="space-y-6 pb-28 sm:pb-24">
        <FinancePageHeader
          category="Stop 5 · Banking & Exception Resolution"
          title="HDFC Bank Reconciliation Queue"
          description={bank?.accountName || "HDFC Bank Current A/c 50200012345678"}
          actions={
            <>
              <Button asChild variant="outline" size="sm">
                <Link href="/finance">
                  <ArrowLeft className="mr-1.5 h-4 w-4" />
                  Finance Home
                </Link>
              </Button>
              <Button asChild size="sm">
                <Link href="/finance/demo/pnl">
                  Next: Schedule III P&amp;L
                  <ArrowRight className="ml-1.5 h-4 w-4" />
                </Link>
              </Button>
            </>
          }
        />

        {loading || !bank ? (
          <Skeleton className="h-80 w-full rounded-xl" />
        ) : (
          <>
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
              <Card>
                <CardContent className="p-4">
                  <p className="text-xs text-muted-foreground">Settled Statement Lines</p>
                  <p className="mt-1 text-xl font-bold">
                    {bank.reconciledLines} / {bank.totalLines}
                  </p>
                </CardContent>
              </Card>
              <Card>
                <CardContent className="p-4">
                  <p className="text-xs text-muted-foreground">Ready Auto-Match</p>
                  <p className="mt-1 text-xl font-bold text-emerald-600">{bank.matchedCount}</p>
                </CardContent>
              </Card>
              <Card>
                <CardContent className="p-4">
                  <p className="text-xs text-muted-foreground">TDS Short-Receipt Review</p>
                  <p className="mt-1 text-xl font-bold text-amber-600">{bank.reviewCount}</p>
                </CardContent>
              </Card>
              <Card>
                <CardContent className="p-4">
                  <p className="text-xs text-muted-foreground">Unidentified Credits</p>
                  <p className="mt-1 text-xl font-bold text-red-600">{bank.unknownCount}</p>
                </CardContent>
              </Card>
            </div>

            <Card>
              <CardHeader className="flex flex-col gap-3 border-b pb-4 lg:flex-row lg:items-center lg:justify-between">
                <div className="flex flex-wrap items-center gap-2">
                  <CardTitle className="mr-2 flex items-center gap-2 text-base">
                    <Landmark className="h-4 w-4 text-blue-600" />
                    <span>Open Lines ({filteredLines.length})</span>
                  </CardTitle>
                  {(["all", "matched", "review", "unknown"] as const).map((tab) => (
                    <Button
                      key={tab}
                      size="sm"
                      variant={filter === tab ? "default" : "outline"}
                      onClick={() => setFilter(tab)}
                      className="h-7 text-xs capitalize"
                    >
                      {tab}
                    </Button>
                  ))}
                </div>
                <Button
                  size="sm"
                  className="w-full shrink-0 sm:w-auto"
                  disabled={reconciling || bank.matchedCount === 0}
                  onClick={handleAcceptMatched}
                >
                  {reconciling ? (
                    <>
                      <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                      <span>Reconciling...</span>
                    </>
                  ) : bank.matchedCount === 0 ? (
                    <>
                      <CheckCircle2 className="mr-1.5 h-3.5 w-3.5 text-emerald-400" />
                      <span>Matched Batch Cleared</span>
                    </>
                  ) : (
                    <span>Accept {bank.matchedCount} Matched Lines</span>
                  )}
                </Button>
              </CardHeader>
              <CardContent className="divide-y p-0">
                {filteredLines.length === 0 ? (
                  <div className="p-6 text-center text-sm text-muted-foreground">
                    No open lines in this filter.
                  </div>
                ) : (
                  filteredLines.map((line) => (
                    <div
                      key={line.id}
                      className="flex flex-col gap-2 p-4 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs text-muted-foreground">{line.date}</span>
                          <span className="text-sm font-medium break-words">{line.narration}</span>
                          <Badge
                            variant="outline"
                            className={
                              line.bucket === "unknown"
                                ? "border-red-500/40 text-red-600"
                                : line.bucket === "review"
                                  ? "border-amber-500/40 text-amber-600"
                                  : "border-emerald-500/40 text-emerald-600"
                            }
                          >
                            {line.bucket}
                          </Badge>
                        </div>
                        <p className="text-xs text-muted-foreground break-words">{line.matchReason}</p>
                      </div>
                      <span
                        className={`shrink-0 font-mono text-sm font-semibold ${
                          line.amount >= 0 ? "text-emerald-600" : "text-foreground"
                        }`}
                      >
                        {line.amount >= 0 ? "+" : ""}
                        {formatInrExact(line.amount)}
                      </span>
                    </div>
                  ))
                )}
              </CardContent>
            </Card>
          </>
        )}
      </div>
    </DashboardLayout>
  );
}
