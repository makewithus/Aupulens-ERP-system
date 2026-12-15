"use client";

import { useCallback, useEffect, useState } from "react";
import { useSession, signOut } from "next-auth/react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import {
  DASHBOARD_ACTION_BUTTON_CLASS,
  DashboardActionGroup,
  PAGE_EYEBROW_CLASS,
  PAGE_SUBTITLE_CLASS,
  PAGE_TITLE_CLASS,
} from "@/components/dashboard/DashboardActionGroup";
import { adminSidebarConfig } from "@/config/sidebar/admin";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { salesSidebarConfig } from "@/config/sidebar/sales";
import { inventorySidebarConfig } from "@/config/sidebar/inventory";
import { manufacturingSidebarConfig } from "@/config/sidebar/manufacturing";
import { hrSidebarConfig } from "@/config/sidebar/hr";
import { crmSidebarConfig } from "@/config/sidebar/crm";
import { GoalTasksPanel } from "@/components/agents/GoalTasksPanel";
import { toast } from "sonner";
import { projectsSidebarConfig } from "@/config/sidebar/projects";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ProposalCard, type ProposalView } from "@/components/agents/ProposalCard";
import { ExplainButton } from "@/components/agents/ExplainButton";
import { alertBannerClass, cardSurfaceClass, dayLabel, money, selectClass } from "@/components/finance/statements/shared";
import { humanizeCloseDetail, humanizeCloseTitle } from "@/lib/finance/formatCloseText";
import { isBusinessOwnerL0Role } from "@/lib/finance/displayLabels";
import { businessDate } from "@/lib/accounting/reportDate";
import { getAgent } from "@/lib/agents/registry";
import { CheckCircle2, RefreshCw } from "lucide-react";

/**
 * PLT-10 (CM03 p. 14): the cross-module Inbox over attention items (GET /api/v2/attention).
 * Proposals are decided inline with the shared ProposalCard; other items can be snoozed or closed.
 */
const SIDEBAR: Record<string, any> = {
  finance: financeSidebarConfig, sales: salesSidebarConfig, inventory: inventorySidebarConfig,
  manufacturing: manufacturingSidebarConfig, hr: hrSidebarConfig, crm: crmSidebarConfig, project: projectsSidebarConfig,
};
const MODULES = ["finance", "sales", "inventory", "procurement", "manufacturing", "hr", "crm", "projects", "logistics", "platform"];
const formatModule = (m: string) => (m === "hr" || m === "crm" ? m.toUpperCase() : m[0].toUpperCase() + m.slice(1));
const KINDS: Array<[string, string]> = [["proposal", "Checkpoints"], ["exception", "Exceptions"], ["approval", "Approvals"], ["sla_breach", "SLA breaches"], ["anomaly", "Anomalies"]];
const STATES: Array<[string, string]> = [["open", "Open"], ["snoozed", "Snoozed"], ["done", "Done"]];
// Meaning colours from the brand palette: red = critical, yellow = warning, blue = information.
const SEVERITY_DOT: Record<string, string> = { critical: "bg-[#F56868]", warn: "bg-[#F1DF38]", info: "bg-[#6CADF5]" };

interface InboxItem {
  _id: string;
  kind: string;
  module: string;
  severity: string;
  what: string;
  why: string;
  workflowId: string;
  subject?: { type: string; id: string; label: string };
  amountMinor?: number;
  due?: string;
  createdAt: string;
  proposal: ProposalView | null;
}

