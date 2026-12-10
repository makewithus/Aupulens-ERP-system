'use client';

import { useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useSession, signOut } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { DashboardLayout } from '@/components/dashboard/DashboardLayout';
import { inventorySidebarConfig } from '@/config/sidebar/inventory';
import { Button } from '@/components/ui/button';
import { DashboardActionGroup, DASHBOARD_ACTION_BUTTON_CLASS, PAGE_EYEBROW_CLASS, PAGE_SUBTITLE_CLASS, PAGE_TITLE_CLASS } from '@/components/dashboard/DashboardActionGroup';
import { Skeleton } from '@/components/ui/skeleton';
import { ArrowLeft, RefreshCw } from 'lucide-react';

// CH-09: every figure is aggregated on the server (metrics batch + one status-count route); the page no longer
// pulls the warehouse, stock, batch, order and stock-move lists into the browser.
const InventoryCharts = dynamic(
  () => import('@/components/inventory/InventoryCharts').then((m) => m.InventoryCharts),
  { ssr: false, loading: () => <Skeleton className="h-[640px] w-full rounded-none" /> },
);

export default function InventoryAnalyticsPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const [reloadKey, setReloadKey] = useState(0);
  const refresh = () => setReloadKey((k) => k + 1);

  useEffect(() => {
    if (status === 'unauthenticated') router.push('/auth/inventory');
    if (status === 'authenticated' && session?.user?.role !== 'inventory' && session?.user?.role !== 'admin') router.push('/auth/inventory');
  }, [status, router, session]);

  return (
    <DashboardLayout
      sidebarSections={inventorySidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Inventory Dashboard"
      pageName="Analytics & Visualization"
      breadcrumbs={[
        { label: 'Dashboard', href: '/inventory/dashboard' },
        { label: 'Analytics' }
      ]}
      userName={session?.user?.name || ''}
      userEmail={session?.user?.email || ''}
      userRole={session?.user?.role}
      onSignOut={() => signOut({ callbackUrl: '/auth/inventory' })}
      onRefresh={refresh}
      profilePath="/inventory/profile"
    >
      <div className="space-y-8 font-mono min-w-0 w-full max-w-full">
        <div className="flex flex-col gap-4 border-b border-border pb-6 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0 max-w-2xl">
            <p className={PAGE_EYEBROW_CLASS}>Inventory · Analytics &amp; Visualizations</p>
            <h1 className={PAGE_TITLE_CLASS}>Inventory Analytics</h1>
            <p className={PAGE_SUBTITLE_CLASS}>
              Stock value, quantities by warehouse and stock movements, aggregated on the server.
            </p>
          </div>

          <DashboardActionGroup count={2}>
            <Button asChild variant="outline" size="sm" className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <Link href="/inventory/dashboard">
                <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
                Back to Dashboard
              </Link>
            </Button>
            <Button onClick={refresh} variant="outline" size="sm" className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <RefreshCw className="h-3.5 w-3.5 shrink-0" />
              Refresh
            </Button>
          </DashboardActionGroup>
        </div>

        {status === 'authenticated' && <InventoryCharts key={reloadKey} />}
      </div>
    </DashboardLayout>
  );
}
