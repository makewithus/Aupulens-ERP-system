"use client";

import React from "react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { DemoFinanceHome } from "@/components/demo/DemoFinanceHome";

export function DemoFinancePageClient() {
  return (
    <DashboardLayout
      sidebarConfig={financeSidebarConfig}
      dashboardTitle="Finance · Demo"
      pageName="Finance Control Tower"
      companyName="Kaveri Precision"
    >
      <DemoFinanceHome />
    </DashboardLayout>
  );
}

