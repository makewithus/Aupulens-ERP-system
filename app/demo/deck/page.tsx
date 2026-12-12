"use client";

import React, { useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  ArrowRight,
  Building2,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Compass,
  FileCheck2,
  Landmark,
  ShieldCheck,
  Sparkles,
  TrendingUp,
} from "lucide-react";
import { Logo } from "@/components/Logo";
import { ThemeToggle } from "@/components/ThemeToggle";

interface DeckSlide {
  id: string;
  tag: string;
  title: string;
  subtitle: string;
  metrics: Array<{ label: string; value: string }>;
  bullets: string[];
  ctaHref: string;
  ctaLabel: string;
}

const SLIDES: readonly DeckSlide[] = [
  {
    id: "overview",
    tag: "01 · PRODUCT OVERVIEW",
    title: "See an ERP that does the accounting work — with Schedule III discipline.",
    subtitle:
      "Aupulens replaces disconnected billing tools, manual spreadsheets, and brittle ERPs with one Indian-first system built around an enforced double-entry kernel.",
    metrics: [
      { label: "Sample Company", value: "Kaveri Precision" },
      { label: "Dataset Span", value: "24 Months" },
      { label: "FY25–26 Revenue", value: "₹7.44 Cr" },
      { label: "Trial Balance Diff", value: "₹0.00" },
    ],
    bullets: [
      "Every invoice, bill, receipt, stock move, and payroll run posts atomic, immutable double-entry journals.",
      "AI assistance sits cleanly beside deterministic posting guards — zero rogue AI numbers or invented figures.",
      "Schedule III Balance Sheet & P&L trace directly down to vendor bills, GST breakup, and individual vouchers.",
    ],
    ctaHref: "/finance",
    ctaLabel: "Open Live Control Tower",
  },
  {
    id: "bill-ai",
    tag: "02 · STOP 2 — AUTONOMOUS BILL CHECKS",
    title: "A vendor bill reads itself, matches PO & GRN, and checks GST compliance.",
    subtitle:
      "Uploaded supplier invoices are validated against active GSTIN, Coimbatore state place-of-supply (CGST/SGST vs IGST), HSN rates, and received quantities before posting.",
    metrics: [
      { label: "Sample Supplier", value: "Sri Lakshmi" },
      { label: "Bill Reference", value: "SRI-4704" },
      { label: "Taxable + 18% GST", value: "₹1,36,940.89" },
      { label: "3-Way Match", value: "100% Exact" },
    ],
    bullets: [
      "Catches vendor GSTIN / state-code mismatches automatically before input credit enters GSTR-2B claims.",
      "Requires explicit human release when first-time vendor payouts cross policy limits (like VEN-023 ₹4.80 L).",
      "Inspect the exact journal lines (`113100 Raw Materials`, `114100/114200 Input GST`, `210100 Payables`).",
    ],
    ctaHref: "/finance/demo/bill/sri-lakshmi",
    ctaLabel: "Inspect Bill AI Screen",
  },
  {
    id: "receivables-recon",
    tag: "03 · STOPS 3 & 5 — RECEIVABLES & BANK RECONCILIATION",
    title: "Clear high-confidence bank feeds in one click and catch TDS short-receipts.",
    subtitle:
      "Indian collections routinely arrive net of Section 194C/194J TDS or via multi-invoice NEFT runs. Aupulens isolates real exceptions instead of hiding discrepancies.",
    metrics: [
      { label: "Open AR Balance", value: "₹1.06 Cr" },
      { label: "Open Customer Invoices", value: "34 Invoices" },
      { label: "HDFC Closing Bank", value: "₹73.62 L" },
      { label: "HDFC Open Batch", value: "38 Auto · 3 Hold" },
    ],
    bullets: [
      "Flags Kalinga Mining (>90 days overdue) with pre-drafted reminder details linked to GSTIN & invoice trail.",
      "Separates 38 exact-UTR matches from 2 probable 2% TDS short-receipts and 1 unidentified ₹23,600 credit.",
      "Approve held payouts and clear bank lines live in this demo — nightly reset restores clean books at 2 AM IST.",
    ],
    ctaHref: "/finance/demo/activity",
    ctaLabel: "Open Bank Recon Demo",
  },
  {
    id: "schedule-iii",
    tag: "04 · STOP 4 — SCHEDULE III AUDIT DRILL-DOWN",
    title: "From P&L totals down to exact posted journal vouchers in one click.",
    subtitle:
      "Finance heads and auditors can trace any Schedule III P&L heading through account balances down to every posted entry across 4,317 balanced journals.",
    metrics: [
      { label: "COA Structure", value: "53 Schedule III" },
      { label: "Posted Journals", value: "4,317 Entries" },
      { label: "Oct Seasonal Dip", value: "₹46.18 L Sales" },
      { label: "Nov Rebound", value: "₹57.48 L Sales" },
    ],
    bullets: [
      "Every Balance Sheet and P&L total ties cleanly to `posted` journals — zero stale summary caches.",
      "Supports Division I & Division II Schedule III mapping, period locks, and opening balance reconciliation.",
      "Try asking the built-in Finance AI Assistant why profit dipped in October for instant ledger-backed answers.",
    ],
    ctaHref: "/finance/demo/pnl",
    ctaLabel: "Explore Schedule III P&L",
  },
  {
    id: "operations",
    tag: "05 · FULL CONNECTED ERP",
    title: "Sales, Inventory, Manufacturing, HR Payroll, CRM & Projects on one database.",
    subtitle:
      "No fragile webhooks syncing invoices across SaaS tools. Production orders, stock moves, payroll runs, and GST billing share the same ledger core.",
    metrics: [
      { label: "Production Orders", value: "361 MOs" },
      { label: "Stock Movements", value: "2,257 Moves" },
      { label: "Payroll Runs", value: "24 · 44 Staff" },
      { label: "CRM Leads & Deals", value: "311 · 70" },
    ],
    bullets: [
      "27 manufacturing items across 12 BOMs moving stock under FIFO/moving-average valuation (`₹1.11 Cr` closing).",
      "Complete Indian payroll runs computing EPF, ESI, PT, and TDS with attendance across 23,965 daily logs.",
      "Sandbox safeguards block bulk deletes, external email/GST filings, org edits, and billing changes automatically.",
    ],
    ctaHref: "/demo/waitlist",
    ctaLabel: "Request Dedicated Sandbox",
  },
] as const;

