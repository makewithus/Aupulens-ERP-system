"use client";

import { useState } from "react";
import { useSession, signOut } from "next-auth/react";
import Link from "next/link";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { Button } from "@/components/ui/button";
import { DashboardActionGroup, DASHBOARD_ACTION_BUTTON_CLASS, PAGE_EYEBROW_CLASS, PAGE_SUBTITLE_CLASS, PAGE_TITLE_CLASS } from "@/components/dashboard/DashboardActionGroup";
import { RefreshCw, ArrowLeft } from "lucide-react";
import { FinanceAnalyticsCharts } from "@/components/finance/charts/FinanceCharts";

/**
 * CH-06 (PRD §63.6): Finance analytics on the metrics layer. Revenue and expenses are grouped, never
 * stacked (CHD-08); the "Financial Inflow" explorer that mixed inflow and net is gone (CHD-09).
 */
export default function FinanceAnalyticsPage() {
  const { data: session } = useSession();
  const [version, setVersion] = useState(0);
  const refresh = () => setVersion((v) => v + 1);

  return (
    <DashboardLayout
      sidebarSections={financeSidebarConfig}
      dashboardTitle="Finance"
      pageName="Financial Analytics"
      breadcrumbs={[
        { label: "Finance", href: "/finance/summary" },
        { label: "Analytics & Visualizations" },
      ]}
      userName={session?.user?.name || "Finance Admin"}
      userEmail={session?.user?.email || ""}
      userRole={session?.user?.role}
      onSignOut={() => signOut({ callbackUrl: "/auth/finance" })}
      onRefresh={refresh}
      profilePath="/finance/profile"
    >
      <div className="space-y-8 font-mono min-w-0 max-w-full">
        <div className="flex flex-col gap-4 border-b border-border pb-6 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0 max-w-2xl">
            <p className={PAGE_EYEBROW_CLASS}>Finance · Analytics &amp; Visualizations</p>
            <h1 className={PAGE_TITLE_CLASS}>Financial Analytics</h1>
            <p className={PAGE_SUBTITLE_CLASS}>
              Posted figures that equal the P&amp;L, balance sheet and cash flow statement for the same period.
            </p>
          </div>

          <DashboardActionGroup count={2}>
            <Button asChild variant="outline" size="sm" className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <Link href="/finance/summary">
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

        <FinanceAnalyticsCharts key={version} />
      </div>
    </DashboardLayout>
  );
}
