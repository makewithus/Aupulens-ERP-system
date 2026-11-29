"use client";

import { Suspense, useEffect, useState, useCallback, useRef } from "react";
import { cachedFetch } from "@/lib/api/cachedFetch";
import { useSession } from "next-auth/react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { salesSidebarConfig } from "@/config/sidebar/sales";
import { SalesTabNav } from "@/components/sales/SalesTabNav";
import { SALES_PAGE_TITLE_CLASS } from "@/components/sales/styles";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { DateRangeFilter } from "@/components/shared/DateRangeFilter";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Skeleton } from "@/components/ui/skeleton";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Plus,
  MoreHorizontal,
  ChevronDown,
  Star,
  UserPlus,
  Upload,
  Check,
  Users2,
  RefreshCw,
  Columns,
  Search,
} from "lucide-react";
import { ExportCustomersDialog } from "@/components/sales/customers/ExportCustomersDialog";
import { ExportCurrentViewDialog } from "@/components/sales/customers/ExportCurrentViewDialog";
import { AVAILABLE_CUSTOMER_COLUMNS } from "@/lib/sales/customerViews";
import { AuthSplash } from "@/components/dashboard/AuthSplash";
import { useSyncStateFromSearchParams } from "@/lib/hooks/useSyncStateFromSearchParams";
import { formatSalesCurrency } from "@/lib/sales/formatters";

const SORT_FIELDS = [
  { key: "header.displayName", label: "Display Name" },
  { key: "createdAt", label: "Created Time" },
  { key: "openingBalance", label: "Receivables" },
];

const LIMIT = 10;

function CustomersPageParamsHandler({ onLoadParams }: { onLoadParams: (params: any) => void }) {
  const searchParams = useSearchParams();

  useEffect(() => {
    onLoadParams({
      search: searchParams.get("search") || "",
      dateFrom: searchParams.get("dateFrom") || "",
      dateTo: searchParams.get("dateTo") || "",
      amountMin: searchParams.get("amountMin") || "",
      amountMax: searchParams.get("amountMax") || "",
    });
  }, [searchParams, onLoadParams]);

  useSyncStateFromSearchParams({
    query: () => onLoadParams({ search: searchParams.get("search") || "" }),
    debouncedQuery: () => onLoadParams({ search: searchParams.get("search") || "" }),
    dateFrom: () => onLoadParams({ dateFrom: searchParams.get("dateFrom") || "" }),
    dateTo: () => onLoadParams({ dateTo: searchParams.get("dateTo") || "" }),
    amountMin: () => onLoadParams({ amountMin: searchParams.get("amountMin") || "" }),
    amountMax: () => onLoadParams({ amountMax: searchParams.get("amountMax") || "" }),
  });

  return null;
}

export default function CustomersPage() {
  return (
    <CustomersPageInner />
  );
}