export default function DemoDeckPage() {
  const [index, setIndex] = useState(0);
  const slide = SLIDES[index];

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col">
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-2 px-4 py-3 sm:gap-4 sm:px-6">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <Link
              href="/"
              aria-label="Aupulens demo home"
              className="flex shrink-0 items-center transition hover:opacity-80"
            >
              <Logo width={104} height={28} priority />
            </Link>
            <span className="hidden h-4 w-px shrink-0 bg-border md:inline-block" aria-hidden="true" />
            <span className="hidden truncate font-mono text-xs text-foreground/70 md:inline-block">
              Product &amp; Finance Architecture Deck
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2 font-mono sm:gap-3">
            <ThemeToggle />
            <Link
              href="/"
              className="inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-foreground transition hover:bg-accent sm:px-3"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span className="sm:hidden">Back</span>
              <span className="hidden sm:inline">Back to Demo</span>
            </Link>
            <Link
              href="/demo/waitlist"
              className="inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground transition hover:opacity-90 sm:px-3"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span className="sm:hidden">Waitlist</span>
              <span className="hidden sm:inline">Join Waitlist</span>
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col justify-between gap-8 px-4 py-8 sm:px-6 sm:py-10">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap gap-1.5 font-mono">
            {SLIDES.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setIndex(idx)}
                className={`border px-3 py-1.5 text-xs font-medium transition ${
                  idx === index
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-card text-foreground/75 hover:bg-accent hover:text-foreground"
                }`}
              >
                0{idx + 1}
              </button>
            ))}
          </div>
          <span className="font-mono text-xs text-muted-foreground">
            Slide {index + 1} of {SLIDES.length}
          </span>
        </div>

        <section className="grid grid-cols-1 gap-6 border border-border bg-card p-4 sm:gap-8 sm:p-8 lg:grid-cols-12 lg:p-10">
          <div className="space-y-5 lg:col-span-7">
            <p className="font-mono text-xs font-medium uppercase tracking-wider text-info">
              {slide.tag}
            </p>
            <h1 className="font-sans text-2xl font-medium tracking-tight text-foreground sm:text-4xl sm:leading-[1.15]">
              {slide.title}
            </h1>
            <p className="font-sans text-sm leading-relaxed text-foreground/75 sm:text-base">
              {slide.subtitle}
            </p>

            <ul className="space-y-2.5 pt-2">
              {slide.bullets.map((b) => (
                <li key={b} className="flex items-start gap-2.5 text-sm text-foreground/85">
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-positive" />
                  <span className="font-sans leading-relaxed">{b}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="flex flex-col justify-between gap-6 border border-border bg-background p-5 lg:col-span-5">
            <div>
              <p className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                Verified Demo Proof Points
              </p>
              <div className="mt-4 grid grid-cols-1 gap-px border border-border bg-border font-mono sm:grid-cols-2">
                {slide.metrics.map((m) => (
                  <div key={m.label} className="min-w-0 bg-card p-3.5">
                    <p className="text-[11px] text-muted-foreground">{m.label}</p>
                    <p className="mt-1 text-base font-medium text-foreground">{m.value}</p>
                  </div>
                ))}
              </div>
            </div>

            <div className="space-y-3 border-t border-border pt-4">
              <div className="flex items-center gap-2 font-mono text-xs text-foreground/75">
                <ShieldCheck className="h-4 w-4 text-info" />
                <span>Live interactive environment · Kaveri Precision</span>
              </div>
              <Link
                href={slide.ctaHref}
                className="inline-flex w-full items-center justify-center gap-2 bg-primary px-4 py-2.5 font-mono text-xs font-medium text-primary-foreground transition hover:opacity-90"
              >
                <Compass className="h-4 w-4" />
                <span>{slide.ctaLabel}</span>
                <ArrowRight className="h-4 w-4" />
              </Link>
            </div>
          </div>
        </section>

        <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-border pt-4 font-mono sm:gap-3">
          <button
            type="button"
            onClick={() => setIndex((prev) => Math.max(0, prev - 1))}
            disabled={index === 0}
            className="inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 border border-border bg-card px-3 py-2 text-xs font-medium text-foreground transition hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40 sm:px-4"
          >
            <ChevronLeft className="h-4 w-4" />
            <span>Previous Slide</span>
          </button>

          <div className="flex items-center gap-3 text-xs text-muted-foreground">
            <span className="hidden items-center gap-1.5 sm:inline-flex">
              <Building2 className="h-3.5 w-3.5" /> Kaveri Precision
            </span>
            <span className="hidden items-center gap-1.5 sm:inline-flex">
              <FileCheck2 className="h-3.5 w-3.5" /> GST &amp; 3-Way Match
            </span>
            <span className="hidden items-center gap-1.5 sm:inline-flex">
              <Landmark className="h-3.5 w-3.5" /> Bank Recon
            </span>
            <span className="hidden items-center gap-1.5 sm:inline-flex">
              <TrendingUp className="h-3.5 w-3.5" /> Schedule III
            </span>
          </div>

          {index < SLIDES.length - 1 ? (
            <button
              type="button"
              onClick={() => setIndex((prev) => Math.min(SLIDES.length - 1, prev + 1))}
              className="inline-flex items-center gap-1.5 bg-primary px-4 py-2 text-xs font-medium text-primary-foreground transition hover:opacity-90"
            >
              <span>Next Slide</span>
              <ChevronRight className="h-4 w-4" />
            </button>
          ) : (
            <Link
              href="/demo/waitlist"
              className="inline-flex items-center gap-1.5 bg-primary px-4 py-2 text-xs font-medium text-primary-foreground transition hover:opacity-90"
            >
              <span>Join the Waitlist</span>
              <ArrowRight className="h-4 w-4" />
            </Link>
          )}
        </div>
      </main>
    </div>
  );
}

