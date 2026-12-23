"use client";

import * as React from "react";
import { Progress as ProgressPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";

// indicatorClassName lets callers colour the bar by meaning (e.g. bg-(--negative) when over budget).
const Progress = React.forwardRef<
  React.ElementRef<typeof ProgressPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof ProgressPrimitive.Root> & { indicatorClassName?: string }
>(({ className, value, indicatorClassName, ...props }, ref) => {
  // Radix treats a value outside 0..max as unknown, so screen readers would get no figure; NaN and Infinity count as 0.
  const safe = Math.min(100, Math.max(0, Number.isFinite(value) ? Number(value) : 0));
  return (
  <ProgressPrimitive.Root ref={ref} value={safe} className={cn("relative h-1.5 w-full overflow-hidden bg-muted", className)} {...props}>
    <ProgressPrimitive.Indicator
      className={cn("h-full bg-primary transition-[width]", indicatorClassName)}
      style={{ width: `${safe}%` }}
    />
  </ProgressPrimitive.Root>
  );
});
Progress.displayName = ProgressPrimitive.Root.displayName;

export { Progress };
