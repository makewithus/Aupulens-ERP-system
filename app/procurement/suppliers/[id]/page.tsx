"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { signOut, useSession } from "next-auth/react";
import { ArrowLeft, Award, Clock, ShieldCheck, Wallet } from "lucide-react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { StatCard } from "@/components/admin/StatCard";

/**
 * PRC-06: Supplier 360 Scorecard (spend, OTIF, quality rejects, lead time, open POs, MSME dues).
 */
export default function SupplierScorecardPage() {
  const { data: session } = useSession();
  const params = useParams<{ id: string }>();
  const partyId = String(params?.id || "");
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!partyId) return;
    let active = true;
    fetch(`/api/v2/purchase/suppliers/${partyId}/scorecard`, { cache: "no-store" })
      .then(async (r) => {
        const body = await r.json().catch(() => ({}));
        if (!active) return;
        if (!r.ok) setError(body.error || "Failed to load supplier scorecard");
        else setData(body.scorecard);
      })
      .catch(() => { if (active) setError("Network error loading scorecard"); });
    return () => { active = false; };
  }, [partyId]);

  const spendInr = ((data?.scorecard?.totalSpendMinor || 0) / 100).toLocaleString("en-IN", { style: "currency", currency: "INR" });

  return (
    <DashboardLayout
      sidebarSections={financeSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Procurement · Supplier 360"
      pageName="Supplier 360"
      breadcrumbs={[{ label: "Procurement", href: "/procurement" }, { label: "Supplier 360" }]}
      userName={session?.user?.name || "Buyer"}
      userEmail={session?.user?.email || ""}
      userRole={(session?.user as any)?.role || "procurement"}
      onSignOut={() => signOut({ callbackUrl: "/auth" })}
    >
      <div className="p-4 sm:p-6 lg:p-8 space-y-6 font-mono min-w-0 max-w-full">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-border pb-4">
          <div>
            <Link href="/procurement" className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground mb-2">
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" /> Back to Buy Workspace
            </Link>
            <h1 className="font-sans text-3xl font-normal tracking-tight text-foreground">{data?.name || "Supplier 360"}</h1>
            {data?.gstin ? <p className="text-xs text-muted-foreground">GSTIN: {data.gstin}</p> : null}
          </div>
          {data?.msme?.category ? (
            <span className="border border-emerald-500/30 bg-emerald-500/10 text-emerald-500 px-3 py-1 text-xs uppercase">
              MSME ({data.msme.category}) · {data.msme.udyam}
            </span>
          ) : null}
        </div>

        {error ? (
          <div className="border border-destructive/40 bg-destructive/10 p-4 text-xs text-destructive">{error}</div>
        ) : data ? (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <StatCard title="OTIF Score" value={`${data.scorecard.otifPct}%`} icon={Award} iconTone="success" />
              <StatCard title="Total Spend" value={spendInr} icon={Wallet} iconTone="info" />
              <StatCard title="Avg Lead Time" value={`${data.scorecard.avgLeadTimeDays}d`} icon={Clock} iconTone="muted" />
              <StatCard title="Quality Reject %" value={`${data.scorecard.rejectPct}%`} icon={ShieldCheck} iconTone={data.scorecard.rejectPct > 5 ? "warning" : "success"} />
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <section className="border border-border bg-card p-4 space-y-2 text-xs">
                <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Open Purchase Orders ({data.openPos?.length || 0})</p>
                {(data.openPos || []).length === 0 ? (
                  <p className="text-muted-foreground py-2">No open POs.</p>
                ) : data.openPos.map((p: any) => (
                  <div key={p._id} className="flex justify-between border-b border-border/50 py-1.5 last:border-b-0">
                    <span className="text-foreground">{p.name}</span>
                    <span className="uppercase text-muted-foreground">{p.status} · ₹{Number(p.amountTotal || 0).toLocaleString("en-IN")}</span>
                  </div>
                ))}
              </section>

              <section className="border border-border bg-card p-4 space-y-2 text-xs">
                <p className="text-[11px] uppercase tracking-wider text-muted-foreground">MSME Due Dates ({data.msmeDues?.length || 0})</p>
                {(data.msmeDues || []).length === 0 ? (
                  <p className="text-muted-foreground py-2">No pending MSME statutory dues.</p>
                ) : data.msmeDues.map((d: any) => (
                  <div key={d.billId} className="flex justify-between border-b border-border/50 py-1.5 last:border-b-0">
                    <span>{d.billNumber}</span>
                    <span className={d.overdue ? "text-destructive" : "text-muted-foreground"}>
                      Due {new Date(d.statutoryDueDate).toLocaleDateString("en-IN")}
                    </span>
                  </div>
                ))}
              </section>
            </div>
          </>
        ) : (
          <p className="text-xs text-muted-foreground">Loading scorecard...</p>
        )}
      </div>
    </DashboardLayout>
  );
}

