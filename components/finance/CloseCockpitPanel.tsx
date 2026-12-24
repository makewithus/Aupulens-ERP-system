"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  AlertTriangle,
  CheckCircle2,
  Lock,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  TrendingUp,
} from "lucide-react";
import { toast } from "sonner";
import { getAgent } from "@/lib/agents/registry";
import { withoutCodes } from "@/lib/finance/homeDecisions";
import { humanizeCloseDetail, humanizeCloseTitle, humanizeSnakeLabel } from "@/lib/finance/formatCloseText";

interface DomainBlocker {
  id: string;
  severity: string;
  title: string;
  detail: string;
  recommendedAction?: string;
}

interface CloseDomainRow {
  domain: string;
  status: string;
  blockers?: DomainBlocker[];
}

interface VarianceRow {
  accountId: string;
  accountCode: string;
  accountName: string;
  currentAmount: number;
  priorAmount: number;
  variance: number;
  variancePct: number | null;
  commentary: string;
}

interface CockpitResponse {
  period?: {
    _id?: string;
    name?: string;
    fiscalYear?: number;
    month?: number;
    status?: string;
    lockedBy?: string;
    coApprovedBy?: string;
    lockedAt?: string;
  };
  readiness?: {
    period?: string;
    readiness?: {
      status?: string;
      score?: number;
      hardBlockers?: number;
      materialExceptions?: number;
      minorExceptions?: number;
      domainsNotChecked?: number;
    };
    domains?: CloseDomainRow[];
  };
  varianceCommentary?: VarianceRow[];
  pendingLockRequest?: {
    _id: string;
    requestedBy?: string;
    status?: string;
    createdAt?: string;
    contextSnapshot?: { overrideReason?: string };
  } | null;
  openItems?: Array<{
    _id: string;
    workflowId?: string;
    what?: string;
    why?: string;
    severity?: string;
    kind?: string;
  }>;
}

