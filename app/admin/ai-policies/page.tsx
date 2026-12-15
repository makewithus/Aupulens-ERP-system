"use client";

import { useCallback, useEffect, useState } from "react";
import { useSession, signOut } from "next-auth/react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { adminSidebarConfig } from "@/config/sidebar/admin";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { ShieldCheck, PauseCircle, PlayCircle, RefreshCw } from "lucide-react";
import { AI_WORKFLOW_LABELS } from "@/lib/aiRuntime/workflows/catalog";
import { toast } from "sonner";

interface AgentPolicyItem {
  id: string;
  label: string;
  module: string;
  workflows?: string[];
  ceiling: string;
  defaultAutonomy: string;
  tier: string;
  autonomy?: {
    level?: string;
    enabled?: boolean;
    paused?: boolean;
    pausedReason?: string;
    valueCapMinor?: number;
    blockedByWorkflow?: string;
    killSwitch?: boolean;
  };
}

export default function AiPoliciesPage() {
  const { data: session } = useSession();
  const [agents, setAgents] = useState<AgentPolicyItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setLoading(true);
      const res = await fetch("/api/v2/agents", { cache: "no-store" });
      if (!res.ok) return;
      const json = await res.json();
      setAgents(json.agents ?? []);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const toggleEnabled = async (a: AgentPolicyItem) => {
    try {
      setBusyId(a.id);
      const nextEnabled = !a.autonomy?.enabled;
      const res = await fetch(`/api/v2/ai/policies/${encodeURIComponent(a.id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || "Failed to update policy");
      toast.success(`${a.label} ${nextEnabled ? "enabled" : "set to checkpoint-only"}.`);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update policy");
    } finally {
      setBusyId(null);
    }
  };

  const resumePaused = async (a: AgentPolicyItem) => {
    try {
      setBusyId(a.id);
      const res = await fetch(`/api/v2/ai/policies/${encodeURIComponent(a.id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paused: false }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || "Failed to resume agent");
      toast.success(`${a.label} circuit breaker reset cleanly.`);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to resume agent");
    } finally {
      setBusyId(null);
    }
  };

  const visible = agents.filter((a) => {
    const q = filter.trim().toLowerCase();
    if (!q) return true;
    return (
      a.id.toLowerCase().includes(q) ||
      a.label.toLowerCase().includes(q) ||
      a.module.toLowerCase().includes(q) ||
      (a.workflows ?? []).some((w) => w.toLowerCase().includes(q))
    );
  });

  return (
    <DashboardLayout
      sidebarSections={adminSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="AI Policies"
      pageName="AI Policies"
      breadcrumbs={[{ label: "Admin", href: "/admin/dashboard" }, { label: "AI Policies" }]}
      userName={session?.user?.name ?? "Admin"}
      userEmail={session?.user?.email ?? ""}
      userRole={(session?.user?.role as string) || "admin"}
      onSignOut={() => signOut({ callbackUrl: "/" })}
      onRefresh={load}
    >
      <div className="space-y-5 p-4 sm:p-6 lg:p-8 font-sans">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
              PLT-10 / PLT-14 / AC-UPG-008 Governance
            </p>
            <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2 mt-1">
              <ShieldCheck className="h-5 w-5 text-primary" />
              Agent Policies & Sensitive Floors
            </h1>
            <p className="text-sm text-muted-foreground mt-1">
              Server-enforced autonomy ceilings (strictest-wins across agent + linked AI-xx policies). Statutory tax filings remain human-only.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
            <Input
              id="ai-policy-filter"
              name="filter"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter agent, module, or AI-xx..."
              aria-label="Filter agent policies"
              className="rounded-none h-9 flex-1 min-w-0 sm:flex-initial sm:w-64 text-xs"
            />
            <Button
              variant="outline"
              size="sm"
              onClick={() => void load()}
              disabled={loading}
              className="rounded-none h-9 font-mono text-xs cursor-pointer shrink-0"
            >
              <RefreshCw className={`h-3.5 w-3.5 mr-1.5 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {visible.map((a) => {
            const isHumanLocked = a.defaultAutonomy === "never_autonomous";
            const capRupees =
              typeof a.autonomy?.valueCapMinor === "number"
                ? `₹${(a.autonomy.valueCapMinor / 100).toLocaleString("en-IN")}`
                : "Default";
            return (
              <Card key={a.id} className="rounded-none border border-border bg-card shadow-none">
                <CardHeader className="pb-2 flex flex-row items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <CardTitle className="text-sm font-semibold">{a.label}</CardTitle>
                      <Badge variant="outline" className="rounded-none font-mono text-[10px] uppercase">
                        {a.module}
                      </Badge>
                    </div>
                    <p className="font-mono text-[11px] text-muted-foreground mt-0.5">
                      {a.id} · Tier: {a.tier} · Effective: {a.autonomy?.level ?? a.defaultAutonomy} · Cap: {capRupees}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {isHumanLocked ? (
                      <Badge className="rounded-none bg-red-500/15 text-red-500 border border-red-500/30 font-mono text-[10px]">
                        HUMAN ONLY
                      </Badge>
                    ) : a.autonomy?.paused ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busyId === a.id}
                        onClick={() => void resumePaused(a)}
                        className="rounded-none h-7 text-[11px] font-mono cursor-pointer"
                      >
                        <PlayCircle className="h-3 w-3 mr-1" />
                        Resume
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant={a.autonomy?.enabled ? "default" : "outline"}
                        disabled={busyId === a.id}
                        onClick={() => void toggleEnabled(a)}
                        className="rounded-none h-7 text-[11px] font-mono cursor-pointer"
                      >
                        {a.autonomy?.enabled ? (
                          <>
                            <PauseCircle className="h-3 w-3 mr-1" />
                            Enabled
                          </>
                        ) : (
                          "Enable Opt-in"
                        )}
                      </Button>
                    )}
                  </div>
                </CardHeader>
                <CardContent className="text-xs text-muted-foreground space-y-1.5">
                  <p>{a.ceiling}</p>
                  {a.autonomy?.pausedReason && (
                    <p className="text-amber-500 font-mono">Circuit breaker: {a.autonomy.pausedReason}</p>
                  )}
                  {(a.workflows ?? []).length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-1">
                      {a.workflows!.map((wf) => (
                        <Badge key={wf} variant="outline" className="rounded-none font-mono text-[10px]">
                          {wf}
                          {AI_WORKFLOW_LABELS[wf] ? ` · ${AI_WORKFLOW_LABELS[wf]}` : ""}
                        </Badge>
                      ))}
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      </div>
    </DashboardLayout>
  );
}

