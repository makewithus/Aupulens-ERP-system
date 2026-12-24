"use client";
import { confirmDialog } from "@/components/providers/ConfirmRoot";
import { cachedFetch } from "@/lib/api/cachedFetch";
import { useAiPrefill } from "@/lib/hooks/useAiPrefill";


import { Suspense, useEffect, useState, useCallback } from "react";
import { useSession, signOut } from "next-auth/react";
import { useRouter, useSearchParams } from "next/navigation";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { RecordInspectorPanel } from "@/components/finance/RecordInspectorPanel";
import { ExplainButton } from "@/components/agents/ExplainButton";
import { AssistHintBar } from "@/components/finance/AssistHintBar";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { DateRangeFilter } from "@/components/shared/DateRangeFilter";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Search,
  Plus,
  BookOpen,
  Eye,
  Clock,
  CheckCircle2,
  AlertCircle,
  Trash2,
  ChevronRight,
  FileText,
  ShieldCheck,
  Send,
  Ban,
} from "lucide-react";
import { ModularModal } from "@/components/dashboard/ModularModal";
import { JournalTemplates, JournalViewTabs, RecurringSchedules, type JournalView } from "@/components/accounting/JournalViews";
import { alertBannerClass, dayLabel, today } from "@/components/finance/statements/shared";
import { formatBusinessDate } from "@/lib/accounting/reportDate";
import { journalDifference, journalNeeds } from "@/lib/finance/journalForm";
import { ENTRY_KINDS, type EntryKind, type MoneyKind, type MoneyPrefill } from "@/lib/finance/moneyEntryForm";
import { EntryKindTabs, MoneyEntryForm } from "@/components/finance/MoneyEntryForm";
import { JournalEntryPopupContent } from "@/components/accounting/JournalEntryPopupContent";
import {
  VOUCHER_STATUS,
  VOUCHER_STATUS_LABELS,
  VOUCHER_STATUS_COLORS,
  VOUCHER_STATUS_VALUES,
  VOUCHER_FLOW_STEPS,
  VOUCHER_TYPE_LABELS,
  VOUCHER_TYPE_COLORS,
  VOUCHER_TYPE_VALUES,
  type VoucherStatus,
  type VoucherType,
} from "@/lib/constants/statuses";

const LIMIT = 10;

/** `?new=payment_made` (or another choice) opens the New screen there. */
function OpenFromLink({ onOpen }: { onOpen: (kind: EntryKind) => void }) {
  const router = useRouter();
  const wanted = useSearchParams().get("new");
  useEffect(() => {
    const kind = ENTRY_KINDS.find(([id]) => id === wanted)?.[0];
    if (!kind) return;
    onOpen(kind);
    router.replace("/finance/accounting/journal-entries");
  }, [wanted]);
  return null;
}

