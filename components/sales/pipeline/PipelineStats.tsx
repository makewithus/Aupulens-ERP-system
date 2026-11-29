import { DollarSign, TrendingUp, CheckCircle2, XCircle } from "lucide-react";
import { StatCard } from "@/components/admin/StatCard";

interface PipelineStatsProps {
  totalValue: number;
  activeDeals: number;
  wonDeals: number;
  lostDeals: number;
}

export function PipelineStats({
  totalValue,
  activeDeals,
  wonDeals,
  lostDeals,
}: PipelineStatsProps) {
  const formatCurrency = (val: number) =>
    new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: "INR",
      maximumFractionDigits: 0,
    }).format(val);

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4 items-stretch">
      <StatCard
        title="Pipeline Value"
        value={formatCurrency(totalValue)}
        icon={DollarSign}
        iconTone="success"
        subtitle="Total open pipeline"
        bottomRight={
          <span className="border border-emerald-500/25 bg-emerald-500/10 text-emerald-500 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
            Open
          </span>
        }
      />
      <StatCard
        title="Active Deals"
        value={activeDeals}
        icon={TrendingUp}
        iconTone="info"
        subtitle="Currently in progress"
        bottomRight={
          <span className="border border-sky-500/25 bg-sky-500/10 text-sky-400 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
            In Flight
          </span>
        }
      />
      <StatCard
        title="Won"
        value={wonDeals}
        icon={CheckCircle2}
        iconTone="purple"
        subtitle="Closed successfully"
        bottomRight={
          <span className="border border-purple-500/25 bg-purple-500/10 text-purple-400 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
            Closed Won
          </span>
        }
      />
      <StatCard
        title="Lost"
        value={lostDeals}
        icon={XCircle}
        iconTone="destructive"
        subtitle="Closed lost"
        bottomRight={
          <span className="border border-red-500/25 bg-red-500/10 text-red-500 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
            Closed Lost
          </span>
        }
      />
    </div>
  );
}
