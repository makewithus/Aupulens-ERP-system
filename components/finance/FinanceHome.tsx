"use client";

import { Fragment, useState, type ReactNode } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { DASHBOARD_ACTION_BUTTON_CLASS, DashboardActionGroup, PAGE_EYEBROW_CLASS, PAGE_SUBTITLE_CLASS, PAGE_TITLE_CLASS } from "@/components/dashboard/DashboardActionGroup";
import { ExplainButton } from "@/components/agents/ExplainButton";
import type { ProposalView } from "@/components/agents/ProposalCard";
import { ActivityFeed, DecisionCard, type ActivityEntry } from "@/components/patterns";
import { alertBannerClass, cardSurfaceClass, dayLabel, drCr, money, warningBannerClass } from "@/components/finance/statements/shared";
import { businessDate } from "@/lib/accounting/reportDate";
import { decisionTotal, homeHeadline, rankDecisions, type HomeDecision } from "@/lib/finance/homeDecisions";
import type { FinanceHome as HomeFigures } from "@/lib/accounting/financeHome";
import type { FinanceDigestSummary } from "@/lib/agents/digest";

const VISIBLE_ROWS = 5;
const LINK = "underline underline-offset-2 hover:text-foreground";

const FIRST_STEPS = [
  { label: "Upload a bank statement", href: "/finance/accounting/bank-reconciliation" },
  { label: "Upload a bill", href: "/finance/bills" },
  { label: "Enter opening balances", href: "/finance/accounting/opening-balances" },
];

