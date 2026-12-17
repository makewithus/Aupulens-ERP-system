"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useSession, signOut } from "next-auth/react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import {
  DASHBOARD_ACTION_BUTTON_CLASS,
  DashboardActionGroup,
  PAGE_EYEBROW_CLASS,
  PAGE_SUBTITLE_CLASS,
  PAGE_TITLE_CLASS,
} from "@/components/dashboard/DashboardActionGroup";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { ExplainButton } from "@/components/agents/ExplainButton";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  alertBannerClass,
  cardSurfaceClass,
  dayLabel,
  drCr,
  money,
  positiveBadgeClass,
} from "@/components/finance/statements/shared";
import { businessDate } from "@/lib/accounting/reportDate";
import { humanizeCloseDetail, humanizeCloseTitle } from "@/lib/finance/formatCloseText";
import { isBusinessOwnerL0Role } from "@/lib/finance/displayLabels";
import {
  ArrowRight,
  CheckCircle2,
  ClipboardCheck,
  FileEdit,
  Flag,
  Plus,
  RefreshCw,
  Scale,
} from "lucide-react";
import { RecordTransactionBox } from "@/components/finance/RecordTransactionBox";
import { ActivityFeed, DecisionCard, type ActivityEntry } from "@/components/patterns";
import type { ProposalView } from "@/components/agents/ProposalCard";

const QUICK_LINKS: Array<{ label: string; desc: string; href: string }> = [
  { label: "New journal voucher", desc: "Record a manual journal or adjustment", href: "/finance/accounting/vouchers" },
  { label: "Chart of accounts", desc: "Browse ledgers, Schedule III classes & flags", href: "/finance/accounting/accounts" },
  { label: "Profit & Loss", desc: "Monthly, quarterly & prior-year comparison", href: "/finance/accounting/statements/pl" },
  { label: "Balance Sheet", desc: "Schedule III assets, equity & liabilities", href: "/finance/accounting/statements/bs" },
  { label: "Cash Flow", desc: "Operating, investing & financing movements", href: "/finance/accounting/statements/cf" },
  { label: "Trial Balance", desc: "Debit/credit balances across all active accounts", href: "/finance/accounting/statements/tb" },
  { label: "Opening balances", desc: "Cut-over balances and historical tie-out", href: "/finance/accounting/opening-balances" },
  { label: "Vendor bills", desc: "Open payables, approvals & settlements", href: "/finance/bills" },
];

/**
 * COA-10 (PRD §67.6): Finance opens on Today showing what needs attention in the books
 * along with one-step access to journals, accounts, and Schedule III statements.
 */
