"use client";

import React, { Suspense, useState, useEffect } from "react";
import { useSearchParams } from "next/navigation";
import { useAiPrefill } from "@/lib/hooks/useAiPrefill";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { SearchInput } from "@/components/SearchInput";
import { DateRangeFilter } from "@/components/shared/DateRangeFilter";
import { StatCard } from "@/components/admin/StatCard";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  TableContainer,
  TableHead,
  TableHeaderCell,
  TableBody,
  TableRow,
  TableCell,
} from "@/components/shared/Table";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from "@/components/ui/dialog";
import { toast } from "sonner";
import { Loader2, Plus, Download, FolderKanban } from "lucide-react";
import Link from "next/link";
import { useSyncStateFromSearchParams } from "@/lib/hooks/useSyncStateFromSearchParams";

const FORECAST_CATEGORIES = ["Omitted", "Pipeline", "Best Case", "Commit", "Closed"];
const STAGES = ['Prospecting', 'Discovery', 'Requirement Gathering', 'Solution Fit', 'Proposal Sent', 'Negotiation', 'Approval', 'Closed Won', 'Closed Lost'];
const PRIORITIES = ["Low", "Medium", "High"];

const STAGE_COLORS: Record<string, string> = {
  Prospecting: "text-[#6CADF5]",
  Discovery: "text-[#6CADF5]",
  "Requirement Gathering": "text-[#A77DFF]",
  "Solution Fit": "text-[#A77DFF]",
  "Proposal Sent": "text-[#F1DF38]",
  Negotiation: "text-[#F1DF38]",
  Approval: "text-[#8AE06C]",
  "Closed Won": "text-[#8AE06C]",
  "Closed Lost": "text-[#F56868]",
};

export default function OpportunitiesPage() {
  return (
    <Suspense fallback={null}>
      <OpportunitiesPageInner />
    </Suspense>
  );
}

