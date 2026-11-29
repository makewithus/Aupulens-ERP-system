"use client";

import {
  ArrowUp,
  DollarSign,
  ShoppingCart,
  Users,
  Package,
  Factory,
  UserCheck,
} from "lucide-react";

import { StatCard } from "./StatCard";

interface DashboardStatsProps {
  summary: any;
  formatCurrency: (value: number) => string;
  enabledModules: readonly string[];
  revenueIndicator: {
    icon: typeof ArrowUp;
    bg: string;
    color: string;
  };
  ordersIndicator: {
    icon: typeof ArrowUp;
    bg: string;
    color: string;
  };
}

export function DashboardStats({
  summary,
  formatCurrency,
  enabledModules,
  revenueIndicator,
  ordersIndicator,
}: DashboardStatsProps) {
  const has = (module: string) => enabledModules.includes(module);

  const publishedPct =
    summary.inventory.totalProducts > 0
      ? Math.round((summary.inventory.publishedProducts / summary.inventory.totalProducts) * 100)
      : 0;
  const activeUsersPct =
    summary.users.totalUsers > 0
      ? Math.round((summary.users.activeUsers / summary.users.totalUsers) * 100)
      : 0;

  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3 auto-rows-fr items-stretch">
      {has("finance") && <StatCard
        title="Revenue · Posted"
        value={formatCurrency(summary.finance.totalRevenue)}
        subtitle={`${formatCurrency(summary.finance.revenueCurrentMonth)} this month`}
        icon={DollarSign}
        iconTone="success"
        className="chart-animate-in chart-delay-1"
        bottomRight={
          <span
            className={`${revenueIndicator.bg} ${revenueIndicator.color} inline-flex items-center gap-1 border border-current/20 px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap`}
          >
            <revenueIndicator.icon className="h-3 w-3 shrink-0" />
            <span>{Math.abs(summary.finance.revenueChange).toFixed(1)}%</span>
          </span>
        }
        footer={
          summary.finance.totalRevenue === 0 ? (
            <div className="border border-amber-500/20 bg-amber-500/10 px-3 py-2">
              <p className="text-[10px] font-medium text-amber-600">
                {summary.finance.draftInvoices > 0
                  ? `⚠ ${summary.finance.draftInvoices} draft invoices need posting`
                  : summary.sales.totalOrders > 0
                    ? `⚠ ${summary.sales.totalOrders} orders pending invoicing`
                    : "⚠ No posted revenue"}
              </p>
            </div>
          ) : null
        }
      />}

      {has("sales") && <StatCard
        title="Orders"
        value={summary.sales.totalOrders}
        subtitle={`${summary.sales.ordersCurrentMonth} this month`}
        icon={ShoppingCart}
        iconTone="info"
        className="chart-animate-in chart-delay-2"
        bottomRight={
          <span
            className={`${ordersIndicator.bg} ${ordersIndicator.color} inline-flex items-center gap-1 border border-current/20 px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap`}
          >
            <ordersIndicator.icon className="h-3 w-3 shrink-0" />
            <span>{Math.abs(summary.sales.ordersChange).toFixed(1)}%</span>
          </span>
        }
      />}

      {has("sales") && <StatCard
        title="Customers"
        value={summary.sales.totalCustomers}
        subtitle={`+${summary.sales.newCustomersThisMonth} this month`}
        icon={Users}
        iconTone="purple"
        className="chart-animate-in chart-delay-3"
        bottomRight={
          <span className="border border-purple-500/25 bg-purple-500/10 text-purple-400 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
            Active CRM
          </span>
        }
      />}

      {has("inventory") && <StatCard
        title="Products"
        value={summary.inventory.totalProducts}
        subtitle={`${summary.inventory.publishedProducts} published · ${summary.inventory.draftProducts} draft`}
        icon={Package}
        iconTone="warning"
        className="chart-animate-in chart-delay-4"
        bottomRight={
          <span className="border border-amber-500/25 bg-amber-500/10 text-amber-500 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
            {publishedPct}% live
          </span>
        }
      />}

      {has("manufacturing") && <StatCard
        title="Manufacturing"
        value={summary.manufacturing.totalManufacturingOrders}
        subtitle="Production & Assembly"
        icon={Factory}
        iconTone="info"
        className="chart-animate-in chart-delay-5"
        bottomRight={
          <span className="border border-sky-500/25 bg-sky-500/10 text-sky-400 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
            Shop Floor
          </span>
        }
      />}

      {has("admin") && <StatCard
        title="Users"
        value={summary.users.totalUsers}
        subtitle={`${summary.users.activeUsers} active · ${summary.users.inactiveUsers} inactive`}
        icon={UserCheck}
        iconTone="success"
        className="chart-animate-in chart-delay-6"
        bottomRight={
          <span className="border border-emerald-500/25 bg-emerald-500/10 text-emerald-500 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
            {activeUsersPct}% active
          </span>
        }
      />}
    </div>
  );
}
