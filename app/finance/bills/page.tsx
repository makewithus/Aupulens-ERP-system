"use client";

import { confirmDialog } from "@/components/providers/ConfirmRoot";
import { cachedFetch } from "@/lib/api/cachedFetch";
import { useAiPrefill } from "@/lib/hooks/useAiPrefill";
import React, { Suspense, useState, useEffect, useMemo } from "react";
import { useSearchParams } from "next/navigation";
import { useSession } from "next-auth/react";
import { isBusinessOwnerL0Role } from "@/lib/finance/displayLabels";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { toast } from "sonner";
import { Skeleton } from "@/components/ui/skeleton";
import { SearchInput } from "@/components/SearchInput";
import { DateRangeFilter } from "@/components/shared/DateRangeFilter";
import { Plus, FileSearch } from "lucide-react";
import { DOCUMENT_STATUS, PAYMENT_STATE } from "@/lib/constants/statuses";
import { RecordInspectorPanel } from "@/components/finance/RecordInspectorPanel";
import { ExplainButton } from "@/components/agents/ExplainButton";

// Extracted Subcomponents
import { BillsTable } from "@/components/finance/bills/BillsTable";
import { BillIntake } from "@/components/finance/bills/BillIntake";
import { BillsModals } from "@/components/finance/bills/BillsModals";
import { useSyncStateFromSearchParams } from "@/lib/hooks/useSyncStateFromSearchParams";

export default function VendorBillsPage() {
  return (
    <Suspense fallback={null}>
      <VendorBillsPageInner />
    </Suspense>
  );
}

