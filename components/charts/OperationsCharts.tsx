"use client";

/**
 * CH-10 (PRD §63.6): HR, Manufacturing and Projects charts on the metrics layer, one batch request per screen.
 * Payroll cost comes from posted payroll journals (ties to Employee benefits expense on the P&L); WIP value is
 * the Work-in-progress account balance; project rates come from project records. No figure is computed here.
 */
import { useMemo } from "react";
import { AupulensChart, MetricKpi } from "@/components/charts/AupulensChart";
import { useMetrics, type MetricQuery } from "@/lib/analytics/metrics/useMetrics";
import { monthEnd, monthStart } from "@/components/finance/charts/FinanceCharts";
import { today } from "@/components/finance/statements/shared";

type Metric = MetricQuery["metric"];

function useMonthly(metrics: Metric[], months: number) {
  const t = today();
  const queries = useMemo((): MetricQuery[] => [
    ...metrics.map((metric): MetricQuery => ({ metric, from: monthStart(t), to: monthEnd(t), grain: "month", compare: "prev_period" })),
    ...metrics.map((metric): MetricQuery => ({ metric, from: monthStart(t, months - 1), to: monthEnd(t), grain: "month", compare: "none" })),
  ], [t, months, metrics]);
  const { data, loading, error, reload } = useMetrics(queries);
  return { kpis: data?.slice(0, metrics.length) ?? [], lines: data?.slice(metrics.length) ?? [], loading, common: { loading, error, onRetry: reload } };
}

const HR_METRICS: Metric[] = ["hr.payroll_cost", "hr.headcount"];
/** HR: payroll cost by month (posted payroll journals) and headcount at each month end. */
export function PayrollCharts({ months = 12 }: { months?: number }) {
  const { kpis, lines, loading, common } = useMonthly(HR_METRICS, months);
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <MetricKpi response={kpis[0]} loading={loading} title="Payroll cost this month (posted)" higherIsBetter={false} />
        <MetricKpi response={kpis[1]} loading={loading} title="Headcount" />
      </div>
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        <AupulensChart kind="bar" title="Payroll cost" subtitle="Posted payroll journals by month (IST); ties to Employee benefits expense on the P&L" data={lines[0]} emptyReason="No payroll run has been approved yet" emptyAction={{ label: "Open payroll", href: "/hr/payroll" }} {...common} />
        <AupulensChart kind="line" title="Headcount" subtitle="Employees at each month end (joined, not yet exited)" data={lines[1]} emptyReason="No employees yet" emptyAction={{ label: "Add employee", href: "/hr/employees" }} {...common} />
      </div>
    </div>
  );
}

const MFG_METRICS: Metric[] = ["mfg.wip_value", "mfg.output_qty"];
/** Manufacturing: WIP value (Work-in-progress account balance) and finished output by month. */
export function ManufacturingCharts({ months = 12 }: { months?: number }) {
  const { lines, common } = useMonthly(MFG_METRICS, months);
  return (
    <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
      <AupulensChart kind="line" title="WIP value" subtitle="Work-in-progress account balance at each month end" data={lines[0]} emptyReason="No postings to a Work-in-progress account yet" {...common} />
      <AupulensChart kind="bar" title="Output quantity" subtitle="Quantity of manufacturing orders finished each month (IST)" data={lines[1]} emptyReason="No manufacturing order has finished yet" {...common} />
    </div>
  );
}

const PROJ_METRICS: Metric[] = ["proj.on_time_rate", "proj.budget_burn"];
/** Projects: on-time completion rate from project records; budget burn stays empty until projects carry budgets and costs (F18). */
export function ProjectRateCharts({ months = 12 }: { months?: number }) {
  const { lines, common } = useMonthly(PROJ_METRICS, months);
  return (
    <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
      <AupulensChart kind="line" title="On-time rate" subtitle="Share of projects completed each month on or before their due date" data={lines[0]} emptyReason="No completed projects with a due date yet" {...common} />
      <AupulensChart kind="line" title="Budget burn" subtitle="Posted project costs against budget" data={lines[1]} emptyReason="Projects have no budgets or posted project costs yet" {...common} />
    </div>
  );
}