export default function FinanceTodayPage() {
  const { data: session } = useSession();
  const isL0Owner = isBusinessOwnerL0Role((session?.user as any)?.role);
  const [data, setData] = useState<any>(null);
  const [digest, setDigest] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [todayRes, digestRes] = await Promise.all([fetch("/api/finance/today"), fetch("/api/v2/agents/digest")]);
      const body = await todayRes.json().catch(() => ({}));
      if (todayRes.ok) setData(body);
      else setError(body.error || `Could not load Today (${todayRes.status}).`);
      if (digestRes.ok) {
        const dBody = await digestRes.json().catch(() => ({}));
        if (dBody.digest) setDigest(dBody.digest);
      }
    } catch {
      setError("Could not reach the server.");
    } finally {
      setLoading(false);
    }
  }, []);

  async function handleUndo(auditId: string) {
    const res = await fetch(`/api/v2/actions/${auditId}/undo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reasonCode: "owner_undo", note: "Reversed from Finance Today feed" }),
    });
    if (res.ok) await load();
  }
  useEffect(() => {
    load();
  }, [load]);

  const kpis = data
    ? [
        {
          label: "Awaiting approval",
          value: data.approvals?.count ?? 0,
          hint: "Journals queued for review",
          href: "/finance/accounting/vouchers",
          Icon: ClipboardCheck,
          tone: (data.approvals?.count ?? 0) > 0 ? "text-(--warning)" : "text-muted-foreground",
        },
        {
          label: "Held by review flags",
          value: data.reviewCount ?? 0,
          hint: "Posting guard exceptions",
          href: "/finance/accounting/vouchers",
          Icon: Flag,
          tone: (data.reviewCount ?? 0) > 0 ? "text-(--negative-text)" : "text-muted-foreground",
        },
        {
          label: "Draft journals",
          value: data.draftCount ?? 0,
          hint: "Saved unposted entries",
          href: "/finance/accounting/journal-entries",
          Icon: FileEdit,
          tone: (data.draftCount ?? 0) > 0 ? "text-foreground" : "text-muted-foreground",
        },
        {
          label: "Balances to clear",
          value: data.toClear?.length ?? 0,
          hint: "Clear before year-end close",
          href: "/finance/accounting/accounts",
          Icon: Scale,
          tone: (data.toClear?.length ?? 0) > 0 ? "text-(--warning)" : "text-muted-foreground",
        },
      ]
    : [];

  const approvalItems: any[] = data?.approvals?.items ?? [];
  const toClearItems: any[] = data?.toClear ?? [];
  const queueEmpty = data && approvalItems.length === 0 && toClearItems.length === 0;

  return (
    <DashboardLayout
      sidebarSections={financeSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Finance"
      pageName="Today"
      breadcrumbs={[{ label: "Finance", href: "/finance/today" }, { label: "Today" }]}
      userName={session?.user?.name ?? "User"}
      userEmail={session?.user?.email ?? ""}
      userRole={(session?.user as any)?.role ?? "finance"}
      onSignOut={() => signOut({ callbackUrl: "/auth/finance" })}
      onRefresh={load}
    >
      <div className="p-4 sm:p-6 lg:p-8 space-y-6 min-w-0 max-w-full font-sans">
        <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
          <div>
            <div className={PAGE_EYEBROW_CLASS}>Finance · Daily Operations</div>
            <h1 className={PAGE_TITLE_CLASS}>Today</h1>
            <p className={PAGE_SUBTITLE_CLASS}>
              What is waiting in the books, open approvals, and clearing balances.
            </p>
          </div>
          <DashboardActionGroup count={3}>
            <Button asChild size="sm" className={`${DASHBOARD_ACTION_BUTTON_CLASS} bg-foreground text-background hover:bg-foreground/90`}>
              <Link href="/finance/accounting/vouchers">
                <Plus className="h-3.5 w-3.5" aria-hidden />
                New Journal
              </Link>
            </Button>
            <Button asChild variant="outline" size="sm" className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <Link href="/finance/accounting/statements/bs">
                <Scale className="h-3.5 w-3.5" aria-hidden />
                Balance Sheet
              </Link>
            </Button>
            <Button variant="outline" size="sm" onClick={load} disabled={loading} className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden />
              Refresh
            </Button>
          </DashboardActionGroup>
        </div>

        {loading && !data ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-28 w-full rounded-none" />
            ))}
          </div>
        ) : error ? (
          <p role="alert" className={alertBannerClass}>
            {error}
          </p>
        ) : (
          data && (
            <>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
                {kpis.map(({ label, value, hint, href, Icon, tone }) => (
                  <Link
                    key={label}
                    href={href}
                    className={`${cardSurfaceClass} p-4 flex flex-col justify-between gap-3 hover:border-foreground/30 transition-colors`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                        {label}
                      </span>
                      <Icon className={`h-4 w-4 ${tone}`} aria-hidden />
                    </div>
                    <div>
                      <div className={`font-mono text-3xl font-normal tabular-nums ${value > 0 ? tone : "text-foreground"}`}>
                        {value}
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">{hint}</p>
                    </div>
                  </Link>
                ))}
              </div>

              <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
                <div className="lg:col-span-2 space-y-4">
                  {digest ? (
                    <div className={`${cardSurfaceClass} px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-sm`}>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                          Morning Brief
                        </span>
                        <span className="font-medium text-foreground">{digest.headline}</span>
                        <ExplainButton
                          query={`Explain today's Finance brief: ${digest.headline}`}
                          label="Explain brief"
                        />
                      </div>
                      {digest.telemetry?.medianReviewSeconds != null ? (
                        <span className="font-mono text-xs text-muted-foreground tabular-nums">
                          Median review {digest.telemetry.medianReviewSeconds}s · Target &lt;{digest.telemetry.targetSeconds}s
                        </span>
                      ) : null}
                    </div>
                  ) : null}

                  <RecordTransactionBox onRecorded={load} />

                  {(digest?.needsYou?.length ?? 0) > 0 ? (
                    <div className="space-y-3">
                      <div className="flex items-center justify-between">
                        <h2 className="text-base font-medium text-foreground">Needs your decision</h2>
                        <Link href="/inbox" className="font-mono text-xs text-muted-foreground hover:text-foreground">
                          Open full Inbox →
                        </Link>
                      </div>
                      {digest.needsYou.map((item: any) =>
                        item.proposal ? (
                          <DecisionCard
                            key={item.attentionItemId}
                            proposal={item.proposal as ProposalView}
                            amountMinor={item.amountMinor}
                            dueLabel={item.due ? dayLabel(businessDate(item.due)) : undefined}
                            priority={item.severity === "critical" ? "critical" : item.severity === "warn" ? "warn" : "info"}
                            hideAccountCodes={isL0Owner}
                            onDecided={() => void load()}
                          />
                        ) : (
                          <Card key={item.attentionItemId} className={cardSurfaceClass}>
                            <CardContent className="p-4 flex flex-wrap items-center justify-between gap-2 text-sm">
                              <div>
                                <div className="flex flex-wrap items-center gap-2">
                                  <p className="font-medium text-foreground">{humanizeCloseTitle(item.what)}</p>
                                  {(item.createdAt || item.subject?.label) && (
                                    <span className="font-mono text-[11px] text-muted-foreground">
                                      {item.createdAt ? dayLabel(businessDate(item.createdAt)) : ""}
                                      {item.createdAt && item.subject?.label ? " · " : ""}
                                      {item.subject?.label ?? ""}
                                    </span>
                                  )}
                                </div>
                                <p className="text-xs text-muted-foreground">{humanizeCloseDetail(item.why)}</p>
                              </div>
                              <Link href="/inbox" className="font-mono text-xs text-muted-foreground hover:text-foreground">
                                Inspect in Inbox →
                              </Link>
                            </CardContent>
                          </Card>
                        ),
                      )}
                    </div>
                  ) : null}

                  {(digest?.doneWithoutYou?.length ?? 0) > 0 ? (
                    <ActivityFeed
                      title="Done without you (last 24h)"
                      items={(digest.doneWithoutYou as any[]).map(
                        (d): ActivityEntry => ({
                          auditId: d.auditId,
                          docType: d.docType,
                          docId: d.docId,
                          docNumber: d.docNumber,
                          action: "posted",
                          agentLabel: d.agentLabel,
                          autonomous: true,
                          amountMinor: d.amountMinor,
                          undone: d.undone,
                          canUndo: d.canUndo,
                          createdAt: d.createdAt,
                        }),
                      )}
                      onUndo={handleUndo}
                    />
                  ) : null}

                  {queueEmpty && (digest?.needsYou?.length ?? 0) === 0 && (
                    <Card className={cardSurfaceClass}>
                      <CardHeader className="pb-2">
                        <div className="flex items-center justify-between gap-2">
                          <CardTitle className="text-base font-medium flex items-center gap-2">
                            <CheckCircle2 className="h-4 w-4 text-(--positive)" aria-hidden />
                            Approval and clearing queues are clear
                          </CardTitle>
                          <Badge variant="outline" className={positiveBadgeClass}>
                            Up to date
                          </Badge>
                        </div>
                      </CardHeader>
                      <CardContent className="text-sm text-muted-foreground space-y-3">
                        <p>
                          No journal approvals or suspense balances require action right now.
                          {(data.draftCount ?? 0) > 0 && (
                            <>
                              {" "}You have <span className="font-mono text-foreground">{data.draftCount}</span> draft journal
                              {data.draftCount === 1 ? "" : "s"} saved ready for posting.
                            </>
                          )}
                        </p>
                        <div className="flex flex-wrap gap-2">
                          {(data.draftCount ?? 0) > 0 && (
                            <Button asChild variant="outline" size="sm" className="rounded-none font-mono text-xs">
                              <Link href="/finance/accounting/journal-entries">Review Draft Journals</Link>
                            </Button>
                          )}
                          <Button asChild variant="outline" size="sm" className="rounded-none font-mono text-xs">
                            <Link href="/finance/accounting/statements/pl">Open Profit &amp; Loss</Link>
                          </Button>
                        </div>
                      </CardContent>
                    </Card>
                  )}

                  {approvalItems.length > 0 && (
                    <Card className={cardSurfaceClass}>
                      <CardHeader className="pb-3 border-b border-border">
                        <div className="flex items-center justify-between">
                          <CardTitle className="text-base font-medium">Awaiting approval</CardTitle>
                          <Link href="/finance/accounting/vouchers" className="font-mono text-xs text-muted-foreground hover:text-foreground">
                            Open queue →
                          </Link>
                        </div>
                      </CardHeader>
                      <CardContent className="p-0 overflow-x-auto">
                        <table className="w-full text-sm">
                          <thead className="border-b border-border bg-muted/40 font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                            <tr>
                              <th className="px-4 py-2.5 text-left font-normal">Journal</th>
                              <th className="px-4 py-2.5 text-left font-normal">Date</th>
                              <th className="px-4 py-2.5 text-left font-normal">Reference</th>
                              <th className="px-4 py-2.5 text-right font-normal">Amount</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border">
                            {approvalItems.map((j: any) => (
                              <tr key={j.journalId} className="hover:bg-muted/30">
                                <td className="px-4 py-2.5 font-medium">
                                  <Link className="hover:underline" href="/finance/accounting/vouchers">
                                    {j.name}
                                  </Link>
                                </td>
                                <td className="px-4 py-2.5 font-mono text-xs text-muted-foreground whitespace-nowrap">
                                  {j.date ? dayLabel(businessDate(j.date)) : "—"}
                                </td>
                                <td className="px-4 py-2.5 text-muted-foreground">{j.ref ?? "—"}</td>
                                <td className="px-4 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                                  {money(j.amountMinor)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </CardContent>
                    </Card>
                  )}

                  {data?.proactive &&
                    (data.proactive.killSwitches?.length > 0 ||
                      data.proactive.openFindingsCount > 0 ||
                      data.proactive.closeRun ||
                      data.proactive.upcomingCompliance?.length > 0) && (
                      <Card className={cardSurfaceClass} data-testid="proactive-status-card">
                        <CardHeader className="pb-3 border-b border-border flex flex-row items-center justify-between gap-2">
                          <CardTitle className="text-base font-medium">Proactive Close, Detectors &amp; Controls</CardTitle>
                          {data.proactive.closeRun ? (
                            <Badge variant="outline" className="font-mono text-xs">
                              {data.proactive.closeRun.period}: {data.proactive.closeRun.status}
                            </Badge>
                          ) : null}
                        </CardHeader>
                        <CardContent className="p-4 space-y-3 text-sm">
                          {data.proactive.killSwitches?.length > 0 && (
                            <div className={alertBannerClass}>
                              Kill switch active: {data.proactive.killSwitches.map((k: any) => `${k.scope}:${k.targetKey} (${k.reason})`).join("; ")}
                            </div>
                          )}
                          {data.proactive.openFindingsCount > 0 && (
                            <div className="space-y-1.5">
                              <div className="text-xs font-mono uppercase tracking-wider text-muted-foreground">
                                Proactive detector findings ({data.proactive.openFindingsCount})
                              </div>
                              {data.proactive.openFindings.slice(0, 4).map((f: any) => (
                                <div key={f.id} className="flex items-start justify-between gap-2 rounded border border-border px-3 py-2 text-xs">
                                  <span>
                                    <strong className="font-mono">{f.detectorId}</strong> · {f.observed}
                                  </span>
                                  <Badge variant="secondary" className="font-mono text-[10px] shrink-0">
                                    {f.severity}
                                  </Badge>
                                </div>
                              ))}
                            </div>
                          )}
                          {data.proactive.upcomingCompliance?.length > 0 && (
                            <div className="space-y-1">
                              <div className="text-xs font-mono uppercase tracking-wider text-muted-foreground">
                                Statutory deadlines ahead
                              </div>
                              <div className="flex flex-wrap gap-2">
                                {data.proactive.upcomingCompliance.map((c: any) => (
                                  <Badge key={c.id} variant="outline" className="font-mono text-xs">
                                    {c.returnType} ({c.periodKey}) · {String(c.dueDate).slice(0, 10)}
                                  </Badge>
                                ))}
                              </div>
                            </div>
                          )}
                        </CardContent>
                      </Card>
                    )}

                  {toClearItems.length > 0 && (
                    <Card className={cardSurfaceClass}>
                      <CardHeader className="pb-3 border-b border-border">
                        <div className="flex items-center justify-between">
                          <CardTitle className="text-base font-medium">Clear before year-end close</CardTitle>
                          <Link href="/finance/accounting/accounts" className="font-mono text-xs text-muted-foreground hover:text-foreground">
                            Chart of accounts →
                          </Link>
                        </div>
                      </CardHeader>
                      <CardContent className="p-0 divide-y divide-border">
                        {toClearItems.map((a: any) => (
                          <div key={a.accountId} className="px-4 py-3 flex items-center justify-between gap-3 text-sm hover:bg-muted/30">
                            <Link className="font-medium hover:underline truncate" href={`/finance/accounting/accounts/${a.accountId}`}>
                              {!isL0Owner && a.code ? <span className="font-mono text-xs text-muted-foreground mr-2">{a.code}</span> : null}{" "}
                              {a.name}
                            </Link>
                            <span className="font-mono tabular-nums text-sm text-(--warning) whitespace-nowrap">
                              {drCr(a.closingMinor)}
                            </span>
                          </div>
                        ))}
                      </CardContent>
                    </Card>
                  )}
                </div>

                <Card className={cardSurfaceClass}>
                  <CardHeader className="pb-3 border-b border-border">
                    <CardTitle className="text-base font-medium">Accounting &amp; Reports</CardTitle>
                  </CardHeader>
                  <CardContent className="p-0 divide-y divide-border">
                    {QUICK_LINKS.map((item) => (
                      <Link
                        key={item.href}
                        href={item.href}
                        className="px-4 py-3 flex items-center justify-between gap-3 hover:bg-muted/40 transition-colors group"
                      >
                        <div className="min-w-0">
                          <div className="text-sm font-medium text-foreground group-hover:underline underline-offset-4">
                            {item.label}
                          </div>
                          <div className="text-xs text-muted-foreground truncate">{item.desc}</div>
                        </div>
                        <ArrowRight className="h-4 w-4 text-muted-foreground shrink-0 group-hover:translate-x-0.5 transition-transform" aria-hidden />
                      </Link>
                    ))}
                  </CardContent>
                </Card>
              </div>
            </>
          )
        )}
      </div>
    </DashboardLayout>
  );
}
