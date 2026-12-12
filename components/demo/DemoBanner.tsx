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
      className="z-40 flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2 text-xs text-foreground"
    >
      <div className="flex flex-wrap items-center gap-2 font-mono">
        <Link
          href="/"
          className="inline-flex items-center gap-2 transition hover:opacity-80"
          title="Back to Demo Landing Page"
        >
          <span className="inline-flex h-2 w-2 rounded-full bg-positive" aria-hidden="true" />
          <span className="font-semibold tracking-tight text-foreground">
            {DEMO_COMPANY_META.shortName}
          </span>
        </Link>
        <span className="text-muted-foreground" aria-hidden="true">
          ·
        </span>
        <span className="text-foreground/75">{DEMO_COMPANY_META.bannerText}</span>
      </div>

      <div className="flex flex-wrap items-center gap-2 sm:gap-3 font-mono">
        <Link
          href="/"
          className="inline-flex items-center gap-1 border border-border bg-background px-2.5 py-1 text-[11px] font-medium text-foreground transition hover:bg-accent"
        >
          <ArrowLeft className="h-3 w-3" />
          <span>Demo Home</span>
        </Link>

        <button
          type="button"
          onClick={handleReplayTour}
          className="inline-flex items-center gap-1.5 border border-border bg-background px-2.5 py-1 text-[11px] font-medium text-foreground transition hover:bg-accent"
        >
          <RotateCcw className="h-3 w-3 text-info" />
          <span>Guided Tour</span>
        </button>

        {isExternalHref(DEMO_COMPANY_META.deckUrl) ? (
          <a
            href={DEMO_COMPANY_META.deckUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 px-1.5 py-1 text-[11px] font-medium text-foreground/80 underline-offset-4 transition hover:text-foreground hover:underline"
          >
            <span>See the deck</span>
            <ExternalLink className="h-3 w-3" />
          </a>
        ) : (
          <Link
            href={DEMO_COMPANY_META.deckUrl}
            className="inline-flex items-center gap-1 px-1.5 py-1 text-[11px] font-medium text-foreground/80 underline-offset-4 transition hover:text-foreground hover:underline"
          >
            <span>See the deck</span>
          </Link>
        )}

        {isExternalHref(DEMO_COMPANY_META.waitlistUrl) ? (
          <a
            href={DEMO_COMPANY_META.waitlistUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 bg-primary px-3 py-1 text-[11px] font-medium text-primary-foreground transition hover:opacity-90"
          >
            <Sparkles className="h-3 w-3" />
            <span>Join the waitlist</span>
          </a>
        ) : (
          <Link
            href={DEMO_COMPANY_META.waitlistUrl}
            className="inline-flex items-center gap-1.5 bg-primary px-3 py-1 text-[11px] font-medium text-primary-foreground transition hover:opacity-90"
          >
            <Sparkles className="h-3 w-3" />
            <span>Join the waitlist</span>
          </Link>
        )}
      </div>
    </div>
  );
}
