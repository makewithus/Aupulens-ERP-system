"use client";

import { useCallback, useEffect, useState } from "react";
import { useSession, signOut } from "next-auth/react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { adminSidebarConfig } from "@/config/sidebar/admin";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { salesSidebarConfig } from "@/config/sidebar/sales";
import { inventorySidebarConfig } from "@/config/sidebar/inventory";
import { manufacturingSidebarConfig } from "@/config/sidebar/manufacturing";
import { hrSidebarConfig } from "@/config/sidebar/hr";
import { crmSidebarConfig } from "@/config/sidebar/crm";
import { projectsSidebarConfig } from "@/config/sidebar/projects";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ProposalCard, type ProposalView } from "@/components/agents/ProposalCard";
import { dayLabel, money, selectClass } from "@/components/finance/statements/shared";
import { businessDate } from "@/lib/accounting/reportDate";
import { getAgent } from "@/lib/agents/registry";

/**
 * PLT-10 (CM03 p. 14): the cross-module Inbox over attention items (GET /api/v2/attention).
 * Proposals are decided inline with the shared ProposalCard; other items can be snoozed or closed.
 */
const SIDEBAR: Record<string, any> = {
  finance: financeSidebarConfig, sales: salesSidebarConfig, inventory: inventorySidebarConfig,
  manufacturing: manufacturingSidebarConfig, hr: hrSidebarConfig, crm: crmSidebarConfig, project: projectsSidebarConfig,
};
const MODULES = ["finance", "sales", "inventory", "procurement", "manufacturing", "hr", "crm", "projects", "logistics", "platform"];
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
  const [module, setModule] = useState("");
  const [kind, setKind] = useState("");
  const [state, setState] = useState("open");
  const [items, setItems] = useState<InboxItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [rowError, setRowError] = useState<Record<string, string>>({});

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
      <div className="min-w-0 max-w-full space-y-5 p-4 sm:p-6 lg:p-8">
        <div>
          <h1 className="font-sans text-3xl font-normal leading-tight tracking-[-0.05em] text-foreground sm:text-4xl">Inbox</h1>
          <p className="font-mono text-sm text-muted-foreground">Proposals, exceptions and approvals from every module, for you or your role.</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div role="tablist" aria-label="State" className="flex gap-1">
            {STATES.map(([id, label]) => (
              <button
                key={id}
                role="tab"
                aria-selected={state === id}
                onClick={() => setState(id)}
                className={`rounded-md border px-3 py-1.5 font-mono text-xs uppercase ${state === id ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted"}`}
              >
                {label}
              </button>
            ))}
          </div>
          <label className="sr-only" htmlFor="inbox-module">Module</label>
          <select id="inbox-module" className={selectClass} value={module} onChange={(e) => setModule(e.target.value)}>
            <option value="">All modules</option>
            {MODULES.map((m) => <option key={m} value={m}>{m[0].toUpperCase() + m.slice(1)}</option>)}
          </select>
          <label className="sr-only" htmlFor="inbox-kind">Kind</label>
          <select id="inbox-kind" className={selectClass} value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">All kinds</option>
            {KINDS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </div>

        {loading ? (
          <div className="space-y-2">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-14 w-full" />)}</div>
        ) : error ? (
          <p role="alert" className="font-mono text-sm text-destructive">{error}</p>
        ) : items.length === 0 ? (
          <p className="font-mono text-sm text-muted-foreground">Nothing here.</p>
        ) : (
          <ul className="divide-y rounded-md border">
            {items.map((item) => {
              const agent = getAgent(item.workflowId);
              const isOpen = expanded === item._id;
              return (
                <li key={item._id} className="space-y-3 p-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-start gap-3 text-left"
                      aria-expanded={isOpen}
                      onClick={() => setExpanded(isOpen ? null : item._id)}
                    >
                      <span aria-label={`Severity ${item.severity}`} className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${SEVERITY_DOT[item.severity] ?? SEVERITY_DOT.info}`} />
                      <span className="min-w-0">
                        <span className="block truncate font-mono text-sm text-foreground">{item.what}</span>
                        <span className="block font-mono text-[11px] uppercase text-muted-foreground">
                          {item.module} · {KINDS.find(([k]) => k === item.kind)?.[1] ?? item.kind} · {agent?.label ?? item.workflowId}
                          {item.subject?.label ? ` · ${item.subject.label}` : ""}
                        </span>
                      </span>
                    </button>
                    <div className="flex items-center gap-3 font-mono text-xs text-muted-foreground">
                      {typeof item.amountMinor === "number" && <span className="tabular-nums text-foreground">{money(item.amountMinor)}</span>}
                      {item.due && <span>Due {dayLabel(businessDate(item.due))}</span>}
                      <span>{dayLabel(businessDate(item.createdAt))}</span>
                    </div>
                  </div>
                  {isOpen && (
                    <div className="space-y-2 pl-5">
                      {item.proposal ? (
                        <ProposalCard proposal={item.proposal} onDecided={(p) => p.status !== "proposed" && setItems((l) => l.filter((i) => i._id !== item._id))} />
                      ) : (
                        <p className="font-mono text-sm text-muted-foreground">{item.why}</p>
                      )}
                      <div className="flex flex-wrap gap-2">
                        {state !== "done" && <Button size="sm" variant="outline" onClick={() => act(item._id, { op: "snooze", until: tomorrow() })}>Snooze 1 day</Button>}
                        {!item.proposal && state !== "done" && <Button size="sm" variant="outline" onClick={() => act(item._id, { op: "done" })}>Mark done</Button>}
                        {!item.proposal && state !== "open" && <Button size="sm" variant="ghost" onClick={() => act(item._id, { op: "reopen" })}>Reopen</Button>}
                      </div>
                      {rowError[item._id] && <p role="alert" className="font-mono text-sm text-destructive">{rowError[item._id]}</p>}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </DashboardLayout>
  );
}