function VendorBillsPageInner() {
  const searchParams = useSearchParams();
  const { data: session } = useSession();
  const [bills, setBills] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  // AI-native "redirect with filters" — seed filter state from the URL
  // synchronously (lazy useState initializer) so the very first fetch
  // already uses them. A normal, param-less visit just gets the defaults
  // below, unchanged. `statusFilter`/`partnerId` have no filter UI on this
  // page yet, but the API accepts both, so an AI-initiated redirect can
  // still land on a pre-filtered list.
  const [searchQuery, setSearchQuery] = useState(() => searchParams.get("search") || "");
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState(() => searchParams.get("search") || "");
  const [statusFilter, setStatusFilter] = useState(() => searchParams.get("status") || "");
  const [partnerId, setPartnerId] = useState(() => searchParams.get("partnerId") || "");
  const [dateFrom, setDateFrom] = useState(() => searchParams.get("dateFrom") || "");
  const [dateTo, setDateTo] = useState(() => searchParams.get("dateTo") || "");

  // Re-applies the same filters above if the AI assistant redirects here
  // again with new ones while this page is already open — see the hook's
  // own doc for why the useState initializers alone aren't enough.
  useSyncStateFromSearchParams({
    searchQuery: () => setSearchQuery(searchParams.get("search") || ""),
    debouncedSearchQuery: () => setDebouncedSearchQuery(searchParams.get("search") || ""),
    statusFilter: () => setStatusFilter(searchParams.get("status") || ""),
    partnerId: () => setPartnerId(searchParams.get("partnerId") || ""),
    dateFrom: () => setDateFrom(searchParams.get("dateFrom") || ""),
    dateTo: () => setDateTo(searchParams.get("dateTo") || ""),
  });
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [total, setTotal] = useState(0);
  const LIMIT = 25;
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [formData, setFormData] = useState<any>(null);
  const [inspectedBill, setInspectedBill] = useState<any>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Invoice Generation State
  const [isInvoiceModalOpen, setIsInvoiceModalOpen] = useState(false);
  const [invoiceFormData, setInvoiceFormData] = useState<any>(null);
  const [customers, setCustomers] = useState<any[]>([]);
  const [isSubmittingInvoice, setIsSubmittingInvoice] = useState(false);

  const load = async (currentPage = 1) => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(currentPage), limit: String(LIMIT) });
      if (dateFrom) params.set("dateFrom", dateFrom);
      if (dateTo) params.set("dateTo", dateTo);
      if (debouncedSearchQuery) params.set("search", debouncedSearchQuery);
      if (statusFilter) params.set("status", statusFilter);
      if (partnerId) params.set("partnerId", partnerId);
      const [res, cRes] = await Promise.all([
        cachedFetch(`/api/finance/bills?${params.toString()}`),
        cachedFetch("/api/sales/customers"),
      ]);
      const data = await res.json();
      const cData = await cRes.json();
      setBills(data.items || []);
      setTotal(data.total ?? 0);
      setTotalPages(data.totalPages ?? 1);
      setCustomers(cData.items || []);
    } catch (error) {
      toast.error("Failed to load resources");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearchQuery(searchQuery), 300);
    return () => clearTimeout(t);
  }, [searchQuery]);

  useEffect(() => {
    load(page);
  }, [page]);

  useEffect(() => {
    if (page !== 1) {
      setPage(1);
    } else {
      load(1);
    }
  }, [dateFrom, dateTo, debouncedSearchQuery, statusFilter, partnerId]);

  const filteredBills = useMemo(() => {
    return bills.filter(
      (b) =>
        b.name?.toLowerCase().includes(searchQuery.toLowerCase()) ||
        b.partnerId?.header?.name
          ?.toLowerCase()
          .includes(searchQuery.toLowerCase()),
    );
  }, [bills, searchQuery]);

  const handleOpenCreate = () => {
    setFormData({
      moveType: "in_invoice",
      invoiceDate: new Date().toISOString().split("T")[0],
      dueDate: new Date().toISOString().split("T")[0],
      invoiceLines: [],
      state: DOCUMENT_STATUS.DRAFT,
      currencyId: "INR",
      amountUntaxed: 0,
      amountTax: 0,
      amountTotal: 0,
      paymentState: PAYMENT_STATE.NOT_PAID,
      poMatchType: "2_way",
      poMatchStatus: "pending",
      manualReviewRequired: false,
    });
    setIsModalOpen(true);
  };

  const handleEditProposal = (draft: any) => {
    setFormData({ ...draft, paymentState: PAYMENT_STATE.NOT_PAID, poMatchType: "2_way", poMatchStatus: "pending", manualReviewRequired: false });
    setIsModalOpen(true);
  };

  const handleOpenEdit = (bill: any) => {
    setFormData({ ...bill });
    setIsModalOpen(true);
  };

  // AI-native: extract the bill's vendor + line items → open the create modal
  // pre-filled. The vendor is resolved to a real id server-side when named; the
  // user reviews the lines and picks the expense accounts, then posts.
  useAiPrefill("bill", (p) => {
    const d = p.data || {};
    const today = new Date().toISOString().split("T")[0];
    const lines = Array.isArray(d.lines) && d.lines.length
      ? d.lines.map((ln: any) => {
          const quantity = Number(ln.quantity) > 0 ? Number(ln.quantity) : 1;
          const priceUnit = Number(ln.priceUnit) || 0;
          return { productId: null, name: ln.name || "", quantity, priceUnit, priceSubtotal: quantity * priceUnit };
        })
      : [];
    const amountUntaxed = lines.reduce((acc: number, l: any) => acc + (l.priceSubtotal || 0), 0);
    setFormData({
      moveType: "in_invoice",
      ...(d.partnerId ? { partnerId: d.partnerId } : {}),
      invoiceDate: d.invoiceDate || today,
      dueDate: d.dueDate || today,
      payment_reference: d.payment_reference || "",
      invoiceLines: lines,
      state: DOCUMENT_STATUS.DRAFT,
      currencyId: "INR",
      amountUntaxed,
      amountTax: 0,
      amountTotal: amountUntaxed,
      paymentState: PAYMENT_STATE.NOT_PAID,
      poMatchType: "2_way",
      poMatchStatus: "pending",
      manualReviewRequired: false,
    });
    setIsModalOpen(true);
  });

  const handleSubmit = async (statusOverride?: string) => {
    if (!formData.partnerId && !formData.vendorName) {
      toast.error("Vendor is required");
      return;
    }
    setIsSubmitting(true);
    try {
      const isUpdate = !!formData._id;
      const url = isUpdate
        ? `/api/finance/bills/${formData._id}`
        : "/api/finance/bills";
      const method = isUpdate ? "PATCH" : "POST";

      const payload = {
        ...formData,
        state: statusOverride || formData.state || DOCUMENT_STATUS.DRAFT,
      };

      const res = await cachedFetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (res.ok) {
        toast.success(
          statusOverride === DOCUMENT_STATUS.POSTED
            ? "Bill posted to GL"
            : isUpdate
              ? "Bill updated"
              : "Bill created",
        );
        setIsModalOpen(false);
        load();
      } else {
        const err = await res.json();
        toast.error(err.error || "Operation failed");
      }
    } catch (error) {
      toast.error("Network error");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (!await confirmDialog({ title: "Delete this bill?" })) return;
    try {
      const res = await cachedFetch(`/api/finance/bills/${id}`, { method: "DELETE" });
      if (res.ok) {
        toast.success("Bill deleted");
        load();
      }
    } catch (error) {
      toast.error("Delete failed");
    }
  };

  const handleGenerateInvoiceFromBill = (bill: any) => {
    const invoiceData = {
      moveType: "out_invoice",
      partnerId: null, // User must select customer
      invoiceDate: new Date().toISOString().split("T")[0],
      dueDate: new Date().toISOString().split("T")[0],
      invoiceLines: bill.invoiceLines.map((line: any) => ({
        productId: line.productId,
        name: line.name,
        quantity: line.quantity,
        priceUnit: line.priceUnit,
        priceSubtotal: line.priceSubtotal,
        accountId: line.accountId,
      })),
      state: "draft",
      currencyId: bill.currencyId || "INR",
      exchangeRate: bill.exchangeRate,
      amountUntaxed: bill.amountUntaxed,
      amountTax: bill.amountTax,
      amountTotal: bill.amountTotal,
      sourceDocument: bill.name,
    };
    setInvoiceFormData(invoiceData);
    setIsInvoiceModalOpen(true);
  };

  const handleSaveInvoice = async () => {
    if (!invoiceFormData.partnerId) {
      toast.error("Customer is required");
      return;
    }
    setIsSubmittingInvoice(true);
    try {
      const res = await cachedFetch("/api/accounting/invoices", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(invoiceFormData),
      });

      if (res.ok) {
        toast.success("Customer Invoice generated successfully");
        setIsInvoiceModalOpen(false);
      } else {
        const err = await res.json();
        toast.error(err.error || "Failed to generate invoice");
      }
    } catch (error) {
      toast.error("Network error");
    } finally {
      setIsSubmittingInvoice(false);
    }
  };

  return (
    <DashboardLayout
      sidebarSections={financeSidebarConfig}
      dashboardTitle="Finance"
      pageName="Vendor Bills"
      breadcrumbs={[
        { label: "Finance", href: "/finance/summary" },
        { label: "Vendor Bills" },
      ]}
    >
      <div className="p-0 sm:p-2 lg:p-6 w-full max-w-full min-w-0 space-y-4 sm:space-y-6">
        {inspectedBill && (
          <RecordInspectorPanel
            title={inspectedBill.name || "Vendor Bill"}
            subtitle={`Vendor: ${inspectedBill.partnerId?.header?.name || "Supplier"} · Total ₹${Number(inspectedBill.amountTotal ?? 0).toLocaleString("en-IN")}`}
            status={inspectedBill.state}
            explainQuery={`Explain vendor bill ${inspectedBill.name} for ₹${Number(inspectedBill.amountTotal ?? 0)}`}
            headerActions={
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="rounded-none h-8 font-mono text-xs cursor-pointer"
                onClick={() => {
                  const target = inspectedBill;
                  setInspectedBill(null);
                  handleOpenEdit(target);
                }}
              >
                Open Form Modal
              </Button>
            }
            primary={(() => {
              const totalAmt = Number(inspectedBill.amountTotal ?? 0);
              const taxAmt = Number(inspectedBill.amountTax ?? 0);
              const rawUntaxed = Number(inspectedBill.amountUntaxed ?? 0);
              const lineUntaxed = Array.isArray(inspectedBill.invoiceLines)
                ? inspectedBill.invoiceLines.reduce((s: number, l: any) => s + Number(l.priceSubtotal ?? 0), 0)
                : 0;
              const untaxedAmt =
                rawUntaxed > 0 ? rawUntaxed : lineUntaxed > 0 ? lineUntaxed : Math.max(0, totalAmt - taxAmt);
              return (
                <div className="space-y-2 text-xs font-mono">
                  <p>Invoice Date: {String(inspectedBill.invoiceDate ?? "").slice(0, 10) || "--"} · Due: {String(inspectedBill.dueDate ?? "").slice(0, 10) || "--"}</p>
                  <p>Untaxed: ₹{untaxedAmt.toLocaleString("en-IN")} · Tax: ₹{taxAmt.toLocaleString("en-IN")} · Total: ₹{totalAmt.toLocaleString("en-IN")}</p>
                </div>
              );
            })()}
            onClose={() => setInspectedBill(null)}
          />
        )}
        <BillIntake hideAccountCodes={isBusinessOwnerL0Role((session?.user as { role?: string } | undefined)?.role)} onSaved={() => load()} onEdit={handleEditProposal} />
        {/* Table & Filtering Card */}
        <Card className="overflow-hidden border border-border/40 shadow-none bg-background rounded-none">
          {/* Card Toolbar */}
          <div className="border-b border-border/20 px-4 sm:px-6 lg:px-8 py-4 sm:py-6">
            <div className="flex flex-col gap-4 sm:gap-6 lg:flex-row lg:items-end lg:justify-between">
              <div>
                <h1 className="text-2xl sm:text-[30px] font-medium tracking-[-0.05em] text-foreground">Vendor Bills</h1>
                <p className="mt-1 font-mono text-[11px] uppercase tracking-[0.18em] text-muted-foreground">
                  {total} {total === 1 ? "Bill" : "Bills"} Total
                </p>
              </div>

              <div className="w-full lg:max-w-2xl flex flex-wrap gap-2 sm:gap-3 items-center lg:justify-end">
                {/* Search input */}
                <div className="w-full sm:w-auto flex-1 min-w-[220px] sm:max-w-xs">
                  <SearchInput
                    id="bills-search"
                    name="search"
                    value={searchQuery}
                    onChange={setSearchQuery}
                    placeholder="Search by bill or vendor..."
                  />
                </div>

                <DateRangeFilter
                  dateFrom={dateFrom}
                  dateTo={dateTo}
                  onDateFromChange={setDateFrom}
                  onDateToChange={setDateTo}
                />

                <ExplainButton
                  query={`Explain my ${total} vendor bills and open payables balances`}
                  label="Explain payables"
                />
                {filteredBills[0] && (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setInspectedBill(filteredBills[0])}
                    className="h-11 px-3 border-border/60 rounded-none text-xs font-mono shrink-0 cursor-pointer"
                  >
                    <FileSearch className="h-3.5 w-3.5 mr-1.5" /> Record View
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleOpenCreate}
                  className="h-11 px-3 border-border/60 rounded-none text-xs font-mono shrink-0 cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5 mr-1.5" /> Enter by hand
                </Button>
              </div>
            </div>
          </div>

          <CardContent className="p-0">
            {loading ? (
              <div className="p-8 space-y-4">
                <Skeleton className="h-10 w-full" />
                <Skeleton className="h-10 w-full" />
              </div>
            ) : filteredBills.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-20 text-center">
                <p className="text-muted-foreground font-mono text-xs">
                  No bills found
                </p>
              </div>
            ) : (
              <BillsTable
                filteredBills={filteredBills}
                handleOpenEdit={handleOpenEdit}
                handleDelete={handleDelete}
                handleGenerateInvoiceFromBill={handleGenerateInvoiceFromBill}
              />
            )}
          </CardContent>

          {/* Pagination Footer */}
          {totalPages > 1 && (
            <div className="border-t border-border/20 p-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="text-xs font-mono text-muted-foreground/60">
                Showing {(page - 1) * LIMIT + 1} to {Math.min(page * LIMIT, total)} of {total} entries
              </div>

              <div className="flex items-center gap-1">
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 rounded-none text-xs border-border/40 font-mono text-muted-foreground hover:text-foreground hover:bg-white/5"
                  onClick={() => setPage(1)}
                  disabled={page === 1}
                >
                  First
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 rounded-none text-xs border-border/40 font-mono text-muted-foreground hover:text-foreground hover:bg-white/5"
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={page === 1}
                >
                  Prev
                </Button>
                <div className="text-xs font-mono text-foreground px-3">
                  {page} / {totalPages}
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 rounded-none text-xs border-border/40 font-mono text-muted-foreground hover:text-foreground hover:bg-white/5"
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  disabled={page >= totalPages}
                >
                  Next
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 rounded-none text-xs border-border/40 font-mono text-muted-foreground hover:text-foreground hover:bg-white/5"
                  onClick={() => setPage(totalPages)}
                  disabled={page >= totalPages}
                >
                  Last
                </Button>
              </div>
            </div>
          )}
        </Card>
      </div>

      <BillsModals
        isModalOpen={isModalOpen}
        setIsModalOpen={setIsModalOpen}
        formData={formData}
        setFormData={setFormData}
        isSubmitting={isSubmitting}
        setIsSubmitting={setIsSubmitting}
        handleSubmit={handleSubmit}
        load={load}
        isInvoiceModalOpen={isInvoiceModalOpen}
        setIsInvoiceModalOpen={setIsInvoiceModalOpen}
        invoiceFormData={invoiceFormData}
        setInvoiceFormData={setInvoiceFormData}
        customers={customers}
        isSubmittingInvoice={isSubmittingInvoice}
        handleSaveInvoice={handleSaveInvoice}
      />
    </DashboardLayout>
  );
}
