"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { FinancePageHeader } from "@/components/finance/FinancePageHeader";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ArrowLeft, ArrowRight, Mail, ShieldAlert } from "lucide-react";
import { formatInrCompact, formatInrExact } from "@/components/demo/demoFormat";

interface OpenInvoiceRow {
  id: string;
  number: string;
  customerName: string;
  customerCity: string;
  gstin: string;
  email: string;
  invoiceDate: string;
  dueDate: string;
  totalAmount: number;
  outstanding: number;
  overdueDays: number;
  status: string;
}

export default function DemoReceivablesPage() {
  const [rows, setRows] = useState<OpenInvoiceRow[]>([]);
  const [totalAr, setTotalAr] = useState(0);
  const [loading, setLoading] = useState(true);
  const [previewRow, setPreviewRow] = useState<OpenInvoiceRow | null>(null);

  useEffect(() => {
    let active = true;
    fetch("/api/demo/finance", { cache: "no-store" })
      .then((r) => r.json())
      .then((json) => {
        if (!active) return;
        const list = (json.receivables || []) as OpenInvoiceRow[];
        list.sort((a, b) => b.overdueDays - a.overdueDays || b.outstanding - a.outstanding);
        setRows(list);
        setTotalAr(json.kpis?.receivablesTotal || 0);
        const kalinga = list.find((r) => r.customerName.includes("Kalinga"));
        setPreviewRow(kalinga || list[0] || null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <DashboardLayout
      sidebarConfig={financeSidebarConfig}
      dashboardTitle="Finance · Demo Tour"
      pageName="Overdue Receivables"
      companyName="Kaveri Precision"
    >
      <div className="space-y-6 pb-28 sm:pb-24">
        <FinancePageHeader
          category="Stop 3 · Accounts Receivable & Collections"
          title="Overdue Follow-Up Queue"
          description={`All ${rows.length} open customer invoices totalling ${formatInrCompact(totalAr)} — sorted oldest first.`}
          actions={
            <>
              <Button asChild variant="outline" size="sm">
                <Link href="/finance">
                  <ArrowLeft className="mr-1.5 h-4 w-4" />
                  Finance Home
                </Link>
              </Button>
              <Button asChild size="sm">
                <Link href="/finance/demo/activity">
                  Next: Bank Recon
                  <ArrowRight className="ml-1.5 h-4 w-4" />
                </Link>
              </Button>
            </>
          }
        />

        {loading ? (
          <Skeleton className="h-80 w-full rounded-xl" />
        ) : (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
            <Card className="lg:col-span-2">
              <CardHeader className="border-b pb-4">
                <CardTitle className="text-base">Open Customer Invoices ({rows.length})</CardTitle>
              </CardHeader>
              <CardContent className="divide-y p-0">
                {rows.slice(0, 15).map((row) => (
                  <div
                    key={row.id}
                    className={`flex flex-col gap-2 p-4 sm:flex-row sm:items-center sm:justify-between ${
                      previewRow?.id === row.id ? "bg-muted/40" : ""
                    }`}
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs font-semibold">{row.number}</span>
                        <span className="text-sm font-semibold">{row.customerName}</span>
                        {row.overdueDays > 90 && (
                          <Badge className="bg-red-500/15 text-red-700 hover:bg-red-500/20">
                            {row.overdueDays}d overdue
                          </Badge>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {row.customerCity} · Due {row.dueDate} · Outstanding{" "}
                        <span className="font-semibold text-foreground">
                          {formatInrExact(row.outstanding)}
                        </span>
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      className="w-full shrink-0 sm:w-auto"
                      onClick={() => setPreviewRow(row)}
                    >
                      <Mail className="mr-1.5 h-3.5 w-3.5" />
                      Preview Reminder
                    </Button>
                  </div>
                ))}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="border-b pb-4">
                <CardTitle className="flex items-center gap-2 text-base">
                  <ShieldAlert className="h-4 w-4 text-amber-600" />
                  <span>Suggested Dunning Draft</span>
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3 p-4 text-xs">
                {previewRow ? (
                  <>
                    <div className="rounded-lg border bg-muted/30 p-3 space-y-1 break-words">
                      <p>
                        <span className="text-muted-foreground">To:</span>{" "}
                        <span className="font-mono break-all">{previewRow.email || "accounts@customer.in"}</span>
                      </p>
                      <p>
                        <span className="text-muted-foreground">Customer:</span>{" "}
                        <span className="font-semibold">{previewRow.customerName}</span>
                      </p>
                      <p>
                        <span className="text-muted-foreground">Subject:</span> Payment Reminder ·{" "}
                        {previewRow.number} ({formatInrExact(previewRow.outstanding)})
                      </p>
                    </div>
                    <div className="rounded-lg border p-3 leading-relaxed text-muted-foreground">
                      Dear Accounts Team at {previewRow.customerName},<br />
                      <br />
                      Invoice <strong>{previewRow.number}</strong> dated {previewRow.invoiceDate}{" "}
                      has an open balance of <strong>{formatInrExact(previewRow.outstanding)}</strong>{" "}
                      ({previewRow.overdueDays} days past due date {previewRow.dueDate}). Please
                      share UTR details or let us know if TDS deduction details need matching.
                    </div>
                    <p className="border border-border bg-background p-2.5 text-[11px] text-foreground/80">
                      External email dispatch is blocked in public demo mode. Preview generated safely
                      from Kaveri&apos;s live receivables ledger.
                    </p>
                  </>
                ) : (
                  <p className="text-muted-foreground">Select an invoice to preview a reminder.</p>
                )}
              </CardContent>
            </Card>
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
