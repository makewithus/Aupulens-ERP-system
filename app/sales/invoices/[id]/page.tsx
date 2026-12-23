"use client";

import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import Link from "next/link";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { salesSidebarConfig } from "@/config/sidebar/sales";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ArrowLeft, Download, MessageCircle, Pencil, Trash2, IndianRupee, Loader2, FileMinus } from "lucide-react";
import { toast } from "sonner";
import { formatSalesCurrency } from "@/lib/sales/formatters";
import { cachedFetch } from "@/lib/api/cachedFetch";
import { PostingStatus, RecordPage } from "@/components/patterns";
import { ExplainButton } from "@/components/agents/ExplainButton";

export default function InvoiceDetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const { data: session } = useSession();
  const [invoice, setInvoice] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [previewHtml, setPreviewHtml] = useState<string | null>(null);
  const [previewOrientation, setPreviewOrientation] = useState<"portrait" | "landscape">("portrait");

  useEffect(() => {
    cachedFetch(`/api/sales/invoices/${params.id}`)
      .then((res) => res.json())
      .then((data) => {
        if (data.success) setInvoice(data.data);
        else toast.error(data.message || "Invoice not found");
      })
      .finally(() => setLoading(false));
  }, [params.id]);

  // Renders the invoice through the same template fragment the PDF route
  // produces, injected directly rather than framed — this app's CSP sends
  // `frame-ancestors 'none'` + `X-Frame-Options: DENY` on every response,
  // which blocks framing even same-origin content, so an <iframe> pointed
  // at the PDF route always showed a blank box here.
  useEffect(() => {
    cachedFetch(`/api/sales/invoices/${params.id}/pdf?embed=1`)
      .then((res) => res.json())
      .then((data) => {
        if (data.success) {
          setPreviewHtml(data.data.html);
          setPreviewOrientation(data.data.orientation || "portrait");
        }
      })
      .catch(() => {});
  }, [params.id]);

  const handleDelete = async () => {
    if (!confirm("Delete this invoice? This cannot be undone.")) return;
    const res = await cachedFetch(`/api/sales/invoices/${params.id}`, { method: "DELETE" });
    const data = await res.json();
    if (data.success) {
      toast.success("Invoice deleted");
      router.push("/sales/invoices");
    } else {
      toast.error(data.message || "Failed to delete invoice");
    }
  };

  const whatsappShare = async () => {
    // Mint a signed, time-limited PUBLIC link (Phase 5) so the recipient —
    // who has no ERP login — can actually open the invoice. Previously this
    // shared the session-gated /pdf route, which 401'd for any external
    // recipient.
    let url = "";
    try {
      const res = await cachedFetch(`/api/sales/invoices/${params.id}/share-link`, { method: "POST" });
      const data = await res.json();
      if (data.success) url = data.data.url;
    } catch {
      /* fall through to the toast below */
    }
    if (!url) {
      toast.error("Could not generate a shareable link. Please try again.");
      return;
    }
    const message = encodeURIComponent(`Here is your invoice ${invoice?.number}: ${url}`);
    window.open(`https://wa.me/?text=${message}`, "_blank");
  };

  if (loading) {
    return (
      <DashboardLayout sidebarSections={salesSidebarConfig} companyName="Aupulens" dashboardTitle="Sales" pageName="Invoice">
        <div className="flex justify-center items-center h-64">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      </DashboardLayout>
    );
  }

  if (!invoice) {
    return (
      <DashboardLayout sidebarSections={salesSidebarConfig} companyName="Aupulens" dashboardTitle="Sales" pageName="Invoice">
        <div className="p-10 text-center text-muted-foreground">Invoice not found.</div>
      </DashboardLayout>
    );
  }

  // F39 #9: server figures only (GET /api/sales/invoices/[id] adds paidAmount and balanceDue); no arithmetic here.
  const displayTotal = Number(invoice.totalAmount ?? 0);
  const paidAmount = Number(invoice.paidAmount ?? 0);
  const displayBalanceDue = Number(invoice.balanceDue ?? 0);

  return (
    <DashboardLayout
      sidebarSections={salesSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Sales"
      pageName={invoice.number}
      breadcrumbs={[{ label: "Sales", href: "/sales/summary" }, { label: "Invoices", href: "/sales/invoices" }, { label: invoice.number }]}
      userName={session?.user?.name ?? "User"}
      userEmail={session?.user?.email ?? ""}
    >
      <div className="p-4 sm:p-6 max-w-6xl mx-auto">
        <RecordPage
          backHref="/sales/invoices"
          backLabel="Invoices"
          title={invoice.number}
          subtitle={`Customer: ${invoice.customerId?.header?.name || "Customer"} · Total ${formatSalesCurrency(displayTotal, 2, invoice.currencyId)}`}
          headingLevel="h1"
          headerActions={
            <div className="flex flex-wrap items-center gap-2">
              <ExplainButton query={`Explain sales invoice ${invoice.number} and its receivables impact`} />
              <Button variant="outline" size="sm" className="h-9 rounded-none border-border/40 font-mono text-[11px] uppercase tracking-wider" onClick={whatsappShare}>
                <MessageCircle className="w-4 h-4 mr-2" /> WhatsApp
              </Button>
              <a href={`/api/sales/invoices/${invoice._id}/pdf`} target="_blank" rel="noreferrer">
                <Button variant="outline" size="sm" className="h-9 rounded-none border-border/40 font-mono text-[11px] uppercase tracking-wider">
                  <Download className="w-4 h-4 mr-2" /> Print / Save as PDF
                </Button>
              </a>
              {!invoice.isCreditNote && ["saved", "overdue", "partially_paid", "paid"].includes(invoice.status) && (
                <Link href={`/sales/invoices/new?creditNoteFor=${invoice._id}`}>
                  <Button variant="outline" size="sm" className="h-9 rounded-none border-border/40 font-mono text-[11px] uppercase tracking-wider">
                    <FileMinus className="w-4 h-4 mr-2" /> Issue Credit Note
                  </Button>
                </Link>
              )}
              {["saved", "overdue", "partially_paid"].includes(invoice.status) && !invoice.isCreditNote && (
                <Link href={`/sales/payments/new?customerId=${invoice.customerId?._id || invoice.customerId}&invoiceId=${invoice._id}`}>
                  <Button size="sm" className="h-9 rounded-none bg-primary text-primary-foreground font-mono text-[11px] uppercase tracking-wider hover:bg-primary/95">
                    <IndianRupee className="w-4 h-4 mr-2" /> Record Payment
                  </Button>
                </Link>
              )}
              <Link href={`/sales/invoices/${invoice._id}/edit`}>
                <Button size="sm" className="none-xl h-9 px-4 text-primary bg-tertiary border-secondary border-1 transition-all hover:bg-muted font-mono text-[11px] uppercase tracking-wider rounded-none cursor-pointer">
                  <Pencil className="w-4 h-4 mr-2" /> Edit
                </Button>
              </Link>
              <Button variant="destructive" size="sm" className="h-9 rounded-none font-mono text-[11px] uppercase tracking-wider" onClick={handleDelete}>
                <Trash2 className="w-4 h-4 mr-2" /> Delete
              </Button>
            </div>
          }
          primary={
            <div className="bg-card border border-border/40 rounded-none p-4 overflow-x-auto max-w-full flow-root">
              {previewHtml ? (
                <div
                  className="bg-white text-black"
                  style={{ width: previewOrientation === "landscape" ? "297mm" : "210mm", minWidth: "100%", margin: "0 auto" }}
                  dangerouslySetInnerHTML={{ __html: previewHtml }}
                />
              ) : (
                <div className="flex justify-center items-center h-64 gap-2 text-muted-foreground text-sm">
                  <Loader2 className="h-4 w-4 animate-spin" /> Loading preview…
                </div>
              )}
            </div>
          }
          assistRail={
            <div className="space-y-4 text-xs border border-border/40 bg-card p-4">
              <div className="space-y-1">
                <div className="font-mono uppercase text-[10px] tracking-wider text-muted-foreground">Summary</div>
                <div className="flex justify-between font-mono">
                  <span className="text-muted-foreground">Customer</span>
                  <span className="text-right truncate max-w-[160px]">{invoice.customerId?.header?.name || "Customer"}</span>
                </div>
                <div className="flex justify-between font-mono">
                  <span className="text-muted-foreground">Status</span>
                  <PostingStatus status={String(invoice.status || "draft")} label={String(invoice.status || "draft").replace("_", " ")} />
                </div>
                {invoice.isCreditNote && (
                  <div className="flex justify-between font-mono pt-1">
                    <span className="text-muted-foreground">Type</span>
                    <Badge variant="outline" className="rounded-none text-[10px]">Credit Note</Badge>
                  </div>
                )}
                {invoice.isCreditNote && invoice.creditNoteReason && (
                  <div className="text-muted-foreground pt-1">{invoice.creditNoteReason}</div>
                )}
              </div>
              <div className="space-y-1 border-t border-border/40 pt-3">
                <div className="font-mono uppercase text-[10px] tracking-wider text-muted-foreground">Amounts</div>
                <div className="flex justify-between font-mono"><span>Total</span><span>{formatSalesCurrency(displayTotal, 2, invoice.currencyId)}</span></div>
                {paidAmount > 0 ? (
                  <div className="flex justify-between font-mono text-muted-foreground"><span>Paid</span><span>{formatSalesCurrency(paidAmount, 2, invoice.currencyId)}</span></div>
                ) : null}
                <div className="flex justify-between font-mono font-semibold"><span>Balance Due</span><span>{formatSalesCurrency(displayBalanceDue, 2, invoice.currencyId)}</span></div>
              </div>
            </div>
          }
        />
      </div>
    </DashboardLayout>
  );
}
