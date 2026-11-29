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
      />
      <StatCard
        title="Active Deals"
        value={activeDeals}
        icon={TrendingUp}
        iconTone="info"
        subtitle="Currently in progress"
      />
      <StatCard
        title="Won"
        value={wonDeals}
        icon={CheckCircle2}
        iconTone="purple"
        subtitle="Closed successfully"
      />
      <StatCard
        title="Lost"
        value={lostDeals}
        icon={XCircle}
        iconTone="destructive"
        subtitle="Closed lost"
      />
    </div>
  );
}
