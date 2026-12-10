"use client";

/**
 * CH-12 (PRD §63.6): CRM charts on the metrics layer, computed on the server from the opportunity and contract
 * registers. Rates show "--" when nothing closed or came up for renewal; one batch request per view.
 */
import { useMemo } from "react";
import { AupulensChart, MetricKpi } from "@/components/charts/AupulensChart";
import { useMetrics, type MetricQuery } from "@/lib/analytics/metrics/useMetrics";
import { monthEnd, monthStart } from "@/components/finance/charts/FinanceCharts";
import { today } from "@/components/finance/statements/shared";

const NEW_DEAL = { label: "Create opportunity", href: "/crm/opportunities" };

/** Open pipeline value by stage at each month end, and the win rate of deals closed each month. */
export function PipelineCharts({ months = 12 }: { months?: number }) {
  const t = today();
  const queries = useMemo((): MetricQuery[] => [
    { metric: "crm.pipeline_value", from: t, to: t, grain: "day" },
    { metric: "crm.win_rate", from: monthStart(t), to: monthEnd(t), grain: "month", compare: "prev_period" },
    { metric: "crm.pipeline_value", from: monthStart(t, months - 1), to: monthEnd(t), grain: "month" },
    { metric: "crm.win_rate", from: monthStart(t, months - 1), to: monthEnd(t), grain: "month" },
  ], [t, months]);
  const { data, loading, error, reload } = useMetrics(queries);
  const [now, winKpi, pipe, win] = data ?? [];
  const common = { loading, error, onRetry: reload };
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <MetricKpi response={now} loading={loading} title="Open pipeline value" />
        <MetricKpi response={winKpi} loading={loading} title="Win rate this month" />
      </div>
      <AupulensChart kind="stacked_bar" title="Pipeline value by stage" subtitle="Open deals at each month end; a closed deal leaves the pipeline on its close date" data={pipe} emptyReason="No opportunities yet" emptyAction={NEW_DEAL} {...common} />
      <AupulensChart kind="line" title="Win rate" subtitle="Share of deals closed each month that were won" data={win} emptyReason="No deals closed in this period" {...common} />
    </div>
  );
}

/** Renewal rate of contracts ending each month whose renewal is decided. */
export function RenewalRateChart({ months = 12 }: { months?: number }) {
  const t = today();
  const queries = useMemo((): MetricQuery[] => [{ metric: "crm.renewal_rate", from: monthStart(t, months - 1), to: monthEnd(t), grain: "month" }], [t, months]);
  const { data, loading, error, reload } = useMetrics(queries);
  return (
    <AupulensChart
      kind="line"
      title="Renewal rate"
      subtitle="Of the contracts ending each month with a decided renewal, the share renewed"
      data={data?.[0]}
      emptyReason="No contract renewals decided in this period"
      loading={loading}
      error={error}
      onRetry={reload}
    />
  );
}
