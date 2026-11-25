"use client";

import { ReactNode } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { cn } from "@/lib/utils";

interface ChartCardProps {
  title: string;
  subtitle?: string;
  children: ReactNode;
  className?: string;
}

export function ChartCard({
  title,
  subtitle,
  children,
  className,
}: ChartCardProps) {
  return (
    <Card
      className={cn(
        "overflow-hidden rounded-none border border-border bg-card shadow-none font-mono h-full flex flex-col justify-between",
        className
      )}
    >
      {/* Header — matches the CRM Reports chart cards: uppercase title,
          small muted subtitle, monospace throughout. */}
      <div className="px-4 sm:px-6 pt-4 sm:pt-6">
        <div className="space-y-0.5">
          <h2 className="text-base sm:text-lg font-normal uppercase text-foreground tracking-wide">
            {title}
          </h2>

          {subtitle && (
            <p className="text-[10px] sm:text-xs text-muted-foreground/70">
              {subtitle}
            </p>
          )}
        </div>
      </div>

      {/* Chart */}
      <CardContent className="p-3 sm:p-6 pt-2 flex-1 flex flex-col justify-between">
        {children}
      </CardContent>
    </Card>
  );
}