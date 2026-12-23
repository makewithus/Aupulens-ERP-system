"use client";

import { Suspense, useEffect, useState, useRef } from "react";
import { cachedFetch } from "@/lib/api/cachedFetch";
import { useSession } from "next-auth/react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { salesSidebarConfig } from "@/config/sidebar/sales";
import { SalesTabNav } from "@/components/sales/SalesTabNav";
import { SALES_PAGE_TITLE_CLASS } from "@/components/sales/styles";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Check, Settings, LayoutGrid, Plus, MoreHorizontal, Search, FileText } from "lucide-react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { DateRangeFilter } from "@/components/shared/DateRangeFilter";
import { useSyncStateFromSearchParams } from "@/lib/hooks/useSyncStateFromSearchParams";
import { formatSalesDate, formatSalesCurrency } from "@/lib/sales/formatters";
import { toast } from "sonner";
import { PosBillingDialog } from "@/components/sales/invoices/PosBillingDialog";
import { RecordInspectorPanel } from "@/components/finance/RecordInspectorPanel";

export default function SalesInvoicesLandingPage() {
  return (
    <Suspense fallback={null}>
      <SalesInvoicesLandingPageInner />
    </Suspense>
  );
}

function SalesInvoicesLandingPageInner() {
  const { data: session } = useSession();
  const searchParams = useSearchParams();
  const [invoices, setInvoices] = useState<any[]>([]);
  const [invoiceTotal, setInvoiceTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [posOpen, setPosOpen] = useState(false);
  const [inspectedInvoice, setInspectedInvoice] = useState<any | null>(null);
  // AI-native "redirect with filters" — when the AI assistant sends the user
  // here with ?search=/&status=/&dateFrom=/&dateTo=/&customerId=/&amountMin=/
  // &amountMax=, seed the filter state from the URL synchronously (lazy
  // useState initializer) so the very first fetch already uses them — a
  // normal, param-less visit just gets every default below, unchanged. This
  // used to seed via a separate useEffect after mount, which let an initial
  // unfiltered fetch fire and render before the filtered one landed: a
  // visible flash of the wrong rows on every filtered redirect.
  const [search, setSearch] = useState(() => searchParams.get("search") || "");
  const [statusFilter, setStatusFilter] = useState(() => searchParams.get("status") || "all");
  const [dateFrom, setDateFrom] = useState(() => searchParams.get("dateFrom") || "");
  const [dateTo, setDateTo] = useState(() => searchParams.get("dateTo") || "");
  const [customerId, setCustomerId] = useState(() => searchParams.get("customerId") || "");
  const [amountMin, setAmountMin] = useState(() => searchParams.get("amountMin") || "");
  const [amountMax, setAmountMax] = useState(() => searchParams.get("amountMax") || "");

  // Re-applies the same filters above if the AI assistant redirects here
  // again with new ones while this page is already open — see the hook's
  // own doc for why the useState initializers alone aren't enough.
  useSyncStateFromSearchParams({
    search: () => setSearch(searchParams.get("search") || ""),
    status: () => setStatusFilter(searchParams.get("status") || "all"),
    dateFrom: () => setDateFrom(searchParams.get("dateFrom") || ""),
    dateTo: () => setDateTo(searchParams.get("dateTo") || ""),
    customerId: () => setCustomerId(searchParams.get("customerId") || ""),
    amountMin: () => setAmountMin(searchParams.get("amountMin") || ""),
    amountMax: () => setAmountMax(searchParams.get("amountMax") || ""),
  });

  const invoiceRequest = useRef(0);
  const fetchInvoices = async () => {
    const requestId = ++invoiceRequest.current;
    setLoading(true);
    try {
      const params = new URLSearchParams({ search, status: statusFilter, page: String(page), limit: "25" });
      if (dateFrom) params.set("dateFrom", dateFrom);
      if (dateTo) params.set("dateTo", dateTo);
      if (customerId) params.set("customerId", customerId);
      if (amountMin) params.set("amountMin", amountMin);
      if (amountMax) params.set("amountMax", amountMax);
      const res = await cachedFetch(`/api/sales/invoices?${params.toString()}`, undefined, { noCache: true });
      const data = await res.json();
      if (requestId !== invoiceRequest.current) return;
      if (data.success) {
        setInvoices(data.data);
        setInvoiceTotal(Number.isFinite(Number(data.total)) ? Number(data.total) : data.data.length);
        setTotalPages(Math.max(1, Number(data.totalPages) || 1));
      } else {
        toast.error(data.message || "Failed to load invoices");
      }
    } catch (e: any) {
      if (e?.name === "AbortError" || e?.message?.includes("abort") || e?.message?.includes("Failed to fetch")) return;
      if (requestId === invoiceRequest.current) toast.error("Failed to load invoices");
    } finally {
      if (requestId === invoiceRequest.current) setLoading(false);
    }
  };

  useEffect(() => {
    fetchInvoices();
    return () => { invoiceRequest.current += 1; };
  }, [search, statusFilter, dateFrom, dateTo, customerId, amountMin, amountMax, page]);

  useEffect(() => {
    setPage(1);
  }, [search, statusFilter, dateFrom, dateTo, customerId, amountMin, amountMax]);

  const renderEmptyState = () => (
    <div className="flex flex-col items-center justify-center py-20 px-4 text-center">
      <FileText className="w-12 h-12 mb-6 text-muted-foreground/30" />
      <h2 className="text-[30px] font-medium tracking-[-0.05em] text-foreground mb-8">Creating invoices lightning fast.</h2>

      <div className="space-y-4 mb-10 text-left max-w-sm mx-auto">
        <div className="flex items-start gap-3">
          <Check className="w-4 h-4 mt-0.5 text-primary shrink-0" />
          <p className="text-muted-foreground text-sm">Create invoices in 10 seconds &amp; share them with customers</p>
        </div>
        <div className="flex items-start gap-3">
          <Check className="w-4 h-4 mt-0.5 text-primary shrink-0" />
          <p className="text-muted-foreground text-sm">Discover templates that are perfect for your business</p>
        </div>
        <div className="flex items-start gap-3">
          <Check className="w-4 h-4 mt-0.5 text-primary shrink-0" />
          <p className="text-muted-foreground text-sm">Keep track of your day-to-day transactions</p>
        </div>
      </div>

      <Link href="/sales/invoices/new">
        <Button className="none-xl h-12 px-6 text-primary bg-tertiary border-secondary border-1 transition-all hover:bg-muted font-mono text-[13px] uppercase tracking-wider rounded-none cursor-pointer">
          <Plus className="h-4 w-4 mr-2" /> Create your first invoice
        </Button>
      </Link>

      <div className="flex items-center gap-6 mt-12 text-sm font-mono text-[11px] uppercase tracking-widest">
        <Button variant="link" className="text-muted-foreground">Talk to a specialist</Button>
        <span className="text-muted-foreground/40">•</span>
        <Button variant="link" className="text-primary">Watch how it works</Button>
      </div>
    </div>
  );

  const statusColors: Record<string, string> = {
    paid: "text-emerald-500",
    partially_paid: "text-amber-500",
    draft: "text-muted-foreground",
    saved: "text-blue-500",
    overdue: "text-red-500",
  };

  return (
    <DashboardLayout
      sidebarSections={salesSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Sales"
      pageName="Invoices"
      breadcrumbs={[
        { label: "Sales", href: "/sales/summary" },
        { label: "Invoices" },
      ]}
      userName={session?.user?.name ?? "User"}
      userEmail={session?.user?.email ?? ""}
    >
      <div className="p-0 sm:p-2 lg:p-6 w-full max-w-full min-w-0 space-y-4 sm:space-y-6">
        <SalesTabNav />

        {inspectedInvoice && (
          <RecordInspectorPanel
            title={inspectedInvoice.number || "Sales Invoice"}
            subtitle={`Customer: ${inspectedInvoice.customerId?.header?.name || "Customer"} · Total ${formatSalesCurrency(Number(inspectedInvoice.totalAmount ?? 0), 2, inspectedInvoice.currencyId)}`}
            status={String(inspectedInvoice.status || "draft")}
            explainQuery={`Explain sales invoice ${inspectedInvoice.number} totaling ${formatSalesCurrency(Number(inspectedInvoice.totalAmount ?? 0), 2, inspectedInvoice.currencyId)}`}
            headerActions={
              <Button asChild size="sm" variant="outline" className="rounded-none h-8 font-mono text-xs cursor-pointer">
                <Link href={`/sales/invoices/${inspectedInvoice._id}`}>Open Full Record</Link>
              </Button>
            }
            primary={
              <div className="space-y-3 text-sm">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 border border-border/40 p-3">
                  <div>
                    <div className="font-mono text-[10px] uppercase text-muted-foreground">Invoice Date</div>
                    <div className="font-mono">{inspectedInvoice.invoiceDate ? formatSalesDate(inspectedInvoice.invoiceDate) : "—"}</div>
                  </div>
                  <div>
                    <div className="font-mono text-[10px] uppercase text-muted-foreground">Due Date</div>
                    <div className="font-mono">{inspectedInvoice.dueDate ? formatSalesDate(inspectedInvoice.dueDate) : "—"}</div>
                  </div>
                  <div>
                    <div className="font-mono text-[10px] uppercase text-muted-foreground">Total</div>
                    <div className="font-mono font-semibold">{formatSalesCurrency(Number(inspectedInvoice.totalAmount ?? 0), 2, inspectedInvoice.currencyId)}</div>
                  </div>
                  <div>
                    <div className="font-mono text-[10px] uppercase text-muted-foreground">Balance Due</div>
                    <div className="font-mono font-semibold">
                      {formatSalesCurrency(
                        inspectedInvoice.markedFullyPaid
                          ? 0
                          : Math.max(
                              0,
                              Number(inspectedInvoice.totalAmount ?? 0) -
                                (Array.isArray(inspectedInvoice.payments)
                                  ? inspectedInvoice.payments.reduce((s: number, p: any) => s + Number(p?.amount || 0), 0)
                                  : 0),
                            ),
                        2,
                        inspectedInvoice.currencyId,
                      )}
                    </div>
                  </div>
                </div>
              </div>
            }
            assistRail={
              <div className="space-y-2 text-xs text-muted-foreground">
                <div className="font-mono uppercase text-[10px] tracking-wider text-foreground">Stage 6 Sales Inspector</div>
                <p>Invoice status, tax summary, and receivables tie-out inspected with shared Stage 6 RecordPage controls.</p>
              </div>
            }
            onClose={() => setInspectedInvoice(null)}
          />
        )}

        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 sm:gap-6 min-w-0">
          <div className="space-y-1">
            <h1 className={SALES_PAGE_TITLE_CLASS}>
              Invoices
            </h1>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Link href="/sales/document-settings">
              <Button
                variant="outline"
                className="h-11 rounded-none border-border/40 text-foreground font-mono text-[12px] uppercase tracking-wider"
              >
                <Settings className="w-4 h-4 mr-2" /> Document Settings
              </Button>
            </Link>
            <Button
              variant="outline"
              onClick={() => setPosOpen(true)}
              className="h-11 rounded-none border-border/40 text-foreground font-mono text-[12px] uppercase tracking-wider"
            >
              <LayoutGrid className="w-4 h-4 mr-2" /> POS Billing
            </Button>
            <Link href="/sales/invoices/new">
              <Button className="none-xl h-11 px-4 sm:px-6 text-primary bg-tertiary border-secondary border-1 transition-all hover:bg-muted font-mono text-[12px] uppercase tracking-wider rounded-none cursor-pointer">
                <Plus className="w-4 h-4 mr-2" /> Create Invoice
              </Button>
            </Link>
          </div>
        </div>

        {!loading && invoices.length === 0 && !search && statusFilter === "all" && !dateFrom && !dateTo && !customerId && !amountMin && !amountMax ? (
          renderEmptyState()
        ) : (
          <Card className="overflow-hidden border border-border/40 shadow-none bg-background rounded-none w-full max-w-full min-w-0">
            <div className="border-b border-border/20 px-4 sm:px-6 lg:px-8 py-4 sm:py-6">
              <div className="flex flex-col gap-4 sm:gap-6 lg:flex-row lg:items-end lg:justify-between">
                <div className="shrink-0">
                  <h2 className="text-2xl sm:text-[30px] font-medium tracking-[-0.05em] text-foreground">
                    All Invoices
                  </h2>
                  <p className="mt-1 sm:mt-2 font-mono text-[11px] uppercase tracking-[0.18em] text-muted-foreground/45">
                    {invoiceTotal} {invoiceTotal === 1 ? "Invoice" : "Invoices"}
                  </p>
                </div>

                <div className="w-full flex flex-col gap-3 lg:flex-row lg:flex-wrap lg:items-center lg:justify-end">
                  <div className="relative flex-1 min-w-[180px] sm:min-w-[220px]">
                    <Search className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground/35" />
                    <Input
                      id="sales-invoices-search"
                      name="search"
                      aria-label="Search invoices"
                      placeholder="Search invoices..."
                      className="h-11 rounded-none border-border/40 bg-transparent pl-11 pr-4 text-[14px] tracking-tight shadow-none placeholder:text-muted-foreground/60 hover:border-border/40 focus-visible:border-primary/40 focus-visible:ring-0 w-full text-foreground"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                  </div>
                  <Select value={statusFilter} onValueChange={setStatusFilter}>
                    <SelectTrigger className="h-11 w-full lg:w-[190px] rounded-none border-border/20 bg-transparent text-[14px] tracking-tight shadow-none hover:border-border/40 focus:ring-0 text-foreground">
                      <SelectValue placeholder="Status" />
                    </SelectTrigger>
                    <SelectContent className="rounded-none border-border/30">
                      <SelectItem value="all">All Statuses</SelectItem>
                      <SelectItem value="draft">Draft</SelectItem>
                      <SelectItem value="saved">Saved</SelectItem>
                      <SelectItem value="partially_paid">Partially Paid</SelectItem>
                      <SelectItem value="paid">Paid</SelectItem>
                      <SelectItem value="overdue">Overdue</SelectItem>
                    </SelectContent>
                  </Select>
                  <DateRangeFilter
                    dateFrom={dateFrom}
                    dateTo={dateTo}
                    onDateFromChange={setDateFrom}
                    onDateToChange={setDateTo}
                  />
                </div>
              </div>
            </div>

            <CardContent className="p-0">
              <Table>
                <TableHeader className="border-border/40">
                  <TableRow>
                    <TableHead className="px-4 sm:px-6 lg:px-8 py-3.5 sm:py-5 font-mono text-[11px] uppercase tracking-[0.12em] text-muted-foreground border-r last:border-0 border-border/10 whitespace-nowrap">Invoice Number</TableHead>
                    <TableHead className="px-4 sm:px-6 lg:px-8 py-3.5 sm:py-5 font-mono text-[11px] uppercase tracking-[0.12em] text-muted-foreground border-r last:border-0 border-border/10 whitespace-nowrap">Date</TableHead>
                    <TableHead className="px-4 sm:px-6 lg:px-8 py-3.5 sm:py-5 font-mono text-[11px] uppercase tracking-[0.12em] text-muted-foreground border-r last:border-0 border-border/10 whitespace-nowrap">Due Date</TableHead>
                    <TableHead className="px-4 sm:px-6 lg:px-8 py-3.5 sm:py-5 font-mono text-[11px] uppercase tracking-[0.12em] text-muted-foreground border-r last:border-0 border-border/10 whitespace-nowrap">Customer</TableHead>
                    <TableHead className="px-4 sm:px-6 lg:px-8 py-3.5 sm:py-5 font-mono text-[11px] uppercase tracking-[0.12em] text-muted-foreground border-r last:border-0 border-border/10 whitespace-nowrap">Status</TableHead>
                    <TableHead className="px-4 sm:px-6 lg:px-8 py-3.5 sm:py-5 text-right font-mono text-[11px] uppercase tracking-[0.12em] text-muted-foreground border-r last:border-0 border-border/10 whitespace-nowrap">Amount</TableHead>
                    <TableHead className="px-3 sm:px-4 py-3.5 sm:py-5 w-[64px]"></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody className="divide-y divide-border/30">
                  {loading ? (
                    Array.from({ length: 5 }).map((_, i) => (
                      <TableRow key={i}>
                        <TableCell className="px-4 sm:px-6 lg:px-8 py-4 sm:py-7 border-r last:border-0 border-border/10"><Skeleton className="h-5 w-24" /></TableCell>
                        <TableCell className="px-4 sm:px-6 lg:px-8 py-4 sm:py-7 border-r last:border-0 border-border/10"><Skeleton className="h-4 w-20" /></TableCell>
                        <TableCell className="px-4 sm:px-6 lg:px-8 py-4 sm:py-7 border-r last:border-0 border-border/10"><Skeleton className="h-4 w-20" /></TableCell>
                        <TableCell className="px-4 sm:px-6 lg:px-8 py-4 sm:py-7 border-r last:border-0 border-border/10"><Skeleton className="h-4 w-32" /></TableCell>
                        <TableCell className="px-4 sm:px-6 lg:px-8 py-4 sm:py-7 border-r last:border-0 border-border/10"><Skeleton className="h-4 w-16" /></TableCell>
                        <TableCell className="px-4 sm:px-6 lg:px-8 py-4 sm:py-7 text-right border-r last:border-0 border-border/10"><Skeleton className="h-4 w-20 ml-auto" /></TableCell>
                        <TableCell className="px-3 sm:px-4 py-4 sm:py-7"><Skeleton className="h-8 w-8" /></TableCell>
                      </TableRow>
                    ))
                  ) : invoices.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={7} className="py-24 text-center">
                        <FileText className="mx-auto mb-5 h-12 w-12 text-muted-foreground/20" />
                        <h3 className="text-lg font-medium text-foreground">No invoices found</h3>
                        <p className="mt-2 text-sm text-muted-foreground">Try adjusting your search or filters.</p>
                      </TableCell>
                    </TableRow>
                  ) : (
                    invoices.map((inv) => (
                      <TableRow key={inv._id} className="group transition-colors duration-300 hover:bg-white/[0.015]">
                        <TableCell className="px-4 sm:px-6 lg:px-8 py-4 sm:py-7 border-r last:border-0 border-border/10 font-mono text-sm font-semibold text-primary whitespace-nowrap">
                          <Link href={`/sales/invoices/${inv._id}`}>{inv.number}</Link>
                        </TableCell>
                        <TableCell className="px-4 sm:px-6 lg:px-8 py-4 sm:py-7 border-r last:border-0 border-border/10 text-sm text-foreground/85 whitespace-nowrap">
                          {formatSalesDate(inv.invoiceDate)}
                        </TableCell>
                        <TableCell className="px-4 sm:px-6 lg:px-8 py-4 sm:py-7 border-r last:border-0 border-border/10 text-sm text-foreground/85 whitespace-nowrap">
                          {formatSalesDate(inv.dueDate)}
                        </TableCell>
                        <TableCell className="px-4 sm:px-6 lg:px-8 py-4 sm:py-7 border-r last:border-0 border-border/10 text-sm text-foreground/80 whitespace-nowrap">
                          {inv.customerId?.header?.name || "Customer"}
                        </TableCell>
                        <TableCell className="px-4 sm:px-6 lg:px-8 py-4 sm:py-7 border-r last:border-0 border-border/10 whitespace-nowrap">
                          <Badge className={`rounded-none border-0 bg-transparent px-0 font-mono text-[12px] uppercase tracking-[0.12em] hover:bg-transparent shadow-none ${statusColors[inv.status] || "text-muted-foreground"}`}>
                            {inv.status.replace("_", " ")}
                          </Badge>
                        </TableCell>
                        <TableCell className="px-4 sm:px-6 lg:px-8 py-4 sm:py-7 text-right border-r last:border-0 border-border/10 font-mono text-sm text-foreground whitespace-nowrap">
                          {formatSalesCurrency(inv.totalAmount, 2, inv.currencyId)}
                        </TableCell>
                        <TableCell className="px-3 sm:px-4 py-4 sm:py-7">
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button variant="ghost" size="icon" className="h-8 w-8 rounded-none hover:bg-white/5 text-foreground cursor-pointer">
                                <span className="sr-only">Open menu</span>
                                <MoreHorizontal className="h-4 w-4" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="rounded-none">
                              <DropdownMenuItem onClick={() => setInspectedInvoice(inv)}>
                                Quick Inspect
                              </DropdownMenuItem>
                              <DropdownMenuItem asChild>
                                <Link href={`/sales/invoices/${inv._id}`}>View Details</Link>
                              </DropdownMenuItem>
                              <DropdownMenuItem asChild>
                                <Link href={`/sales/invoices/${inv._id}/edit`}>Edit</Link>
                              </DropdownMenuItem>
                              {["saved", "overdue", "partially_paid"].includes(inv.status) && (
                                <DropdownMenuItem asChild>
                                  <Link href={`/sales/payments/new?customerId=${inv.customerId?._id || inv.customerId}&invoiceId=${inv._id}`}>
                                    Record Payment
                                  </Link>
                                </DropdownMenuItem>
                              )}
                              <DropdownMenuItem asChild>
                                <a href={`/api/sales/invoices/${inv._id}/pdf`} target="_blank" rel="noreferrer">Download PDF</a>
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
              {totalPages > 1 && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/30 px-4 sm:px-6 py-4">
                  <p className="text-xs text-muted-foreground">
                    Showing {(page - 1) * 25 + 1}–{Math.min(page * 25, invoiceTotal)} of {invoiceTotal} invoices
                  </p>
                  <div className="flex items-center gap-2 shrink-0">
                    <Button variant="outline" size="sm" disabled={loading || page <= 1} onClick={() => setPage((current) => Math.max(1, current - 1))}>Previous</Button>
                    <span className="text-xs text-muted-foreground whitespace-nowrap">Page {page} of {totalPages}</span>
                    <Button variant="outline" size="sm" disabled={loading || page >= totalPages} onClick={() => setPage((current) => Math.min(totalPages, current + 1))}>Next</Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        )}
        <PosBillingDialog open={posOpen} onOpenChange={setPosOpen} onSuccess={fetchInvoices} />
      </div>
    </DashboardLayout>
  );
}
