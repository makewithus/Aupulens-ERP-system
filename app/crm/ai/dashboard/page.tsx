'use client';

import { useState, useEffect } from "react";
import { Sparkles, AlertTriangle, TrendingUp, UserX, Database, Crosshair } from "lucide-react";
import { StatCard, type StatCardIconTone } from "@/components/admin/StatCard";
import {
  PAGE_EYEBROW_CLASS,
  PAGE_SUBTITLE_CLASS,
  PAGE_TITLE_CLASS,
} from "@/components/dashboard/DashboardActionGroup";

function AIWidget({
  title,
  value,
  sub,
  icon,
  iconTone = "purple",
  alert = false,
}: {
  title: string;
  value: React.ReactNode;
  sub?: string;
  icon: any;
  iconTone?: StatCardIconTone;
  alert?: boolean;
}) {
  return (
    <StatCard
      title={title}
      value={value}
      subtitle={sub}
      icon={icon}
      iconTone={alert ? "destructive" : iconTone}
    />
  );
}

function formatCurrency(n: number) {
  return '₹' + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 });
}

export default function AIDashboard() {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch("/api/crm/ai/dashboard")
      .then((res) => res.json())
      .then((d) => {
        if (d.success) setData(d.data);
        setLoading(false);
      });
  }, []);

  return (
    <div className="space-y-6 max-w-7xl mx-auto">
      <div className="border-b border-border pb-6">
        <p className={PAGE_EYEBROW_CLASS}>CRM · Lens AI Intelligence</p>
        <h1 className={`${PAGE_TITLE_CLASS} flex items-center gap-2.5`}>
          <Sparkles className="w-7 h-7 text-indigo-400 shrink-0" />
          AI Control Center
        </h1>
        <p className={PAGE_SUBTITLE_CLASS}>High-level predictive analytics and system intelligence overview.</p>
      </div>

      {loading ? (
        <div className="text-muted-foreground text-sm">Loading live analytics…</div>
      ) : !data ? (
        <div className="text-muted-foreground text-sm">Could not load analytics.</div>
      ) : (
        <>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 items-stretch">
            <AIWidget
              title="At-Risk Deals"
              value={data.atRiskDeals.count}
              sub={`${formatCurrency(data.atRiskDeals.pipelineValue)} Pipeline Risk`}
              icon={AlertTriangle}
              iconTone="warning"
              alert={data.atRiskDeals.count > 0}
            />
            <AIWidget
              title="High Churn Accounts"
              value={data.highChurnAccounts.count}
              sub={data.highChurnAccounts.count > 0 ? "Immediate attention needed" : "No accounts flagged"}
              icon={UserX}
              iconTone="muted"
              alert={data.highChurnAccounts.count > 0}
            />
            <AIWidget
              title="Forecast Confidence"
              value={`${data.forecast.confidencePercent}%`}
              sub={`${formatCurrency(data.forecast.weightedPipeline)} weighted of ${formatCurrency(data.forecast.totalPipeline)} open pipeline`}
              icon={TrendingUp}
              iconTone="success"
            />
            <AIWidget
              title="Data Health"
              value={`${data.dataHealth.healthPercent}%`}
              sub={`${data.dataHealth.missingFieldCount} Missing Key Fields across ${data.dataHealth.totalRecords} leads`}
              icon={Database}
              iconTone="info"
            />
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="bg-card border border-border rounded-lg p-5">
              <div className="flex items-center gap-2 mb-3">
                <Crosshair className="w-4 h-4 text-muted-foreground" />
                <p className="text-foreground text-sm font-semibold">Lead Quality (Last 30 Days)</p>
              </div>
              {data.leadQuality.avgScoreLast30Days === null ? (
                <p className="text-muted-foreground text-sm">No leads created in the last 30 days.</p>
              ) : (
                <>
                  <div className="text-3xl font-bold font-sans tabular-nums">{data.leadQuality.avgScoreLast30Days}</div>
                  <p className="text-xs text-muted-foreground mt-2">
                    Average lead score across {data.leadQuality.sampleSize} lead{data.leadQuality.sampleSize === 1 ? "" : "s"}
                  </p>
                </>
              )}
            </div>
            <div className="bg-card border border-border rounded-lg p-5">
              <div className="flex items-center gap-2 mb-3">
                <Sparkles className="w-4 h-4 text-muted-foreground" />
                <p className="text-foreground text-sm font-semibold">Top Recommendations</p>
              </div>
              {data.topRecommendations.length === 0 ? (
                <p className="text-muted-foreground text-sm">No active recommendations. System is optimal.</p>
              ) : (
                <div className="space-y-2">
                  {data.topRecommendations.map((r: any) => (
                    <div key={r._id} className="text-xs bg-accent/50 rounded px-3 py-2">
                      <div className="font-semibold text-foreground">{r.title}</div>
                      <div className="text-muted-foreground mt-0.5">{r.entityType} · {r.confidence}% confidence</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
