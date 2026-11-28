"use client";

import { useEffect, useState, useCallback } from "react";
import { cachedFetch } from "@/lib/api/cachedFetch";
import { useSession, signOut } from "next-auth/react";
import { useRouter } from "next/navigation";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { inventorySidebarConfig } from "@/config/sidebar/inventory";
import {
  Package,
  AlertCircle,
  Warehouse,
  ArrowRight,
  Boxes,
  Truck,
  Factory,
} from "lucide-react";
import {
  StatsRowSkeleton,
  FullPageLoadingSkeleton,
} from "@/components/ui/loading-skeletons";
import { StatCard as FinanceStatCard } from "@/components/finance/StatCard";

interface InventorySummary {
  totalItems: {
    current: number;
    change: number;
  };
  totalValue: {
    current: number;
    change: number;
  };
  lowStock: {
    current: number;
    change: number;
  };
  operations: {
    receipts: number;
    deliveries: number;
    manufacturing: number;
  };
}

export default function InventorySummaryPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState("");
  const [summary, setSummary] = useState<InventorySummary | null>(null);

  useEffect(() => {
    if (status === "authenticated") {
      if (
        session?.user?.role !== "inventory" &&
        session?.user?.role !== "admin"
      ) {
        router.push("/auth/inventory");
      }
    }
  }, [status, router, session]);

  const fetchSummary = useCallback(async () => {
    try {
      setIsLoading(true);
      const res = await cachedFetch("/api/inventory/summary");
      if (!res.ok) throw new Error("Failed to fetch summary");
      const data = await res.json();
      setSummary(data.summary);
      setError("");
    } catch (err) {
      console.error("Error fetching summary:", err);
      setError("Failed to load inventory summary");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (status === "authenticated") {
      fetchSummary();
    }
  }, [status, fetchSummary]);

  const formatCurrency = (amount?: number) => {
    const value = typeof amount === "number" && !isNaN(amount) ? amount : 0;
    return `₹${value.toLocaleString("en-IN")}`;
  };

  if (status === "loading" || status === "unauthenticated") {
    return <FullPageLoadingSkeleton />;
  }

  return (
    <DashboardLayout
      sidebarSections={inventorySidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Inventory Dashboard"
      pageName="Inventory Summary"
      breadcrumbs={[
        { label: "Dashboard", href: "/inventory/dashboard" },
        { label: "Summary" },
      ]}
      userName={session?.user?.name || ""}
      userEmail={session?.user?.email || ""}
      userRole={session?.user?.role}
      onSignOut={() => signOut({ callbackUrl: "/auth/inventory" })}
      onRefresh={fetchSummary}
      profilePath="/inventory/profile"
    >
      <div className="space-y-8 font-mono min-w-0 max-w-full">
        {/* Header Section (UI Kit Pattern) */}
        <div className="flex flex-col gap-4 border-b border-border pb-6 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="font-mono text-[11px] uppercase text-muted-foreground">Inventory · Overview</p>
            <h1 className="mt-1 font-sans text-3xl tracking-[-0.05em] text-foreground">
              Inventory Summary
            </h1>
            <p className="mt-1 font-mono text-sm text-muted-foreground">
              Real-time stock valuation, catalog volume, and warehouse operations.
            </p>
          </div>
        </div>

        {error && (
          <div className="border border-(--negative)/40 bg-card p-4 font-mono text-sm text-(--negative-text)">
            {error}
          </div>
        )}

        {isLoading ? (
          <StatsRowSkeleton count={3} />
        ) : summary ? (
          <>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <FinanceStatCard
                title="Total Items"
                value={summary.totalItems?.current.toLocaleString()}
                icon={Boxes}
                subtitle="Products in inventory"
                accentColor="primary"
              />

              <FinanceStatCard
                title="Inventory Valuation"
                value={formatCurrency(summary.totalValue?.current)}
                icon={Warehouse}
                subtitle="Based on standard cost"
                accentColor="success"
              />

              <FinanceStatCard
                title="Low Stock SKUs"
                value={summary.lowStock?.current}
                icon={AlertCircle}
                subtitle="Below reorder threshold"
                accentColor={summary.lowStock?.current > 0 ? "destructive" : "muted"}
              />
            </div>

            {/* Operations Metrics */}
            <div className="space-y-4 pt-2">
              <div className="border-b border-border pb-2">
                <h2 className="font-sans text-xl tracking-[-0.05em] text-foreground">
                  Warehouse Operations
                </h2>
                <p className="font-mono text-xs text-muted-foreground mt-0.5">
                  Goods intake, customer dispatch dispatches, and work order assembly queues.
                </p>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div
                  onClick={() => router.push("/inventory/operations/receipts")}
                  className="cursor-pointer border border-border bg-card p-5 transition-colors hover:bg-muted/40"
                >
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">Receipts (GRN)</p>
                      <p className="font-sans text-2xl font-medium tracking-tight mt-1 text-foreground">
                        {summary.operations?.receipts ?? 0}
                      </p>
                      <p className="font-mono text-xs text-muted-foreground mt-1">Awaiting processing</p>
                    </div>
                    <ArrowRight className="h-4 w-4 text-muted-foreground" />
                  </div>
                </div>

                <div
                  onClick={() => router.push("/inventory/operations/deliveries")}
                  className="cursor-pointer border border-border bg-card p-5 transition-colors hover:bg-muted/40"
                >
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">Deliveries</p>
                      <p className="font-sans text-2xl font-medium tracking-tight mt-1 text-foreground">
                        {summary.operations?.deliveries ?? 0}
                      </p>
                      <p className="font-mono text-xs text-muted-foreground mt-1">Ready for dispatch</p>
                    </div>
                    <ArrowRight className="h-4 w-4 text-muted-foreground" />
                  </div>
                </div>

                <div
                  onClick={() => router.push("/inventory/operations/manufacturing")}
                  className="cursor-pointer border border-border bg-card p-5 transition-colors hover:bg-muted/40"
                >
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">Manufacturing</p>
                      <p className="font-sans text-2xl font-medium tracking-tight mt-1 text-foreground">
                        {summary.operations?.manufacturing ?? 0}
                      </p>
                      <p className="font-mono text-xs text-muted-foreground mt-1">Orders in production</p>
                    </div>
                    <ArrowRight className="h-4 w-4 text-muted-foreground" />
                  </div>
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="text-center py-12 font-mono text-xs text-muted-foreground">
            No inventory data available
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
