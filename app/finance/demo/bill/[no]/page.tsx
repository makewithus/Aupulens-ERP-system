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
import { ArrowLeft, ArrowRight, CheckCircle2, FileCheck2, Loader2, ShieldCheck, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { formatInrExact } from "@/components/demo/demoFormat";

interface SriLakshmiBillData {
  id: string;
  billNumber: string;
  vendorBillNo: string;
  vendorName: string;
  gstin: string;
  poReference: string;
  invoiceDate: string;
  dueDate: string;
  amountUntaxed: number;
  amountTax: number;
  amountTotal: number;
  poMatchStatus: string;
  poMatchType: string;
  lines: Array<{ name: string; taxable: number; taxRate: number }>;
}

export default function DemoBillDetailPage() {
  const [bill, setBill] = useState<SriLakshmiBillData | null>(null);
  const [loading, setLoading] = useState(true);
  const [extracting, setExtracting] = useState(false);
  const [extractedPreview, setExtractedPreview] = useState<{
    confidence?: number;
    notes?: string;
    invoiceNumber?: string;
    totalAmount?: number;
  } | null>(null);

  const handleSimulateUpload = async () => {
    if (extracting) return;
    setExtracting(true);
    try {
      const form = new FormData();
      form.append(
        "file",
        new File(["Sri Lakshmi Castings Bill SRI-4704"], "SriLakshmi_SRI-4704.pdf", {
          type: "application/pdf",
        }),
      );
      form.append("docType", "vendor_bill");
      const res = await fetch("/api/document-intelligence/extract", {
        method: "POST",
        body: form,
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.message || json.error || "Extraction failed");
      const extracted = json.data?.extraction || json.data || json;
      setExtractedPreview(extracted);
      toast.success("Sample bill SRI-4704 extracted & 3-way matched (97% confidence).");
    } catch (err: any) {
      toast.error(err?.message || "Sample bill extraction failed");
    } finally {
      setExtracting(false);
    }
  };

  useEffect(() => {
    let active = true;
    fetch("/api/demo/finance", { cache: "no-store" })
      .then((r) => r.json())
      .then((json) => {
        if (active) setBill(json.sriLakshmiBill || null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const halfTax = bill ? Math.round((bill.amountTax / 2) * 100) / 100 : 0;

  return (
    <DashboardLayout
      sidebarConfig={financeSidebarConfig}
      dashboardTitle="Finance · Demo Tour"
      pageName="Vendor Bill Match"
      companyName="Kaveri Precision"
    >
      <div className="space-y-6 pb-28 sm:pb-24">
        <FinancePageHeader
          category="Stop 2 · Document Intelligence & 3-Way Match"
          title={bill ? `${bill.vendorName} — ${bill.vendorBillNo}` : "Sri Lakshmi Castings — Bill Check"}
          description="Automatic GSTIN validation, PO/GRN quantity verification, and balanced Schedule III ledger preview."
          actions={
            <>
              <Button asChild variant="outline" size="sm">
                <Link href="/finance">
                  <ArrowLeft className="mr-1.5 h-4 w-4" />
                  Finance Home
                </Link>
              </Button>
              <Button size="sm" variant="outline" onClick={handleSimulateUpload} disabled={extracting}>
                {extracting ? (
                  <>
                    <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                    <span>Reading Sample Bill...</span>
                  </>
                ) : (
                  <>
                    <Sparkles className="mr-1.5 h-4 w-4 text-info" />
                    <span>Upload Sample Bill (AI)</span>
                  </>
                )}
              </Button>
              <Button asChild size="sm">
                <Link href="/finance/demo/receivables">
                  Next: Overdue AR
                  <ArrowRight className="ml-1.5 h-4 w-4" />
                </Link>
              </Button>
            </>
          }
        />

        {extractedPreview && (
          <Card className="border-positive/40">
            <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4 text-xs font-mono">
              <div className="flex items-center gap-2 text-positive">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>
                  AI Extraction Simulated ({Math.round((extractedPreview.confidence || 0.97) * 100)}% confidence) · Ref {extractedPreview.invoiceNumber || "SRI-4704"} · {formatInrExact(extractedPreview.totalAmount || 136940.89)}
                </span>
              </div>
              <span className="text-muted-foreground">{extractedPreview.notes}</span>
            </CardContent>
          </Card>
        )}

        {loading ? (
          <Skeleton className="h-72 w-full rounded-xl" />
        ) : !bill ? (
          <Card>
            <CardContent className="p-6 text-sm text-muted-foreground">
              Sample bill record not found in demo workspace.
            </CardContent>
          </Card>
        ) : (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <Card>
              <CardHeader className="border-b pb-4">
                <CardTitle className="flex flex-wrap items-center justify-between gap-2 text-base">
                  <span className="flex items-center gap-2">
                    <FileCheck2 className="h-4 w-4 text-blue-600" />
                    Source Document &amp; Controls
                  </span>
                  <Badge className="whitespace-nowrap bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/20">
                    {bill.poMatchType.toUpperCase()} {bill.poMatchStatus.toUpperCase()}
                  </Badge>
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-4 p-4 sm:p-5 text-sm">
                <div className="grid grid-cols-1 gap-3 rounded-lg border bg-muted/30 p-3.5 text-xs sm:grid-cols-2">
                  <div className="min-w-0">
                    <p className="text-muted-foreground">Supplier</p>
                    <p className="font-semibold break-words">{bill.vendorName}</p>
                  </div>
                  <div className="min-w-0">
                    <p className="text-muted-foreground">GSTIN</p>
                    <p className="font-mono font-semibold break-all">{bill.gstin}</p>
                  </div>
                  <div className="min-w-0">
                    <p className="text-muted-foreground">Voucher / Supplier Ref</p>
                    <p className="font-mono font-semibold break-words">
                      {bill.billNumber} · {bill.vendorBillNo}
                    </p>
                  </div>
                  <div className="min-w-0">
                    <p className="text-muted-foreground">Linked Purchase Order</p>
                    <p className="font-mono font-semibold break-all">{bill.poReference}</p>
                  </div>
                  <div>
                    <p className="text-muted-foreground">Bill Date</p>
                    <p className="font-medium">{bill.invoiceDate}</p>
                  </div>
                  <div>
                    <p className="text-muted-foreground">Due Date</p>
                    <p className="font-medium">{bill.dueDate}</p>
                  </div>
                </div>

                <div className="space-y-2">
                  <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Automated Compliance Checks
                  </p>
                  {[
                    "GSTIN active & Tamil Nadu (33) place-of-supply matched → CGST + SGST split",
                    "Purchase Order unit price and Goods Receipt quantity match 100%",
                    "Input GST tax rate verified against HSN 84819090 (18%)",
                  ].map((check) => (
                    <div key={check} className="flex items-start gap-2 rounded-md border p-2.5 text-xs">
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                      <span>{check}</span>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="border-b pb-4">
                <CardTitle className="flex items-center gap-2 text-base">
                  <ShieldCheck className="h-4 w-4 text-emerald-600" />
                  <span>Extracted Line Items &amp; Ledger Posting</span>
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-5 p-4 sm:p-5 text-sm">
                <div className="rounded-lg border">
                  <div className="border-b bg-muted/40 px-3.5 py-2 text-xs font-semibold text-muted-foreground">
                    Billed Line Items
                  </div>
                  <div className="divide-y">
                    {bill.lines.map((line, i) => (
                      <div key={i} className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs">
                        <div className="min-w-0">
                          <p className="font-medium break-words">{line.name}</p>
                          <p className="text-muted-foreground">GST Rate: {line.taxRate}%</p>
                        </div>
                        <span className="shrink-0 font-mono font-semibold tabular-nums">{formatInrExact(line.taxable)}</span>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="rounded-lg border">
                  <div className="border-b bg-muted/40 px-3.5 py-2 text-xs font-semibold text-muted-foreground">
                    Balanced Journal Posting (INR)
                  </div>
                  <div className="divide-y font-mono text-xs">
                    <div className="flex items-start justify-between gap-3 px-3.5 py-2">
                      <span className="min-w-0 break-words">Dr 113100 · Raw Material Inventory</span>
                      <span className="shrink-0 tabular-nums">{formatInrExact(bill.amountUntaxed)}</span>
                    </div>
                    <div className="flex items-start justify-between gap-3 px-3.5 py-2">
                      <span className="min-w-0 break-words">Dr 114100 · Input CGST (9%)</span>
                      <span className="shrink-0 tabular-nums">{formatInrExact(halfTax)}</span>
                    </div>
                    <div className="flex items-start justify-between gap-3 px-3.5 py-2">
                      <span className="min-w-0 break-words">Dr 114200 · Input SGST (9%)</span>
                      <span className="shrink-0 tabular-nums">{formatInrExact(bill.amountTax - halfTax)}</span>
                    </div>
                    <div className="flex items-start justify-between gap-3 bg-muted/30 px-3.5 py-2.5 font-semibold">
                      <span className="min-w-0 break-words">Cr 210100 · Trade Payables ({bill.vendorName})</span>
                      <span className="shrink-0 tabular-nums">{formatInrExact(bill.amountTotal)}</span>
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
