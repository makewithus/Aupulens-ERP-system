"use client";

import React, { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Compass,
  ExternalLink,
  Loader2,
  Minimize2,
  RotateCcw,
  Sparkles,
  X,
} from "lucide-react";
import { DEMO_COMPANY_META, isDemoMode } from "@/lib/demo/config";

export interface DemoTourStop {
  id: string;
  stepNumber: number;
  title: string;
  description: string;
  route: string;
  ctaLabel: string;
}

export const DEMO_TOUR_STOPS: readonly DemoTourStop[] = [
  {
    id: "morning-brief",
    stepNumber: 1,
    title: "Morning Brief & Needs You",
    description:
      "Review Kaveri Precision's closing bank balance (₹73.6 L), receivables (₹1.06 Cr), and the 5 items waiting for Finance sign-off.",
    route: "/finance",
    ctaLabel: "Open Finance Home",
  },
  {
    id: "vendor-bill",
    stepNumber: 2,
    title: "Vendor Bill 3-Way Match & GST",
    description:
      "Inspect Sri Lakshmi Castings' latest invoice (SRI-4704) matched automatically against PO/2026-27/0113, GRN, HSN, and 9%+9% GST.",
    route: "/finance/demo/bill/sri-lakshmi",
    ctaLabel: "Inspect Bill Match",
  },
  {
    id: "ar-followup",
    stepNumber: 3,
    title: "Overdue Receivables Queue",
    description:
      "Inspect Kalinga Mining Equipment (>90 days overdue) and Nilgiri Pumps among 34 live open customer invoices.",
    route: "/finance/demo/receivables",
    ctaLabel: "View Open AR",
  },
  {
    id: "approve-payment",
    stepNumber: 4,
    title: "Approve Held Vendor Payment",
    description:
      "₹4,80,000 to Coimbatore Heat Treaters LLP (VEN-023) is held by policy (first payment > ₹1 L to a new vendor). Release it live.",
    route: "/finance",
    ctaLabel: "Jump to Payment Hold",
  },
  {
    id: "bank-recon",
    stepNumber: 5,
    title: "Bank Match & Exceptions",
    description:
      "Inspect the 41 open HDFC statement lines: 38 matched transfers ready to clear, 2 TDS short-receipts, and 1 unknown ₹23,600 credit.",
    route: "/finance/demo/activity",
    ctaLabel: "Open Bank Batch",
  },
  {
    id: "pnl-drill",
    stepNumber: 6,
    title: "Schedule III P&L Drill-Down",
    description:
      "Explore revenue and expenses grouped directly into Indian Schedule III P&L headings — click any row to view posted journals.",
    route: "/finance/demo/pnl",
    ctaLabel: "Open Schedule III P&L",
  },
] as const;

const STEP_STORAGE_KEY = "aupulens_demo_tour_step";
const DISMISS_STORAGE_KEY = "aupulens_demo_tour_dismissed";