export function CloseCockpitPanel({ onPeriodChanged }: { onPeriodChanged?: () => void }) {
  const [data, setData] = useState<CockpitResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [overrideReason, setOverrideReason] = useState("");
  const [decisionNote, setDecisionNote] = useState("");
  const [showAllBlockers, setShowAllBlockers] = useState(false);
  const [showAllVariances, setShowAllVariances] = useState(false);
  const [showAllOpenItems, setShowAllOpenItems] = useState(false);

  const loadCockpit = useCallback(async (refresh = false) => {
    try {
      setLoading(true);
      const res = await fetch(`/api/finance/close/cockpit?refresh=${refresh ? "1" : "0"}`, {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`Request failed (${res.status}).`);
      setData((await res.json()) as CockpitResponse);
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCockpit(false);
  }, [loadCockpit]);

  const handleGenerateProposals = async () => {
    try {
      setBusy("proposals");
      const res = await fetch("/api/finance/close/cockpit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "generate_proposals",
          fiscalYear: data?.period?.fiscalYear,
          month: data?.period?.month,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || "Failed to generate proposals");
      toast.success(
        `Scanned close items: ${json.draftJournalsFlagged ?? 0} draft journal(s), ${json.depreciationProposalsCreated ?? 0} depreciation item(s).`,
      );
      await loadCockpit(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to generate close proposals");
    } finally {
      setBusy(null);
    }
  };

  const handleInitiateLock = async () => {
    if (!data?.period?._id) {
      toast.error("Create an Open fiscal period first to initiate a two-person close lock.");
      return;
    }
    try {
      setBusy("initiate");
      const res = await fetch("/api/finance/close/cockpit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "initiate_lock",
          periodClosingId: data.period._id,
          overrideReason: overrideReason.trim() || undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || "Failed to initiate lock");
      toast.success("Two-person close lock requested. A second approver must now sign off.");
      setOverrideReason("");
      await loadCockpit(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Cannot initiate lock");
    } finally {
      setBusy(null);
    }
  };

  const handleDecideLock = async (decision: "approve" | "reject") => {
    const reqId = data?.pendingLockRequest?._id;
    if (!reqId) return;
    try {
      setBusy(decision);
      const res = await fetch(`/api/finance/close/requests/${reqId}/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision,
          note: decisionNote.trim() || undefined,
          overrideReason: overrideReason.trim() || undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || "Decision failed");
      toast.success(
        decision === "approve"
          ? "Second sign-off recorded — period is now locked."
          : "Close lock request rejected; period remains open.",
      );
      setDecisionNote("");
      setOverrideReason("");
      await loadCockpit(true);
      onPeriodChanged?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Decision refused");
    } finally {
      setBusy(null);
    }
  };

  const readiness = data?.readiness?.readiness;
  const domains = data?.readiness?.domains ?? [];
  const varianceRows = data?.varianceCommentary ?? [];
  const openItems = data?.openItems ?? [];
  const blockers = domains.flatMap((d) => (d.blockers ?? []).map((b) => ({ ...b, domain: d.domain })));

  return (
    <div className="space-y-6 mt-8">
      <Card className="rounded-none border border-border/50 bg-card shadow-none">
        <CardHeader className="border-b border-border/30 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 py-4 px-6">
          <div>
            <p className="text-[11px] font-mono uppercase tracking-[0.14em] text-muted-foreground">
              Readiness
            </p>
            <CardTitle className="text-lg font-bold tracking-tight flex items-center gap-2 mt-0.5">
              <ShieldCheck className="h-5 w-5 text-primary" />
              Close Readiness & Two-Person Period Lock
              {data?.period?.name && (
                <Badge variant="outline" className="rounded-none font-mono text-[11px] uppercase ml-1">
                  {data.period.name} · {data.period.status ?? "open"}
                </Badge>
              )}
            </CardTitle>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={loading || busy !== null}
              onClick={() => void loadCockpit(true)}
              className="rounded-none font-mono text-xs cursor-pointer"
            >
              <RefreshCw className={`h-3.5 w-3.5 mr-1.5 ${loading ? "animate-spin" : ""}`} />
              Run Readiness Scan
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy !== null}
              onClick={() => void handleGenerateProposals()}
              className="rounded-none font-mono text-xs cursor-pointer"
            >
              <Sparkles className="h-3.5 w-3.5 mr-1.5" />
              {busy === "proposals" ? "Scanning..." : "Generate Close Proposals"}
            </Button>
          </div>
        </CardHeader>

        <CardContent className="p-6 space-y-6">
          {loadFailed ? <p role="alert" className="border border-(--negative)/40 bg-(--negative)/10 px-3.5 py-2.5 text-sm text-(--negative-text)">Readiness could not be loaded. Run the scan again.</p> : null}
          {/* Readiness summary strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="border border-border/40 p-4">
              <p className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground">
                Readiness Score
              </p>
              <p className="text-2xl font-bold font-mono mt-1">
                {readiness?.score ?? "--"}
                <span className="text-sm font-normal text-muted-foreground"> / 100</span>
              </p>
              <p className="text-xs font-mono text-muted-foreground mt-1 uppercase">
                {humanizeSnakeLabel(readiness?.status ?? "pending")}
              </p>
            </div>
            <div className="border border-border/40 p-4">
              <p className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground">
                Hard Blockers
              </p>
              <p className="text-2xl font-bold font-mono mt-1 text-red-500">
                {readiness?.hardBlockers ?? "--"}
              </p>
              <p className="text-xs text-muted-foreground mt-1">Must clear before lock</p>
            </div>
            <div className="border border-border/40 p-4">
              <p className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground">
                Material / Minor Flags
              </p>
              <p className="text-2xl font-bold font-mono mt-1">
                {readiness?.materialExceptions ?? "--"} / {readiness?.minorExceptions ?? "--"}
              </p>
              <p className="text-xs text-muted-foreground mt-1">Close exceptions tracked</p>
            </div>
            <div className="border border-border/40 p-4">
              <p className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground">
                Domains Evaluated
              </p>
              <p className="text-2xl font-bold font-mono mt-1">{data ? domains.length : "--"}</p>
              <p className="text-xs text-muted-foreground mt-1">
                {readiness?.domainsNotChecked ?? "--"} not applicable/checked
              </p>
            </div>
          </div>

          {/* Two-person lock panel */}
          <div className="border border-border/50 p-4 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
              <div className="flex items-center gap-2">
                <Lock className="h-4 w-4 text-primary" />
                <span className="font-semibold text-sm">
                  Two-person period lock
                </span>
              </div>
              {data?.pendingLockRequest ? (
                <Badge className="rounded-none bg-amber-500/15 text-amber-500 border border-amber-500/30 font-mono text-[11px]">
                  Pending Second Approver
                </Badge>
              ) : data?.period?.status && data.period.status !== "open" ? (
                <Badge className="rounded-none bg-emerald-500/15 text-emerald-500 border border-emerald-500/30 font-mono text-[11px]">
                  {data.period.status.toUpperCase()}
                </Badge>
              ) : (
                <Badge variant="outline" className="rounded-none font-mono text-[11px]">
                  Open for Sign-Off
                </Badge>
              )}
            </div>

            {data?.pendingLockRequest ? (
              <div className="space-y-3 text-sm">
                <p className="text-xs text-muted-foreground">
                  Requested by user{" "}
                  <span className="font-mono text-foreground">{data.pendingLockRequest.requestedBy}</span>.
                  A different Finance controller or Admin must sign off before postings lock (the person who asked cannot approve).
                </p>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <Label htmlFor="close-decision-note" className="text-[11px] font-mono uppercase">
                      Sign-off Note (Optional)
                    </Label>
                    <Input
                      id="close-decision-note"
                      name="decisionNote"
                      value={decisionNote}
                      onChange={(e) => setDecisionNote(e.target.value)}
                      placeholder="Co-approval verification note"
                      className="rounded-none mt-1"
                    />
                  </div>
                  {(readiness?.hardBlockers ?? 0) > 0 && (
                    <div>
                      <Label htmlFor="close-override-reason" className="text-[11px] font-mono uppercase">
                        Admin Hard-Blocker Override Reason
                      </Label>
                      <Input
                        id="close-override-reason"
                        name="overrideReason"
                        value={overrideReason}
                        onChange={(e) => setOverrideReason(e.target.value)}
                        placeholder="Only an admin can override"
                        className="rounded-none mt-1"
                      />
                    </div>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => void handleDecideLock("approve")}
                    className="rounded-none font-mono text-xs cursor-pointer"
                  >
                    {busy === "approve" ? "Co-Approving..." : "Co-Approve & Lock Period"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy !== null}
                    onClick={() => void handleDecideLock("reject")}
                    className="rounded-none font-mono text-xs cursor-pointer"
                  >
                    {busy === "reject" ? "Rejecting..." : "Reject Lock Request"}
                  </Button>
                </div>
              </div>
            ) : data?.period?.status === "open" ? (
              <div className="flex flex-col md:flex-row md:items-end gap-3">
                <div className="flex-1 min-w-0">
                  <Label htmlFor="close-init-override" className="text-[11px] font-mono uppercase text-muted-foreground">
                    Admin Override Reason (only needed if hard blockers remain)
                  </Label>
                  <Input
                    id="close-init-override"
                    name="overrideReason"
                    value={overrideReason}
                    onChange={(e) => setOverrideReason(e.target.value)}
                    placeholder="Optional override reason"
                    className="rounded-none mt-1 w-full"
                  />
                </div>
                <Button
                  type="button"
                  size="sm"
                  disabled={busy !== null || !data?.period?._id}
                  onClick={() => void handleInitiateLock()}
                  className="rounded-none font-mono text-xs cursor-pointer"
                >
                  <Lock className="h-3.5 w-3.5 mr-1.5" />
                  {busy === "initiate" ? "Initiating..." : "Initiate 2-Person Lock"}
                </Button>
              </div>
            ) : (
              <p className="text-xs font-mono text-muted-foreground">
                Locked / Co-Approved · First Signer: {data?.period?.lockedBy || "--"} · Second Signer:{" "}
                {data?.period?.coApprovedBy || "--"}
              </p>
            )}
          </div>

          {/* Domain status matrix & blockers */}
          {blockers.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-mono uppercase tracking-wider text-muted-foreground">
                  Active Close Blockers ({blockers.length})
                </p>
                {blockers.length > 6 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setShowAllBlockers((v) => !v)}
                    className="h-6 px-2 rounded-none font-mono text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
                  >
                    {showAllBlockers ? "Show fewer" : `+${blockers.length - 6} more (Show all)`}
                  </Button>
                )}
              </div>
              <div className="space-y-2">
                {(showAllBlockers ? blockers : blockers.slice(0, 6)).map((b) => (
                  <div
                    key={`${b.domain}-${b.id}`}
                    className="border border-border/40 px-3 py-2 flex items-start justify-between gap-3 text-xs"
                  >
                    <div className="flex items-start gap-2 min-w-0">
                      <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0 mt-0.5" />
                      <div className="min-w-0">
                        <span className="font-mono uppercase text-muted-foreground mr-2">[{b.domain}]</span>
                        <span className="font-semibold">{withoutCodes(humanizeCloseTitle(b.title), true)}:</span>{" "}
                        <span className="text-muted-foreground">{withoutCodes(humanizeCloseDetail(b.detail), true)}</span>
                      </div>
                    </div>
                    <Badge variant="outline" className="rounded-none font-mono text-[10px] shrink-0">
                      {humanizeSnakeLabel(b.severity)}
                    </Badge>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Variance commentary & open agent items */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <TrendingUp className="h-4 w-4 text-primary" />
                  <h3 className="text-xs font-mono uppercase tracking-wider text-muted-foreground">
                    Variance Commentary vs Prior Month ({varianceRows.length})
                  </h3>
                </div>
                {varianceRows.length > 5 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setShowAllVariances((v) => !v)}
                    className="h-6 px-2 rounded-none font-mono text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
                  >
                    {showAllVariances ? "Show fewer" : `+${varianceRows.length - 5} more`}
                  </Button>
                )}
              </div>
              {!data ? (
                <div className="border border-border/40 p-4 text-xs text-muted-foreground">Not checked.</div>
              ) : varianceRows.length === 0 ? (
                <div className="border border-border/40 p-4 text-xs text-muted-foreground flex items-center gap-2">
                  <CheckCircle2 className="h-4 w-4 text-emerald-500" />
                  No material account variances (&gt;= ₹1.00) detected for this period.
                </div>
              ) : (
                <div className="border border-border/40 divide-y divide-border/30">
                  {(showAllVariances ? varianceRows : varianceRows.slice(0, 5)).map((v) => (
                    <div key={v.accountId} className="p-3 text-xs space-y-1">
                      <div className="flex items-center justify-between font-mono">
                        <span className="font-semibold text-foreground">
                          {v.accountCode} {v.accountName}
                        </span>
                        <span className={v.variance >= 0 ? "text-emerald-500" : "text-amber-500"}>
                          {v.variance >= 0 ? "+" : "-"}₹{Math.abs(v.variance).toLocaleString("en-IN", { minimumFractionDigits: 2 })}
                        </span>
                      </div>
                      <p className="text-muted-foreground">{v.commentary}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-mono uppercase tracking-wider text-muted-foreground">
                  Open Close & Asset Agent Items ({openItems.length})
                </h3>
                <div className="flex items-center gap-2">
                  {openItems.length > 5 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setShowAllOpenItems((v) => !v)}
                      className="h-6 px-2 rounded-none font-mono text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
                    >
                      {showAllOpenItems ? "Show fewer" : `+${openItems.length - 5} more`}
                    </Button>
                  )}
                  <Link href="/inbox" className="text-xs font-mono text-primary hover:underline">
                    Open Finance Inbox →
                  </Link>
                </div>
              </div>
              {!data ? (
                <div className="border border-border/40 p-4 text-xs text-muted-foreground">Not checked.</div>
              ) : openItems.length === 0 ? (
                <div className="border border-border/40 p-4 text-xs text-muted-foreground">
                  No open close or fixed asset items in the Inbox.
                </div>
              ) : (
                <div className="border border-border/40 divide-y divide-border/30">
                  {(showAllOpenItems ? openItems : openItems.slice(0, 5)).map((item) => (
                    <div key={item._id} className="p-3 text-xs space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-foreground">{withoutCodes(humanizeCloseTitle(item.what), true)}</span>
                        <Badge variant="outline" className="rounded-none font-mono text-[10px]">
                          {getAgent(item.workflowId ?? "")?.label ?? "Close"}
                        </Badge>
                      </div>
                      <p className="text-muted-foreground">{withoutCodes(humanizeCloseDetail(item.why), true)}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

