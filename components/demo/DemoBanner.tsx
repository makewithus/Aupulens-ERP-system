"use client";

import React from "react";
import { Sparkles, ExternalLink, RotateCcw } from "lucide-react";
import { DEMO_COMPANY_META, isDemoMode } from "@/lib/demo/config";

export function DemoBanner() {
  if (!isDemoMode()) return null;

  const handleReplayTour = () => {
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem("aupulens_demo_tour_step", "0");
        window.localStorage.setItem("aupulens_demo_tour_dismissed", "false");
        window.dispatchEvent(new CustomEvent("aupulens:demo-tour-open", { detail: { step: 0 } }));
      } catch {
        // Ignore storage errors
      }
      if (!window.location.pathname.startsWith("/finance")) {
        window.location.href = "/finance?tour=1";
      }
    }
  };

  return (
    <div
      role="region"
      aria-label="Demo environment notice"
      className="z-40 flex flex-wrap items-center justify-between gap-2 border-b border-amber-300/70 bg-amber-50 px-4 py-1.5 text-xs text-amber-950 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-100"
    >
      <div className="flex items-center gap-2 font-medium">
        <span className="inline-flex h-2 w-2 rounded-full bg-emerald-500" aria-hidden="true" />
        <span className="font-semibold">{DEMO_COMPANY_META.shortName}</span>
        <span className="text-amber-700/70 dark:text-amber-300/60" aria-hidden="true">
          ·
        </span>
        <span>{DEMO_COMPANY_META.bannerText}</span>
      </div>

      <div className="flex flex-wrap items-center gap-2 sm:gap-3">
        <button
          type="button"
          onClick={handleReplayTour}
          className="inline-flex items-center gap-1 rounded-md border border-amber-300 bg-white/80 px-2.5 py-1 font-medium text-amber-950 transition hover:bg-white dark:border-amber-700 dark:bg-amber-900/40 dark:text-amber-100 dark:hover:bg-amber-900/70"
        >
          <RotateCcw className="h-3 w-3" />
          <span>Guided Tour</span>
        </button>

        <a
          href={DEMO_COMPANY_META.deckUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 font-medium text-amber-900 underline-offset-4 hover:underline dark:text-amber-200"
        >
          <span>See the deck</span>
          <ExternalLink className="h-3 w-3" />
        </a>

        <a
          href={DEMO_COMPANY_META.waitlistUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-2.5 py-1 font-semibold text-white transition hover:bg-slate-800 dark:bg-amber-400 dark:text-slate-950 dark:hover:bg-amber-300"
        >
          <Sparkles className="h-3 w-3" />
          <span>Join the waitlist</span>
        </a>
      </div>
    </div>
  );
}

