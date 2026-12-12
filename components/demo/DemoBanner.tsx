"use client";

import React from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { ArrowLeft, Sparkles, ExternalLink, RotateCcw } from "lucide-react";
import { DEMO_COMPANY_META, isDemoMode } from "@/lib/demo/config";

function isExternalHref(href: string): boolean {
  return /^https?:\/\//i.test(href);
}

export function DemoBanner() {
  const router = useRouter();
  const pathname = usePathname();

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
    }
    if (pathname !== "/finance") {
      router.push("/finance?tour=1");
    }
  };

  return (
    <div
      role="region"
      aria-label="Demo environment notice"
      className="z-40 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-border bg-card px-3 py-1.5 text-xs text-foreground sm:px-4 sm:py-2"
    >
      <div className="flex min-w-0 items-center gap-2 font-mono">
        <Link
          href="/"
          className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap transition hover:opacity-80"
          title="Back to Demo Landing Page"
        >
          <span className="inline-flex h-2 w-2 rounded-full bg-positive" aria-hidden="true" />
          <span className="font-semibold tracking-tight text-foreground">
            {DEMO_COMPANY_META.shortName}
          </span>
        </Link>
        <span className="hidden text-muted-foreground xl:inline" aria-hidden="true">
          ·
        </span>
        <span className="hidden truncate text-foreground/75 xl:inline">{DEMO_COMPANY_META.bannerText}</span>
        <span className="hidden truncate text-foreground/75 md:inline xl:hidden">· Nightly reset</span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 font-mono sm:gap-2.5">
        <Link
          href="/"
          className="inline-flex shrink-0 whitespace-nowrap items-center gap-1 border border-border bg-background px-2 py-1 text-[11px] font-medium text-foreground transition hover:bg-accent sm:px-2.5"
        >
          <ArrowLeft className="h-3 w-3" />
          <span className="sm:hidden">Home</span>
          <span className="hidden sm:inline">Demo Home</span>
        </Link>

        <button
          type="button"
          onClick={handleReplayTour}
          className="inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 border border-border bg-background px-2 py-1 text-[11px] font-medium text-foreground transition hover:bg-accent sm:px-2.5"
        >
          <RotateCcw className="h-3 w-3 text-info" />
          <span className="sm:hidden">Tour</span>
          <span className="hidden sm:inline">Guided Tour</span>
        </button>

        {isExternalHref(DEMO_COMPANY_META.deckUrl) ? (
          <a
            href={DEMO_COMPANY_META.deckUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="hidden shrink-0 whitespace-nowrap items-center gap-1 px-1.5 py-1 text-[11px] font-medium text-foreground/80 underline-offset-4 transition hover:text-foreground hover:underline sm:inline-flex"
          >
            <span>See the deck</span>
            <ExternalLink className="h-3 w-3" />
          </a>
        ) : (
          <Link
            href={DEMO_COMPANY_META.deckUrl}
            className="hidden shrink-0 whitespace-nowrap items-center gap-1 px-1.5 py-1 text-[11px] font-medium text-foreground/80 underline-offset-4 transition hover:text-foreground hover:underline sm:inline-flex"
          >
            <span>See the deck</span>
          </Link>
        )}

        {isExternalHref(DEMO_COMPANY_META.waitlistUrl) ? (
          <a
            href={DEMO_COMPANY_META.waitlistUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground transition hover:opacity-90 sm:px-3"
          >
            <Sparkles className="h-3 w-3" />
            <span className="sm:hidden">Waitlist</span>
            <span className="hidden sm:inline">Join the waitlist</span>
          </a>
        ) : (
          <Link
            href={DEMO_COMPANY_META.waitlistUrl}
            className="inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground transition hover:opacity-90 sm:px-3"
          >
            <Sparkles className="h-3 w-3" />
            <span className="sm:hidden">Waitlist</span>
            <span className="hidden sm:inline">Join the waitlist</span>
          </Link>
        )}
      </div>
    </div>
  );
}
