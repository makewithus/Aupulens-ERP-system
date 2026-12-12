"use client";

import React, { useState } from "react";
import Link from "next/link";
import { ArrowLeft, ArrowRight, CheckCircle2, Loader2, ShieldCheck, Sparkles } from "lucide-react";
import { Logo } from "@/components/Logo";
import { ThemeToggle } from "@/components/ThemeToggle";

export default function DemoWaitlistPage() {
  const [name, setName] = useState("");
  const [company, setCompany] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [notes, setNotes] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refId, setRefId] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setError(null);
    setSubmitting(true);
    try {
      const res = await fetch("/api/demo/waitlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, company, email, phone, notes }),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error || "Could not submit your request. Please retry.");
        setSubmitting(false);
        return;
      }
      setRefId(json.refId || "SUBMITTED");
    } catch {
      setError("Network error while submitting request.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col">
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-2 px-4 py-3 sm:gap-4 sm:px-6">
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
              Early Access &amp; Dedicated Sandbox Waitlist
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2 font-mono sm:gap-3">
            <ThemeToggle />
            <Link
              href="/demo/deck"
              className="shrink-0 whitespace-nowrap border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-foreground transition hover:bg-accent sm:px-3"
            >
              <span className="sm:hidden">Deck</span>
              <span className="hidden sm:inline">See the deck</span>
            </Link>
            <Link
              href="/"
              className="inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground transition hover:opacity-90 sm:px-3"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span className="sm:hidden">Back</span>
              <span className="hidden sm:inline">Back to Demo</span>
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 items-center px-4 py-10 sm:px-6">
        <div className="grid w-full grid-cols-1 gap-8 lg:grid-cols-12">
          <section className="space-y-5 lg:col-span-5">
            <div className="inline-flex items-center gap-2 border border-border bg-card px-3 py-1 font-mono text-[11px] uppercase tracking-wider text-info">
              <Sparkles className="h-3.5 w-3.5" />
              <span>Private Tenant Onboarding</span>
            </div>
            <h1 className="font-sans text-3xl font-medium tracking-tight text-foreground">
              Get your own isolated Aupulens ERP workspace.
            </h1>
            <p className="font-sans text-sm leading-relaxed text-foreground/75">
              Enjoyed exploring Kaveri Precision Industries? Leave your work details to receive an onboarding slot with Tally/Excel migration, live Azure AI Document Intelligence, and GST/bank automation enabled for your company books.
            </p>
            <div className="space-y-2.5 border-t border-border pt-4 text-xs text-foreground/80">
              <div className="flex items-start gap-2">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-positive" />
                <span>Dedicated single-tenant ledger &amp; Schedule III templates (Div I &amp; Div II)</span>
              </div>
              <div className="flex items-start gap-2">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-positive" />
                <span>Guided Tally XML &amp; opening Trial Balance migration support</span>
              </div>
              <div className="flex items-start gap-2">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-info" />
                <span>Live GSP e-invoice verification, Razorpay settlement sync &amp; AI copilot</span>
              </div>
            </div>
          </section>

          <section className="border border-border bg-card p-4 sm:p-6 lg:col-span-7 lg:p-8">
            {refId ? (
              <div className="space-y-4 py-6">
                <div className="inline-flex items-center gap-2 font-mono text-xs font-medium text-positive">
                  <CheckCircle2 className="h-4 w-4" />
                  <span>REQUEST LOGGED · REF {refId}</span>
                </div>
                <h2 className="font-sans text-2xl font-medium text-foreground">
                  You&apos;re on the Aupulens waitlist.
                </h2>
                <p className="font-sans text-sm text-foreground/75">
                  Thank you, <strong className="text-foreground">{name || company}</strong>. We&apos;ve registered <span className="font-mono text-foreground">{email}</span> for a dedicated sandbox setup. Meanwhile, feel free to continue testing every module in Kaveri Precision.
                </p>
                <div className="flex flex-wrap gap-3 pt-2 font-mono">
                  <Link
                    href="/finance"
                    className="inline-flex items-center gap-2 bg-primary px-4 py-2 text-xs font-medium text-primary-foreground transition hover:opacity-90"
                  >
                    <span>Return to Finance Tour</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </Link>
                  <Link
                    href="/demo/deck"
                    className="border border-border bg-background px-4 py-2 text-xs font-medium text-foreground transition hover:bg-accent"
                  >
                    View Product Deck
                  </Link>
                </div>
              </div>
            ) : (
              <form onSubmit={handleSubmit} className="space-y-4">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <label className="block space-y-1.5 text-xs">
                    <span className="font-mono uppercase text-muted-foreground">Your Name</span>
                    <input
                      type="text"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="Raghavendra Rao"
                      className="w-full border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:border-primary"
                    />
                  </label>
                  <label className="block space-y-1.5 text-xs">
                    <span className="font-mono uppercase text-muted-foreground">Company Name *</span>
                    <input
                      type="text"
                      required
                      value={company}
                      onChange={(e) => setCompany(e.target.value)}
                      placeholder="Apex Precision Pvt Ltd"
                      className="w-full border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:border-primary"
                    />
                  </label>
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <label className="block space-y-1.5 text-xs">
                    <span className="font-mono uppercase text-muted-foreground">Work Email *</span>
                    <input
                      type="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="finance@company.in"
                      className="w-full border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:border-primary"
                    />
                  </label>
                  <label className="block space-y-1.5 text-xs">
                    <span className="font-mono uppercase text-muted-foreground">Phone / WhatsApp</span>
                    <input
                      type="tel"
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      placeholder="+91 98..."
                      className="w-full border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:border-primary"
                    />
                  </label>
                </div>

                <label className="block space-y-1.5 text-xs">
                  <span className="font-mono uppercase text-muted-foreground">
                    Current Accounting / ERP Setup
                  </span>
                  <textarea
                    rows={3}
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="e.g. Tally Prime + Excel, 2 entities, GST reconciliation & manufacturing BOM..."
                    className="w-full border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:border-primary"
                  />
                </label>

                {error && (
                  <div
                    role="alert"
                    className="border border-destructive bg-background px-3 py-2 font-mono text-xs text-destructive"
                  >
                    {error}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex w-full items-center justify-center gap-2 bg-primary px-5 py-2.5 font-mono text-xs font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-60"
                >
                  {submitting ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>Submitting request...</span>
                    </>
                  ) : (
                    <>
                      <span>Join Waitlist for Sandbox Access</span>
                      <ArrowRight className="h-4 w-4" />
                    </>
                  )}
                </button>
              </form>
            )}
          </section>
        </div>
      </main>
    </div>
  );
}

