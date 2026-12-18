"use client";

import { useId } from "react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Reusable "From / To" date-range filter for list-page toolbars.
 *
 * Setting both fields to the same day filters to that exact date — there is
 * deliberately no separate "exact date" control, since From=To already
 * expresses it with no extra UI.
 *
 * This exists because several list pages already accept `dateFrom`/`dateTo`
 * as URL/query params (built so the AI assistant can redirect a user to a
 * pre-filtered page — see lib/ai/memoryFlow.ts), but had no on-page control
 * for a person to set that same filter manually. Drop this into a page's
 * toolbar next to its existing search/status filters and wire it to the
 * page's own `dateFrom`/`dateTo` state — the fetch/query-building logic
 * those pages already have does not need to change.
 */
export function DateRangeFilter({
  dateFrom,
  dateTo,
  onDateFromChange,
  onDateToChange,
  className,
  inputClassName,
}: {
  dateFrom: string;
  dateTo: string;
  onDateFromChange: (value: string) => void;
  onDateToChange: (value: string) => void;
  className?: string;
  inputClassName?: string;
}) {
  const id = useId();
  const hasFilter = !!(dateFrom || dateTo);
  const dateInputClass = cn(
    "h-11 w-full min-w-[132px] sm:w-[152px] md:w-[162px] rounded-none border border-input bg-background px-2 sm:px-3 text-[11px] sm:text-[13px] font-medium leading-none tracking-tight text-foreground shadow-none",
    "[color-scheme:light] dark:[color-scheme:dark]",
    "hover:border-foreground/40 focus-visible:border-foreground focus-visible:ring-0",
    inputClassName,
  );

  return (
    <div className={cn("grid grid-cols-1 gap-2 sm:flex sm:flex-nowrap sm:items-center sm:gap-2.5 min-w-0 max-w-full", className)}>
      <div className="flex h-11 items-center gap-1.5 sm:gap-2 flex-1 sm:flex-initial min-w-0">
        <label
          htmlFor={`${id}-from`}
          className="w-8 sm:w-9 shrink-0 font-mono text-[10px] uppercase leading-none tracking-wider text-muted-foreground"
        >
          From
        </label>
        <Input
          id={`${id}-from`}
          name="dateFrom"
          type="date"
          value={dateFrom}
          onChange={(e) => onDateFromChange(e.target.value)}
          max={dateTo || undefined}
          className={dateInputClass}
        />
      </div>

      <div className="flex h-11 items-center gap-1.5 sm:gap-2 flex-1 sm:flex-initial min-w-0">
        <label
          htmlFor={`${id}-to`}
          className="w-6 sm:w-9 shrink-0 font-mono text-[10px] uppercase leading-none tracking-wider text-muted-foreground"
        >
          To
        </label>
        <Input
          id={`${id}-to`}
          name="dateTo"
          type="date"
          value={dateTo}
          onChange={(e) => onDateToChange(e.target.value)}
          min={dateFrom || undefined}
          className={dateInputClass}
        />
      </div>

      {hasFilter && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-11 w-9 shrink-0 text-muted-foreground hover:text-foreground"
          onClick={() => {
            onDateFromChange("");
            onDateToChange("");
          }}
          aria-label="Clear date filter"
        >
          <X className="h-4 w-4" />
        </Button>
      )}
    </div>
  );
}
