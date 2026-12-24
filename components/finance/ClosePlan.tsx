"use client";

import { useEffect, useId, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PAGE_EYEBROW_CLASS, PAGE_SUBTITLE_CLASS, PAGE_TITLE_CLASS } from "@/components/dashboard/DashboardActionGroup";
import { alertBannerClass, cardSurfaceClass, inputClass, warningBannerClass } from "@/components/finance/statements/shared";
import type { ClosePlan as Plan, CloseAction, CloseStepState } from "@/lib/finance/closePlan";

const EXAMPLE = "Close November and tell me what moved margin";
const STATE_CLASS: Record<CloseStepState, string> = {
  Done: "text-(--positive)",
  "Needs you": "text-(--warning)",
  Waiting: "text-muted-foreground",
  "Not checked": "text-muted-foreground",
};
type Send = (action: CloseAction, decision?: "approve" | "reject") => void;

const askedLine = (goal: NonNullable<Plan["goal"]>) =>
  `Asked${goal.askedBy ? ` by ${goal.askedBy}` : ""}${goal.askedAt ? ` on ${new Date(goal.askedAt).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" })}` : ""}`;

function Decision({ action, busy, onDecide }: { action: CloseAction; busy: boolean; onDecide: Send }) {
  const button = (label: string, run: () => void, variant: "default" | "outline" = "default") => (
    <Button type="button" size="sm" variant={variant} disabled={busy} onClick={run} className="rounded-none font-mono text-xs">{label}</Button>
  );
  if (action === "soft_close") return button("Soft-close", () => onDecide("soft_close"));
  if (action === "request_lock") return button("Ask for the lock", () => onDecide("request_lock"));
  return <>{button("Approve the lock", () => onDecide("decide_lock", "approve"))}{button("Reject", () => onDecide("decide_lock", "reject"), "outline")}</>;
}

/** The steps with their states, what waits for this person, and what is done so far. */
export function ClosePlanView({ plan, busy, onRun, onDecide }: { plan: Plan; busy: boolean; onRun: () => void; onDecide: Send }) {
  const done = plan.steps.filter((s) => s.state === "Done").length;
  const yours = plan.steps.filter((s) => s.state === "Needs you");
  const closed = plan.steps.find((s) => s.id === "soft_close")?.state === "Done";
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-medium">{plan.goal ? `“${plan.goal.text}”` : `Plan to close ${plan.label}`}</h2>
          <p className="text-sm text-muted-foreground">
            {plan.goal ? `${askedLine(plan.goal)} · ` : ""}{plan.label} · {done} of {plan.steps.length} steps done · {yours.length} waiting for you
          </p>
        </div>
        {closed ? null : (
          <Button type="button" size="sm" disabled={busy} onClick={onRun} className="rounded-none font-mono text-xs">
            {busy ? "Working..." : plan.started ? "Run what is left" : "Approve and run"}
          </Button>
        )}
      </div>
      {!plan.started && !closed ? <p className="text-sm text-muted-foreground">Running posts approved schedules, matches bank lines and runs the checks. It never closes or locks the month.</p> : null}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <div className={`${cardSurfaceClass} overflow-x-auto lg:col-span-2`}>
          <Table>
            <TableHeader>
              <TableRow>{["#", "Step", "By", "State", "Result"].map((h) => <TableHead key={h}>{h}</TableHead>)}</TableRow>
            </TableHeader>
            <TableBody>
              {plan.steps.map((s, i) => (
                <TableRow key={s.id}>
                  <TableCell className="font-mono text-xs tabular-nums">{i + 1}</TableCell>
                  <TableCell>{s.title}</TableCell>
                  <TableCell className="text-muted-foreground">{s.by}</TableCell>
                  <TableCell className={`whitespace-nowrap font-mono text-xs ${STATE_CLASS[s.state]}`}>{s.state}</TableCell>
                  <TableCell className="min-w-[14rem] whitespace-normal text-sm">{s.result}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        <div className="space-y-4">
          <Card className={cardSurfaceClass}>
            <CardHeader className="border-b border-border pb-3"><CardTitle className="text-base font-medium">Waiting for you</CardTitle></CardHeader>
            <CardContent className="p-4 text-sm">
              {yours.length ? (
                <ul className="divide-y divide-border">
                  {yours.map((s) => (
                    <li key={s.id} className="space-y-2 py-3 first:pt-0 last:pb-0">
                      <p className="font-medium">{s.title}</p>
                      <p className="text-xs text-muted-foreground">{s.result}</p>
                      <div className="flex flex-wrap gap-2">
                        {s.action ? <Decision action={s.action} busy={busy} onDecide={onDecide} /> : s.href ? <Link href={s.href} className="text-xs underline underline-offset-2">Open</Link> : null}
                      </div>
                    </li>
                  ))}
                </ul>
              ) : <p className="text-muted-foreground">Nothing right now.</p>}
            </CardContent>
          </Card>
          <Card className={cardSurfaceClass}>
            <CardHeader className="border-b border-border pb-3"><CardTitle className="text-base font-medium">So far</CardTitle></CardHeader>
            <CardContent className="p-4 text-sm">
              <dl className="space-y-2">
                {([["Scheduled entries posted", plan.soFar.entriesPosted], ["Bank lines matched", plan.soFar.bankLinesMatched]] as const).map(([label, n]) => (
                  <div key={label} className="flex justify-between gap-3"><dt>{label}</dt><dd className="font-mono tabular-nums">{n ?? "Not checked"}</dd></div>
                ))}
              </dl>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}

/** SCR-04: the Close page starts with a goal and shows the plan for it. */
export function ClosePlan({ onChanged }: { onChanged?: () => void }) {
  const id = useId();
  const [goal, setGoal] = useState("");
  const [plan, setPlan] = useState<Plan | null>(null);
  const [asked, setAsked] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);

  async function call(body?: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    setProblems([]);
    try {
      const res = await fetch("/api/finance/close/plan", body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) return setError(json.error || `Request failed (${res.status}).`);
      setPlan(json.plan);
      setProblems(json.problems ?? []);
      if (body && body.action !== "preview") onChanged?.();
    } catch {
      setError(body && body.action !== "preview" ? "No answer from the server. Reload the page to see what was done before you try again." : "Could not reach the server.");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void call();
    // Only when the page opens.
  }, []);

  /** Actions name the month of the plan on screen, not whatever is typed in the box now. */
  const act = (action: string, extra: Record<string, unknown> = {}) => plan && void call({ action, goal: action === "run" ? asked || plan.goal?.text || `Close ${plan.label}` : `Close ${plan.label}`, ...extra });

  return (
    <section className="space-y-6">
      <div>
        <div className={PAGE_EYEBROW_CLASS}>Close</div>
        <h1 className={PAGE_TITLE_CLASS}>Say what to close.</h1>
        <p className={PAGE_SUBTITLE_CLASS}>You get a plan with the state of each step. Closing and locking stay with people.</p>
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setPlan(null);
          const text = goal.trim() || EXAMPLE;
          setGoal(text);
          setAsked(text);
          void call({ action: "preview", goal: text });
        }}
        className="flex flex-col gap-2 sm:flex-row"
      >
        <label htmlFor={`${id}-goal`} className="sr-only">What to close</label>
        <input id={`${id}-goal`} name="closeGoal" value={goal} placeholder={EXAMPLE} disabled={busy} onChange={(e) => setGoal(e.target.value)} className={`${inputClass} min-w-0 flex-1`} />
        <Button type="submit" size="sm" variant={plan ? "outline" : "default"} disabled={busy} className="h-9 rounded-none font-mono text-xs">{busy ? "Checking..." : "Show the plan"}</Button>
      </form>
      {error ? <p role="alert" className={alertBannerClass}>{error}</p> : null}
      {problems.length ? <div role="status" className={warningBannerClass}>Not finished: {problems.join("; ")}</div> : null}
      {plan ? <ClosePlanView plan={plan} busy={busy} onRun={() => act("run")} onDecide={(action, decision) => act(action, { decision, requestId: plan.lockRequestId })} /> : null}
    </section>
  );
}