function OpportunitiesPageInner() {
  const searchParams = useSearchParams();
  const [opportunities, setOpportunities] = useState<any[]>([]);
  const [kpis, setKpis] = useState<any>({});
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [total, setTotal] = useState(0);
  const LIMIT = 25;

  // Toolbar state
  // AI-native "redirect with filters" — seed filter state from the URL
  // synchronously (lazy useState initializer) so the very first fetch
  // already uses them. This page's fetch is already debounced as a whole
  // (see the effect below), so no separate `debouncedSearch` seed is needed.
  const [search, setSearch] = useState(() => searchParams.get("search") || "");
  const [stageFilter, setStageFilter] = useState(() => searchParams.get("stage") || "all");
  const [riskFilter, setRiskFilter] = useState("all");
  const [dateFrom, setDateFrom] = useState(() => searchParams.get("dateFrom") || "");
  const [dateTo, setDateTo] = useState(() => searchParams.get("dateTo") || "");

  // Re-applies the same filters above if the AI assistant redirects here
  // again with new ones while this page is already open — see the hook's
  // own doc for why the useState initializers alone aren't enough.
  useSyncStateFromSearchParams({
    search: () => setSearch(searchParams.get("search") || ""),
    stageFilter: () => setStageFilter(searchParams.get("stage") || "all"),
    dateFrom: () => setDateFrom(searchParams.get("dateFrom") || ""),
    dateTo: () => setDateTo(searchParams.get("dateTo") || ""),
  });
  
  // Modal state
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isExportModalOpen, setIsExportModalOpen] = useState(false);
  const [exportConfig, setExportConfig] = useState({ format: 'xlsx', scope: 'all', reportType: 'standard' });
  const [isExporting, setIsExporting] = useState(false);

  const [formData, setFormData] = useState({
    deal_name: "",
    account_id: "",
    amount: "",
    expected_close_date: "",
    stage: "Prospecting",
    priority: "Medium",
    forecast_category: "Pipeline",
    source: "",
    product_service_line: "",
    next_action: ""
  });

  // AI-native pre-fill (sweep): open the create dialog with AI-extracted fields.
  // Fires whether we navigated here or were already on this page.
  useAiPrefill("opportunity", (p) => {
    setFormData((f: any) => { const n: any = { ...f }; for (const k of Object.keys(f)) { const v = (p.data as any)?.[k]; if (v !== undefined && v !== null && v !== "") n[k] = String(v); } return n; });
    setIsCreateModalOpen(true);
    if (p.suggestions && p.suggestions.length) toast.info("Review before saving", { description: p.suggestions.join("  •  "), duration: 9000 });
  });

  // Reference lookups (Mocking this part for UI, in real app fetched from APIs)
  const [accounts, setAccounts] = useState<any[]>([]);

  const fetchOpportunities = async (currentPage = page) => {
    setLoading(true);
    const params = new URLSearchParams();
    params.set('page', String(currentPage));
    params.set('limit', String(LIMIT));
    if (search) params.set('search', search);
    if (stageFilter && stageFilter !== "all") params.set('stage', stageFilter);
    if (riskFilter && riskFilter !== "all") params.set('risk_level', riskFilter);
    if (dateFrom) params.set('dateFrom', dateFrom);
    if (dateTo) params.set('dateTo', dateTo);

    try {
      const res = await fetch(`/api/crm/opportunities?${params.toString()}`);
      const data = await res.json();
      if (data.success) {
        setOpportunities(data.data);
        setTotal(data.total ?? 0);
        setTotalPages(data.totalPages ?? 1);
      }
    } catch (err) {
      toast.error("Failed to load opportunities.");
    } finally {
      setLoading(false);
    }
  };

  const toggleClosedWon = async (opportunityId: string, currentStage: string) => {
    const newStage = currentStage === 'Closed Won' ? 'Prospecting' : 'Closed Won';
    try {
      const res = await fetch(`/api/crm/opportunities/${opportunityId}`, {
        method: 'PUT',
        body: JSON.stringify({ stage: newStage }),
        headers: { 'Content-Type': 'application/json' }
      });
      const data = await res.json();
      if (data.success) {
        setOpportunities(opportunities.map(o => o._id === opportunityId ? { ...o, stage: newStage } : o));
        toast.success(`Opportunity stage updated to ${newStage}`);
        fetchKpis();
      } else {
        toast.error(data.message || "Failed to update opportunity stage.");
      }
    } catch {
      toast.error("Network error.");
    }
  };

  const fetchKpis = async () => {
    try {
      const res = await fetch("/api/crm/opportunities/kpis");
      const data = await res.json();
      if (data.success) setKpis(data.kpis);
    } catch {
      // non-critical; KPI cards remain empty
    }
  };

  const fetchLookups = async () => {
    try {
      const res = await fetch("/api/crm/accounts");
      const data = await res.json();
      if (data.success) setAccounts(data.data.accounts || []);
    } catch (err) {
      // ignore
    }
  };

  useEffect(() => {
    fetchLookups();
    fetchKpis();
  }, []);

  useEffect(() => {
    const delayDebounce = setTimeout(() => {
      setPage(1);
      fetchOpportunities(1);
      fetchKpis();
    }, 300);
    return () => clearTimeout(delayDebounce);
  }, [search, stageFilter, riskFilter, dateFrom, dateTo]);

  useEffect(() => {
    fetchOpportunities(page);
  }, [page]);

  const handleCreateOpportunity = async () => {
    if (!formData.deal_name || !formData.account_id || !formData.amount || !formData.expected_close_date) {
      toast.error("Please fill in all required fields (Deal Name, Account, Amount, Close Date).");
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await fetch("/api/crm/opportunities", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...formData,
          amount: parseFloat(formData.amount)
        }),
      });
      const data = await res.json();
      if (data.success) {
        toast.success("Opportunity created successfully!");
        setIsCreateModalOpen(false);
        setFormData({
          deal_name: "", account_id: "", amount: "", expected_close_date: "",
          stage: "Prospecting", priority: "Medium", forecast_category: "Pipeline",
          source: "", product_service_line: "", next_action: ""
        });
        fetchOpportunities();
      } else {
        toast.error(data.message || "Failed to create opportunity.");
      }
    } catch (err) {
      toast.error("Network error.");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleExport = async () => {
    setIsExporting(true);
    try {
      const res = await fetch("/api/crm/opportunities/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...exportConfig,
          selectedIds: [],
          filters: { search, stage: stageFilter, risk_level: riskFilter }
        })
      });
      if (!res.ok) throw new Error("Export failed");
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Opportunities_Export_${new Date().toISOString().split('T')[0]}.${exportConfig.format}`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
      toast.success("Export completed successfully.");
      setIsExportModalOpen(false);
    } catch (err) {
      toast.error("Export failed. Please check permissions.");
    } finally {
      setIsExporting(false);
    }
  };

  const formatCurrency = (val: number) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 0 }).format(val || 0);

  return (
    <div className="space-y-6 min-w-0 max-w-full">
      {/* Header */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between pb-2">
        <div className="shrink-0">
          <h1 className="font-sans text-3xl sm:text-4xl font-normal leading-tight tracking-[-0.04em] text-foreground">
            Opportunity Management
          </h1>
        </div>

        <div className="flex flex-wrap gap-2 w-full sm:w-auto">
          <Button
            onClick={() => setIsCreateModalOpen(true)}
            className="none-xl h-12 px-6 text-primary bg-tertiary border-secondary border-1 transition-all hover:bg-muted w-full sm:w-auto"
          >
            <Plus className="h-4 w-4 mr-2" />
            New Opportunity
          </Button>
        </div>
      </div>

      {/* KPI Cards (StatCards) */}
      <div className="grid grid-cols-1 gap-1 md:grid-cols-2 lg:grid-cols-4">
        <StatCard
          title="Total Pipeline Value"
          value={formatCurrency(kpis?.totalPipelineValue)}
          subtitle={`${kpis?.openOpportunities || 0} Open Deals`}
          className="border border-border/40 bg-background"
        />
        <StatCard
          title="Weighted Pipeline"
          value={formatCurrency(kpis?.weightedPipelineValue)}
          subtitle="Expected Revenue"
          className="border border-border/40 bg-background"
        />
        <StatCard
          title="Closing This Month"
          value={`${kpis?.closingThisMonth || 0}`}
          subtitle="Deals"
          className="border border-border/40 bg-background"
        />
        <StatCard
          title="Deals At Risk"
          value={`${kpis?.dealsAtRisk || 0}`}
          subtitle="Requires attention"
          className="border border-border/40 bg-background"
        />
      </div>

      {/* Table Card */}
      <Card className="overflow-hidden border-border/40 shadow-none bg-background">
        {/* Toolbar */}
        <div className="border-b border-border/20 px-4 sm:px-6 py-4">
          <div className="flex flex-col sm:flex-row flex-wrap items-stretch sm:items-center gap-3">
            {/* Search Input */}
            <div className="w-full sm:w-64">
              <SearchInput
                value={search}
                onChange={setSearch}
                placeholder="Search deals, tags, accounts..."
              />
            </div>

            {/* Stage Filter */}
            <div className="flex items-center gap-2">
              <Select value={stageFilter} onValueChange={setStageFilter}>
                <SelectTrigger className="w-full sm:w-[160px] md:w-[180px] h-10 rounded-none border-border/40 bg-white/[0.02] text-sm text-foreground focus:ring-0">
                  <SelectValue placeholder="All Stages" />
                </SelectTrigger>
                <SelectContent className="rounded-none border-border/40">
                  <SelectItem value="all">All Stages</SelectItem>
                  {STAGES.map(s => <SelectItem key={s} value={s}>{s}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>

            {/* Risk Filter */}
            <div className="flex items-center gap-2">
              <Select value={riskFilter} onValueChange={setRiskFilter}>
                <SelectTrigger className="w-full sm:w-[160px] h-10 rounded-none border-border/40 bg-white/[0.02] text-sm text-foreground focus:ring-0">
                  <SelectValue placeholder="Risk Level" />
                </SelectTrigger>
                <SelectContent className="rounded-none border-border/40">
                  <SelectItem value="all">All Risks</SelectItem>
                  <SelectItem value="Healthy">Healthy</SelectItem>
                  <SelectItem value="Warning">Warning</SelectItem>
                  <SelectItem value="At Risk">At Risk</SelectItem>
                  <SelectItem value="Critical">Critical</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {/* Expected Close Date Filter */}
            <DateRangeFilter
              dateFrom={dateFrom}
              dateTo={dateTo}
              onDateFromChange={setDateFrom}
              onDateToChange={setDateTo}
            />

            {/* Export Selected */}
            <div className="w-full sm:w-auto ml-0 sm:ml-auto">
              <Button
                variant="outline"
                onClick={() => { setExportConfig({ ...exportConfig, scope: 'all' }); setIsExportModalOpen(true); }}
                className="w-full sm:w-auto h-10 px-4 rounded-none font-mono text-[11px] uppercase tracking-[0.15em] hover:bg-white/5 text-muted-foreground hover:text-foreground border border-border/20 transition-all duration-300"
              >
                  Export Data
                </Button>
              </div>
          </div>
        </div>

        <CardContent className="p-0">
          <TableContainer>
            <TableHead>
              <TableRow className="text-left hover:bg-transparent">
                <TableHeaderCell className="w-12"></TableHeaderCell>
                <TableHeaderCell>Deal Name</TableHeaderCell>
                <TableHeaderCell>Account</TableHeaderCell>
                <TableHeaderCell>Amount</TableHeaderCell>
                <TableHeaderCell>Stage</TableHeaderCell>
                <TableHeaderCell>Close Date</TableHeaderCell>
                <TableHeaderCell>Owner</TableHeaderCell>
                <TableHeaderCell className="text-right">Actions</TableHeaderCell>
              </TableRow>
            </TableHead>

            <TableBody>
              {loading ? (
                Array.from({ length: 5 }).map((_, i) => (
                  <TableRow key={i} className="hover:bg-transparent">
                    <TableCell className="w-12 text-center">
                      <Skeleton className="h-4 w-4 mx-auto" />
                    </TableCell>
                    <TableCell>
                      <div className="space-y-2">
                        <Skeleton className="h-5 w-36" />
                        <Skeleton className="h-3 w-16" />
                      </div>
                    </TableCell>
                    <TableCell>
                      <Skeleton className="h-4 w-28" />
                    </TableCell>
                    <TableCell>
                      <div className="space-y-1">
                        <Skeleton className="h-4 w-20" />
                        <Skeleton className="h-3 w-12" />
                      </div>
                    </TableCell>
                    <TableCell>
                      <Skeleton className="h-6 w-24" />
                    </TableCell>
                    <TableCell>
                      <Skeleton className="h-4 w-20" />
                    </TableCell>
                    <TableCell>
                      <Skeleton className="h-4 w-24" />
                    </TableCell>
                    <TableCell>
                      <div className="flex justify-end">
                        <Skeleton className="h-8 w-16" />
                      </div>
                    </TableCell>
                  </TableRow>
                ))
              ) : opportunities.length === 0 ? (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={8} className="py-24 text-center">
                    <FolderKanban className="mx-auto mb-5 h-12 w-12 text-muted-foreground/20" />

                    <h3 className="text-lg font-medium">
                      {search || stageFilter !== "all" || riskFilter !== "all" || dateFrom || dateTo ? "No opportunities match your filters" : "No opportunities found"}
                    </h3>

                    <p className="mt-2 text-sm text-muted-foreground">
                      {search || stageFilter !== "all" || riskFilter !== "all" || dateFrom || dateTo ? "Try adjusting your search query or filters." : 'Click "New Opportunity" to create one.'}
                    </p>
                  </TableCell>
                </TableRow>
              ) : (
                opportunities.map((opp) => (
                  <TableRow key={opp._id}>
                    <TableCell className="text-center">
                      <input
                        type="checkbox"
                        checked={opp.stage === 'Closed Won'}
                        onChange={() => toggleClosedWon(opp._id, opp.stage)}
                        className="h-4 w-4 rounded-none border border-border/40 bg-white/[0.02] text-primary focus:ring-0 focus:ring-offset-0 cursor-pointer accent-[#8AE06C]"
                      />
                    </TableCell>

                    {/* Deal Name */}
                    <TableCell>
                      <div className="flex flex-col gap-1">
                        <Link
                          href={`/crm/opportunities/${opp._id}`}
                          className="hover:underline hover:text-primary transition-colors text-[18px] font-medium tracking-[-0.03em] text-foreground"
                        >
                          {opp.deal_name || opp.name}
                        </Link>
                        {opp.risk_level === 'High' && (
                          <Badge
                            className="
                              rounded-none
                              border-0
                              bg-transparent
                              px-0
                              font-mono
                              text-[11px]
                              uppercase
                              tracking-[0.12em]
                              hover:bg-transparent
                              shadow-none
                              text-[#F56868]
                            "
                          >
                            At Risk
                          </Badge>
                        )}
                      </div>
                    </TableCell>

                    {/* Account */}
                    <TableCell>
                      <span className="text-sm text-muted-foreground">
                        {opp.account_id?.company_name || "—"}
                      </span>
                    </TableCell>

                    {/* Amount */}
                    <TableCell>
                      <div className="text-sm font-medium text-foreground">
                        {formatCurrency(opp.amount)}
                      </div>
                      <div className="mt-1 font-mono text-[11px] text-muted-foreground/60">
                        {opp.probability}% Prob
                      </div>
                    </TableCell>

                    {/* Stage */}
                    <TableCell>
                      <Badge
                        className={`
                          rounded-none
                          border-0
                          bg-transparent
                          px-0
                          font-mono
                          text-[12px]
                          hover:bg-transparent
                          shadow-none
                          ${STAGE_COLORS[opp.stage] ?? "text-[#6CADF5]"}
                        `}
                      >
                        {opp.stage}
                      </Badge>
                    </TableCell>

                    {/* Close Date */}
                    <TableCell>
                      <span className="text-sm text-muted-foreground">
                        {opp.expected_close_date ? new Date(opp.expected_close_date).toLocaleDateString() : "—"}
                      </span>
                    </TableCell>

                    {/* Owner */}
                    <TableCell>
                      <span className="text-sm text-muted-foreground">
                        {opp.ownerId?.name || opp.owner_id?.name || "—"}
                      </span>
                    </TableCell>

                    {/* Actions */}
                    <TableCell>
                      <div className="flex justify-end gap-1">
                        <Link href={`/crm/opportunities/${opp._id}`}>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-8 px-3 rounded-none font-mono text-[11px] uppercase tracking-[0.15em] hover:bg-white/5 text-muted-foreground hover:text-foreground transition-all duration-300"
                          >
                            View
                          </Button>
                        </Link>
                      </div>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </TableContainer>

          {/* Pagination */}
          {totalPages > 1 && (
            <div className="flex flex-col sm:flex-row items-center justify-between gap-3 px-4 sm:px-6 py-4 border-t border-border/20">
              <p className="font-mono text-[11px] text-muted-foreground uppercase tracking-[0.05em] text-center sm:text-left">
                Showing {(page - 1) * LIMIT + 1}–{Math.min(page * LIMIT, total)} of {total}
              </p>
              <div className="flex items-center gap-2 sm:gap-4">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={page === 1}
                  className="h-8 px-3 rounded-none font-mono text-[11px] uppercase tracking-[0.15em] border border-border/20 hover:bg-white/5 text-muted-foreground hover:text-foreground transition-all duration-300 disabled:opacity-50"
                >
                  Previous
                </Button>
                <span className="font-mono text-[11px] text-muted-foreground/60 uppercase tracking-[0.05em]">
                  Page {page} of {totalPages}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  disabled={page === totalPages}
                  className="h-8 px-3 rounded-none font-mono text-[11px] uppercase tracking-[0.15em] border border-border/20 hover:bg-white/5 text-muted-foreground hover:text-foreground transition-all duration-300 disabled:opacity-50"
                >
                  Next
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Create Opportunity Modal */}
      <Dialog open={isCreateModalOpen} onOpenChange={setIsCreateModalOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Create New Opportunity</DialogTitle>
            <DialogDescription>Fill in the deal specifics to track it in your pipeline.</DialogDescription>
          </DialogHeader>
          
          <div className="grid grid-cols-2 gap-4 py-4">
            <div className="space-y-1.5 col-span-2">
              <Label htmlFor="deal_name">Deal Name <span className="text-red-500">*</span></Label>
              <Input 
                id="deal_name"
                placeholder="e.g. Acme Corp - Enterprise License" 
                value={formData.deal_name}
                onChange={e => setFormData({...formData, deal_name: e.target.value})}
                disabled={isSubmitting}
              />
            </div>
            
            <div className="space-y-1.5">
              <Label>Account <span className="text-red-500">*</span></Label>
              <Select value={formData.account_id} onValueChange={v => setFormData({...formData, account_id: v})} disabled={isSubmitting}>
                <SelectTrigger>
                  <SelectValue placeholder="Select Account" />
                </SelectTrigger>
                <SelectContent>
                  {accounts.map(acc => (
                    <SelectItem key={acc._id} value={acc._id}>{acc.company_name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="amount">Amount <span className="text-red-500">*</span></Label>
              <Input 
                id="amount"
                type="number"
                placeholder="0.00" 
                value={formData.amount}
                onChange={e => setFormData({...formData, amount: e.target.value})}
                disabled={isSubmitting}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="expected_close_date">Expected Close Date <span className="text-red-500">*</span></Label>
              <Input 
                id="expected_close_date"
                type="date"
                value={formData.expected_close_date}
                onChange={e => setFormData({...formData, expected_close_date: e.target.value})}
                disabled={isSubmitting}
              />
            </div>

            <div className="space-y-1.5">
              <Label>Stage</Label>
              <Select value={formData.stage} onValueChange={v => setFormData({...formData, stage: v})} disabled={isSubmitting}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {STAGES.map(s => <SelectItem key={s} value={s}>{s}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label>Priority</Label>
              <Select value={formData.priority} onValueChange={v => setFormData({...formData, priority: v})} disabled={isSubmitting}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PRIORITIES.map(s => <SelectItem key={s} value={s}>{s}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label>Forecast Category</Label>
              <Select value={formData.forecast_category} onValueChange={v => setFormData({...formData, forecast_category: v})} disabled={isSubmitting}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {FORECAST_CATEGORIES.map(s => <SelectItem key={s} value={s}>{s}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5 col-span-2">
              <Label htmlFor="next_action">Next Action</Label>
              <Input 
                id="next_action"
                placeholder="e.g. Schedule technical demo with CTO" 
                value={formData.next_action}
                onChange={e => setFormData({...formData, next_action: e.target.value})}
                disabled={isSubmitting}
              />
            </div>

          </div>

          <DialogFooter className="pt-2 flex gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => setIsCreateModalOpen(false)}
              disabled={isSubmitting}
              className="flex-1"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              onClick={handleCreateOpportunity}
              disabled={isSubmitting}
              className="flex-1 bg-primary text-primary-foreground hover:bg-primary/90"
            >
              {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
              Create Deal
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Export Modal */}
      <Dialog open={isExportModalOpen} onOpenChange={setIsExportModalOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Export Opportunities</DialogTitle>
            <DialogDescription>Generate a custom CRM data export.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-1.5">
              <Label>Export Type</Label>
              <Select value={exportConfig.reportType} onValueChange={v => setExportConfig({...exportConfig, reportType: v})}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="standard">Standard Opportunities</SelectItem>
                  <SelectItem value="pipeline">Pipeline Report</SelectItem>
                  <SelectItem value="forecast">Forecast Report</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Export Format</Label>
              <Select value={exportConfig.format} onValueChange={v => setExportConfig({...exportConfig, format: v})}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="xlsx">Excel (.xlsx)</SelectItem>
                  <SelectItem value="csv">CSV (.csv)</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Export Scope</Label>
              <Select value={exportConfig.scope} onValueChange={v => setExportConfig({...exportConfig, scope: v})}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Opportunities</SelectItem>
                  <SelectItem value="filtered">Currently Filtered Results</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter className="pt-2 flex gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => setIsExportModalOpen(false)}
              className="flex-1"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              className="flex-1 bg-primary text-primary-foreground hover:bg-primary/90"
              onClick={handleExport}
              disabled={isExporting}
            >
              {isExporting ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Download className="w-4 h-4 mr-2" />}
              Generate Export
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
