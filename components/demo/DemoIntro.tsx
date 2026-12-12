"use client";

import React, { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { signIn, useSession } from "next-auth/react";
import {
  ArrowRight,
  Building2,
  CheckCircle2,
  Compass,
  Loader2,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { Logo } from "@/components/Logo";
import { ThemeToggle } from "@/components/ThemeToggle";
import { DEMO_COMPANY_META, DEMO_TENANT_ID } from "@/lib/demo/config";

const LEDGER_PREVIEW = [
  { label: "HDFC Bank Closing", value: "₹73.62 L", detail: "A/c 111100 · 1,510 lines" },
  { label: "Trade Receivables", value: "₹1.06 Cr", detail: "34 open customer invoices" },
  { label: "Trade Payables", value: "₹38.49 L", detail: "21 open vendor bills" },
  { label: "FY25–26 Revenue", value: "₹7.44 Cr", detail: "4,317 posted journals" },
] as const;

const TOUR_HIGHLIGHTS = [
  { step: "01", title: "Control Tower Brief", desc: "Release held ₹4.80 L payout (VEN-023)" },
  { step: "02", title: "Bill 3-Way Match & GST", desc: "Sri Lakshmi Castings PO + GRN + HSN audit" },
  { step: "03", title: "Overdue AR Queue", desc: "Kalinga Mining (>90d) dunning & GSTIN checks" },
  { step: "04", title: "HDFC Bank Reconciliation", desc: "Auto-clear 38 matched lines + 3 exceptions" },
  { step: "05", title: "Schedule III P&L + AI", desc: "Drill lines to vouchers & query 5 live prompts" },
] as const;

export function DemoIntro() {
  const router = useRouter();
  const { status } = useSession();
  const [loadingTarget, setLoadingTarget] = useState<"finance" | "tour" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleEnterDemo = async (target: "finance" | "tour") => {
    if (loadingTarget) return;
    setError(null);
    setLoadingTarget(target);

    try {
      if (status !== "authenticated") {
        const result = await signIn("credentials", {
          demoEnter: "true",
          tenantId: DEMO_TENANT_ID,
          redirect: false,
        });

        if (result?.error) {
          setError("Could not open the demo session. Please try again.");
          setLoadingTarget(null);
          return;
        }
      }

      if (typeof window !== "undefined") {
        try {
          window.localStorage.setItem("aupulens_demo_tour_step", "0");
          window.localStorage.setItem("aupulens_demo_tour_dismissed", "false");
        } catch {
          // Ignore storage error
        }
      }

      router.replace(target === "tour" ? "/finance?tour=1" : "/finance");
      router.refresh();
    } catch {
      setError("Network error while starting the demo. Please retry.");
      setLoadingTarget(null);
    }
  };

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col">
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <Link
              href="/"
              aria-label="Aupulens demo home"
              className="flex shrink-0 items-center transition hover:opacity-80"
            >
              <Logo width={104} height={28} priority />
            </Link>
            <span className="hidden h-4 w-px shrink-0 bg-border sm:inline-block" aria-hidden="true" />
            <span className="hidden truncate font-mono text-xs text-foreground/70 sm:inline-block">
              {DEMO_COMPANY_META.name} · GSTIN {DEMO_COMPANY_META.gstin}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2 sm:gap-3">
            <span className="hidden items-center gap-1.5 whitespace-nowrap border border-border bg-background px-2.5 py-1 font-mono text-[11px] text-foreground/80 lg:inline-flex">
              <span className="h-1.5 w-1.5 rounded-full bg-positive" aria-hidden="true" />
              <span>Resets nightly · 2 AM IST</span>
            </span>
            <ThemeToggle />
            <Link
              href={DEMO_COMPANY_META.deckUrl}
              className="hidden shrink-0 whitespace-nowrap border border-border bg-background px-3 py-1.5 font-mono text-xs font-medium text-foreground transition hover:bg-accent sm:inline-flex"
            >
              See the deck
            </Link>
            <Link
              href={DEMO_COMPANY_META.waitlistUrl}
              className="inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 bg-primary px-3 py-1.5 font-mono text-xs font-medium text-primary-foreground transition hover:opacity-90"
            >
              <Sparkles className="h-3 w-3" />
              <span>Join Waitlist</span>
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-6xl flex-1 items-center px-4 py-8 sm:px-6 sm:py-12">
        <div className="grid w-full grid-cols-1 items-start gap-8 lg:grid-cols-12 lg:gap-10">
          <section className="space-y-6 lg:col-span-7">
            <div className="inline-flex items-center gap-2 border border-border bg-card px-3 py-1 font-mono text-[11px] uppercase tracking-wider text-foreground/85">
              <Sparkles className="h-3.5 w-3.5 text-info" />
              <span>Public Interactive Demo · No Sign-Up Required</span>
            </div>

            <div className="space-y-4">
              <h1 className="font-sans text-3xl font-medium tracking-tight text-foreground sm:text-4xl lg:text-[42px] lg:leading-[1.12]">
                Explore Aupulens ERP on 24 months of live Indian books.
              </h1>
              <p className="max-w-xl font-sans text-sm leading-relaxed text-foreground/75 sm:text-base">
                Step inside <strong className="font-medium text-foreground">{DEMO_COMPANY_META.name}</strong> ({DEMO_COMPANY_META.city}) — a ₹7.44 Cr precision machining manufacturer with complete GST billing, 3-way PO matching, HDFC bank reconciliation, payroll, and Schedule III statements.
              </p>
            </div>

            <div className="grid grid-cols-1 divide-y border border-border bg-card font-mono sm:grid-cols-3 sm:divide-x sm:divide-y-0">
              <div className="flex items-center justify-between p-3.5 sm:block">
                <div>
                  <p className="text-[11px] uppercase text-muted-foreground">Ledger Entries</p>
                  <p className="mt-0.5 text-[11px] text-foreground/65 sm:hidden">53 COA accounts</p>
                </div>
                <p className="text-base font-medium text-foreground sm:mt-1 sm:text-lg">4,317</p>
                <p className="mt-0.5 hidden text-[11px] text-foreground/65 sm:block">53 COA accounts</p>
              </div>
              <div className="flex items-center justify-between p-3.5 sm:block">
                <div>
                  <p className="text-[11px] uppercase text-muted-foreground">Sales &amp; AP</p>
                  <p className="mt-0.5 text-[11px] text-foreground/65 sm:hidden">Invoices &amp; bills</p>
                </div>
                <p className="text-base font-medium text-foreground sm:mt-1 sm:text-lg">422 · 843</p>
                <p className="mt-0.5 hidden text-[11px] text-foreground/65 sm:block">Invoices &amp; bills</p>
              </div>
              <div className="flex items-center justify-between p-3.5 sm:block">
                <div>
                  <p className="text-[11px] uppercase text-muted-foreground">Bank &amp; HR</p>
                  <p className="mt-0.5 text-[11px] text-foreground/65 sm:hidden">HDFC lines · 24 payrolls</p>
                </div>
                <p className="text-base font-medium text-foreground sm:mt-1 sm:text-lg">1,510</p>
                <p className="mt-0.5 hidden text-[11px] text-foreground/65 sm:block">HDFC lines · 24 payrolls</p>
              </div>
            </div>

            {error && (
              <div
                role="alert"
                className="border border-destructive bg-card px-4 py-2.5 font-mono text-xs text-destructive"
              >
                {error}
              </div>
            )}

            <div className="flex flex-col gap-3 pt-1 font-mono sm:flex-row sm:flex-wrap sm:items-center">
              <button
                type="button"
                onClick={() => handleEnterDemo("tour")}
                disabled={loadingTarget !== null}
                className="inline-flex w-full items-center justify-center gap-2 whitespace-nowrap bg-primary px-5 py-3 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-70 sm:w-auto"
              >
                {loadingTarget === "tour" ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>Opening Kaveri Precision...</span>
                  </>
                ) : (
                  <>
                    <Compass className="h-4 w-4" />
                    <span>Start Guided Finance Tour</span>
                    <ArrowRight className="h-4 w-4" />
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={() => handleEnterDemo("finance")}
                disabled={loadingTarget !== null}
                className="inline-flex w-full items-center justify-center gap-2 whitespace-nowrap border border-border bg-card px-5 py-3 text-sm font-medium text-foreground transition hover:bg-accent disabled:cursor-not-allowed disabled:opacity-70 sm:w-auto"
              >
                {loadingTarget === "finance" ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>Entering workspace...</span>
                  </>
                ) : (
                  <span>Open Finance Workspace</span>
                )}
              </button>

              <Link
                href={DEMO_COMPANY_META.deckUrl}
                className="inline-flex items-center justify-center gap-1.5 whitespace-nowrap px-3 py-2 text-xs font-medium text-foreground/80 underline-offset-4 transition hover:text-foreground hover:underline sm:justify-start sm:py-3"
              >
                <span>See product deck</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </div>

            <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-border pt-4 font-mono text-xs text-foreground/70">
              <span className="inline-flex items-center gap-1.5">
                <CheckCircle2 className="h-3.5 w-3.5 text-positive" />
                One-click instant workspace entry
              </span>
              <span className="inline-flex items-center gap-1.5">
                <ShieldCheck className="h-3.5 w-3.5 text-info" />
                Isolated sandbox DB · External sends &amp; AI billing disabled
              </span>
            </div>
          </section>

          <aside className="border border-border bg-card lg:col-span-5">
            <div className="flex items-center justify-between border-b border-border px-4 py-3 font-mono">
              <div className="flex items-center gap-2">
                <Building2 className="h-4 w-4 text-foreground/80" />
                <span className="text-xs font-medium uppercase tracking-wider text-foreground">
                  Kaveri Live Snapshot
                </span>
              </div>
              <span className="text-[11px] font-medium text-positive">
                ₹0.00 TB Variance
              </span>
            </div>

            <div className="grid grid-cols-1 gap-px border-b border-border bg-border font-mono sm:grid-cols-2">
              {LEDGER_PREVIEW.map((item) => (
                <div key={item.label} className="min-w-0 bg-card p-4">
                  <p className="text-[11px] text-muted-foreground">{item.label}</p>
                  <p className="mt-1 text-lg font-medium text-foreground">{item.value}</p>
                  <p className="mt-0.5 text-[11px] text-foreground/65">{item.detail}</p>
                </div>
              ))}
            </div>

            <div className="p-4">
              <p className="mb-3 font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                Inside the 6-Stop CFO Walkthrough
              </p>
              <div className="space-y-2.5">
                {TOUR_HIGHLIGHTS.map((item) => (
                  <div
                    key={item.step}
                    className="flex items-start gap-3 border border-border/70 bg-background px-3 py-2"
                  >
                    <span className="font-mono text-[11px] font-medium text-info">
                      {item.step}
                    </span>
                    <div className="min-w-0">
                      <p className="font-sans text-xs font-medium text-foreground">{item.title}</p>
                      <p className="font-sans text-[11px] text-foreground/70">{item.desc}</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </aside>
        </div>
      </main>
    </div>
  );
}
