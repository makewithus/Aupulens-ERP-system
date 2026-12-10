"use client";

/**
 * CH-08 (PRD §63.6): Sales charts on the metrics layer. "Bookings" (confirmed orders, ex-GST, by order date)
 * and "Invoiced" (posted sales invoices, ex-GST, by invoice date) are two labelled series; quote conversion
 * is a rate line. Sales screens never use the word Revenue (AC-CH-08b). One batch request per screen.
 */
import { useMemo } from "react";
import { AupulensChart, MetricKpi } from "@/components/charts/AupulensChart";
import { useMetrics, type MetricQuery } from "@/lib/analytics/metrics/useMetrics";
import { monthEnd, monthStart } from "@/components/finance/charts/FinanceCharts";
import { today } from "@/components/finance/statements/shared";

const NO_SALES = { label: "Create sales order", href: "/sales/sales-orders/new" };

/** KPIs for this month vs last month, then Bookings vs Invoiced and the conversion rate over `months` months. */
export function SalesCharts({ months = 12 }: { months?: number }) {
  const t = today();
  const from = monthStart(t, months - 1);
  const to = monthEnd(t);
  const queries = useMemo((): MetricQuery[] => {
    const kpi = (metric: MetricQuery["metric"]): MetricQuery => ({ metric, from: monthStart(t), to, grain: "month", compare: "prev_period" });
    const line = (metric: MetricQuery["metric"]): MetricQuery => ({ metric, from, to, grain: "month", compare: "none" });
    return [kpi("sales.bookings"), kpi("sales.invoiced"), kpi("sales.quote_conversion"), line("sales.bookings"), line("sales.invoiced"), line("sales.quote_conversion")];
  }, [t, from, to]);
  const { data, loading, error, reload } = useMetrics(queries);
  const [kBook, kInv, kConv, book, inv, conv] = data ?? [];
  const common = { loading, error, onRetry: reload };

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <MetricKpi response={kBook} loading={loading} title="Bookings this month (ex-GST)" />
        <MetricKpi response={kInv} loading={loading} title="Invoiced this month (ex-GST)" />
        <MetricKpi response={kConv} loading={loading} title="Quote → order conversion" />
      </div>
      <AupulensChart
        kind="grouped_bar"
        title="Bookings and Invoiced"
        subtitle="Confirmed orders by order date and posted invoices by invoice date, ex-GST, by month (IST)"
        data={book && inv ? [book, inv] : undefined}
        emptyReason={`No confirmed orders or posted invoices in the last ${months} months`}
        emptyAction={NO_SALES}
        {...common}
      />
      <AupulensChart
        kind="line"
        title="Quote → order conversion"
        subtitle="Share of quotes issued in each month that became an order or invoice"
        data={conv}
        emptyReason="No quotes issued in this period"
        {...common}
      />
    </div>
  );
}

/** One KPI: invoiced this month (ex-GST) vs last month, for the Sales dashboard's stat row. */
export function InvoicedKpi() {
  const t = today();
  const queries = useMemo((): MetricQuery[] => [{ metric: "sales.invoiced", from: monthStart(t), to: monthEnd(t), grain: "month", compare: "prev_period" }], [t]);
  const { data, loading } = useMetrics(queries);
  return <MetricKpi response={data?.[0]} loading={loading} title="Invoiced this month (ex-GST)" />;
}
