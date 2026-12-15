"use client";

import { useCallback, useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { CheckCircle2, Play, RotateCw, ShieldAlert, Sparkles, XCircle } from "lucide-react";
import { toast } from "sonner";

interface TaskStep {
  stepId: string;
  title: string;
  kind: string;
  status: string;
  error?: string;
}

interface AgentTaskRow {
  _id: string;
  goal: string;
  agentId: string;
  state: string;
  planState: string;
  currentStepIndex: number;
  plan: TaskStep[];
  budget?: {
    maxSteps: number;
    stepsUsed: number;
    maxActions: number;
    actionsUsed: number;
  };
}

export function GoalTasksPanel({ onChanged }: { onChanged?: () => void }) {
  const [tasks, setTasks] = useState<AgentTaskRow[]>([]);
  const [goal, setGoal] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const loadTasks = useCallback(async () => {
    try {
      const res = await fetch("/api/v2/tasks", { cache: "no-store" });
      if (!res.ok) return;
      const json = await res.json();
      setTasks(json.tasks ?? []);
    } catch {
      // Non-fatal
    }
  }, []);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks]);

  const createGoal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!goal.trim()) return;
    try {
      setSubmitting(true);
      const res = await fetch("/api/v2/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ goal: goal.trim() }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || "Failed to plan goal");
      toast.success("Multi-step goal plan drafted. Review & approve steps before running.");
      setGoal("");
      await loadTasks();
      onChanged?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to create goal plan");
    } finally {
      setSubmitting(false);
    }
  };

  const handleDecision = async (
    taskId: string,
    decision: "approve" | "reject" | "step" | "resume",
  ) => {
    try {
      setBusyId(`${taskId}:${decision}`);
      const res = await fetch(`/api/v2/tasks/${taskId}/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || "Action failed");
      toast.success(`Goal task updated (${json.task?.state ?? decision}).`);
      await loadTasks();
      onChanged?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update goal task");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Card className="rounded-none border border-border/50 bg-card shadow-none">
      <CardHeader className="border-b border-border/30 py-4 px-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
            W6 Multi-Step Planner · task-agent
          </p>
          <CardTitle className="text-base font-semibold flex items-center gap-2 mt-0.5">
            <Sparkles className="h-4 w-4 text-primary" />
            Goal Tasks
          </CardTitle>
        </div>
        <form onSubmit={createGoal} className="flex flex-wrap sm:flex-nowrap items-center gap-2 w-full sm:w-auto">
          <Input
            id="goal-task-input"
            name="goal"
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            placeholder="e.g. Run November close checklist"
            aria-label="New goal description"
            className="rounded-none h-8 text-xs flex-1 min-w-0 sm:w-72"
          />
          <Button
            type="submit"
            size="sm"
            disabled={submitting || !goal.trim()}
            className="rounded-none h-8 font-mono text-xs cursor-pointer shrink-0"
          >
            {submitting ? "Planning..." : "Draft Plan"}
          </Button>
        </form>
      </CardHeader>
      <CardContent className="p-5 space-y-3">
        {tasks.length === 0 ? (
          <p className="text-xs font-mono text-muted-foreground">
            No active multi-step goal tasks yet. Draft a plan above to require approval before execution.
          </p>
        ) : (
          tasks.slice(0, 6).map((t) => (
            <div key={t._id} className="border border-border/40 p-3 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-sm font-medium text-foreground">{t.goal}</p>
                  <p className="font-mono text-[11px] text-muted-foreground">
                    State: {t.state} · Plan: {t.planState} · Steps:{" "}
                    {t.budget?.stepsUsed ?? t.currentStepIndex}/{t.budget?.maxSteps ?? t.plan.length}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline" className="rounded-none font-mono text-[10px] uppercase">
                    {t.state}
                  </Badge>
                  {t.state === "awaiting_plan_approval" && (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        disabled={busyId !== null}
                        onClick={() => void handleDecision(t._id, "approve")}
                        className="rounded-none h-7 text-[11px] font-mono cursor-pointer"
                      >
                        <CheckCircle2 className="h-3 w-3 mr-1" />
                        Approve Plan
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busyId !== null}
                        onClick={() => void handleDecision(t._id, "reject")}
                        className="rounded-none h-7 text-[11px] font-mono cursor-pointer"
                      >
                        <XCircle className="h-3 w-3 mr-1" />
                        Reject
                      </Button>
                    </>
                  )}
                  {t.state === "running" && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busyId !== null}
                      onClick={() => void handleDecision(t._id, "step")}
                      className="rounded-none h-7 text-[11px] font-mono cursor-pointer"
                    >
                      <Play className="h-3 w-3 mr-1" />
                      Run Next Step
                    </Button>
                  )}
                  {t.state === "waiting_human" && (
                    <Button
                      type="button"
                      size="sm"
                      disabled={busyId !== null}
                      onClick={() => void handleDecision(t._id, "resume")}
                      className="rounded-none h-7 text-[11px] font-mono cursor-pointer"
                    >
                      <RotateCw className="h-3 w-3 mr-1" />
                      Approve Checkpoint & Resume
                    </Button>
                  )}
                </div>
              </div>
              <ol className="grid grid-cols-1 md:grid-cols-2 gap-1.5 text-xs">
                {t.plan.map((s) => (
                  <li
                    key={s.stepId}
                    className="flex items-center justify-between gap-2 border border-border/30 px-2.5 py-1.5 font-mono text-[11px]"
                  >
                    <span className="truncate">
                      {s.stepId}: {s.title}
                    </span>
                    <span className="shrink-0 uppercase text-muted-foreground flex items-center gap-1">
                      {s.status === "failed" && <ShieldAlert className="h-3 w-3 text-red-500" />}
                      {s.status}
                    </span>
                  </li>
                ))}
              </ol>
            </div>
          ))
        )}
      </CardContent>
    </Card>
  );
}