export function DemoTour() {
  const router = useRouter();
  const pathname = usePathname();
  const [step, setStep] = useState<number>(0);
  const [dismissed, setDismissed] = useState<boolean>(false);
  const [minimized, setMinimized] = useState<boolean>(false);
  const [mounted, setMounted] = useState<boolean>(false);
  const [approving, setApproving] = useState<boolean>(false);
  const [approvedVen023, setApprovedVen023] = useState<boolean>(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  useEffect(() => {
    setMounted(true);
    try {
      const savedStep = Number(window.localStorage.getItem(STEP_STORAGE_KEY) || "0");
      if (Number.isFinite(savedStep) && savedStep >= 0 && savedStep <= DEMO_TOUR_STOPS.length) {
        setStep(savedStep);
      }
      const savedDismiss = window.localStorage.getItem(DISMISS_STORAGE_KEY) === "true";
      const hasTourQuery = window.location.search.includes("tour=1");
      setDismissed(hasTourQuery ? false : savedDismiss);
    } catch {
      // Ignore storage failures
    }

    const onOpen = (e: Event) => {
      const custom = e as CustomEvent<{ step?: number }>;
      const next = typeof custom.detail?.step === "number" ? custom.detail.step : 0;
      setStep(next);
      setDismissed(false);
      setMinimized(false);
    };
    window.addEventListener("aupulens:demo-tour-open", onOpen);
    return () => window.removeEventListener("aupulens:demo-tour-open", onOpen);
  }, []);

  if (!isDemoMode() || !mounted) return null;

  const updateStep = (nextStep: number, navigateToRoute = false) => {
    const clamped = Math.max(0, Math.min(DEMO_TOUR_STOPS.length, nextStep));
    setStep(clamped);
    setActionNotice(null);
    try {
      window.localStorage.setItem(STEP_STORAGE_KEY, String(clamped));
      window.localStorage.setItem(DISMISS_STORAGE_KEY, "false");
    } catch {
      // Ignore storage error
    }
    if (navigateToRoute && clamped < DEMO_TOUR_STOPS.length) {
      const target = DEMO_TOUR_STOPS[clamped].route;
      if (pathname !== target) router.push(target);
    }
  };

  const handleDismiss = () => {
    setDismissed(true);
    try {
      window.localStorage.setItem(DISMISS_STORAGE_KEY, "true");
    } catch {
      // Ignore storage error
    }
  };

  const handleApproveHeldPayment = async () => {
    if (approving || approvedVen023) return;
    setApproving(true);
    setActionNotice(null);
    try {
      const res = await fetch("/api/demo/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve_payment" }),
      });
      const json = await res.json();
      if (res.ok && json.success) {
        setApprovedVen023(true);
        setActionNotice("Approved ₹4,80,000 payout to VEN-023.");
        window.dispatchEvent(new CustomEvent("aupulens:demo-data-updated"));
      } else {
        setActionNotice(json.error || "Could not approve payment.");
      }
    } catch {
      setActionNotice("Network error while approving payment.");
    } finally {
      setApproving(false);
    }
  };

  if (dismissed) {
    return (
      <button
        type="button"
        onClick={() => updateStep(step, false)}
        className="fixed bottom-4 right-4 z-50 inline-flex items-center gap-2 border border-border bg-card px-3.5 py-2 font-mono text-xs font-medium text-foreground shadow-2xl transition hover:bg-accent"
      >
        <Compass className="h-3.5 w-3.5 text-info" />
        <span>Resume Tour</span>
      </button>
    );
  }

  if (minimized) {
    return (
      <div className="fixed bottom-4 right-4 z-50 flex items-center gap-2 border border-border bg-card px-3.5 py-2 font-mono text-xs font-medium text-foreground shadow-2xl">
        <Compass className="h-3.5 w-3.5 text-info" />
        <button type="button" onClick={() => setMinimized(false)} className="hover:underline">
          {step < DEMO_TOUR_STOPS.length
            ? `Guided Tour (${step + 1}/${DEMO_TOUR_STOPS.length})`
            : "Tour Complete"}
        </button>
        <button
          type="button"
          onClick={handleDismiss}
          aria-label="Close guided tour"
          className="ml-1 text-muted-foreground hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }

  const isSummary = step >= DEMO_TOUR_STOPS.length;
  const current = !isSummary ? DEMO_TOUR_STOPS[step] : null;

  return (
    <aside
      aria-label="Guided finance demo tour"
      className="fixed bottom-4 right-4 z-50 w-[370px] max-w-[calc(100vw-2rem)] border border-border bg-card p-4 text-card-foreground shadow-2xl"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border pb-2.5">
        <div className="flex items-center gap-2">
          <span className="inline-flex h-6 w-6 items-center justify-center bg-primary text-primary-foreground">
            <Compass className="h-3.5 w-3.5" />
          </span>
          <span className="font-mono text-xs font-medium text-foreground">
            {isSummary ? "Demo Tour Complete" : `Stop ${current!.stepNumber} of ${DEMO_TOUR_STOPS.length}`}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setMinimized(true)}
            aria-label="Minimize guided tour"
            className="p-1 text-muted-foreground transition hover:bg-accent hover:text-foreground"
          >
            <Minimize2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={handleDismiss}
            aria-label="Dismiss guided tour"
            className="p-1 text-muted-foreground transition hover:bg-accent hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {!isSummary && current ? (
        <div className="mt-3 space-y-3">
          <div>
            <h3 className="font-sans text-sm font-semibold text-foreground">{current.title}</h3>
            <p className="mt-1 font-sans text-xs leading-relaxed text-foreground/75">
              {current.description}
            </p>
          </div>

          {current.id === "approve-payment" && (
            <div className="border border-border bg-background p-3">
              <div className="flex items-center justify-between gap-2 font-mono text-xs">
                <span className="font-medium text-foreground">
                  VEN-023 · ₹4,80,000
                </span>
                <span className={`text-[11px] font-medium uppercase ${approvedVen023 ? "text-positive" : "text-warning"}`}>
                  {approvedVen023 ? "Approved" : "Held"}
                </span>
              </div>
              <button
                type="button"
                onClick={handleApproveHeldPayment}
                disabled={approving || approvedVen023}
                className="mt-2.5 inline-flex w-full items-center justify-center gap-1.5 bg-primary px-3 py-2 font-mono text-xs font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-70"
              >
                {approving ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>Approving...</span>
                  </>
                ) : approvedVen023 ? (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span>Payment Released</span>
                  </>
                ) : (
                  <span>Approve ₹4.8 L Payment</span>
                )}
              </button>
            </div>
          )}

          {actionNotice && (
            <p className="font-mono text-xs font-medium text-positive">
              {actionNotice}
            </p>
          )}

          <div className="flex items-center justify-between gap-2 pt-1 font-mono">
            <button
              type="button"
              onClick={() => updateStep(step - 1, true)}
              disabled={step === 0}
              className="inline-flex items-center gap-1 border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-foreground transition hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>Back</span>
            </button>

            <div className="flex items-center gap-1.5">
              {pathname !== current.route && (
                <button
                  type="button"
                  onClick={() => router.push(current.route)}
                  className="border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-foreground transition hover:bg-accent"
                >
                  {current.ctaLabel}
                </button>
              )}
              <button
                type="button"
                onClick={() => updateStep(step + 1, true)}
                className="inline-flex items-center gap-1 bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition hover:opacity-90"
              >
                <span>{step === DEMO_TOUR_STOPS.length - 1 ? "Finish" : "Next"}</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="mt-3 space-y-3">
          <p className="font-sans text-xs leading-relaxed text-foreground/75">
            You&apos;ve walked through Kaveri Precision&apos;s live GST bill check, overdue AR
            queue, payment approval, bank reconciliation batch, and Schedule III P&amp;L. Keep
            exploring Sales, Inventory, Manufacturing, Payroll, or ask the curated AI Assistant.
          </p>
          <div className="flex flex-wrap gap-2 font-mono">
            <a
              href={DEMO_COMPANY_META.waitlistUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex flex-1 items-center justify-center gap-1.5 bg-primary px-3 py-2 text-xs font-medium text-primary-foreground transition hover:opacity-90"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>Join the waitlist</span>
            </a>
            <a
              href={DEMO_COMPANY_META.deckUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center justify-center gap-1 border border-border bg-background px-3 py-2 text-xs font-medium text-foreground transition hover:bg-accent"
            >
              <span>Deck</span>
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
          <div className="flex items-center justify-between pt-1 font-mono">
            <button
              type="button"
              onClick={() => updateStep(0, true)}
              className="inline-flex items-center gap-1 text-xs font-medium text-info hover:underline"
            >
              <RotateCcw className="h-3 w-3" />
              <span>Replay tour</span>
            </button>
            <button
              type="button"
              onClick={handleDismiss}
              className="text-xs text-muted-foreground hover:text-foreground"
            >
              Keep exploring freely
            </button>
          </div>
        </div>
      )}
    </aside>
  );
}