export default function JournalEntriesPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const [view, setView] = useState<JournalView>("action");
  const [items, setItems] = useState<any[]>([]);
  const [schedules, setSchedules] = useState<any[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [voucherTypeFilter, setVoucherTypeFilter] = useState("");
  const [voucherStatusFilter, setVoucherStatusFilter] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [total, setTotal] = useState(0);

  // Modal State
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formData, setFormData] = useState<any>(null);
  const [inspectedEntry, setInspectedEntry] = useState<any>(null);
  /** Set while the New screen is on a payment, receipt or transfer; null is the journal grid. */
  const [moneyEntry, setMoneyEntry] = useState<{ kind: MoneyKind; prefill?: MoneyPrefill } | null>(null);
  useEffect(() => {
    if (!isModalOpen) setMoneyEntry(null);
  }, [isModalOpen]);
  const chooseKind = (kind: EntryKind) => setMoneyEntry(kind === "journal" ? null : { kind });
  const difference = journalDifference(formData?.lineIds);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query), 300);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => {
    setPage(1);
  }, [debouncedQuery, voucherTypeFilter, voucherStatusFilter, dateFrom, dateTo, view]);

  const load = useCallback(async () => {
    if (view === "templates") return;
    try {
      setLoading(true);
      const params = new URLSearchParams({ page: String(page), limit: String(LIMIT) });
      if (view !== "all") params.set("view", view);
      if (debouncedQuery) params.set("search", debouncedQuery);
      if (voucherTypeFilter) params.set("voucherType", voucherTypeFilter);
      if (voucherStatusFilter) params.set("voucherStatus", voucherStatusFilter);
      if (dateFrom) params.set("dateFrom", dateFrom);
      if (dateTo) params.set("dateTo", dateTo);
      const res = await cachedFetch(`/api/finance/journal-entries?${params.toString()}`);
      if (!res.ok) throw new Error("load failed");
      const json = await res.json();
      setLoadFailed(false);
      setItems(json.items || []);
      setSchedules(json.schedules || []);
      setTotal(json.total ?? 0);
      setTotalPages(json.totalPages ?? 1);
    } catch (error) {
      setLoadFailed(true);
      toast.error("Failed to load journal entries");
    } finally {
      setLoading(false);
    }
  }, [view, page, debouncedQuery, voucherTypeFilter, voucherStatusFilter, dateFrom, dateTo]);

  useEffect(() => {
    if (status === "authenticated") load();
  }, [status, load]);

  const hasActiveFilters = !!(query || voucherTypeFilter || voucherStatusFilter || dateFrom || dateTo);
  const resetFilters = () => {
    setQuery("");
    setVoucherTypeFilter("");
    setVoucherStatusFilter("");
    setDateFrom("");
    setDateTo("");
  };

  const handleOpenCreate = (from?: { ref: string; lineIds: any[] }) => {
    setFormData({
      header: {
        name: "", // Will be auto-generated if empty
        date: new Date(),
        ref: from?.ref ?? "",
        journalType: "general",
      },
      lineIds: from?.lineIds.length ? from.lineIds : [
        { accountId: "", partnerId: "", label: "", debit: 0, credit: 0 },
        { accountId: "", partnerId: "", label: "", debit: 0, credit: 0 },
      ],
      totals: {
        amountUntaxed: 0,
        amountTax: 0,
        amountTotal: 0,
      },
      status: "draft",
    });
    setIsModalOpen(true);
  };

  const handleOpenView = (item: any) => {
    setFormData(item);
    setIsModalOpen(true);
  };

  // AI-native: extract the entry's header + balanced postings → open the create
  // modal pre-filled. Each line's account is resolved to a real id server-side
  // when named; the user reviews the postings and posts.
  useAiPrefill("journal_entry", (p) => {
    const d = p.data || {};
    const lines = Array.isArray(d.lines) && d.lines.length
      ? d.lines.map((ln: any) => ({
          accountId: ln.accountId || "",
          partnerId: "",
          label: ln.label || "",
          debit: Number(ln.debit) || 0,
          credit: Number(ln.credit) || 0,
        }))
      : [
          { accountId: "", partnerId: "", label: "", debit: 0, credit: 0 },
          { accountId: "", partnerId: "", label: "", debit: 0, credit: 0 },
        ];
    setFormData({
      header: {
        name: d.name || "",
        date: d.date ? new Date(d.date) : new Date(),
        ref: d.ref || "",
        journalType: d.journalType || "general",
      },
      lineIds: lines,
      totals: { amountUntaxed: 0, amountTax: 0, amountTotal: 0 },
      status: "draft",
    });
    setIsModalOpen(true);
  });

  const handleSubmit = async (newStatus?: string) => {
    const isDraft = !newStatus || newStatus === "draft";

    // Only enforce balancing when POSTING, not for drafts
    if (!isDraft) {
      const totalDebit = (formData.lineIds || []).reduce(
        (sum: number, l: any) => sum + (parseFloat(l.debit) || 0),
        0,
      );
      const totalCredit = (formData.lineIds || []).reduce(
        (sum: number, l: any) => sum + (parseFloat(l.credit) || 0),
        0,
      );
      if (Math.abs(totalDebit - totalCredit) > 0.01) {
        toast.error("Journal entry must be balanced before posting!");
        return;
      }
    }

    setIsSubmitting(true);
    try {
      const isUpdate = !!formData._id;
      const url = isUpdate
        ? `/api/finance/journal-entries/${formData._id}`
        : "/api/finance/journal-entries";

      // Normalize populated objects → plain ObjectId strings
      const normalizeId = (v: any) => {
        if (!v) return "";
        if (typeof v === "string") return v;
        return v._id ? String(v._id) : "";
      };

      const normalizedLines = (formData.lineIds || []).map((l: any) => ({
        ...l,
        accountId: normalizeId(l.accountId),
        partnerId: normalizeId(l.partnerId),
      }));

      const payload = {
        ...formData,
        lineIds: normalizedLines,
        status: newStatus || formData.status || "draft",
      };

      let res = await cachedFetch(url, {
        method: isUpdate ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        const message: string = errJson.error || "Failed to save entry";

        // Semantic (ledger-category pairing) errors have an explicit
        // override path — the accountant may genuinely need a non-standard
        // entry (e.g. a contra/adjustment). Re-post with allowNonStandard so
        // it's logged rather than silently blocked with no way through.
        if (message.startsWith("Semantic Error:")) {
          const confirmed = await confirmDialog({
            title: "Non-standard account pairing",
            description: `${message} This may be a legitimate contra/adjustment entry. Continue anyway? This will be recorded on the entry for audit purposes.`,
          });
          if (!confirmed) {
            setIsSubmitting(false);
            return;
          }
          res = await cachedFetch(url, {
            method: isUpdate ? "PATCH" : "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...payload, allowNonStandard: true }),
          });
          if (!res.ok) {
            const retryErr = await res.json().catch(() => ({}));
            throw new Error(retryErr.error || "Failed to save entry");
          }
        } else {
          throw new Error(message);
        }
      }

      const saved = await res.json().catch(() => ({}));
      if (saved.reversalProblem) toast.error(`Posted, but not reversed yet: ${saved.reversalProblem}`);
      toast.success(
        payload.status !== "posted" ? "Journal entry saved as draft"
          : saved.isReversed ? `Journal entry posted and reversed on ${dayLabel(saved.reverseOn)}`
          : "Journal entry posted successfully",
      );
      setIsModalOpen(false);
      load();
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setIsSubmitting(false);
    }
  };


  const handleDelete = async (id: string) => {
    if (!await confirmDialog({ title: "Are you sure you want to delete this entry?" })) return;
    try {
      const res = await cachedFetch(`/api/finance/journal-entries/${id}`, {
        method: "DELETE",
      });
      if (res.ok) {
        toast.success("Entry deleted");
        load();
      } else {
        const error = await res.json();
        toast.error(error.error || "Failed to delete entry");
      }
    } catch (error) {
      toast.error("Delete error");
    }
  };

  const filtered = items;

  return (
    <DashboardLayout
      sidebarSections={financeSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Finance"
      pageName="Journal Entries"
      breadcrumbs={[
        { label: "Finance", href: "/finance/summary" },
        { label: "Accounting" },
        { label: "Journal Entries" },
      ]}
      userName={session?.user?.name ?? "User"}
      userEmail={session?.user?.email ?? ""}
      userRole={(session?.user as any)?.role ?? "finance"}
      onSignOut={() => signOut({ callbackUrl: "/auth/finance" })}
      onRefresh={() => load()}
    >
      <Suspense>
        <OpenFromLink onOpen={(kind) => { handleOpenCreate(); chooseKind(kind); }} />
      </Suspense>
      <div className="p-4 sm:p-6 lg:p-8 space-y-6 min-w-0 max-w-full">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="font-sans text-3xl sm:text-4xl font-normal leading-tight tracking-[-0.04em] text-foreground">
              Journal Entries
            </h1>
            <p className="text-xs sm:text-sm text-muted-foreground">
              Manage and review accounting entries
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
            <div className="relative w-full sm:w-64">
              <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input
                id="je-search"
                name="search"
                aria-label="Search journal entries"
                placeholder="Search entries..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="pl-9 w-full bg-background"
              />
            </div>
            <Select
              name="voucherType"
              value={voucherTypeFilter || "all"}
              onValueChange={(v) => setVoucherTypeFilter(v === "all" ? "" : v)}
            >
              <SelectTrigger id="je-voucher-type" aria-label="Filter by voucher type" className="w-full sm:w-[150px] bg-background">
                <SelectValue placeholder="All Types" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Types</SelectItem>
                {VOUCHER_TYPE_VALUES.map((v) => (
                  <SelectItem key={v} value={v} className="capitalize">
                    {VOUCHER_TYPE_LABELS[v as VoucherType] || v}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              name="voucherStatus"
              value={voucherStatusFilter || "all"}
              onValueChange={(v) => setVoucherStatusFilter(v === "all" ? "" : v)}
            >
              <SelectTrigger id="je-voucher-status" aria-label="Filter by status" className="w-full sm:w-[150px] bg-background">
                <SelectValue placeholder="All Statuses" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Statuses</SelectItem>
                {VOUCHER_STATUS_VALUES.map((v) => (
                  <SelectItem key={v} value={v} className="capitalize">
                    {VOUCHER_STATUS_LABELS[v as VoucherStatus] || v}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <DateRangeFilter
              dateFrom={dateFrom}
              dateTo={dateTo}
              onDateFromChange={setDateFrom}
              onDateToChange={setDateTo}
            />
            {hasActiveFilters && (
              <Button variant="ghost" size="sm" onClick={resetFilters}>
                Clear
              </Button>
            )}
            <ExplainButton
              query={`Explain the ${total} journal entries filtered in the ledger`}
              label="Explain journals"
            />
            {items[0] && (
              <Button
                type="button"
                variant="outline"
                onClick={() => setInspectedEntry(items[0])}
                className="w-full sm:w-auto font-mono text-xs"
              >
                Record View
              </Button>
            )}
            <Button onClick={() => handleOpenCreate()} className="w-full sm:w-auto">
              <Plus className="h-4 w-4 mr-2" /> New
            </Button>
          </div>
        </div>

        {inspectedEntry && (
          <RecordInspectorPanel
            title={inspectedEntry.header?.name || "Journal Entry"}
            subtitle={`Date: ${String(inspectedEntry.header?.date ?? "").slice(0, 10) || "--"} · Ref: ${inspectedEntry.header?.ref || "--"}`}
            status={inspectedEntry.status}
            explainQuery={`Explain journal entry ${inspectedEntry.header?.name || inspectedEntry._id} for ₹${Number(inspectedEntry.totals?.amountTotal ?? 0)}`}
            headerActions={
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="rounded-none h-8 font-mono text-xs cursor-pointer"
                onClick={() => {
                  const target = inspectedEntry;
                  setInspectedEntry(null);
                  setFormData(target);
                  setIsModalOpen(true);
                }}
              >
                Open Entry Modal
              </Button>
            }
            primary={
              <div className="space-y-2 text-xs font-mono">
                <p>Type: {inspectedEntry.voucherType || inspectedEntry.header?.journalType || "general"} · Total ₹{Number(inspectedEntry.totals?.amountTotal ?? 0).toLocaleString("en-IN")}</p>
                <p>Lines: {(inspectedEntry.lineIds ?? []).length}</p>
              </div>
            }
            onClose={() => setInspectedEntry(null)}
          />
        )}

        <JournalViewTabs view={view} onChange={setView} />

        {view === "templates" ? <JournalTemplates onUse={handleOpenCreate} /> : <Card className="border-none shadow-none bg-transparent">
          <CardContent className="p-0 space-y-4">
            {view === "recurring" && !loading && !loadFailed && <RecurringSchedules schedules={schedules} onChanged={load} />}
            {loadFailed ? (
              <p role="alert" className={alertBannerClass}>The journal entries did not load. Refresh to try again.</p>
            ) : loading ? (
              <div className="space-y-4">
                <Skeleton className="h-12 w-full" />
                <Skeleton className="h-12 w-full" />
              </div>
            ) : filtered.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-20 bg-background rounded-xl border border-dashed">
                <BookOpen className="h-12 w-12 text-muted-foreground mb-4 opacity-20" />
                <p className="text-muted-foreground">
                  {hasActiveFilters ? "No journal entries match these filters"
                    : view === "action" ? "Nothing needs action"
                    : view === "recurring" ? "No reversals are planned"
                    : "No journal entries found"}
                </p>
              </div>
            ) : (
              <div className="bg-background rounded-xl border overflow-hidden overflow-x-auto w-full min-w-0">
                <Table className="min-w-[700px] w-full divide-y divide-border">
                  <TableHeader className="bg-muted/50">
                    <TableRow className="text-[10px] uppercase font-bold tracking-widest text-muted-foreground">
                      <TableHead className="px-3 sm:px-6 py-3 sm:py-4 text-left">Date</TableHead>
                      <TableHead className="px-3 sm:px-6 py-3 sm:py-4 text-left">Number</TableHead>
                      <TableHead className="px-3 sm:px-6 py-3 sm:py-4 text-left">Ref</TableHead>
                      <TableHead className="px-3 sm:px-6 py-3 sm:py-4 text-left">Journal</TableHead>
                      <TableHead className="px-3 sm:px-6 py-3 sm:py-4 text-right">Total</TableHead>
                      <TableHead className="px-3 sm:px-6 py-3 sm:py-4 text-center">Status</TableHead>
                      <TableHead className="px-3 sm:px-6 py-3 sm:py-4 text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody className="divide-y divide-border">
                    {filtered.map((item) => (
                      <TableRow
                        key={item._id}
                        className="hover:bg-muted/20 transition-colors text-sm group"
                      >
                        <TableCell className="px-3 sm:px-6 py-3 sm:py-4 whitespace-nowrap text-muted-foreground">
                          {formatBusinessDate(item.header?.date)}
                        </TableCell>
                        <TableCell className="px-3 sm:px-6 py-3 sm:py-4 whitespace-nowrap font-bold text-primary">
                          {item.header?.name}
                          {(journalNeeds(item, today()) || (item.reverseOn && !item.isReversed)) && (
                            <p className="max-w-xs whitespace-normal text-xs font-normal text-muted-foreground">
                              {journalNeeds(item, today()) ?? `Reverses on ${dayLabel(item.reverseOn)}.`}
                            </p>
                          )}
                        </TableCell>
                        <TableCell className="px-3 sm:px-6 py-3 sm:py-4 whitespace-nowrap text-muted-foreground">
                          {item.header?.ref || "-"}
                        </TableCell>
                        <TableCell className="px-3 sm:px-6 py-3 sm:py-4 whitespace-nowrap capitalize">
                          <Badge variant="outline">
                            {item.header?.journalType}
                          </Badge>
                        </TableCell>
                        <TableCell className="px-3 sm:px-6 py-3 sm:py-4 text-right font-black">
                          ₹{item.totals?.amountTotal?.toLocaleString() ?? 0}
                        </TableCell>
                        <TableCell className="px-3 sm:px-6 py-3 sm:py-4 text-center">
                          {item.voucherType ? (
                            <div className="flex items-center gap-1.5 justify-center">
                              <Badge
                                className={`${VOUCHER_TYPE_COLORS[item.voucherType as VoucherType]?.bg} ${VOUCHER_TYPE_COLORS[item.voucherType as VoucherType]?.text} capitalize text-[10px]`}
                                variant="outline"
                              >
                                {item.voucherType}
                              </Badge>
                              <Badge
                                className={`${VOUCHER_STATUS_COLORS[item.voucherStatus as VoucherStatus]?.bg} ${VOUCHER_STATUS_COLORS[item.voucherStatus as VoucherStatus]?.text} capitalize text-[10px]`}
                                variant="outline"
                              >
                                {VOUCHER_STATUS_LABELS[item.voucherStatus as VoucherStatus] || item.voucherStatus}
                              </Badge>
                            </div>
                          ) : (
                            <Badge
                              variant={
                                item.status === "posted" ? "default" : "secondary"
                              }
                              className="capitalize"
                            >
                              {item.status}
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell className="px-3 sm:px-6 py-3 sm:py-4 text-right whitespace-nowrap">
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={`View journal entry ${item.header?.name || item._id}`}
                            className="h-8 w-8 text-foreground hover:text-primary opacity-80 sm:opacity-75 sm:group-hover:opacity-100 transition-opacity cursor-pointer"
                            onClick={() => handleOpenView(item)}
                          >
                            <Eye className="h-4 w-4" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={`Delete journal entry ${item.header?.name || item._id}`}
                            className="h-8 w-8 text-muted-foreground hover:text-red-500 opacity-80 sm:opacity-75 sm:group-hover:opacity-100 transition-opacity cursor-pointer"
                            onClick={() => handleDelete(item._id)}
                            disabled={item.status === "posted"}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}

            {/* Pagination */}
            {totalPages > 1 && (
              <div className="flex flex-col sm:flex-row items-center justify-between gap-3 px-4 py-3 border-t border-border">
                <p className="text-xs sm:text-sm text-muted-foreground text-center sm:text-left">
                  Showing {(page - 1) * LIMIT + 1}–{Math.min(page * LIMIT, total)} of {total}
                </p>
                <div className="flex items-center gap-2">
                  <Button variant="outline" size="sm" onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page === 1}>
                    Previous
                  </Button>
                  <span className="text-xs sm:text-sm">Page {page} of {totalPages}</span>
                  <Button variant="outline" size="sm" onClick={() => setPage((p) => Math.min(totalPages, p + 1))} disabled={page === totalPages}>
                    Next
                  </Button>
                </div>
              </div>
            )}
          </CardContent>
        </Card>}
      </div>

      <ModularModal
        open={isModalOpen}
        onOpenChange={setIsModalOpen}
        title={moneyEntry ? ENTRY_KINDS.find(([id]) => id === moneyEntry.kind)![1] : formData?.header?.name || "New Journal Entry"}
        preventOutsideClose={!!moneyEntry}
        className="max-w-[95vw] sm:max-w-[90vw] w-full p-3 sm:p-6"
        footer={moneyEntry ? undefined : (
          <div className="flex justify-end gap-3 px-6 py-4">
            <Button variant="outline" onClick={() => setIsModalOpen(false)}>
              Discard
            </Button>
            {formData?.status !== "posted" && (
              <>
                <Button
                  variant="secondary"
                  onClick={() => handleSubmit("draft")}
                  disabled={isSubmitting}
                >
                  Save as Draft
                </Button>
                <Button
                  onClick={() => handleSubmit("posted")}
                  disabled={isSubmitting || difference !== 0}
                >
                  {isSubmitting ? "Processing..." : "Post Entry"}
                </Button>
              </>
            )}
            {formData?.status === "posted" && (
              <p className="text-sm text-muted-foreground italic flex items-center">
                <CheckCircle2 className="h-4 w-4 mr-2 text-green-500" /> This
                entry is posted and cannot be modified.
              </p>
            )}
          </div>
        )}
      >
        {formData && !formData._id && !moneyEntry?.prefill && <EntryKindTabs kind={moneyEntry?.kind ?? "journal"} onChange={chooseKind} />}
        {moneyEntry && (
          <MoneyEntryForm
            key={moneyEntry.kind}
            kind={moneyEntry.kind}
            prefill={moneyEntry.prefill}
            onDone={(posted) => {
              toast.success(posted.heldForReview ? "Saved and waiting for another user to review it" : `Posted ${posted.journalNumber}`);
              setIsModalOpen(false);
              load();
            }}
          />
        )}
        {formData && !moneyEntry && (
          <>
            <AssistHintBar
              form="journal"
              enabled={formData.status !== "posted"}
              description={formData.header?.ref || formData.lineIds?.[0]?.label}
              amount={Number(formData.totals?.amountTotal) || undefined}
              onApply={(s) => {
                const lines = Array.isArray(formData.lineIds) ? [...formData.lineIds] : [];
                if (lines.length > 0) {
                  lines[0] = { ...lines[0], accountId: s.accountId };
                }
                setFormData({ ...formData, lineIds: lines });
                toast.success(`Applied suggested ledger ${s.accountCode} ${s.accountName}`);
              }}
            />
            <JournalEntryPopupContent
              formData={formData}
              setFormData={setFormData}
              isViewOnly={formData.status === "posted"}
              onReversed={() => {
                setIsModalOpen(false);
                load();
              }}
              userId={session?.user?.id}
              onConvert={formData.approvalRequired ? undefined : (prefill) => setMoneyEntry({ kind: prefill.kind, prefill })}
            />
          </>
        )}
      </ModularModal>
    </DashboardLayout>
  );
}
