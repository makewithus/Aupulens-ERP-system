"use client";

import { Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const LABEL = "Ask, do or find anything";
const openSearch = () => window.dispatchEvent(new CustomEvent("aupulens:open-command-bar"));

/** Module Home pages: the bar sits in the page there, and the header shows only a search icon. */
const HOME_PATHS = new Set(["/finance/today"]);
export const isModuleHome = (pathname: string | null) => HOME_PATHS.has(pathname ?? "");

/** The one search bar. `icon` is the small form the header uses on a module's Home. */
export function AskBar({ icon = false, className }: { icon?: boolean; className?: string }) {
  if (icon) {
    return (
      <Button type="button" variant="ghost" size="icon" onClick={openSearch} aria-label={LABEL} title="Search" className={cn("h-9 w-9 rounded-none", className)}>
        <Search className="h-4 w-4" />
      </Button>
    );
  }
  return (
    <button
      type="button"
      onClick={openSearch}
      className={cn(
        "flex h-9 min-w-0 items-center gap-2 border border-border bg-muted/50 px-3 text-left text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
        className,
      )}
    >
      <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span className="truncate">{LABEL}</span>
    </button>
  );
}
