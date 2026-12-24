"use client";

import { useEffect, useState } from "react";
import { signOut, useSession } from "next-auth/react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { manufacturingSidebarConfig } from "@/config/sidebar/manufacturing";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import Link from "next/link";

export default function LogisticsWorkspacePage() {
  const { data: session } = useSession();
  const [shipments, setShipments] = useState<any[]>([]);
  const [customs, setCustoms] = useState<any[]>([]);
  const [migration, setMigration] = useState<any>(null);

  useEffect(() => {
    Promise.all([
      fetch("/api/v2/logistics/shipments").then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch("/api/v2/logistics/customs").then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch("/api/v2/logistics/migration").then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]).then(([s, c, m]) => {
      if (s?.items) setShipments(s.items);
      if (c?.items) setCustoms(c.items);
      if (m?.report) setMigration(m.report);
    });
  }, []);

  return (
    <DashboardLayout
      sidebarSections={manufacturingSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Logistics"
      pageName="Logistics & Trade Compliance"
      breadcrumbs={[{ label: "Logistics & Customs" }]}
      userName={session?.user?.name || "User"}
      userEmail={session?.user?.email || ""}
      userRole={(session?.user as any)?.role || "inventory"}
      onSignOut={() => signOut({ callbackUrl: "/auth" })}
    >
      <div className="p-6 space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">Logistics &amp; Customs</h1>
            <p className="text-sm text-muted-foreground">
              Carrier shipments, real transit telemetry, customs duty assessments, and e-way bill checks.
            </p>
          </div>
          <Badge variant="outline">
            {migration?.steps?.lm4_logisticsEnabled ? "Carveout Active" : "Legacy Manufacturing View Active"}
          </Badge>
        </div>

        <div className="grid gap-4 md:grid-cols-3">
          <Card>
            <CardHeader><CardTitle className="text-sm">Shipments Tracked</CardTitle></CardHeader>
            <CardContent className="text-2xl font-semibold">{shipments.length}</CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle className="text-sm">Customs Entries</CardTitle></CardHeader>
            <CardContent className="text-2xl font-semibold">{customs.length}</CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle className="text-sm">Legacy Pending Migration</CardTitle></CardHeader>
            <CardContent className="text-sm text-muted-foreground">
              Shipments: {migration?.steps?.lm2_shipmentsMigrated ?? 0}, Customs: {migration?.steps?.lm3_customsEntriesMigrated ?? 0}
            </CardContent>
          </Card>
        </div>

        <Card>
          <CardHeader><CardTitle className="text-base">Recent Logistics Shipments</CardTitle></CardHeader>
          <CardContent className="space-y-2 text-sm">
            {shipments.length === 0 ? (
              <p className="text-muted-foreground">
                No v2 logistics shipments yet. Existing screens remain available in{" "}
                <Link href="/manufacturing/shipments" className="underline">Manufacturing Shipments</Link>.
              </p>
            ) : (
              shipments.slice(0, 10).map((s) => (
                <div key={s._id} className="flex items-center justify-between border-b border-border/50 pb-2">
                  <span>{s.shipmentNumber} — {s.origin} → {s.destination}</span>
                  <span className="font-mono text-xs">
                    {s.state} {s.computedTransitHours !== null && s.computedTransitHours !== undefined ? `(${s.computedTransitHours}h)` : "(no transit data)"}
                  </span>
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </div>
    </DashboardLayout>
  );
}

