'use client';

import { useEffect, useState, useCallback } from 'react';
import { cachedFetch } from "@/lib/api/cachedFetch";
import { useSession, signOut } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { DashboardLayout } from '@/components/dashboard/DashboardLayout';
import { financeSidebarConfig } from '@/config/sidebar/finance';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { DateRangeFilter } from '@/components/shared/DateRangeFilter';
import { Badge } from '@/components/ui/badge';
import { Plus, CreditCard, Search } from 'lucide-react';
import { StatsRowSkeleton, TableSkeleton } from '@/components/ui/loading-skeletons';
import { FinancePageHeader } from '@/components/finance/FinancePageHeader';
import dynamic from 'next/dynamic';
import { AGEING_BUCKETS } from '@/lib/analytics/metrics/contract';

const AgeingCharts = dynamic(() => import('@/components/finance/charts/FinanceCharts').then((m) => m.AgeingCharts), { ssr: false });

interface Invoice {
  _id: string;
  invoiceNumber: string;
  customerId: string;
  customerName: string;
  customerEmail: string;
  total: number;
  currency: string;
  exchangeRate?: number;
  status: string;
  issueDate: string;
  dueDate: string;
}

export default function ReceivablesPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const [isLoading, setIsLoading] = useState(true);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [error, setError] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const LIMIT = 10;

  // CH-07: ?ageing=<bucket> (from an ageing bar) narrows the list to that bucket's open invoices.
  const [ageing, setAgeing] = useState<string | null>(null);
  useEffect(() => setAgeing(new URLSearchParams(window.location.search).get('ageing') ?? ''), []);


  useEffect(() => {
    if (status === "authenticated") {
      if (session?.user?.role !== 'finance' && session?.user?.role !== 'admin') {
        router.push('/auth/finance');
      }
    }
  }, [status, router, session]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query), 300);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => {
    setPage(1);
  }, [debouncedQuery, statusFilter, dateFrom, dateTo]);

  // Reads from the canonical customer-invoice store (SalesInvoice, via
  // /api/sales/invoices) — the same one /sales/invoices itself uses. This
  // page used to read from the deprecated models/Invoice.ts collection
  // via /api/finance/invoices, which no longer receives new invoices now
  // that /finance/invoices redirects to /sales/invoices.
  const fetchInvoices = useCallback(async (currentPage: number, search: string, statusF: string, from: string, to: string, ageingF = '') => {
    try {
      setIsLoading(true);
      const params = new URLSearchParams({ page: String(currentPage), limit: String(LIMIT) });
      if (statusF && statusF !== 'all') params.append('status', statusF);
      if (search) params.append('search', search);
      if (from) params.append('dateFrom', from);
      if (to) params.append('dateTo', to);
      if (ageingF) params.append('ageing', ageingF);

      const res = await cachedFetch(`/api/sales/invoices?${params.toString()}`, undefined, { noCache: true });
      if (!res.ok) throw new Error('Failed to fetch invoices');

      const data = await res.json();
      const mapped: Invoice[] = (data.data || []).map((inv: any) => ({
        _id: inv._id,
        invoiceNumber: inv.number,
        customerId: inv.customerId?._id || (typeof inv.customerId === 'string' ? inv.customerId : ''),
        customerName: inv.customerId?.header?.displayName || inv.customerId?.header?.name || inv.customerName || 'Unknown',
        customerEmail: inv.customerId?.contact_details?.email || '',
        total: inv.totalAmount || 0,
        currency: String(inv.currencyId || 'INR').toUpperCase(),
        exchangeRate: inv.exchangeRate,
        status: inv.status,
        issueDate: inv.invoiceDate,
        dueDate: inv.dueDate,
      }));
      setInvoices(mapped);
      setTotal(data.total ?? 0);
      setTotalPages(data.totalPages ?? 1);
    } catch (err) {
      console.error('Error fetching invoices:', err);
      setError('Failed to load invoices');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (status === 'authenticated' && ageing !== null) {
      fetchInvoices(page, debouncedQuery, statusFilter, dateFrom, dateTo, ageing);
    }
  }, [status, fetchInvoices, page, debouncedQuery, statusFilter, dateFrom, dateTo, ageing]);

  const formatCurrency = (amount: number, code = 'INR') => {
    const c = (code || 'INR').toUpperCase();
    return c === 'INR'
      ? `₹${amount.toLocaleString('en-IN')}`
      : `${c} ${amount.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
  };

  const formatDate = (dateString: string) => {
    return new Date(dateString).toLocaleDateString('en-IN', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  };

  const getStatusBadge = (status: string) => {
    const config = {
      draft: { className: 'bg-muted text-muted-foreground border-border', label: 'Draft' },
      saved: { className: 'bg-blue-800/10 text-blue-800 dark:text-blue-400 border-blue-800/20', label: 'Saved' },
      partially_paid: { className: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20', label: 'Partially Paid' },
      paid: { className: 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/20', label: 'Paid' },
      overdue: { className: 'bg-destructive/10 text-destructive border-destructive/20', label: 'Overdue' },
      cancelled: { className: 'bg-muted text-muted-foreground border-border', label: 'Cancelled' },
    };

    const style = config[status as keyof typeof config] || config.draft;
    
    return (
      <Badge className={`${style.className} border font-medium`} variant="outline">
        {style.label}
      </Badge>
    );
  };

  const getDaysOverdue = (dueDate: string) => {
    const due = new Date(dueDate);
    const today = new Date();
    const diff = Math.floor((today.getTime() - due.getTime()) / (1000 * 60 * 60 * 24));
    return diff > 0 ? diff : 0;
  };

  if (status === 'loading' || isLoading) {
    return (
      <DashboardLayout
        sidebarSections={financeSidebarConfig}
        companyName="Aupulens"
        dashboardTitle="Finance Dashboard"
        pageName="Accounts Receivable"
        breadcrumbs={[
          { label: 'Dashboard', href: '/finance/summary' },
          { label: 'Receivables' }
        ]}
        profilePath="/finance/profile"
        userName={session?.user?.name || 'User'}
        userEmail={session?.user?.email || ''}
        userRole={session?.user?.role || 'finance'}
        onSignOut={() => signOut({ callbackUrl: '/auth/finance' })}
      >
        <div className="space-y-6">
          <div><div className="h-9 w-80 bg-muted animate-pulse rounded mb-2" /><div className="h-5 w-96 bg-muted animate-pulse rounded" /></div>
          <StatsRowSkeleton count={4} />
          <Card><CardContent className="pt-6"><TableSkeleton rows={8} columns={7} /></CardContent></Card>
        </div>
      </DashboardLayout>
    );
  }

  const filteredInvoices = invoices;

  return (
    <DashboardLayout
      sidebarSections={financeSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Finance Dashboard"
      pageName="Accounts Receivable"
      breadcrumbs={[
        { label: 'Dashboard', href: '/finance/summary' },
        { label: 'Receivables' }
      ]}
      profilePath="/finance/profile"
      userName={session?.user?.name || ''}
      userEmail={session?.user?.email || ''}
      userRole={session?.user?.role}
      onSignOut={() => signOut({ callbackUrl: '/auth/finance' })}
      onRefresh={() => fetchInvoices(page, debouncedQuery, statusFilter, dateFrom, dateTo, ageing ?? '')}
    >
      <div className="p-0 sm:p-2 lg:p-6 w-full max-w-full min-w-0 space-y-4 sm:space-y-6">
        <FinancePageHeader
          title="Accounts Receivable"
          description="Track customer invoices and manage payments"
          actions={
            <>
              <Button asChild>
                <Link href="/sales/invoices/new">
                  <Plus className="mr-2 h-4 w-4" />
                  Create Invoice
                </Link>
              </Button>
            </>
          }
        />

        {/* CH-07: server ageing from open items (replaces the 1,000-row browser fetch and its cards). */}
        <AgeingCharts sides={['ar']} />
        {ageing && (
          <div className="flex items-center justify-between border border-border px-4 py-2 font-mono text-[12px]">
            <span>Showing open invoices: {AGEING_BUCKETS.find((b) => b.id === ageing)?.label ?? ageing} (days past due)</span>
            <Link href="/finance/receivables" className="underline">Show all</Link>
          </div>
        )}

        {error && (
          <div className="p-4 text-sm text-red-600 bg-red-50 dark:bg-red-950/30 rounded-none border border-red-200 dark:border-red-900">
            {error}
          </div>
        )}

        {/* Invoices Table */}
        <Card className="border-border/40">
          <CardHeader className="bg-muted/30 p-4 sm:p-6">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <CardTitle className="text-base font-semibold">
                Invoices
                <span className="ml-2 text-sm font-normal text-muted-foreground">
                  ({total} total)
                </span>
              </CardTitle>
              <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
                <div className="relative flex-1 sm:flex-initial min-w-[160px]">
                  <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                  <Input
                    id="ar-search"
                    name="search"
                    aria-label="Search receivables"
                    placeholder="Search invoice #..."
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    className="pl-9 w-full sm:w-56 bg-background"
                  />
                </div>
                <Select name="statusFilter" value={statusFilter} onValueChange={setStatusFilter}>
                  <SelectTrigger aria-label="Filter by invoice status" className="w-full sm:w-40">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All Status</SelectItem>
                    <SelectItem value="draft">Draft</SelectItem>
                    <SelectItem value="saved">Saved</SelectItem>
                    <SelectItem value="partially_paid">Partially Paid</SelectItem>
                    <SelectItem value="paid">Paid</SelectItem>
                    <SelectItem value="overdue">Overdue</SelectItem>
                    <SelectItem value="cancelled">Cancelled</SelectItem>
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
          </CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto w-full">
              <Table className="min-w-[700px]">
                <TableHeader>
                  <TableRow className="bg-muted/50 hover:bg-muted/50">
                    <TableHead className="font-semibold">Invoice #</TableHead>
                    <TableHead className="font-semibold">Customer</TableHead>
                    <TableHead className="font-semibold">Issue Date</TableHead>
                    <TableHead className="font-semibold">Due Date</TableHead>
                    <TableHead className="text-right font-semibold">Amount</TableHead>
                    <TableHead className="font-semibold">Status</TableHead>
                    <TableHead className="font-semibold">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredInvoices.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={7} className="text-center text-muted-foreground py-12">
                        {query || statusFilter !== 'all' || dateFrom || dateTo
                          ? "No invoices match your search or filters."
                          : "No invoices found. Create your first invoice to get started."}
                      </TableCell>
                    </TableRow>
                  ) : (
                    filteredInvoices.map((invoice) => (
                      <TableRow key={invoice._id} className="hover:bg-muted/30 transition-colors">
                        <TableCell className="font-semibold text-sm">{invoice.invoiceNumber}</TableCell>
                        <TableCell>
                          <div className="font-medium">{invoice.customerName}</div>
                          <div className="text-xs text-muted-foreground">{invoice.customerEmail}</div>
                        </TableCell>
                        <TableCell className="text-sm">{formatDate(invoice.issueDate)}</TableCell>
                        <TableCell>
                          <div className="text-sm">{formatDate(invoice.dueDate)}</div>
                          {invoice.status === 'overdue' && (
                            <div className="text-xs text-destructive font-medium mt-0.5">
                              {getDaysOverdue(invoice.dueDate)} days overdue
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="text-right font-semibold font-sans tabular-nums">
                          <div>{formatCurrency(invoice.total, invoice.currency)}</div>
                          {invoice.currency !== 'INR' && Number(invoice.exchangeRate) > 0 && (
                            <div className="font-mono text-[11px] font-normal text-muted-foreground">
                              ≈ ₹{(Math.round(invoice.total * Number(invoice.exchangeRate) * 100) / 100).toLocaleString('en-IN')}
                            </div>
                          )}
                        </TableCell>
                        <TableCell>{getStatusBadge(invoice.status)}</TableCell>
                        <TableCell>
                          <div className="flex gap-2">
                            {(invoice.status === 'saved' || invoice.status === 'partially_paid' || invoice.status === 'overdue') && (
                              <Button size="sm" variant="outline" className="h-8" asChild>
                                <Link
                                  href={
                                    invoice.customerId
                                      ? `/sales/payments/new?invoiceId=${invoice._id}&customerId=${invoice.customerId}`
                                      : `/sales/payments/new?invoiceId=${invoice._id}`
                                  }
                                >
                                  <CreditCard className="mr-1.5 h-3.5 w-3.5" />
                                  Record Payment
                                </Link>
                              </Button>
                            )}
                          </div>
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
            {totalPages > 1 && (
              <div className="flex flex-col sm:flex-row items-center justify-between gap-3 px-4 py-3 border-t border-border">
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

      </div>
    </DashboardLayout>
  );
}
