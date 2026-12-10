'use client';

import { useState } from 'react';
import { useSession, signOut } from 'next-auth/react';
import Link from 'next/link';
import { DashboardLayout } from '@/components/dashboard/DashboardLayout';
import { salesSidebarConfig } from '@/config/sidebar/sales';
import { Button } from '@/components/ui/button';
import { DashboardActionGroup, DASHBOARD_ACTION_BUTTON_CLASS, PAGE_EYEBROW_CLASS, PAGE_SUBTITLE_CLASS, PAGE_TITLE_CLASS } from '@/components/dashboard/DashboardActionGroup';
import { ArrowLeft, RefreshCw } from 'lucide-react';
import dynamic from 'next/dynamic';

const SalesCharts = dynamic(() => import('@/components/sales/SalesCharts').then((m) => m.SalesCharts), { ssr: false });

export default function SalesVisualizationPage() {
  const { data: session } = useSession();
  const [reloadKey, setReloadKey] = useState(0);
  const fetchData = () => setReloadKey((k) => k + 1);

  return (
    <DashboardLayout
      sidebarSections={salesSidebarConfig}
      dashboardTitle="Sales"
      pageName="Sales Analytics"
      breadcrumbs={[
        { label: 'Sales', href: '/sales/summary' },
        { label: 'Analytics & Visualizations' },
      ]}
      userName={session?.user?.name || 'Sales User'}
      userEmail={session?.user?.email || ''}
      userRole={session?.user?.role}
      onSignOut={() => signOut({ callbackUrl: '/auth/sales' })}
      onRefresh={fetchData}
      profilePath="/sales/profile"
    >
      <div className="space-y-8 font-mono min-w-0 max-w-full">
        {/* Header Toolbar (matching UI Kit page header pattern) */}
        <div className="flex flex-col gap-4 border-b border-border pb-6 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0 max-w-2xl">
            <p className={PAGE_EYEBROW_CLASS}>Sales · Analytics &amp; Visualizations</p>
            <h1 className={PAGE_TITLE_CLASS}>Sales Analytics</h1>
            <p className={PAGE_SUBTITLE_CLASS}>
              Bookings, invoiced amounts (ex-GST) and quote conversion.
            </p>
          </div>

          <DashboardActionGroup count={2}>
            <Button
              asChild
              variant="outline"
              size="sm"
              className={DASHBOARD_ACTION_BUTTON_CLASS}
            >
              <Link href="/sales/summary">
                <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
                Back to Dashboard
              </Link>
            </Button>
            <Button
              onClick={fetchData}
              variant="outline"
              size="sm"
              className={DASHBOARD_ACTION_BUTTON_CLASS}
            >
              <RefreshCw className="h-3.5 w-3.5 shrink-0" />
              Refresh
            </Button>
          </DashboardActionGroup>
        </div>

        {/* CH-08: one server batch (Bookings, Invoiced, quote conversion); no browser-side totals. */}
        <SalesCharts key={reloadKey} months={12} />
      </div>
    </DashboardLayout>
  );
}
