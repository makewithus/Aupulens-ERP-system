"use client";

import type { ReactNode } from "react";

export interface WorkspaceMetric {
  label: string;
  value: string;
  hint?: string;
  tone?: "default" | "warn" | "critical" | "good";
}

export interface WorkspaceProps {
  eyebrow?: string;
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  metrics?: WorkspaceMetric[];
  main: ReactNode;
  rail?: ReactNode;
}

const TONE_CLASS: Record<NonNullable<WorkspaceMetric["tone"]>, string> = {
  default: "text-foreground",
  good: "text-emerald-700 dark:text-emerald-400",
  warn: "text-amber-700 dark:text-amber-400",
  critical: "text-rose-700 dark:text-rose-400",
};

/** Stage 6 Workspace container for Today Work Queue, Close Cockpit, and Bank Reconciliation. */
export function Workspace({ eyebrow, title, subtitle, actions, metrics, main, rail }: WorkspaceProps) {
  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          {eyebrow ? (
            <p className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">{eyebrow}</p>
          ) : null}
          <h1 className="font-sans text-2xl font-semibold tracking-tight text-foreground">{title}</h1>
          {subtitle ? <p className="font-sans text-sm text-muted-foreground">{subtitle}</p> : null}
        </div>
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      </header>

      {metrics && metrics.length > 0 ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {metrics.map((m) => (
            <div key={m.label} className="rounded-none border border-border bg-card px-4 py-3">
              <p className="font-sans text-xs text-muted-foreground">{m.label}</p>
              <p className={`mt-1 font-mono text-2xl font-semibold tabular-nums ${TONE_CLASS[m.tone ?? "default"]}`}>
                {m.value}
              </p>
              {m.hint ? <p className="mt-1 font-sans text-xs text-muted-foreground">{m.hint}</p> : null}
            </div>
          ))}
        </div>
      ) : null}

      <div className={`grid gap-6 ${rail ? "lg:grid-cols-[minmax(0,2fr)_minmax(300px,1fr)]" : "grid-cols-1"}`}>
        <div className="min-w-0 space-y-5">{main}</div>
        {rail ? <aside className="min-w-0 space-y-5">{rail}</aside> : null}
      </div>
    </div>
  );
}
