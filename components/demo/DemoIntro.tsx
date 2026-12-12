"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { signIn } from "next-auth/react";
import { ArrowRight, Building2, CheckCircle2, Compass, Loader2, ShieldCheck, Sparkles } from "lucide-react";
import {
  DEMO_COMPANY_META,
  DEMO_TENANT_ID,
} from "@/lib/demo/config";

export function DemoIntro() {
  const router = useRouter();
  const [loadingTarget, setLoadingTarget] = useState<"finance" | "tour" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleEnterDemo = async (target: "finance" | "tour") => {
    if (loadingTarget) return;
    setError(null);
    setLoadingTarget(target);

    try {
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
    <div className="min-h-screen bg-gradient-to-br from-slate-50 via-white to-blue-50/60 px-4 py-10 text-slate-900 dark:from-slate-950 dark:via-slate-950 dark:to-slate-900 dark:text-slate-100">
      <div className="mx-auto flex max-w-4xl flex-col items-center">
        <div className="mb-6 inline-flex items-center gap-2 rounded-full border border-blue-200 bg-blue-50 px-3.5 py-1 text-xs font-semibold text-blue-800 dark:border-blue-800/70 dark:bg-blue-950/60 dark:text-blue-200">
          <Sparkles className="h-3.5 w-3.5" />
          <span>Public Interactive Demo · No Sign-Up Required</span>
        </div>

        <div className="w-full rounded-2xl border border-slate-200/90 bg-white p-6 shadow-xl shadow-slate-200/50 sm:p-10 dark:border-slate-800 dark:bg-slate-900/90 dark:shadow-none">
          <div className="flex flex-col gap-6">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-5 dark:border-slate-800">
              <div className="flex items-center gap-3">
                <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-slate-900 text-white dark:bg-blue-600">
                  <Building2 className="h-5 w-5" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                    {DEMO_COMPANY_META.name}
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {DEMO_COMPANY_META.industry} · {DEMO_COMPANY_META.city} · GSTIN{" "}
                    {DEMO_COMPANY_META.gstin}
                  </p>
                </div>
              </div>
              <span className="rounded-md bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
                Data resets nightly
              </span>
            </div>

            <div className="space-y-3">
              <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-4xl dark:text-white">
                Explore Aupulens ERP with 24 months of real-scale financial operations
              </h1>
              <p className="max-w-2xl text-sm leading-relaxed text-slate-600 sm:text-base dark:text-slate-300">
                Step inside as Kaveri Precision&apos;s Finance team (₹7.44 Cr FY25–26 revenue, ₹73.6 L bank balance). Review today&apos;s held vendor payment,
                reconcile HDFC bank lines, inspect GST &amp; TDS postings, drill into a live Schedule III
                P&amp;L, and query the Finance Assistant backed directly by posted journals.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="rounded-xl border border-slate-200/80 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-slate-950/50">
                <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  Dataset Scale
                </p>
                <p className="mt-1 text-lg font-bold text-slate-900 dark:text-white">
                  4,317 Journals
                </p>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  Balanced across 53 Indian COA accounts
                </p>
              </div>
              <div className="rounded-xl border border-slate-200/80 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-slate-950/50">
                <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  Sales &amp; Purchases
                </p>
                <p className="mt-1 text-lg font-bold text-slate-900 dark:text-white">
                  422 Invoices · 843 Bills
                </p>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  Plus 1,510 bank lines &amp; 24 payroll runs
                </p>
              </div>
              <div className="rounded-xl border border-slate-200/80 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-slate-950/50">
                <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  Guided Finance Tour
                </p>
                <p className="mt-1 text-lg font-bold text-slate-900 dark:text-white">
                  6 Live Stops
                </p>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  Bill AI, Follow-ups, Payout hold &amp; P&amp;L
                </p>
              </div>
            </div>

            {error && (
              <div
                role="alert"
                className="rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
              >
                {error}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <button
                type="button"
                onClick={() => handleEnterDemo("tour")}
                disabled={loadingTarget !== null}
                className="inline-flex items-center gap-2 rounded-xl bg-slate-900 px-5 py-3 text-sm font-semibold text-white shadow-sm transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-70 dark:bg-blue-600 dark:hover:bg-blue-500"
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
                className="inline-flex items-center gap-2 rounded-xl border border-slate-300 bg-white px-5 py-3 text-sm font-semibold text-slate-800 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-70 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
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
            </div>

            <div className="flex flex-wrap items-center gap-4 border-t border-slate-100 pt-4 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
              <span className="inline-flex items-center gap-1.5">
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
                One-click instant workspace entry
              </span>
              <span className="inline-flex items-center gap-1.5">
                <ShieldCheck className="h-3.5 w-3.5 text-blue-600" />
                Sandboxed database · Admin security &amp; external sends disabled
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
