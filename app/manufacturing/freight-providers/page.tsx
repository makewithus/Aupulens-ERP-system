'use client';
import { confirmDialog } from "@/components/providers/ConfirmRoot";


import { useCallback, useEffect, useState } from 'react';
import { useSession, signOut } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { DashboardLayout } from '@/components/dashboard/DashboardLayout';
import { AuthSplash } from '@/components/dashboard/AuthSplash';
import { manufacturingSidebarConfig } from '@/config/sidebar/manufacturing';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Loader2, Ship, Plus, BarChart3, Edit, Trash2 } from 'lucide-react';
import { ManufacturingVisualization } from '@/components/manufacturing/ManufacturingVisualization';
import { useToast } from '@/components/ui/toast';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

interface FreightProvider {
  _id: string;
  providerName: string;
  providerCode: string;
  providerType: string;
  contactPerson: string;
  contactEmail: string;
  contactPhone: string;
  status: string;
  servicesOffered: string[];
}

export default function FreightProvidersPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const { toast } = useToast();
  const [isLoading, setIsLoading] = useState(true);
  const [providers, setProviders] = useState<FreightProvider[]>([]);
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [showVisualization, setShowVisualization] = useState(false);
  const [visualizationData, setVisualizationData] = useState<any[]>([]);
  const [formData, setFormData] = useState({
    providerName: '',
    providerCode: '',
    providerType: 'air' as 'air' | 'sea' | 'road' | 'rail' | 'multimodal',
    contactPerson: '',
    contactEmail: '',
    contactPhone: '',
    status: 'active' as 'active' | 'inactive',
    servicesOffered: [] as string[],
  });

  const fetchProviders = useCallback(async () => {
    try {
      setIsLoading(true);
      const res = await fetch('/api/manufacturing/freight-providers');
      const data = await res.json();
      setProviders(data.providers || []);
    } catch (err) {
      console.error('Error fetching providers:', err);
      toast({
        title: 'Error',
        description: 'Failed to fetch freight providers',
        variant: 'destructive',
      });
    } finally {
      setIsLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    if (status === "authenticated") {
      // Any authenticated user (incl. admin / master-admin) may view this — the
      // old role gate bounced admins to /auth/manufacturing → admin dashboard.
      fetchProviders();
    }
  }, [fetchProviders, router, session, status]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await fetch('/api/manufacturing/freight-providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(formData),
      });

      if (res.ok) {
        toast({
          title: 'Success',
          description: 'Freight provider created successfully',
        });
        setIsCreateOpen(false);
        setFormData({
          providerName: '',
          providerCode: '',
          providerType: 'air',
          contactPerson: '',
          contactEmail: '',
          contactPhone: '',
          status: 'active',
          servicesOffered: [],
        });
        fetchProviders();
      } else {
        throw new Error('Failed to create provider');
      }
    } catch (err) {
      console.error('Error creating provider:', err);
      toast({
        title: 'Error',
        description: 'Failed to create freight provider',
        variant: 'destructive',
      });
    }
  };

  const handleDelete = async (id: string) => {
    if (!await confirmDialog({ title: 'Are you sure you want to delete this freight provider?' })) return;
    
    try {
      const res = await fetch(`/api/manufacturing/freight-providers/${id}`, {
        method: 'DELETE',
      });

      if (res.ok) {
        toast({
          title: 'Success',
          description: 'Freight provider deleted successfully',
        });
        fetchProviders();
      } else {
        throw new Error('Failed to delete provider');
      }
    } catch (err) {
      console.error('Error deleting provider:', err);
      toast({
        title: 'Error',
        description: 'Failed to delete freight provider',
        variant: 'destructive',
      });
    }
  };

  const loadVisualizationData = async () => {
    const typeCounts = providers.reduce((acc: any, provider: any) => {
      const type = provider.providerType || 'unknown';
      acc[type] = (acc[type] || 0) + 1;
      return acc;
    }, {});

    const chartData = Object.entries(typeCounts).map(([type, count]) => ({
      name: type,
      value: count,
    }));

    setVisualizationData(chartData);
    setShowVisualization(true);
  };

  const getStatusColor = (status: string) => {
    return status.toLowerCase() === 'active'
      ? 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-300'
      : 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-300';
  };

  if (status === 'loading') {
    return <AuthSplash />;
  }

  return (
    <DashboardLayout
      sidebarSections={manufacturingSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Manufacturing"
      pageName="Freight Providers"
      breadcrumbs={[
        { label: 'Manufacturing', href: '/manufacturing/dashboard' },
        { label: 'Freight Providers' },
      ]}
      profilePath="/manufacturing/profile"
      userName={session?.user?.name || ''}
      userEmail={session?.user?.email || ''}
      userRole={session?.user?.role}
      onSignOut={() => signOut({ callbackUrl: '/auth/manufacturing' })}
      onRefresh={fetchProviders}
    >
      <div className="p-4 sm:p-6 lg:p-8 space-y-6 min-w-0 max-w-full">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="font-sans text-3xl sm:text-4xl font-normal leading-tight tracking-[-0.04em] text-foreground">Freight Providers</h1>
            <p className="mt-1 sm:mt-2 text-sm text-muted-foreground dark:text-muted-foreground">
              Manage freight and shipping partners
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
            <Button
              onClick={loadVisualizationData}
              variant="outline"
              className="w-full sm:w-auto border-blue-800 text-blue-800 hover:bg-blue-50 dark:hover:bg-blue-950"
            >
              <BarChart3 className="mr-2 h-4 w-4" />
              View Analytics
            </Button>
            <Dialog open={isCreateOpen} onOpenChange={setIsCreateOpen}>
              <DialogTrigger asChild>
                <Button className="w-full sm:w-auto bg-primary hover:bg-primary/90 text-primary-foreground">
                  <Plus className="mr-2 h-4 w-4" />
                  Add Provider
                </Button>
              </DialogTrigger>
              <DialogContent className="w-[95vw] sm:w-[90vw] max-w-2xl max-h-[90vh] overflow-y-auto">
                <DialogHeader>
                  <DialogTitle>Add New Freight Provider</DialogTitle>
                </DialogHeader>
                <form onSubmit={handleCreate} className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <Label htmlFor="providerName">Provider Name *</Label>
                      <Input
                        id="providerName"
                        value={formData.providerName}
                        onChange={(e) => setFormData({ ...formData, providerName: e.target.value })}
                        required
                      />
                    </div>
                    <div>
                      <Label htmlFor="providerCode">Provider Code *</Label>
                      <Input
                        id="providerCode"
                        value={formData.providerCode}
                        onChange={(e) => setFormData({ ...formData, providerCode: e.target.value })}
                        required
                      />
                    </div>
                    <div>
                      <Label htmlFor="providerType">Type *</Label>
                      <Select
                        value={formData.providerType}
                        onValueChange={(value: any) => setFormData({ ...formData, providerType: value })}
                      >
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="air">Air Freight</SelectItem>
                          <SelectItem value="sea">Sea Freight</SelectItem>
                          <SelectItem value="road">Road Freight</SelectItem>
                          <SelectItem value="rail">Rail Freight</SelectItem>
                          <SelectItem value="multimodal">Multimodal</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div>
                      <Label htmlFor="status">Status *</Label>
                      <Select
                        value={formData.status}
                        onValueChange={(value: any) => setFormData({ ...formData, status: value })}
                      >
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="active">Active</SelectItem>
                          <SelectItem value="inactive">Inactive</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div>
                      <Label htmlFor="contactPerson">Contact Person *</Label>
                      <Input
                        id="contactPerson"
                        value={formData.contactPerson}
                        onChange={(e) => setFormData({ ...formData, contactPerson: e.target.value })}
                        required
                      />
                    </div>
                    <div>
                      <Label htmlFor="contactEmail">Contact Email *</Label>
                      <Input
                        id="contactEmail"
                        type="email"
                        value={formData.contactEmail}
                        onChange={(e) => setFormData({ ...formData, contactEmail: e.target.value })}
                        required
                      />
                    </div>
                    <div>
                      <Label htmlFor="contactPhone">Contact Phone *</Label>
                      <Input
                        id="contactPhone"
                        value={formData.contactPhone}
                        onChange={(e) => setFormData({ ...formData, contactPhone: e.target.value })}
                        required
                      />
                    </div>
                  </div>
                  <div className="flex justify-end gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setIsCreateOpen(false)}
                    >
                      Cancel
                    </Button>
                    <Button type="submit" className="bg-primary hover:bg-primary/90 text-primary-foreground">
                      Add Provider
                    </Button>
                  </div>
                </form>
              </DialogContent>
            </Dialog>
          </div>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>All Freight Providers ({providers.length})</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto w-full min-w-0">
              <Table className="min-w-[700px] w-full">
                <TableHeader>
                  <TableRow className="border-b dark:border-border">
                    <TableHead className="text-left p-3 font-medium text-foreground dark:text-white">Name</TableHead>
                    <TableHead className="text-left p-3 font-medium text-foreground dark:text-white">Code</TableHead>
                    <TableHead className="text-left p-3 font-medium text-foreground dark:text-white">Type</TableHead>
                    <TableHead className="text-left p-3 font-medium text-foreground dark:text-white">Contact</TableHead>
                    <TableHead className="text-left p-3 font-medium text-foreground dark:text-white">Status</TableHead>
                    <TableHead className="text-left p-3 font-medium text-foreground dark:text-white">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {providers.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={6} className="text-center p-8 text-muted-foreground dark:text-muted-foreground">
                        No freight providers found. Add your first provider to get started.
                      </TableCell>
                    </TableRow>
                  ) : (
                    providers.map((provider) => (
                      <TableRow key={provider._id} className="border-b dark:border-border hover:bg-muted dark:hover:bg-accent">
                        <TableCell className="p-3 text-foreground dark:text-white font-medium">{provider.providerName}</TableCell>
                        <TableCell className="p-3 text-muted-foreground dark:text-muted-foreground">{provider.providerCode}</TableCell>
                        <TableCell className="p-3 text-muted-foreground dark:text-muted-foreground capitalize">{provider.providerType}</TableCell>
                        <TableCell className="p-3 text-muted-foreground dark:text-muted-foreground">
                          <div>{provider.contactPerson}</div>
                          <div className="text-sm text-muted-foreground">{provider.contactEmail}</div>
                          <div className="text-sm text-muted-foreground">{provider.contactPhone}</div>
                        </TableCell>
                        <TableCell className="p-3">
                          <span className={`px-2 py-1 rounded-full text-xs font-medium ${getStatusColor(provider.status)}`}>
                            {provider.status}
                          </span>
                        </TableCell>
                        <TableCell className="p-3">
                          <div className="flex gap-2">
                            <Button
                              variant="ghost"
                              size="sm"
                              className="text-blue-800 hover:text-blue-700 hover:bg-blue-50"
                            >
                              <Edit className="h-4 w-4" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => handleDelete(provider._id)}
                              className="text-red-600 hover:text-red-700 hover:bg-red-50"
                            >
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>

        <ManufacturingVisualization
          isOpen={showVisualization}
          onClose={() => setShowVisualization(false)}
          data={visualizationData}
          title="Providers by Type"
          chartType="bar"
          xAxisKey="name"
          dataKeys={[{ key: 'value', name: 'Providers', color: '#ea580c' }]}
        />
      </div>
    </DashboardLayout>
  );
}
