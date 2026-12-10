'use client';

import { useEffect, useState } from "react";
import { Target } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cachedFetch } from "@/lib/api/cachedFetch";
import { formatMoney } from "@/lib/format/money";

/**
 * CH-11 (PRD §63.6): the executive page calls the CRM APIs instead of rendering a timed mock
 * (forecast, coverage, "retention 94%", "governance 88"). Missing figures show "--".
 */
export default function ExecutiveCommandCenter() {
  const [pipe, setPipe] = useState<any>(null);
  const [exp, setExp] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const get = (url: string) => cachedFetch(url).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    Promise.all([get("/api/crm/pipeline/analytics"), get("/api/crm/expansion")]).then(([p, e]) => {
      if (p?.success) setPipe(p.data);
      if (e?.success) setExp(e.data);
      if (!p?.success && !e?.success) setError("Couldn't load executive figures. Try refreshing.");
      setLoading(false);
    });
  }, []);

  const won = Number(pipe?.wonDeals ?? 0);
  const lost = Number(pipe?.lostDeals ?? 0);
  const winRate = won + lost > 0 ? Math.round((won / (won + lost)) * 1000) / 10 : null;
  const renewal: number | null = exp?.summary?.renewalSuccessRate ?? null;
  const rupees = (v: unknown) => (typeof v === "number" ? `₹${formatMoney(v, { style: "axis" })}` : "--");

  const tiles: Array<[string, string, string]> = [
    ["Open Pipeline Value", rupees(pipe?.totalPipelineValue), "Open opportunities"],
    ["Win Rate", winRate === null ? "--" : `${winRate}%`, won + lost > 0 ? `${won} won, ${lost} lost` : "No closed deals yet"],
    ["Renewal Rate", renewal === null ? "--" : `${renewal}%`, renewal === null ? "No renewals or expiries yet" : "Renewed ÷ (renewed + expired)"],
    ["Renewals At Risk", rupees(exp?.summary?.atRiskRenewalValue), "Renewal value flagged at risk"],
  ];

  return (
    <div className="p-6 space-y-6 max-w-7xl mx-auto">
      <div>
        <h1 className="font-sans text-3xl sm:text-4xl font-normal leading-tight tracking-[-0.04em] text-foreground flex items-center gap-2">
          <Target className="w-8 h-8 text-blue-500" /> Executive Command Center
        </h1>
        <p className="text-muted-foreground mt-1">Pipeline, win rate and renewals from your CRM records.</p>
      </div>

      {error && <p role="alert" className="font-mono text-sm text-(--negative-text)">{error}</p>}

      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        {tiles.map(([title, value, note]) => (
          <Card key={title} className="bg-card border-border">
            <CardHeader className="pb-2"><CardTitle className="text-sm font-medium text-muted-foreground">{title}</CardTitle></CardHeader>
            <CardContent>
              <div className="text-2xl font-sans tabular-nums">{loading ? "…" : value}</div>
              <p className="text-xs text-muted-foreground mt-1">{note}</p>
            </CardContent>
          </Card>
        ))}
      </div>
    </div>
  );
}