const monthName = (key: string, style: "long" | "short" = "long") =>
  new Date(`${key.slice(0, 7)}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: style, timeZone: "UTC" });
const longDay = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

type Tone = "good" | "bad" | "warn" | "none";
const TONE: Record<Tone, string> = { good: "text-(--positive)", bad: "text-(--negative-text)", warn: "text-(--warning)", none: "text-muted-foreground" };

function Fact({ label, value, tone = "none", href }: { label: string; value: ReactNode; tone?: Tone; href?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-2 text-sm">
      <dt>{href ? <Link href={href} className={LINK}>{label}</Link> : label}</dt>
      <dd className={`text-right font-mono text-xs tabular-nums ${TONE[tone]}`}>{value}</dd>
    </div>
  );
}

function Panel({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <Card className={cardSurfaceClass}>
      <CardHeader className="border-b border-border pb-3">
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="text-base font-medium">{title}</CardTitle>
          {aside}
        </div>
      </CardHeader>
      <CardContent className="p-4">{children}</CardContent>
    </Card>
  );
}

function tie(ok: boolean | null, yes: string, no: string): { value: string; tone: Tone } {
  return ok === null ? { value: "Not checked", tone: "none" } : ok ? { value: yes, tone: "good" } : { value: no, tone: "bad" };
}

export interface FinanceHomeProps {
  /** `GET /api/finance/today` */
  data: any;
  /** `GET /api/v2/agents/digest`; null when it could not be read. */
  digest: FinanceDigestSummary | null;
  hideAccountCodes?: boolean;
  loading?: boolean;
  onReload: () => void;
  onApprove: (proposalId: string) => Promise<void>;
  onUndo: (auditId: string) => Promise<void>;
}

/** Finance home (SCR-01): one headline, one ranked decision list, then close, books health and cash. */
export function FinanceHome({ data, digest, hideAccountCodes = false, loading = false, onReload, onApprove, onUndo }: FinanceHomeProps) {
  const [showAll, setShowAll] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const home: HomeFigures = data.home;
  const approvals = data.approvals?.items ?? [];
  const rows = rankDecisions(digest?.needsYou ?? [], approvals);
  const total = decisionTotal(rows, approvals, data.approvals?.count ?? 0);
  const shown = showAll ? rows : rows.slice(0, VISIBLE_ROWS);
  const isNew = home.hasEntries === false && total === 0;
  const { close, cash, bank } = home;
  const proactive = data.proactive ?? {};
  const booksOk = home.trialBalanceOk === null || home.balanceSheetOk === null ? null : home.trialBalanceOk && home.balanceSheetOk;

  const headline = digest ? homeHeadline(total, digest.doneCount) : "The decision list could not be loaded.";
  const subline = [
    isNew ? "No entries are posted yet." : booksOk === null ? "The books could not be checked." : booksOk ? `Books are balanced through ${dayLabel(home.asOf)}.` : "The books do not balance.",
    close ? `${monthName(close.period)} close is ${close.readyForReview ? "ready for review" : close.day === 0 ? "not due to start yet" : `on day ${close.day} of ${close.days}`}.` : "",
  ].join(" ").trim();

  async function approve(row: HomeDecision) {
    setBusyId(row.id);
    try {
      await onApprove(row.proposal!._id);
    } finally {
      setBusyId(null);
    }
  }

  const recordButton = (
    <Button asChild size="sm" variant={total > 0 ? "outline" : "default"} className={DASHBOARD_ACTION_BUTTON_CLASS}>
      <Link href="/finance/record">Record something</Link>
    </Button>
  );

  return (
    <>
      <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
        <div>
          <div className={PAGE_EYEBROW_CLASS}>{longDay(home.asOf)}{home.companyName ? ` · ${home.companyName}` : ""}</div>
          <h1 className={PAGE_TITLE_CLASS}>{headline}</h1>
          <p className={PAGE_SUBTITLE_CLASS}>{subline}</p>
        </div>
        <DashboardActionGroup count={total > 0 ? 3 : 2}>
          {recordButton}
          {total > 0 ? (
            <Button asChild size="sm" className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <Link href="/inbox">Review all {total}</Link>
            </Button>
          ) : null}
          <Button variant="outline" size="sm" onClick={onReload} disabled={loading} className={DASHBOARD_ACTION_BUTTON_CLASS}>
            {loading ? "Refreshing..." : "Refresh"}
          </Button>
        </DashboardActionGroup>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <div className="min-w-0 space-y-6 lg:col-span-2">
          <Card className={cardSurfaceClass}>
            <CardHeader className="border-b border-border pb-3">
              <div className="flex items-center justify-between gap-2">
                <CardTitle className="text-base font-medium">{isNew ? "Start here" : "Needs your decision"}</CardTitle>
                {rows.length > 0 ? <span className="font-mono text-xs text-muted-foreground">Sorted by impact</span> : null}
              </div>
            </CardHeader>
            {!digest ? <p role="alert" className={`${alertBannerClass} m-4`}>The agent decisions could not be loaded, so this list may be incomplete. Refresh to try again.</p> : null}
            {isNew ? (
              <CardContent className="space-y-3 p-4 text-sm">
                <p className="text-muted-foreground">Add your first records and this page fills itself.</p>
                <div className="flex flex-wrap gap-2">
                  {FIRST_STEPS.map((s) => (
                    <Button key={s.href} asChild size="sm" variant="outline" className="rounded-none text-xs"><Link href={s.href}>{s.label}</Link></Button>
                  ))}
                </div>
              </CardContent>
            ) : rows.length === 0 ? (
              digest ? <CardContent className="p-4 text-sm text-muted-foreground">Nothing is waiting for you.</CardContent> : null
            ) : (
              <CardContent className="overflow-x-auto p-0">
                <table className="w-full text-sm">
                  <thead className="border-b border-border bg-muted/40 text-left font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                    <tr>
                      <th className="px-4 py-2.5 font-normal">Agent</th>
                      <th className="px-4 py-2.5 font-normal">What and why</th>
                      <th className="px-4 py-2.5 text-right font-normal">Amount (₹)</th>
                      <th className="px-4 py-2.5 text-right font-normal">Confidence</th>
                      <th className="px-4 py-2.5"><span className="sr-only">Action</span></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {shown.map((r) => (
                      <Fragment key={r.id}>
                        <tr className="align-top">
                          <td className="whitespace-nowrap px-4 py-3 text-muted-foreground">{r.source}</td>
                          <td className="min-w-56 px-4 py-3">
                            <p className="font-medium text-foreground">{r.what}</p>
                            <p className="text-xs text-muted-foreground">{r.why}{r.due ? ` · due ${dayLabel(businessDate(r.due))}` : ""}</p>
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 text-right font-mono tabular-nums">{r.amountMinor === undefined ? "--" : money(r.amountMinor)}</td>
                          <td className="px-4 py-3 text-right font-mono tabular-nums">{r.confidence === undefined ? "--" : `${Math.round(r.confidence * 100)}%`}</td>
                          <td className="px-4 py-3">
                            <div className="flex justify-end gap-2">
                              {r.canApprove ? (
                                <Button size="sm" disabled={busyId !== null} onClick={() => void approve(r)} aria-label={`Approve ${r.what}`} className="h-7 rounded-none px-2.5 text-xs">
                                  {busyId === r.id ? "Approving..." : "Approve"}
                                </Button>
                              ) : null}
                              {r.proposal ? (
                                <Button size="sm" variant="outline" aria-expanded={openId === r.id} aria-label={`Review ${r.what}`} onClick={() => setOpenId(openId === r.id ? null : r.id)} className="h-7 rounded-none px-2.5 text-xs">
                                  {openId === r.id ? "Close" : "Review"}
                                </Button>
                              ) : (
                                <Button asChild size="sm" variant="outline" className="h-7 rounded-none px-2.5 text-xs"><Link href={r.href} aria-label={`Review ${r.what}`}>Review</Link></Button>
                              )}
                            </div>
                          </td>
                        </tr>
                        {openId === r.id && r.proposal ? (
                          <tr>
                            <td colSpan={5} className="bg-muted/20 p-4">
                              <DecisionCard
                                proposal={r.proposal as ProposalView}
                                amountMinor={r.amountMinor}
                                priority={r.severity === "critical" ? "critical" : r.severity === "warn" ? "warn" : "info"}
                                hideAccountCodes={hideAccountCodes}
                                onDecided={onReload}
                              />
                            </td>
                          </tr>
                        ) : null}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
                {total > shown.length ? (
                  <div className="border-t border-border px-4 py-2.5 text-xs text-muted-foreground">
                    {rows.length > shown.length ? (
                      <button type="button" onClick={() => setShowAll(true)} className={LINK}>+ {total - shown.length} more</button>
                    ) : (
                      <Link href="/finance/accounting/vouchers" className={LINK}>+ {total - shown.length} more journals</Link>
                    )}
                  </div>
                ) : null}
              </CardContent>
            )}
          </Card>

          {(digest?.doneWithoutYou.length ?? 0) > 0 ? (
            <ActivityFeed
              title="Done without you (last 24 hours)"
              items={digest!.doneWithoutYou.map((d): ActivityEntry => ({ ...d, action: "posted", autonomous: true }))}
              onUndo={onUndo}
            />
          ) : null}

          {(data.toClear?.length ?? 0) > 0 ? (
            <Panel title="Clear before year-end close">
              <dl className="divide-y divide-border">
                {data.toClear.map((a: any) => (
                  <Fact key={a.accountId} label={!hideAccountCodes && a.code ? `${a.code} ${a.name}` : a.name} value={drCr(a.closingMinor)} tone="warn" href={`/finance/accounting/accounts/${a.accountId}`} />
                ))}
              </dl>
            </Panel>
          ) : null}
        </div>

        <div className="min-w-0 space-y-6">
          <Panel
            title={close ? `${monthName(close.period)} close` : "Month-end close"}
            aside={close && close.day > 0 ? <span className="font-mono text-xs text-muted-foreground">Day {close.day} of {close.days}</span> : null}
          >
            {close ? (
              <>
                <div role="progressbar" aria-label="Close tasks done" aria-valuemin={0} aria-valuemax={close.tasksTotal} aria-valuenow={close.tasksDone} className="h-1.5 w-full bg-muted">
                  <div className="h-full bg-foreground" style={{ width: close.tasksTotal ? `${(close.tasksDone / close.tasksTotal) * 100}%` : 0 }} />
                </div>
                <dl className="mt-2 divide-y divide-border">
                  <Fact label="Tasks done" value={`${close.tasksDone} / ${close.tasksTotal}`} />
                  <Fact label="Done by agents" value={close.doneByAgents} />
                  <Fact label="Blocking" value={close.blocking ? close.blocking.replace(/\s*\(?INV-[\d./]+\)?/g, "") : "None"} tone={close.blocking ? "warn" : "good"} href="/finance/accounting/period-closing" />
                </dl>
              </>
            ) : (
              <p className="text-sm text-muted-foreground">
                {home.closeChecked ? "No close is running. " : "Close progress could not be read. "}
                <Link href="/finance/accounting/period-closing" className={LINK}>Open period close</Link>
              </p>
            )}
          </Panel>

          <Panel title="Books health">
            <dl className="divide-y divide-border">
              <Fact label="Trial balance" {...(isNew ? { value: "No entries yet" } : tie(home.trialBalanceOk, "Balanced", "Not balanced"))} href="/finance/accounting/statements/tb" />
              <Fact label="Balance sheet ties" {...(isNew ? { value: "No entries yet" } : tie(home.balanceSheetOk, "Yes", "No"))} href="/finance/accounting/statements/bs" />
              <Fact
                label="Unreconciled bank lines"
                value={!bank ? "Not checked" : bank.statements === 0 ? "No statement yet" : bank.unreconciledLines}
                tone={!bank || bank.statements === 0 ? "none" : bank.unreconciledLines > 0 ? "warn" : "good"}
                href="/finance/accounting/bank-reconciliation"
              />
              <Fact label="GST credit against GSTR-2B" value="Not connected" />
              {data.reviewCount > 0 ? <Fact label="Entries held by checks" value={data.reviewCount} tone="warn" href="/finance/accounting/vouchers" /> : null}
              {data.draftCount > 0 ? <Fact label="Drafts not posted" value={data.draftCount} href="/finance/accounting/journal-entries" /> : null}
            </dl>
          </Panel>

          <Panel title="Cash today" aside={cash && !isNew ? <ExplainButton query="Why is cash at this level today, and what moved it this month?" label="Why?" /> : null}>
            {isNew ? (
              <p className="text-sm text-muted-foreground">No bank or cash entries yet.</p>
            ) : cash ? (
              <>
                <p className="font-mono text-2xl tabular-nums">₹{money(cash.balanceMinor)}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {cash.runwayMonths !== null
                    ? `Runway ${cash.runwayMonths} month${cash.runwayMonths === 1 ? "" : "s"} at ${monthName(cash.burnMonth, "short")} burn`
                    : cash.burnMinor === 0
                      ? `Cash did not fall in ${monthName(cash.burnMonth)}, so there is no burn to measure runway by`
                      : "Runway is not available"}
                </p>
              </>
            ) : (
              <p className="text-sm text-muted-foreground">Cash could not be read. Refresh to try again.</p>
            )}
          </Panel>

          {proactive.killSwitches?.length || proactive.openFindings?.length || proactive.upcomingCompliance?.length ? (
            <Panel title="Watch list">
              <div className="space-y-3 text-sm">
                {proactive.killSwitches?.length ? (
                  <p className={warningBannerClass}>Some automatic work is paused: {proactive.killSwitches.map((k: any) => k.reason).filter(Boolean).join("; ") || "no reason given"}</p>
                ) : null}
                {(proactive.openFindings ?? []).slice(0, 4).map((f: any) => (
                  <div key={f.id} className="flex items-start justify-between gap-2 text-xs">
                    <span>{f.observed}</span>
                    <Badge variant="outline" className="shrink-0 rounded-none">{f.severity}</Badge>
                  </div>
                ))}
                {proactive.upcomingCompliance?.length ? (
                  <dl className="divide-y divide-border">
                    {proactive.upcomingCompliance.map((c: any) => (
                      <Fact key={c.id} label={`${c.returnType} (${c.periodKey})`} value={`Due ${dayLabel(businessDate(c.dueDate))}`} />
                    ))}
                  </dl>
                ) : null}
              </div>
            </Panel>
          ) : null}
        </div>
      </div>
    </>
  );
}
