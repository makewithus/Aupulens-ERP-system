"use client";

import { useEffect } from "react";
import { useSession, signOut } from "next-auth/react";
import { useRouter } from "next/navigation";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { inventorySidebarConfig } from "@/config/sidebar/inventory";
import {
  StatsRowSkeleton,
  TableSkeleton,
} from "@/components/ui/loading-skeletons";
import { Card, CardContent, CardHeader } from "@/components/ui/card";

export default function InventoryPage() {
  const { data: session, status } = useSession();
  const router = useRouter();

  useEffect(() => {
    if (status === "authenticated") {
      if (
        session?.user?.role === "inventory" ||
        session?.user?.role === "admin"
      ) {
        // Redirect to executive Dashboard
        router.push("/inventory/dashboard");
      } else {
        router.push("/auth/inventory");
      }
    }
  }, [status, router, session]);

  // Skeleton UI that matches /inventory/summary
  return (
    <DashboardLayout
      sidebarSections={inventorySidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Inventory Dashboard"
      pageName="Inventory"
      breadcrumbs={[{ label: "Dashboard", href: "/inventory/dashboard" }]}
      userName={session?.user?.name || "User"}
      userEmail={session?.user?.email || ""}
      userRole={session?.user?.role || "inventory"}
      onSignOut={() => signOut({ callbackUrl: "/auth/inventory" })}
    >
      <div className="p-4 sm:p-6 lg:p-8 space-y-6 min-w-0 max-w-full">
        <div>
          <div className="h-9 w-48 sm:w-72 bg-muted animate-pulse rounded mb-2" />
          <div className="h-5 w-64 sm:w-96 bg-muted animate-pulse rounded max-w-full" />
        </div>
        <StatsRowSkeleton count={4} />
        <Card>
          <CardHeader>
            <div className="h-6 w-48 bg-muted animate-pulse rounded" />
          </CardHeader>
          <CardContent>
            <TableSkeleton rows={5} columns={3} />
          </CardContent>
        </Card>
      </div>
    </DashboardLayout>
  );
}
