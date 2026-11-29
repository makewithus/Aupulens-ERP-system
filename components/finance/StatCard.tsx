"use client";

import type { LucideIcon } from "lucide-react";
import {
  StatCard as AdminStatCard,
  type StatCardChange,
  type StatCardIconTone,
} from "@/components/admin/StatCard";

interface StatCardProps {
  title: string;
  value: string | number;
  change?: StatCardChange;
  icon: LucideIcon;
  accentColor?: "primary" | "success" | "warning" | "destructive" | "muted";
  className?: string;
  subtitle?: string;
  bottomRight?: React.ReactNode;
}

const ACCENT_TO_TONE: Record<NonNullable<StatCardProps["accentColor"]>, StatCardIconTone> = {
  primary: "info",
  success: "success",
  warning: "warning",
  destructive: "destructive",
  muted: "muted",
};

/**
 * Unified plain-bordered ERP KPI card preserving Finance/Sales/HR trend badges
 * and colorful right-side icons on top of the canonical Admin StatCard primitive.
 */
export function StatCard({
  title,
  value,
  change,
  icon,
  accentColor = "primary",
  className,
  subtitle,
  bottomRight,
}: StatCardProps) {
  return (
    <AdminStatCard
      title={title}
      value={value}
      subtitle={subtitle}
      change={change}
      icon={icon}
      iconTone={ACCENT_TO_TONE[accentColor]}
      bottomRight={bottomRight}
      className={className}
    />
  );
}