function CustomersPageInner() {
  const { data: session } = useSession();
  const router = useRouter();
  const initialLoadRef = useRef(true);
  const [customers, setCustomers] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [views, setViews] = useState<any[]>([]);
  const [activeViewId, setActiveViewId] = useState<string>("all");
  const [sortField, setSortField] = useState("createdAt");
  const [exportOpen, setExportOpen] = useState(false);
  const [exportViewOpen, setExportViewOpen] = useState(false);
  // AI-native "redirect with filters" — seed filter state from the URL
  // synchronously (?search=/&dateFrom=/&dateTo=/&amountMin=/&amountMax=,
  // lazy useState initializer) so the very first fetch already uses them. A
  // normal, param-less visit just gets the defaults below, unchanged. This
  // used to seed via a separate useEffect after mount, which let an initial
  // unfiltered fetch fire and render before the filtered one landed: a
  // visible flash of the wrong rows on every filtered redirect.
  // `debouncedQuery` is seeded too (not just `query`) so a seeded search
  // term doesn't wait out its normal 300ms typing-debounce first.
  // We no longer read searchParams synchronously to avoid suspending the entire layout.
  // Instead, the child ParamsHandler syncs them via onLoadParams.
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [amountMin, setAmountMin] = useState("");
  const [amountMax, setAmountMax] = useState("");
  const [paramsLoaded, setParamsLoaded] = useState(false);

  const handleParamsLoad = useCallback((params: any) => {
    if (params.search !== undefined) {
      setQuery(params.search);
      setDebouncedQuery(params.search);
    }
    if (params.dateFrom !== undefined) setDateFrom(params.dateFrom);
    if (params.dateTo !== undefined) setDateTo(params.dateTo);
    if (params.amountMin !== undefined) setAmountMin(params.amountMin);
    if (params.amountMax !== undefined) setAmountMax(params.amountMax);
    setParamsLoaded(true);
  }, []);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);

  const activeView = views.find((v) => v._id === activeViewId);
  const activeColumns: string[] =
    activeView?.columns?.length ? activeView.columns : AVAILABLE_CUSTOMER_COLUMNS.slice(0, 4).map((c) => c.key);

  const fetchViews = useCallback(async () => {
    try {
      const res = await cachedFetch("/api/sales/customer-views");
      const data = await res.json();
      if (data.success) {
        setViews(data.data);
        const allView = data.data.find((v: any) => v.name === "All Customers");
        if (allView) setActiveViewId((cur) => (cur === "all" ? allView._id : cur));
      }
    } catch {
      // Non-critical — the list still works without saved views.
    }
  }, []);

  const load = useCallback(async () => {
    try {
      if (initialLoadRef.current) {
        setLoading(true);
      }
      const params = new URLSearchParams({ page: String(page), limit: String(LIMIT) });
      params.set("excludeSupplierPartners", "true");
      if (activeViewId && activeViewId !== "all") params.set("viewId", activeViewId);
      params.set("sortField", sortField);
      if (debouncedQuery) params.set("search", debouncedQuery);
      if (dateFrom) params.set("dateFrom", dateFrom);
      if (dateTo) params.set("dateTo", dateTo);
      if (amountMin) params.set("amountMin", amountMin);
      if (amountMax) params.set("amountMax", amountMax);
      const res = await cachedFetch(`/api/sales/customers?${params.toString()}`);
      const json = await res.json();
      setCustomers(json.items || []);
      setTotal(json.total ?? 0);
      setTotalPages(json.totalPages ?? 1);
    } catch (error) {
      console.error("Error loading customers:", error);
      toast.error("Failed to load customers");
    } finally {
      setLoading(false);
      initialLoadRef.current = false;
    }
  }, [activeViewId, sortField, page, debouncedQuery, dateFrom, dateTo, amountMin, amountMax]);

  useEffect(() => {
    fetchViews();
  }, [fetchViews]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query), 300);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => {
    setPage(1);
  }, [debouncedQuery, activeViewId, sortField, dateFrom, dateTo, amountMin, amountMax]);

  useEffect(() => {
    if (paramsLoaded) {
      load();
    }
  }, [load, paramsLoaded]);

  const toggleFavorite = async (view: any) => {
    await cachedFetch(`/api/sales/customer-views/${view._id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isFavorite: !view.isFavorite }),
    });
    fetchViews();
  };

  const getPath = (obj: any, path: string) => {
    if (path === "contact_details.phone") {
      return obj.contact_details?.phone || obj.contact_details?.mobile;
    }
    if (path === "openingBalance" || path === "receivables") {
      const rec = obj.outstandingReceivables ?? obj.receivables ?? obj.openingBalance ?? 0;
      return formatSalesCurrency(rec);
    }
    return path.split(".").reduce((acc, k) => (acc == null ? acc : acc[k]), obj);
  };
  const columnLabel = (key: string) => AVAILABLE_CUSTOMER_COLUMNS.find((c) => c.key === key)?.label || key;

  return (
    <DashboardLayout
      sidebarSections={salesSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Sales"
      pageName="Customers"
      breadcrumbs={[{ label: "Sales", href: "/sales/summary" }, { label: "Customers" }]}
      userName={session?.user?.name ?? "User"}
      userEmail={session?.user?.email ?? ""}
    >
      <Suspense fallback={null}>
        <CustomersPageParamsHandler onLoadParams={handleParamsLoad} />
      </Suspense>
      <div className="p-0 sm:p-2 lg:p-6 w-full max-w-full min-w-0 space-y-4 sm:space-y-6">
        <SalesTabNav />

        <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 sm:gap-6 min-w-0">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button className={`flex items-center gap-3 ${SALES_PAGE_TITLE_CLASS} max-w-full truncate`}>
                {activeView?.name || "All Customers"} <ChevronDown className="w-8 h-8 opacity-50 transition-transform duration-200" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-72 rounded-none">
              <DropdownMenuSeparator />
              <div className="max-h-72 overflow-y-auto py-1 [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-thumb]:bg-muted-foreground/20 [&::-webkit-scrollbar-thumb]:rounded-full">
                {views.length === 0 ? (
                  <div className="px-2 py-4 text-center text-xs text-muted-foreground">No views found.</div>
                ) : (
                  views.map((v) => (
                    <DropdownMenuItem
                      key={v._id}
                      className="flex items-center justify-between gap-2"
                      onClick={() => setActiveViewId(v._id)}
                    >
                      <span className={`truncate ${v._id === activeViewId ? "font-semibold text-foreground" : ""}`}>{v.name}</span>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleFavorite(v);
                        }}
                        className="shrink-0 p-1 hover:bg-muted"
                        aria-label={v.isFavorite ? "Remove from favorites" : "Add to favorites"}
                      >
                        <Star className={`w-3.5 h-3.5 ${v.isFavorite ? "fill-yellow-400 text-yellow-400" : "text-muted-foreground"}`} />
                      </button>
                    </DropdownMenuItem>
                  ))
                )}
              </div>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => router.push("/sales/customers/views/new")}>
                <Plus className="w-4 h-4 mr-2" /> New View
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <div className="flex flex-wrap items-center gap-2 min-w-0 w-full lg:w-auto">
            <div className="relative flex-1 sm:flex-initial min-w-[160px]">
              <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input
                placeholder="Search customers..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="pl-9 w-full sm:w-56 bg-background rounded-none"
              />
            </div>
            <DateRangeFilter
              dateFrom={dateFrom}
              dateTo={dateTo}
              onDateFromChange={setDateFrom}
              onDateToChange={setDateTo}
              inputClassName="rounded-none"
            />
            <Link href="/sales/customers/new" className="shrink-0">
              <Button className="none-xl h-11 px-4 sm:px-6 text-primary bg-tertiary border-secondary border-1 transition-all hover:bg-muted font-mono text-[12px] uppercase tracking-wider rounded-none cursor-pointer">
                <Plus className="w-4 h-4 mr-2" /> New
              </Button>
            </Link>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="icon" className="h-11 w-11 rounded-none border-border/40">
                  <MoreHorizontal className="w-4 h-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56 rounded-none">
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>Sort by</DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="rounded-none">
                    {SORT_FIELDS.map((f) => (
                      <DropdownMenuItem key={f.key} onClick={() => setSortField(f.key)}>
                        {f.label}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>Import</DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="rounded-none">
                    <DropdownMenuItem onClick={() => router.push("/sales/customers/import")}>
                      Import Customers
                    </DropdownMenuItem>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>Export</DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="rounded-none">
                    <DropdownMenuItem onClick={() => setExportOpen(true)}>Export Customers</DropdownMenuItem>
                    <DropdownMenuItem onClick={() => setExportViewOpen(true)}>Export Current View</DropdownMenuItem>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuItem disabled>Preferences</DropdownMenuItem>
                <DropdownMenuItem onClick={load}>
                  <RefreshCw className="w-4 h-4 mr-2" /> Refresh List
                </DropdownMenuItem>
                <DropdownMenuItem disabled>
                  <Columns className="w-4 h-4 mr-2" /> Reset Column Width
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        {!loading && customers.length === 0 && (debouncedQuery || dateFrom || dateTo || amountMin || amountMax) ? (
          <div className="flex flex-col items-center py-16 px-4 text-center">
            <Users2 className="w-12 h-12 mb-6 text-muted-foreground/30" />
            <h2 className="text-[20px] font-medium tracking-[-0.05em] text-foreground mb-2">No customers match your filters</h2>
            <p className="text-sm text-muted-foreground max-w-md">
              Try adjusting your search, date range, or receivables filter.
            </p>
          </div>
        ) : !loading && customers.length === 0 ? (
          <div className="flex flex-col items-center py-16 px-4 text-center">
            <Users2 className="w-12 h-12 mb-6 text-muted-foreground/30" />
            <h2 className="text-[30px] font-medium tracking-[-0.05em] text-foreground mb-2">Every sale starts with a customer</h2>
            <p className="text-sm text-muted-foreground max-w-md mb-6">
              Create and manage your customers and their contact persons, all in one place.
            </p>
            <div className="flex items-center gap-2 mb-2">
              <Link href="/sales/customers/new">
                <Button className="none-xl h-11 px-6 text-primary bg-tertiary border-secondary border-1 transition-all hover:bg-muted font-mono text-[12px] uppercase tracking-wider rounded-none cursor-pointer">
                  <UserPlus className="w-4 h-4 mr-2" /> Create New Customer
                </Button>
              </Link>
              <Link href="/sales/customers/import">
                <Button variant="outline" className="h-11 rounded-none border-border/40 font-mono text-[12px] uppercase tracking-wider">
                  <Upload className="w-4 h-4 mr-2" /> Import File
                </Button>
              </Link>
            </div>
            <p className="text-xs font-mono uppercase tracking-wider text-muted-foreground/60 mb-10">or import from another accounting tool</p>

            <div className="border border-border/40 rounded-none p-6 max-w-lg w-full text-left">
              <h3 className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted-foreground/60 mb-4">Key Benefits</h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
                {[
                  "Stay connected with multiple contact persons",
                  "Provide portal access to customers",
                  "Handle multiple addresses effortlessly",
                  "Create multi-currency transactions for contacts",
                ].map((benefit) => (
                  <div key={benefit} className="flex items-start gap-2">
                    <Check className="w-4 h-4 text-primary mt-0.5 shrink-0" />
                    <span className="text-foreground/85">{benefit}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <Card className="overflow-hidden border border-border/40 shadow-none bg-background rounded-none w-full max-w-full min-w-0">
            <CardContent className="p-0">
              <Table>
                <TableHeader className="border-border/40">
                  <TableRow>
                    <TableHead className="px-4 sm:px-6 lg:px-8 py-3.5 sm:py-5 font-mono text-[11px] uppercase tracking-[0.12em] text-muted-foreground border-r last:border-0 border-border/10 whitespace-nowrap">Name</TableHead>
                    {activeColumns.map((key) => (
                      <TableHead key={key} className="px-4 sm:px-6 lg:px-8 py-3.5 sm:py-5 font-mono text-[11px] uppercase tracking-[0.12em] text-muted-foreground border-r last:border-0 border-border/10 whitespace-nowrap">
                        {columnLabel(key)}
                      </TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody className="divide-y divide-border/30">
                  {loading ? (
                    Array.from({ length: 5 }).map((_, i) => (
                      <TableRow key={i}>
                        <TableCell className="px-4 sm:px-6 lg:px-8 py-4 sm:py-7 border-r last:border-0 border-border/10"><Skeleton className="h-5 w-32" /></TableCell>
                        {activeColumns.map((key) => (
                          <TableCell key={key} className="px-4 sm:px-6 lg:px-8 py-4 sm:py-7 border-r last:border-0 border-border/10"><Skeleton className="h-4 w-24" /></TableCell>
                        ))}
                      </TableRow>
                    ))
                  ) : (
                    customers.map((c: any) => (
                      <TableRow
                        key={c._id}
                        className="group transition-colors duration-300 hover:bg-white/[0.015] cursor-pointer"
                        onClick={() => router.push(`/sales/customers/${c._id}`)}
                      >
                        <TableCell className="px-4 sm:px-6 lg:px-8 py-4 sm:py-7 border-r last:border-0 border-border/10 font-mono text-sm font-semibold text-primary whitespace-nowrap">
                          {c.header?.displayName || c.header?.name}
                        </TableCell>
                        {activeColumns.map((key) => {
                          const value = getPath(c, key);
                          return (
                            <TableCell key={key} className="px-4 sm:px-6 lg:px-8 py-4 sm:py-7 border-r last:border-0 border-border/10 text-sm text-foreground/80 whitespace-nowrap">
                              {value === null || value === undefined || value === "" ? "—" : String(value)}
                            </TableCell>
                          );
                        })}
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
              {totalPages > 1 && (
                <div className="flex items-center justify-between px-4 py-3 border-t border-border/40">
                  <p className="text-sm text-muted-foreground">
                    Showing {(page - 1) * LIMIT + 1}–{Math.min(page * LIMIT, total)} of {total}
                  </p>
                  <div className="flex items-center gap-2">
                    <Button variant="outline" size="sm" onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page === 1}>
                      Previous
                    </Button>
                    <span className="text-sm">Page {page} of {totalPages}</span>
                    <Button variant="outline" size="sm" onClick={() => setPage((p) => Math.min(totalPages, p + 1))} disabled={page === totalPages}>
                      Next
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        )}
      </div>

      <ExportCustomersDialog open={exportOpen} onOpenChange={setExportOpen} />
      <ExportCurrentViewDialog
        open={exportViewOpen}
        onOpenChange={setExportViewOpen}
        viewId={activeViewId}
        viewName={activeView?.name}
      />
    </DashboardLayout>
  );
}