export default function InboxPage() {
  const { data: session } = useSession();
  const role = (session?.user as any)?.role ?? "";
  const isL0Owner = isBusinessOwnerL0Role(role);
  const [module, setModule] = useState("");
  const [kind, setKind] = useState("");
  const [state, setState] = useState("open");
  const [items, setItems] = useState<InboxItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [rowError, setRowError] = useState<Record<string, string>>({});
  const [selectedProposalIds, setSelectedProposalIds] = useState<string[]>([]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [batchOpenedAt, setBatchOpenedAt] = useState<number>(() => Date.now());

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      // PLT-14 Today queue: checkpoints come ranked by value, then due date.
      const checkpoints = kind === "proposal";
      const qs = checkpoints
        ? new URLSearchParams({ status: state === "open" ? "pending" : state, ...(module ? { module } : {}) })
        : new URLSearchParams({ state, ...(module ? { module } : {}), ...(kind ? { kind } : {}) });
      const res = await fetch(checkpoints ? `/api/v2/checkpoints?${qs}` : `/api/v2/attention?${qs}`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
      setItems((checkpoints ? body.checkpoints : body.items) ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the inbox.");
    } finally {
      setLoading(false);
    }
  }, [module, kind, state]);

  useEffect(() => { load(); }, [load]);

  async function act(id: string, body: Record<string, unknown>) {
    setRowError((m) => ({ ...m, [id]: "" }));
    const res = await fetch(`/api/v2/attention/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!res.ok) {
      const b = await res.json().catch(() => ({}));
      setRowError((m) => ({ ...m, [id]: b.error ?? `Request failed (${res.status})` }));
      return;
    }
    setItems((list) => list.filter((i) => i._id !== id));
  }

  const toggleProposalSelect = (proposalId: string) => {
    setSelectedProposalIds((prev) => {
      if (prev.length === 0) setBatchOpenedAt(Date.now());
      return prev.includes(proposalId)
        ? prev.filter((id) => id !== proposalId)
        : [...prev, proposalId];
    });
  };

  const openProposalIds = items
    .map((i) => (i.proposal?.status === "proposed" ? String(i.proposal._id) : ""))
    .filter(Boolean);

  const runBulkDecide = async (decision: "approve" | "reject") => {
    if (selectedProposalIds.length === 0) return;
    try {
      setBulkBusy(true);
      const reviewMs = Math.max(10, Date.now() - batchOpenedAt);
      const res = await fetch("/api/v2/proposals/bulk-decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: selectedProposalIds, decision, reviewMs }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || "Bulk decide failed");
      if (json.rubberStampFlagged) {
        toast.warning(
          `Flagged rapid zero-edit bulk approval (EXP-HIL-003): ${json.succeeded} decided.`,
        );
      } else {
        toast.success(
          `Bulk ${decision}: ${json.succeeded}/${json.total} succeeded${json.failed ? `, ${json.failed} failed` : ""}.`,
        );
      }
      setSelectedProposalIds([]);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Bulk decide error");
    } finally {
      setBulkBusy(false);
    }
  };

  const tomorrow = () => new Date(Date.now() + 24 * 3600_000).toISOString();

  return (
    <DashboardLayout
      sidebarSections={SIDEBAR[role] ?? adminSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Inbox"
      pageName="Inbox"
      breadcrumbs={[{ label: "Inbox" }]}
      userName={session?.user?.name ?? "User"}
      userEmail={session?.user?.email ?? ""}
      userRole={role || "admin"}
      onSignOut={() => signOut({ callbackUrl: "/" })}
      onRefresh={load}
    >
      <div className="min-w-0 max-w-full space-y-5 p-4 sm:p-6 lg:p-8 font-sans">
        <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
          <div>
            <div className={PAGE_EYEBROW_CLASS}>Platform · Cross-Module Queue</div>
            <h1 className={PAGE_TITLE_CLASS}>Inbox</h1>
            <p className={PAGE_SUBTITLE_CLASS}>Proposals, exceptions, and approvals across modules assigned to you or your role.</p>
          </div>
          <DashboardActionGroup count={1}>
            <Button variant="outline" size="sm" onClick={load} disabled={loading} className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden /> Refresh
            </Button>
          </DashboardActionGroup>
        </div>

        <div className={`${cardSurfaceClass} p-3 flex flex-wrap items-center gap-3`}>
          <div role="tablist" aria-label="State" className="inline-flex border border-border bg-background p-0.5 gap-0.5">
            {STATES.map(([id, label]) => (
              <button
                key={id}
                role="tab"
                aria-selected={state === id}
                onClick={() => setState(id)}
                className={`px-3 py-1.5 font-mono text-xs uppercase transition-colors ${state === id ? "bg-foreground text-background font-medium" : "text-muted-foreground hover:text-foreground hover:bg-muted/50"}`}
              >
                {label}
              </button>
            ))}
          </div>
          <label className="sr-only" htmlFor="inbox-module">Module</label>
          <select id="inbox-module" name="module" className={selectClass} value={module} onChange={(e) => setModule(e.target.value)}>
            <option value="">All modules</option>
            {MODULES.map((m) => <option key={m} value={m}>{formatModule(m)}</option>)}
          </select>
          <label className="sr-only" htmlFor="inbox-kind">Kind</label>
          <select id="inbox-kind" name="kind" className={selectClass} value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">All kinds</option>
            {KINDS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
          {openProposalIds.length > 0 && state === "open" && (
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setBatchOpenedAt(Date.now());
                  setSelectedProposalIds(
                    selectedProposalIds.length === openProposalIds.length ? [] : openProposalIds,
                  );
                }}
                className="rounded-none h-8 font-mono text-xs cursor-pointer"
              >
                {selectedProposalIds.length === openProposalIds.length ? "Clear All" : `Select All (${openProposalIds.length})`}
              </Button>
              {selectedProposalIds.length > 0 && (
                <>
                  <Button
                    type="button"
                    size="sm"
                    disabled={bulkBusy}
                    onClick={() => void runBulkDecide("approve")}
                    className="rounded-none h-8 font-mono text-xs cursor-pointer"
                  >
                    Approve ({selectedProposalIds.length})
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={bulkBusy}
                    onClick={() => void runBulkDecide("reject")}
                    className="rounded-none h-8 font-mono text-xs cursor-pointer"
                  >
                    Reject ({selectedProposalIds.length})
                  </Button>
                </>
              )}
            </div>
          )}
        </div>

        {loading && !items.length ? (
          <div className="space-y-2">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-16 w-full rounded-none" />)}</div>
        ) : error ? (
          <p role="alert" className={alertBannerClass}>{error}</p>
        ) : items.length === 0 ? (
          <div className={`${cardSurfaceClass} p-10 text-center space-y-2`}>
            <CheckCircle2 className="h-5 w-5 text-(--positive) mx-auto" aria-hidden />
            <p className="text-sm font-medium text-foreground">All caught up</p>
            <p className="font-mono text-xs text-muted-foreground">No items match the current inbox filters.</p>
          </div>
        ) : (
          <ul className={`${cardSurfaceClass} divide-y divide-border ${loading ? "opacity-65 transition-opacity" : ""}`}>
            {items.map((item) => {
              const agent = getAgent(item.workflowId);
              const isOpen = expanded === item._id;
              return (
                <li key={item._id} className="space-y-3 p-4 hover:bg-muted/20 transition-colors">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    {item.proposal?.status === "proposed" && (
                      <input
                        type="checkbox"
                        aria-label={`Select proposal ${item.what}`}
                        checked={selectedProposalIds.includes(String(item.proposal._id))}
                        onChange={() => toggleProposalSelect(String(item.proposal._id))}
                        className="mt-1.5 h-4 w-4 rounded-none border-border accent-primary cursor-pointer"
                      />
                    )}
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-start gap-3 text-left"
                      aria-expanded={isOpen}
                      onClick={() => setExpanded(isOpen ? null : item._id)}
                    >
                      <span aria-label={`Severity ${item.severity}`} className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${SEVERITY_DOT[item.severity] ?? SEVERITY_DOT.info}`} />
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-medium text-foreground">{humanizeCloseTitle(item.what)}</span>
                        <span className="block mt-0.5 font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                          {item.module} · {KINDS.find(([k]) => k === item.kind)?.[1] ?? item.kind} · {agent?.label ?? item.workflowId}
                          {item.subject?.label ? ` · ${item.subject.label}` : ""}
                        </span>
                      </span>
                    </button>
                    <div className="flex items-center gap-3 font-mono text-xs text-muted-foreground">
                      {typeof item.amountMinor === "number" && <span className="tabular-nums text-foreground font-medium">{money(item.amountMinor)}</span>}
                      {item.due && <span>Due {dayLabel(businessDate(item.due))}</span>}
                      <span title={new Date(item.createdAt).toLocaleString("en-IN")}>{dayLabel(businessDate(item.createdAt))}</span>
                    </div>
                  </div>
                  {isOpen && (
                    <div className="space-y-3 pl-5 pt-1">
                      {item.subject?.id && (
                        <div className="font-mono text-[11px] text-muted-foreground">
                          Subject ref: {item.subject.type} #{item.subject.id} · {new Date(item.createdAt).toLocaleTimeString("en-IN")}
                        </div>
                      )}
                      {item.proposal ? (
                        <ProposalCard proposal={item.proposal} hideAccountCodes={isL0Owner} onDecided={(p) => p.status !== "proposed" && setItems((l) => l.filter((i) => i._id !== item._id))} />
                      ) : (
                        <p className="text-sm text-muted-foreground">{humanizeCloseDetail(item.why)}</p>
                      )}
                      <div className="flex flex-wrap items-center gap-2">
                        {!item.proposal && (
                          <ExplainButton
                            query={`Explain ${item.module} inbox item "${humanizeCloseTitle(item.what)}": ${humanizeCloseDetail(item.why)}`}
                            label="Explain"
                          />
                        )}
                        {state !== "done" && <Button size="sm" variant="outline" className="rounded-none font-mono text-xs" onClick={() => act(item._id, { op: "snooze", until: tomorrow() })}>Snooze 1 day</Button>}
                        {!item.proposal && state !== "done" && <Button size="sm" variant="outline" className="rounded-none font-mono text-xs" onClick={() => act(item._id, { op: "done" })}>Mark done</Button>}
                        {!item.proposal && state !== "open" && <Button size="sm" variant="ghost" className="rounded-none font-mono text-xs" onClick={() => act(item._id, { op: "reopen" })}>Reopen</Button>}
                      </div>
                      {rowError[item._id] && <p role="alert" className={alertBannerClass}>{rowError[item._id]}</p>}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        <GoalTasksPanel onChanged={load} />
      </div>
    </DashboardLayout>
  );
}
