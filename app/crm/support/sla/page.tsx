'use client';

import { useEffect, useState } from "react";
import { Clock, AlertOctagon } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cachedFetch } from "@/lib/api/cachedFetch";

type Kpi = { slaBreaches: number; breachedOpenCases: number; avgResTime: string; slaTrackedCases?: number };

/** CH-11 (PRD §63.6): SLA figures computed from case records (/api/crm/cases/kpi); "--" when there are none. */
export default function SLACommandCenter() {
  const [kpi, setKpi] = useState<Kpi | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    cachedFetch("/api/crm/cases/kpi")
      .then(async (res) => {
        const json = res.ok ? await res.json() : null;
        if (json?.success) setKpi(json.data);
        else setError("Couldn't load SLA figures. Try refreshing.");
      })
      .catch(() => setError("Couldn't load SLA figures. Try refreshing."));
  }, []);

  const tracked = kpi?.slaTrackedCases ?? 0;
  const compliance = kpi && tracked > 0 ? Math.max(0, Math.round(((tracked - kpi.slaBreaches) / tracked) * 1000) / 10) : null;
  const value = (v: string | number | null | undefined) => (kpi === null || v === null || v === undefined || v === "N/A" ? "--" : v);

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      <div>
        <h1 className="font-sans text-3xl sm:text-4xl font-normal leading-tight tracking-[-0.04em] text-foreground flex items-center gap-2">
          <Clock className="w-8 h-8 text-orange-500" /> SLA Command Center
        </h1>
        <p className="text-muted-foreground mt-1">Case compliance, average resolution time and active breaches, from your case records.</p>
      </div>

      {error && <p role="alert" className="font-mono text-sm text-(--negative-text)">{error}</p>}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <Card className="bg-card border-border">
          <CardHeader className="pb-2"><CardTitle className="text-sm font-medium text-muted-foreground">SLA Compliance</CardTitle></CardHeader>
          <CardContent>
            <div className="text-3xl font-bold font-sans tabular-nums">{compliance === null ? "--" : `${compliance}%`}</div>
            <p className="text-xs text-muted-foreground mt-1">{tracked > 0 ? `${tracked} case(s) with an SLA target` : "No cases with an SLA target yet"}</p>
          </CardContent>
        </Card>
        <Card className="bg-card border-border">
          <CardHeader className="pb-2"><CardTitle className="text-sm font-medium text-muted-foreground">Average Resolution Time</CardTitle></CardHeader>
          <CardContent>
            <div className="text-3xl font-bold font-sans tabular-nums">{value(kpi?.avgResTime)}</div>
            <p className="text-xs text-muted-foreground mt-1">Resolved and closed cases</p>
          </CardContent>
        </Card>
        <Card className="bg-card border-border">
          <CardHeader className="pb-2"><CardTitle className="text-sm font-medium text-muted-foreground flex items-center gap-1"><AlertOctagon className="w-4 h-4"/> Active Breaches</CardTitle></CardHeader>
          <CardContent>
            <div className="text-3xl font-bold font-sans tabular-nums">{value(kpi?.breachedOpenCases)}</div>
            <p className="text-xs text-muted-foreground mt-1">Open cases past their SLA</p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
