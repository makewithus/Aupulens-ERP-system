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
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { DateRangeFilter } from '@/components/shared/DateRangeFilter';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger, DialogDescription } from '@/components/ui/dialog';
import { Badge } from '@/components/ui/badge';
import { Plus, CheckCircle, DollarSign, Clock, AlertCircle, Search } from 'lucide-react';
import { StatsRowSkeleton, TableSkeleton } from '@/components/ui/loading-skeletons';
import { FinancePageHeader } from '@/components/finance/FinancePageHeader';
import dynamic from 'next/dynamic';
import { AGEING_BUCKETS } from '@/lib/analytics/metrics/contract';
import { businessDate } from '@/lib/accounting/reportDate';

const AgeingCharts = dynamic(() => import('@/components/finance/charts/FinanceCharts').then((m) => m.AgeingCharts), { ssr: false });

interface Bill {
  _id: string;
  billNumber: string;
  vendorName: string;
  vendorEmail: string;
  total: number;
  currency: string;
  exchangeRate?: number;
  status: string;
  issueDate: string;
  dueDate: string;
}

export default function PayablesPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const [isLoading, setIsLoading] = useState(true);
  const [bills, setBills] = useState<Bill[]>([]);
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
  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false);
  const [payingBillId, setPayingBillId] = useState<string | null>(null);
  const [bankAccounts, setBankAccounts] = useState<any[]>([]);
  const [paymentAccountId, setPaymentAccountId] = useState('');
  const [paymentRate, setPaymentRate] = useState('');
  const [paidDate, setPaidDate] = useState('');

  // CH-07: ?ageing=<bucket> (from an ageing bar) narrows the list to that bucket's open posted bills.
  const [ageing, setAgeing] = useState<string | null>(null);
  useEffect(() => setAgeing(new URLSearchParams(window.location.search).get('ageing') ?? ''), []);
  const [statsData, setStatsData] = useState<{ totalPayable: number; pendingCount: number; paidCount: number; overdueCount: number } | null>(null);
  
  const [newBill, setNewBill] = useState({
    billNumber: '',
    vendorId: '',
    vendorName: '',
    vendorEmail: '',
    items: [{ description: '', quantity: 1, rate: 0, amount: 0 }],
    subtotal: 0,
    taxRate: 18,
    taxAmount: 0,
    total: 0,
    currency: 'INR',
    status: 'pending',
    issueDate: new Date().toISOString().split('T')[0],
    dueDate: '',
  });

  const fetchBills = useCallback(async (currentPage: number, search: string, statusF: string, from: string, to: string, ageingF = '') => {
    try {
      setIsLoading(true);
      const params = new URLSearchParams({ page: String(currentPage), limit: String(LIMIT) });
      if (statusF && statusF !== 'all') params.append('status', statusF);
      if (search) params.append('search', search);
      if (from) params.append('dateFrom', from);
      if (to) params.append('dateTo', to);
      if (ageingF) params.append('ageing', ageingF);

      const res = await cachedFetch(`/api/finance/bills?${params.toString()}`);
      if (!res.ok) throw new Error('Failed to fetch bills');

      const data = await res.json();
      setBills(data.bills);
      setTotal(data.total ?? 0);
      setTotalPages(data.totalPages ?? 1);
      if (data.stats) setStatsData(data.stats);
    } catch (err) {
      console.error('Error fetching bills:', err);
      setError('Failed to load bills');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query), 300);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => {
    setPage(1);
  }, [debouncedQuery, statusFilter, dateFrom, dateTo]);

  useEffect(() => {
    if (status === "authenticated") {
      if (session?.user?.role !== 'finance' && session?.user?.role !== 'admin') {
        router.push('/auth/finance');
      } else {
        if (ageing !== null) fetchBills(page, debouncedQuery, statusFilter, dateFrom, dateTo, ageing);
      }
    }
  }, [status, router, session, fetchBills, page, debouncedQuery, statusFilter, dateFrom, dateTo, ageing]);


  const handleAddItem = () => {
    setNewBill({
      ...newBill,
      items: [...newBill.items, { description: '', quantity: 1, rate: 0, amount: 0 }],
    });
  };

  const handleItemChange = (index: number, field: string, value: string | number) => {
    const updatedItems = [...newBill.items];
    updatedItems[index] = { ...updatedItems[index], [field]: value };
    
    if (field === 'quantity' || field === 'rate') {
      updatedItems[index].amount = updatedItems[index].quantity * updatedItems[index].rate;
    }
    
    setNewBill({ ...newBill, items: updatedItems });
  };

  const handleCreateBill = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    try {
      // Calculate totals inline to avoid state update delay
      const subtotal = newBill.items.reduce((sum, item) => sum + item.amount, 0);
      const taxAmount = (subtotal * newBill.taxRate) / 100;
      const total = subtotal + taxAmount;
      
      const billData = {
        ...newBill,
        vendorId: newBill.vendorEmail,
        subtotal,
        taxAmount,
        total,
      };
      
      const res = await cachedFetch('/api/finance/bills', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(billData),
      });

      if (!res.ok) {
        const errorData = await res.json();
        throw new Error(errorData.error || 'Failed to create bill');
      }

      setIsAddDialogOpen(false);
      setNewBill({
        billNumber: '',
        vendorId: '',
        vendorName: '',
        vendorEmail: '',
        items: [{ description: '', quantity: 1, rate: 0, amount: 0 }],
        subtotal: 0,
        taxRate: 18,
        taxAmount: 0,
        total: 0,
        currency: 'INR',
        status: 'pending',
        issueDate: new Date().toISOString().split('T')[0],
        dueDate: '',
      });
      fetchBills(page, debouncedQuery, statusFilter, dateFrom, dateTo, ageing ?? '');
    } catch (err) {
      console.error('Error creating bill:', err);
      setError('Failed to create bill');
    }
  };

  const openPayDialog = async (billId: string) => {
    setPayingBillId(billId);
    setPaymentRate('');
    setPaidDate(businessDate(new Date())!);
    setError('');
    if (bankAccounts.length > 0) return;
    try {
      const isCashOrBank = (a: any) =>
        a.accountClass === 'bank' || a.accountClass === 'cash' || a.account_type === 'asset_cash';
      const d = await (await fetch('/api/accounting/accounts?type=bank')).json();
      let list = (d.items || []).filter(isCashOrBank);
      // New orgs may only have seeded/locked bank or cash accounts, which ?type=bank excludes.
      if (list.length === 0) {
        const allData = await (await fetch('/api/accounting/accounts')).json();
        list = (allData.items || []).filter(isCashOrBank);
      }
      setBankAccounts(list);
      if (list.length > 0) {
        const preferred = d.defaultBankAccountId && list.some((a: any) => String(a._id) === String(d.defaultBankAccountId))
          ? String(d.defaultBankAccountId)
          : String((list.find((a: any) => a.accountClass === 'bank') ?? list[0])._id);
        setPaymentAccountId((prev) => prev || preferred);
      }
    } catch {
      setError('Failed to load bank or cash accounts');
    }
  };

  const payingBill = bills.find((b) => b._id === payingBillId);
  const payingForeign = Boolean(payingBill && payingBill.currency !== 'INR');

  const handleMarkPaid = async () => {
    if (!payingBillId || !paymentAccountId || !paidDate) return;
    try {
      const res = await cachedFetch(`/api/finance/bills/${payingBillId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: 'paid',
          paidDate,
          paymentAccountId,
          ...(payingForeign ? { paymentRate: Number(paymentRate) } : {}),
        }),
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => null);
        throw new Error(errData?.error || 'Failed to update bill');
      }

      setPayingBillId(null);
      fetchBills(page, debouncedQuery, statusFilter, dateFrom, dateTo, ageing ?? '');
    } catch (err: any) {
      console.error('Error updating bill:', err);
      setError(err?.message || 'Failed to mark bill as paid');
    }
  };

  const formatCurrency = (amount: number, currency = 'INR') => {
    return `${currency === 'INR' ? '₹' : `${currency} `}${amount.toLocaleString('en-IN')}`;
  };

  const formatDate = (dateString: string) => {
    return new Date(dateString).toLocaleDateString('en-IN');
  };

  const getStatusBadge = (status: string) => {
    const config = {
      draft: { className: 'bg-muted text-muted-foreground border-border', label: 'Draft' },
      approved: { className: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20', label: 'Approved' },
      pending: { className: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20', label: 'Pending' },
      paid: { className: 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/20', label: 'Paid' },
      overdue: { className: 'bg-destructive/10 text-destructive border-destructive/20', label: 'Overdue' },
    };
    
    const style = config[status as keyof typeof config] || config.pending;
    
    return (
      <Badge className={`${style.className} border font-medium`} variant="outline">
        {style.label}
      </Badge>
    );
  };

  if (status === 'loading' || isLoading) {
    return (
      <DashboardLayout
        sidebarSections={financeSidebarConfig}
        companyName="Aupulens"
        dashboardTitle="Finance Dashboard"
        pageName="Accounts Payable"
        breadcrumbs={[{ label: 'Dashboard', href: '/finance/summary' }, { label: 'Purchases & Payables' }]}
        profilePath="/finance/profile"
        userName={session?.user?.name || 'User'}
        userEmail={session?.user?.email || ''}
        userRole={session?.user?.role || 'finance'}
        onSignOut={() => signOut({ callbackUrl: '/auth/finance' })}
      >
        <div className="space-y-6">
          <div><div className="h-9 w-72 bg-muted animate-pulse rounded mb-2" /><div className="h-5 w-96 bg-muted animate-pulse rounded" /></div>
          <StatsRowSkeleton count={4} />
          <Card><CardContent className="pt-6"><TableSkeleton rows={8} columns={7} /></CardContent></Card>
        </div>
      </DashboardLayout>
    );
  }

  const filteredBills = bills;

  return (
    <DashboardLayout
      sidebarSections={financeSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Finance Dashboard"
      pageName="Accounts Payable"
      breadcrumbs={[
        { label: 'Dashboard', href: '/finance/summary' },
        { label: 'Purchases & Payables' }
      ]}
      profilePath="/finance/profile"
      userName={session?.user?.name || ''}
      userEmail={session?.user?.email || ''}
      userRole={session?.user?.role}
      onSignOut={() => signOut({ callbackUrl: '/auth/finance' })}
      onRefresh={() => fetchBills(page, debouncedQuery, statusFilter, dateFrom, dateTo, ageing ?? '')}
    >
      <div className="p-0 sm:p-2 lg:p-6 w-full max-w-full min-w-0 space-y-4 sm:space-y-6">
        <FinancePageHeader
          title="Accounts Payable"
          description="Manage vendor bills and track payments"
          actions={
            <>
              <Button variant="outline" asChild>
                <Link href="/procurement">Buy Workspace</Link>
              </Button>
              <Dialog open={isAddDialogOpen} onOpenChange={setIsAddDialogOpen}>
                <DialogTrigger asChild>
                  <Button>
                    <Plus className="mr-2 h-4 w-4" />
                    Create Bill
                  </Button>
                </DialogTrigger>
            <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto">
              <DialogHeader>
                <DialogTitle>Create New Bill</DialogTitle>
                <DialogDescription>Fill in the details to create a new bill from your vendor</DialogDescription>
              </DialogHeader>
              <form onSubmit={handleCreateBill} className="space-y-4">
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="billNumber">Bill Number *</Label>
                    <Input
                      id="billNumber"
                      value={newBill.billNumber}
                      onChange={(e) => setNewBill({ ...newBill, billNumber: e.target.value })}
                      placeholder="BILL-001"
                      required
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="vendorName">Vendor Name *</Label>
                    <Input
                      id="vendorName"
                      value={newBill.vendorName}
                      onChange={(e) => setNewBill({ ...newBill, vendorName: e.target.value })}
                      required
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="vendorEmail">Vendor Email *</Label>
                    <Input
                      id="vendorEmail"
                      type="email"
                      value={newBill.vendorEmail}
                      onChange={(e) => setNewBill({ ...newBill, vendorEmail: e.target.value })}
                      required
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="issueDate">Issue Date *</Label>
                    <Input
                      id="issueDate"
                      type="date"
                      value={newBill.issueDate}
                      onChange={(e) => setNewBill({ ...newBill, issueDate: e.target.value })}
                      required
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="dueDate">Due Date *</Label>
                    <Input
                      id="dueDate"
                      type="date"
                      value={newBill.dueDate}
                      onChange={(e) => setNewBill({ ...newBill, dueDate: e.target.value })}
                      required
                    />
                  </div>
                </div>

                <div className="space-y-2">
                  <Label>Line Items</Label>
                  {newBill.items.map((item, index) => (
                    <div key={index} className="grid grid-cols-4 gap-2">
                      <Input
                        placeholder="Description"
                        value={item.description}
                        onChange={(e) => handleItemChange(index, 'description', e.target.value)}
                        required
                      />
                      <Input
                        type="number"
                        placeholder="Qty"
                        value={item.quantity}
                        onChange={(e) => handleItemChange(index, 'quantity', parseFloat(e.target.value))}
                        required
                      />
                      <Input
                        type="number"
                        step="0.01"
                        placeholder="Rate"
                        value={item.rate}
                        onChange={(e) => handleItemChange(index, 'rate', parseFloat(e.target.value))}
                        required
                      />
                      <Input
                        type="number"
                        step="0.01"
                        placeholder="Amount"
                        value={item.amount}
                        disabled
                      />
                    </div>
                  ))}
                  <Button type="button" variant="outline" size="sm" onClick={handleAddItem}>
                    Add Item
                  </Button>
                </div>

                <div className="bg-muted/30 p-4 rounded-none space-y-2">
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">Subtotal:</span>
                    <span className="font-medium">
                      {newBill.currency} {newBill.items.reduce((sum, item) => sum + item.amount, 0).toFixed(2)}
                    </span>
                  </div>
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">Tax ({newBill.taxRate}%):</span>
                    <span className="font-medium">
                      {newBill.currency} {((newBill.items.reduce((sum, item) => sum + item.amount, 0) * newBill.taxRate) / 100).toFixed(2)}
                    </span>
                  </div>
                  <div className="flex justify-between text-base font-semibold pt-2 border-t">
                    <span>Total:</span>
                    <span>
                      {newBill.currency} {(newBill.items.reduce((sum, item) => sum + item.amount, 0) * (1 + newBill.taxRate / 100)).toFixed(2)}
                    </span>
                  </div>
                </div>

                <div className="flex justify-end gap-3">
                  <Button type="button" variant="outline" onClick={() => setIsAddDialogOpen(false)}>
                    Cancel
                  </Button>
                  <Button type="submit" className="bg-foreground hover:bg-foreground/90 text-background">
                    Create Bill
                  </Button>
                </div>
              </form>
            </DialogContent>
          </Dialog>
            </>
          }
        />

        {/* CH-07: server ageing from open posted bills, tied to the AP control accounts. */}
        <AgeingCharts sides={['ap']} />
        {ageing && (
          <div className="flex items-center justify-between border border-border px-4 py-2 font-mono text-[12px]">
            <span>Showing open posted bills: {AGEING_BUCKETS.find((b) => b.id === ageing)?.label ?? ageing} (days past due)</span>
            <a href="/finance/payables" className="underline">Show all</a>
          </div>
        )}

        {(() => {
          // Server stats from the bills API (same date range); no browser-side recount.
          const computedTotalPayable = statsData?.totalPayable ?? 0;
          const computedPending = statsData?.pendingCount ?? 0;
          const computedPaid = statsData?.paidCount ?? 0;
          const computedOverdue = statsData?.overdueCount ?? 0;

          return (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
              <Card>
                <CardHeader className="flex flex-row items-center justify-between pb-2">
                  <CardTitle className="text-sm font-medium">Total Payable</CardTitle>
                  <DollarSign className="h-4 w-4 text-foreground/70" />
                </CardHeader>
                <CardContent>
                  <div className="text-2xl font-bold font-sans tabular-nums">₹{computedTotalPayable.toLocaleString('en-IN')}</div>
                </CardContent>
              </Card>
              <Card>
                <CardHeader className="flex flex-row items-center justify-between pb-2">
                  <CardTitle className="text-sm font-medium">Pending</CardTitle>
                  <Clock className="h-4 w-4 text-yellow-600" />
                </CardHeader>
                <CardContent>
                  <div className="text-2xl font-bold text-yellow-600">{computedPending}</div>
                </CardContent>
              </Card>
              <Card>
                <CardHeader className="flex flex-row items-center justify-between pb-2">
                  <CardTitle className="text-sm font-medium">Paid</CardTitle>
                  <CheckCircle className="h-4 w-4 text-blue-600" />
                </CardHeader>
                <CardContent>
                  <div className="text-2xl font-bold text-blue-600">{computedPaid}</div>
                </CardContent>
              </Card>
              <Card>
                <CardHeader className="flex flex-row items-center justify-between pb-2">
                  <CardTitle className="text-sm font-medium">Overdue</CardTitle>
                  <AlertCircle className="h-4 w-4 text-red-600" />
                </CardHeader>
                <CardContent>
                  <div className="text-2xl font-bold text-red-600">{computedOverdue}</div>
                </CardContent>
              </Card>
            </div>
          );
        })()}

        {error && (
          <div className="p-4 text-sm text-red-600 bg-red-50 dark:bg-red-950/30 rounded-none">
            {error}
          </div>
        )}

        <Card className="border-border/40">
          <CardHeader className="bg-muted/30 p-4 sm:p-6">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <CardTitle className="text-base font-semibold">
                Bills
                <span className="ml-2 text-sm font-normal text-muted-foreground">
                  ({total} total)
                </span>
              </CardTitle>
              <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
                <div className="relative flex-1 sm:flex-initial min-w-[160px]">
                  <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                  <Input
                    id="ap-search"
                    name="search"
                    aria-label="Search bills"
                    placeholder="Search bill #..."
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    className="pl-9 w-full sm:w-56 bg-background"
                  />
                </div>
                <Select name="statusFilter" value={statusFilter} onValueChange={setStatusFilter}>
                  <SelectTrigger aria-label="Filter by bill status" className="w-full sm:w-40">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All Status</SelectItem>
                    <SelectItem value="pending">Pending</SelectItem>
                    <SelectItem value="approved">Approved</SelectItem>
                    <SelectItem value="draft">Draft</SelectItem>
                    <SelectItem value="posted">Posted</SelectItem>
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
          </CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto w-full">
              <Table className="min-w-[700px]">
                <TableHeader>
                  <TableRow className="bg-muted/50 hover:bg-muted/50">
                    <TableHead className="font-semibold">Bill #</TableHead>
                    <TableHead className="font-semibold">Vendor</TableHead>
                    <TableHead className="font-semibold">Issue Date</TableHead>
                    <TableHead className="font-semibold">Due Date</TableHead>
                    <TableHead className="text-right font-semibold">Amount</TableHead>
                    <TableHead className="font-semibold">Status</TableHead>
                    <TableHead className="font-semibold">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredBills.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={7} className="text-center text-muted-foreground py-8">
                        {query || statusFilter !== 'all' || dateFrom || dateTo
                          ? "No bills match your search or filters."
                          : "No bills found. Create your first bill to get started."}
                      </TableCell>
                    </TableRow>
                  ) : (
                    filteredBills.map((bill) => (
                      <TableRow key={bill._id} className="hover:bg-muted/30 transition-colors">
                        <TableCell className="font-medium">{bill.billNumber}</TableCell>
                        <TableCell>
                          <div className="font-medium">{bill.vendorName}</div>
                          <div className="text-xs text-muted-foreground">{bill.vendorEmail}</div>
                        </TableCell>
                        <TableCell className="text-sm">{formatDate(bill.issueDate)}</TableCell>
                        <TableCell className="text-sm">{formatDate(bill.dueDate)}</TableCell>
                        <TableCell className="text-right font-semibold font-sans tabular-nums">
                          {formatCurrency(bill.total, bill.currency)}
                        </TableCell>
                        <TableCell>{getStatusBadge(bill.status)}</TableCell>
                        <TableCell>
                          {(bill.status === 'pending' || bill.status === 'overdue') && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => openPayDialog(bill._id)}
                              className="h-8"
                            >
                              <CheckCircle className="mr-1 h-3 w-3" />
                              Mark Paid
                            </Button>
                          )}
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

      <Dialog open={Boolean(payingBillId)} onOpenChange={(open) => { if (!open) setPayingBillId(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Mark Bill as Paid</DialogTitle>
            <DialogDescription>Select the bank or cash account used for this payment.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="payables-payment-account">Bank or Cash Account</Label>
              <Select value={paymentAccountId} onValueChange={setPaymentAccountId}>
                <SelectTrigger id="payables-payment-account" aria-label="Payment bank or cash account">
                  <SelectValue placeholder="Select bank/cash account" />
                </SelectTrigger>
                <SelectContent>
                  {bankAccounts.map((acc) => (
                    <SelectItem key={acc._id} value={String(acc._id)}>
                      {acc.name || acc.accountName}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="payables-payment-date">Payment Date</Label>
              <Input id="payables-payment-date" type="date" value={paidDate} onChange={(e) => setPaidDate(e.target.value)} />
            </div>
            {payingForeign && (
              <div className="space-y-2">
                <Label htmlFor="payables-payment-rate">Bank exchange rate (₹ per {payingBill?.currency})</Label>
                <Input
                  id="payables-payment-rate"
                  type="number"
                  min="0"
                  step="any"
                  value={paymentRate}
                  onChange={(e) => setPaymentRate(e.target.value)}
                />
                <p className="text-xs text-muted-foreground">
                  The bill was booked at {payingBill?.exchangeRate ?? 'no rate'}. The difference is posted as an exchange gain or loss.
                </p>
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setPayingBillId(null)}>Cancel</Button>
              <Button disabled={!paymentAccountId || !paidDate || (payingForeign && !(Number(paymentRate) > 0))} onClick={handleMarkPaid}>Confirm Payment</Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

    </DashboardLayout>
  );
}
