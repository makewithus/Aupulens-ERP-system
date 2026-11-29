"use client";

import { useState, useEffect, useCallback } from "react";
import { motion } from "framer-motion";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { adminSidebarConfig } from "@/config/sidebar/admin";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Check,
  Loader2,
  Sparkles,
  Zap,
  ShieldCheck,
  CalendarClock,
  ArrowUpRight,
  AlertTriangle,
  History,
  CreditCard,
  XCircle,
  HelpCircle,
  FileText,
  Download,
} from "lucide-react";
import { DateRangeFilter } from "@/components/shared/DateRangeFilter";

interface PlanFeatureSummary {
  modules: string[];
  maxUsers: number;
  maxCompanies: number;
  storageGb: number;
  aiCreditsPerMonth: number;
  supportLevel: string;
}

interface PlanCatalogItem {
  key: string;
  name: string;
  priceMonthly: number;
  priceYearly: number;
  isCustom: boolean;
  features: PlanFeatureSummary;
}

interface SubscriptionData {
  currentPlan: string;
  currentModules: string[];
  currentLimits: Record<string, any>;
  pendingChange: {
    planKey: string;
    effectiveFrom: string;
  } | null;
  subscription: {
    status: string;
    billingCycle: "monthly" | "yearly";
    amount: number;
    currency: string;
    currentPeriodStart: string;
    currentPeriodEnd: string;
    cancelAtPeriodEnd: boolean;
    gracePeriodEndsAt?: string | null;
    autoPay?: boolean;
  } | null;
  catalog: PlanCatalogItem[];
}

interface SubscriptionEvent {
  _id: string;
  type: string;
  tier: string;
  amount: number;
  currency: string;
  occurredAt: string;
  meta?: Record<string, any>;
}

const TYPE_LABELS: Record<string, string> = {
  created: "Workspace Created",
  upgraded: "Plan Upgraded",
  downgraded: "Plan Downgraded",
  renewed: "Subscription Renewed",
  payment_succeeded: "Payment Succeeded",
  payment_failed: "Payment Failed",
  canceled: "Canceled",
  downgrade_scheduled: "Downgrade Scheduled",
  scheduled_change_canceled: "Scheduled Change Canceled",
};

// Older records stored a scheduled downgrade as "downgraded" with meta.scheduled.
function eventLabel(e: SubscriptionEvent): string {
  const scheduled = e.type === "downgrade_scheduled" || (e.type === "downgraded" && e.meta?.scheduled);
  if (scheduled) {
    const when = e.meta?.effectiveFrom ? ` (effective ${new Date(e.meta.effectiveFrom).toLocaleDateString()})` : "";
    return `Downgrade Scheduled${when}`;
  }
  return TYPE_LABELS[e.type] || e.type;
}

/** Annual discount computed from the displayed (admin-approved) prices, never a hardcoded claim. */
function annualSavingsLabel(catalog?: PlanCatalogItem[]): string {
  const savings = (catalog ?? [])
    .filter((p) => !p.isCustom && p.priceMonthly > 0 && p.priceYearly > 0)
    .map((p) => Math.round((1 - p.priceYearly / (p.priceMonthly * 12)) * 100));
  if (savings.length === 0) return "";
  const min = Math.min(...savings);
  const max = Math.max(...savings);
  if (max <= 0) return "";
  return min === max ? `Save ${max}%` : `Save up to ${max}%`;
}

const PLAN_RANKS: Record<string, number> = {
  free: 0,
  starter: 1,
  growth: 2,
  pro: 3,
  business: 4,
  enterprise: 5,
};

function loadRazorpayScript(): Promise<boolean> {
  return new Promise((resolve) => {
    if (typeof window === "undefined") return resolve(false);
    if ((window as any).Razorpay) return resolve(true);
    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });
}

export default function CustomerBillingPortal() {
  const [activeTab, setActiveTab] = useState<"plans" | "invoices" | "history">("plans");
  const [billingCycle, setBillingCycle] = useState<"monthly" | "yearly">("monthly");
  const [subData, setSubData] = useState<SubscriptionData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [actionSuccess, setActionSuccess] = useState("");

  // Downgrade confirmation modal state
  const [downgradingPlan, setDowngradingPlan] = useState<PlanCatalogItem | null>(null);
  const [downgradeSubmitting, setDowngradeSubmitting] = useState(false);

  // Cancellation of pending change modal state
  const [cancellingChange, setCancellingChange] = useState(false);

  // Checkout loading state (which plan key is checking out)
  const [checkoutPlanKey, setCheckoutPlanKey] = useState<string | null>(null);

  // History state
  const [events, setEvents] = useState<SubscriptionEvent[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");

  // Invoices state
  const [invoices, setInvoices] = useState<any[]>([]);
  const [invoicesLoading, setInvoicesLoading] = useState(false);

  const fetchSubscriptionData = useCallback(async () => {
    try {
      setLoading(true);
      setError("");
      const res = await fetch("/api/platform/billing/subscription");
      const json = await res.json();
      if (json.success) {
        setSubData(json.data);
        if (json.data.subscription?.billingCycle) {
          setBillingCycle(json.data.subscription.billingCycle);
        }
      } else {
        setError(json.message || "Failed to load subscription details.");
      }
    } catch (e: any) {
      setError(e.message || "Network error loading subscription.");
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchInvoices = useCallback(async () => {
    try {
      setInvoicesLoading(true);
      const res = await fetch("/api/platform/billing/invoices?page=1&limit=20");
      const json = await res.json();
      if (json.success) {
        setInvoices(json.data);
      }
    } catch (e) {
      console.error("Failed to load invoices", e);
    } finally {
      setInvoicesLoading(false);
    }
  }, []);

  const fetchHistory = useCallback(async () => {
    try {
      setHistoryLoading(true);
      const params = new URLSearchParams();
      if (dateFrom) params.set("dateFrom", dateFrom);
      if (dateTo) params.set("dateTo", dateTo);
      const qs = params.toString();
      const res = await fetch(`/api/billing/history${qs ? `?${qs}` : ""}`);
      const json = await res.json();
      if (json.success) {
        setEvents(json.data);
      }
    } catch (e) {
      console.error("Failed to load history", e);
    } finally {
      setHistoryLoading(false);
    }
  }, [dateFrom, dateTo]);

  useEffect(() => {
    fetchSubscriptionData();
  }, [fetchSubscriptionData]);

  useEffect(() => {
    if (activeTab === "history") {
      fetchHistory();
    } else if (activeTab === "invoices") {
      fetchInvoices();
    }
  }, [activeTab, fetchHistory, fetchInvoices]);

  // Handle Checkout Upgrade
  // autoPayOnly: "Enable AutoPay" must never fall back to a one-time payment.
  async function handleUpgrade(
    plan: PlanCatalogItem,
    mode: { autoPayOnly?: boolean; cycle?: "monthly" | "yearly" } = {},
  ) {
    const cycle = mode.cycle ?? billingCycle;
    try {
      setError("");
      setActionSuccess("");
      setCheckoutPlanKey(plan.key);

      const rzpLoaded = await loadRazorpayScript();
      if (!rzpLoaded) {
        throw new Error("Unable to load Razorpay payment SDK. Check your internet connection.");
      }

      // Prefer an AutoPay subscription. Fall back to a one-time order for prorated mid-period
      // upgrades (409 ORDER_CHECKOUT_REQUIRED) or when AutoPay is not configured (503).
      const subRes = await fetch("/api/platform/billing/checkout/create-subscription", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planKey: plan.key, billingCycle: cycle }),
      });
      const subJson = await subRes.json();
      if (subJson.success) {
        const { subscriptionId, keyId, firstChargeAt } = subJson.data;
        const rzpSub = new (window as any).Razorpay({
          key: keyId,
          subscription_id: subscriptionId,
          name: "Aupulens Cloud ERP",
          description: `${plan.name} Plan (${cycle}) - AutoPay`,
          handler: async function (response: any) {
            try {
              setLoading(true);
              const verifyRes = await fetch("/api/platform/billing/checkout/verify-subscription", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  razorpayPaymentId: response.razorpay_payment_id,
                  razorpaySubscriptionId: response.razorpay_subscription_id,
                  razorpaySignature: response.razorpay_signature,
                }),
              });
              const verifyJson = await verifyRes.json();
              if (!verifyJson.success) {
                throw new Error(verifyJson.message || "AutoPay verification failed.");
              }
              setActionSuccess(
                firstChargeAt
                  ? `AutoPay enabled. The first renewal will be charged on ${new Date(firstChargeAt).toLocaleDateString()}.`
                  : `Congratulations! Your workspace is on ${plan.name} with AutoPay.`,
              );
              await fetchSubscriptionData();
            } catch (verifyErr: any) {
              setError(verifyErr.message || "AutoPay verification failed.");
            } finally {
              setLoading(false);
              setCheckoutPlanKey(null);
            }
          },
          theme: { color: "#4f46e5" },
          modal: { ondismiss: () => setCheckoutPlanKey(null) },
        });
        rzpSub.open();
        return;
      }
      if (mode.autoPayOnly) {
        throw new Error(`AutoPay was not enabled: ${subJson.message || "it could not be started."}`);
      }
      const useOrderCheckout =
        subRes.status === 503 || (subRes.status === 409 && subJson.details?.code === "ORDER_CHECKOUT_REQUIRED");
      if (!useOrderCheckout) {
        throw new Error(subJson.message || "Failed to start checkout.");
      }

      // Step 1: Create Order
      const orderRes = await fetch("/api/platform/billing/checkout/create-order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          planKey: plan.key,
          billingCycle: cycle,
        }),
      });

      const orderJson = await orderRes.json();
      if (!orderJson.success) {
        throw new Error(orderJson.message || "Failed to create checkout order.");
      }

      const { orderId, amount, amountPaise, currency, keyId } = orderJson.data;

      // Step 2: Open Razorpay Checkout Modal
      const options = {
        key: keyId,
        amount: amountPaise,
        currency,
        name: "Aupulens Cloud ERP",
        description: `${plan.name} Plan (${cycle})`,
        order_id: orderId,
        handler: async function (response: any) {
          try {
            setLoading(true);
            const verifyRes = await fetch("/api/platform/billing/checkout/verify-payment", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                razorpayPaymentId: response.razorpay_payment_id,
                razorpayOrderId: response.razorpay_order_id,
                razorpaySignature: response.razorpay_signature,
                planKey: plan.key,
                billingCycle: cycle,
              }),
            });

            const verifyJson = await verifyRes.json();
            if (!verifyJson.success) {
              throw new Error(verifyJson.message || "Payment verification failed.");
            }

            setActionSuccess(
              `Your workspace has been upgraded to ${plan.name} for this billing period. This was a one-time payment; AutoPay is not enabled.`,
            );
            await fetchSubscriptionData();
          } catch (verifyErr: any) {
            setError(verifyErr.message || "Payment verification failed.");
          } finally {
            setLoading(false);
            setCheckoutPlanKey(null);
          }
        },
        theme: { color: "#4f46e5" },
        modal: {
          ondismiss: () => {
            setCheckoutPlanKey(null);
          },
        },
      };

      const rzp = new (window as any).Razorpay(options);
      rzp.open();
    } catch (err: any) {
      setError(err.message || "Checkout failed.");
      setCheckoutPlanKey(null);
    }
  }

  async function handleCancelAutoPay() {
    if (!window.confirm("Cancel AutoPay? Your plan stays active until the end of the paid period and will not renew.")) {
      return;
    }
    try {
      setError("");
      setActionSuccess("");
      const res = await fetch("/api/platform/billing/subscription/cancel", { method: "POST" });
      const json = await res.json();
      if (!json.success) {
        throw new Error(json.message || "Failed to cancel AutoPay.");
      }
      setActionSuccess(json.message);
      await fetchSubscriptionData();
    } catch (err: any) {
      setError(err.message || "Failed to cancel AutoPay.");
    }
  }

  // Handle Schedule Downgrade
  async function confirmScheduledDowngrade() {
    if (!downgradingPlan) return;
    try {
      setDowngradeSubmitting(true);
      setError("");
      setActionSuccess("");

      const res = await fetch("/api/platform/billing/subscription/schedule-downgrade", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetPlanKey: downgradingPlan.key }),
      });

      const json = await res.json();
      if (!json.success) {
        throw new Error(json.message || "Failed to schedule downgrade.");
      }

      setActionSuccess(json.message);
      setDowngradingPlan(null);
      await fetchSubscriptionData();
    } catch (err: any) {
      setError(err.message || "Downgrade scheduling failed.");
      // The change may have been saved before a later step failed; always show the real state.
      setDowngradingPlan(null);
      await fetchSubscriptionData();
    } finally {
      setDowngradeSubmitting(false);
    }
  }

  // Handle Cancel Scheduled Downgrade
  async function handleCancelScheduledChange() {
    try {
      setCancellingChange(true);
      setError("");
      setActionSuccess("");

      const res = await fetch("/api/platform/billing/subscription/cancel-pending-change", {
        method: "POST",
      });

      const json = await res.json();
      if (!json.success) {
        throw new Error(json.message || "Failed to cancel scheduled change.");
      }

      setActionSuccess(json.message);
      await fetchSubscriptionData();
    } catch (err: any) {
      setError(err.message || "Cancellation failed.");
    } finally {
      setCancellingChange(false);
    }
  }

  const currentPlanKey = subData?.currentPlan || "starter";
  const currentRank = PLAN_RANKS[currentPlanKey] ?? 1;

  return (
    <DashboardLayout
      sidebarSections={adminSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Admin"
      pageName="Subscription & Billing"
      breadcrumbs={[{ label: "Dashboard", href: "/admin/dashboard" }, { label: "Billing & Plans" }]}
    >
      <div className="p-6 max-w-7xl mx-auto space-y-8">
        {/* Header and Mode Switcher */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="font-sans text-3xl sm:text-4xl font-normal leading-tight tracking-[-0.04em] text-foreground">
              Subscription & Billing
            </h1>
            <p className="text-sm text-muted-foreground mt-1">
              Manage your workspace plan, upgrade capacity, and view payment history.
            </p>
          </div>

          <div className="inline-flex items-center p-1 bg-muted/60 rounded-xl border relative">
            <button
              onClick={() => setActiveTab("plans")}
              className={`relative px-4 py-2 text-xs font-semibold rounded-lg transition-all ${
                activeTab === "plans"
                  ? "text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {activeTab === "plans" && (
                <motion.span
                  layoutId="admin-billing-active-tab"
                  className="absolute inset-0 bg-background shadow-xs rounded-lg -z-10"
                  transition={{ type: "spring", stiffness: 450, damping: 36, mass: 0.7 }}
                />
              )}
              Plans & Upgrades
            </button>
            <button
              onClick={() => setActiveTab("invoices")}
              className={`relative px-4 py-2 text-xs font-semibold rounded-lg transition-all ${
                activeTab === "invoices"
                  ? "text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {activeTab === "invoices" && (
                <motion.span
                  layoutId="admin-billing-active-tab"
                  className="absolute inset-0 bg-background shadow-xs rounded-lg -z-10"
                  transition={{ type: "spring", stiffness: 450, damping: 36, mass: 0.7 }}
                />
              )}
              Invoices & Receipts
            </button>
            <button
              onClick={() => setActiveTab("history")}
              className={`relative px-4 py-2 text-xs font-semibold rounded-lg transition-all ${
                activeTab === "history"
                  ? "text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {activeTab === "history" && (
                <motion.span
                  layoutId="admin-billing-active-tab"
                  className="absolute inset-0 bg-background shadow-xs rounded-lg -z-10"
                  transition={{ type: "spring", stiffness: 450, damping: 36, mass: 0.7 }}
                />
              )}
              Billing History
            </button>
          </div>
        </div>

        {/* Global Notifications */}
        {actionSuccess && (
          <div className="p-4 rounded-xl border border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200 text-sm flex items-center justify-between animate-in fade-in duration-200">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-emerald-500" />
              <span>{actionSuccess}</span>
            </div>
            <button
              onClick={() => setActionSuccess("")}
              className="text-emerald-700 dark:text-emerald-300 hover:opacity-75"
            >
              ✕
            </button>
          </div>
        )}

        {error && (
          <div className="p-4 rounded-xl border border-destructive/30 bg-destructive/10 text-destructive text-sm flex items-center justify-between animate-in fade-in duration-200">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-5 w-5 text-destructive" />
              <span>{error}</span>
            </div>
            <button onClick={() => setError("")} className="hover:opacity-75">
              ✕
            </button>
          </div>
        )}

        {loading ? (
          <div className="py-24 flex flex-col items-center justify-center gap-3 text-muted-foreground text-sm">
            <Loader2 className="h-8 w-8 animate-spin text-primary" />
            <p>Loading subscription details…</p>
          </div>
        ) : activeTab === "plans" ? (
          <div className="space-y-8">
            {/* Current Subscription KPI Card */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
              <Card className="border-2 shadow-sm bg-gradient-to-br from-background to-muted/30">
                <CardHeader className="pb-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Current Plan
                    </span>
                    <Badge variant="outline" className="capitalize text-xs font-bold text-primary border-primary/30">
                      {subData?.subscription?.status || "Active"}
                    </Badge>
                  </div>
                  <CardTitle className="text-2xl font-black capitalize text-foreground mt-1">
                    {currentPlanKey}
                  </CardTitle>
                </CardHeader>
                <CardContent className="text-xs text-muted-foreground space-y-1">
                  <p>
                    {subData?.subscription
                      ? `₹${subData.subscription.amount.toLocaleString()} / ${subData.subscription.billingCycle}`
                      : "Complimentary workspace plan"}
                  </p>
                  {subData?.subscription?.currentPeriodEnd && (
                    <p className="text-[11px] text-muted-foreground">
                      {subData.subscription.autoPay && !subData.subscription.cancelAtPeriodEnd
                        ? "Renews automatically on: "
                        : "Paid access until: "}
                      <span className="font-medium text-foreground">
                        {new Date(subData.subscription.currentPeriodEnd).toLocaleDateString()}
                      </span>
                    </p>
                  )}
                  {subData?.subscription?.gracePeriodEndsAt && (
                    <p className="text-[11px] text-destructive">
                      Renewal payment failed. Access ends on{" "}
                      {new Date(subData.subscription.gracePeriodEndsAt).toLocaleDateString()} unless payment succeeds.
                    </p>
                  )}
                  {subData?.subscription &&
                    (subData.subscription.autoPay && !subData.subscription.cancelAtPeriodEnd ? (
                      <Button variant="outline" size="sm" className="mt-2 text-xs" onClick={handleCancelAutoPay}>
                        Cancel AutoPay
                      </Button>
                    ) : (
                      (() => {
                        const currentPlanItem = subData.catalog.find((p) => p.key === currentPlanKey);
                        return currentPlanItem ? (
                          <Button
                            size="sm"
                            className="mt-2 text-xs"
                            disabled={checkoutPlanKey !== null}
                            onClick={() =>
                              handleUpgrade(currentPlanItem, { autoPayOnly: true, cycle: subData.subscription!.billingCycle })
                            }
                          >
                            Enable AutoPay
                          </Button>
                        ) : null;
                      })()
                    ))}
                </CardContent>
              </Card>

              <Card className="border-2 shadow-sm">
                <CardHeader className="pb-2">
                  <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Workspace Capacity
                  </span>
                  <CardTitle className="text-2xl font-black text-foreground mt-1">
                    {subData?.currentLimits?.maxUsers ?? 5} Users
                  </CardTitle>
                </CardHeader>
                <CardContent className="text-xs text-muted-foreground space-y-1">
                  <p>{subData?.currentLimits?.storageGb ?? 5} GB Cloud Storage</p>
                  <p>{subData?.currentLimits?.aiCreditsPerMonth?.toLocaleString() ?? "1,000"} AI Credits / Month</p>
                </CardContent>
              </Card>

              <Card className="border-2 shadow-sm">
                <CardHeader className="pb-2">
                  <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Enabled Enterprise Modules
                  </span>
                  <CardTitle className="text-2xl font-black text-foreground mt-1">
                    {subData?.currentModules?.length ?? 3} Active
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="flex flex-wrap gap-1">
                    {subData?.currentModules?.map((mod) => (
                      <span
                        key={mod}
                        className="px-2 py-0.5 rounded-md text-[10px] font-semibold uppercase bg-muted border text-foreground"
                      >
                        {mod}
                      </span>
                    ))}
                  </div>
                </CardContent>
              </Card>
            </div>

            {/* Pending Scheduled Change Warning Banner */}
            {subData?.pendingChange && (
              <div className="p-5 rounded-2xl border-2 border-amber-500/30 bg-amber-500/10 dark:bg-amber-950/20 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="flex items-start gap-3">
                  <div className="p-2 rounded-xl bg-amber-500/20 text-amber-600 dark:text-amber-400 mt-0.5">
                    <CalendarClock className="h-5 w-5" />
                  </div>
                  <div>
                    <h3 className="text-sm font-bold text-amber-900 dark:text-amber-200">
                      Scheduled Plan Downgrade to {subData.pendingChange.planKey.toUpperCase()}
                    </h3>
                    <p className="text-xs text-amber-800/80 dark:text-amber-300/80 mt-0.5">
                      Your current plan access and capacity remain fully active until{" "}
                      <span className="font-semibold text-foreground">
                        {new Date(subData.pendingChange.effectiveFrom).toLocaleDateString()}
                      </span>
                      . On that date, your plan will transition automatically without unexpected service interruption.
                    </p>
                  </div>
                </div>

                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleCancelScheduledChange}
                  disabled={cancellingChange}
                  className="border-amber-500/40 text-amber-900 dark:text-amber-200 hover:bg-amber-500/20 font-semibold"
                >
                  {cancellingChange ? (
                    <>
                      <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> Cancelling…
                    </>
                  ) : (
                    "Cancel Scheduled Change"
                  )}
                </Button>
              </div>
            )}

            {/* Billing Cycle Toggle */}
            <div className="flex flex-col items-center justify-center pt-4">
              <div className="inline-flex items-center p-1 bg-muted/80 rounded-2xl border shadow-inner">
                <button
                  type="button"
                  onClick={() => setBillingCycle("monthly")}
                  className={`px-6 py-2.5 rounded-xl text-xs font-bold transition-all ${
                    billingCycle === "monthly"
                      ? "bg-background text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  Monthly Billing
                </button>
                <button
                  type="button"
                  onClick={() => setBillingCycle("yearly")}
                  className={`px-6 py-2.5 rounded-xl text-xs font-bold transition-all flex items-center gap-2 ${
                    billingCycle === "yearly"
                      ? "bg-background text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <span>Annual Billing</span>
                  {annualSavingsLabel(subData?.catalog) && (
                    <span className="px-2 py-0.5 text-[10px] font-extrabold rounded-full bg-emerald-500/20 text-emerald-600 dark:text-emerald-400">
                      {annualSavingsLabel(subData?.catalog)}
                    </span>
                  )}
                </button>
              </div>
            </div>

            {/* Plan Catalog Comparison Grid */}
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-4 xl:gap-5 pt-2">
              {subData?.catalog
                ?.filter((p) => !p.isCustom && p.key !== "free")
                .map((plan) => {
                  const isCurrent = plan.key === currentPlanKey;
                  const isHigher = (PLAN_RANKS[plan.key] ?? 0) > currentRank;
                  const isLower = (PLAN_RANKS[plan.key] ?? 0) < currentRank;
                  const price =
                    billingCycle === "yearly" ? plan.priceYearly : plan.priceMonthly;
                  const isCheckingOut = checkoutPlanKey === plan.key;

                  return (
                    <Card
                      key={plan.key}
                      className={`relative flex flex-col justify-between border-2 transition-all duration-200 hover:shadow-lg ${
                        isCurrent
                          ? "border-primary shadow-md bg-primary/[0.02]"
                          : "border-border hover:border-primary/50"
                      }`}
                    >
                      {plan.key === "pro" && (
                        <div className="absolute -top-3.5 left-1/2 -translate-x-1/2">
                          <span className="px-3 py-1 rounded-full text-[10px] font-black uppercase tracking-wider bg-primary text-primary-foreground shadow-sm flex items-center gap-1">
                            <Sparkles className="h-3 w-3" /> Most Popular
                          </span>
                        </div>
                      )}

                      <CardHeader className="pb-4">
                        <div className="flex flex-wrap items-center justify-between gap-1.5 min-h-[28px]">
                          <CardTitle className="text-lg xl:text-xl font-bold mb-0 leading-tight">
                            {plan.name}
                          </CardTitle>
                          {isCurrent && (
                            <Badge variant="secondary" className="text-[10px] uppercase font-bold shrink-0">
                              Current
                            </Badge>
                          )}
                        </div>
                        <div className="mt-3">
                          <div className="flex items-baseline gap-1">
                            <span className="text-3xl font-black tracking-tight text-foreground">
                              ₹{price.toLocaleString()}
                            </span>
                            <span className="text-xs text-muted-foreground font-medium">
                              /{billingCycle === "yearly" ? "yr" : "mo"}
                            </span>
                          </div>
                          {billingCycle === "yearly" && (
                            <p className="text-[11px] text-emerald-600 dark:text-emerald-400 font-medium mt-0.5">
                              Approx. ₹{Math.round(price / 12).toLocaleString()} / month
                            </p>
                          )}
                        </div>
                      </CardHeader>

                      <CardContent className="space-y-4 text-xs">
                        <div className="pt-2 border-t space-y-2.5">
                          <div className="flex items-center gap-2 text-foreground font-medium">
                            <Check className="h-4 w-4 text-emerald-500 shrink-0" />
                            <span>Up to {plan.features.maxUsers} Users</span>
                          </div>
                          <div className="flex items-center gap-2 text-foreground font-medium">
                            <Check className="h-4 w-4 text-emerald-500 shrink-0" />
                            <span>{plan.features.storageGb} GB Cloud Storage</span>
                          </div>
                          <div className="flex items-center gap-2 text-foreground font-medium">
                            <Check className="h-4 w-4 text-emerald-500 shrink-0" />
                            <span>
                              {plan.features.aiCreditsPerMonth.toLocaleString()} AI Credits/mo
                            </span>
                          </div>
                          <div className="flex items-center gap-2 text-foreground font-medium">
                            <Check className="h-4 w-4 text-emerald-500 shrink-0" />
                            <span className="capitalize">{plan.features.supportLevel} Support</span>
                          </div>
                        </div>

                        <div className="pt-3 border-t">
                          <span className="text-[11px] font-semibold text-muted-foreground block mb-2 uppercase tracking-wider">
                            Included Modules
                          </span>
                          <div className="flex flex-wrap gap-1">
                            {plan.features.modules.map((m) => (
                              <span
                                key={m}
                                className="px-1.5 py-0.5 rounded text-[10px] bg-muted/60 border text-muted-foreground font-medium uppercase"
                              >
                                {m}
                              </span>
                            ))}
                          </div>
                        </div>
                      </CardContent>

                      <CardFooter className="pt-4 border-t">
                        {isCurrent ? (
                          <Button disabled variant="outline" className="w-full text-xs font-semibold">
                            Current Plan
                          </Button>
                        ) : isHigher ? (
                          <Button
                            onClick={() => handleUpgrade(plan)}
                            disabled={isCheckingOut || loading}
                            className="w-full text-xs font-bold gap-1.5 bg-primary hover:bg-primary/90 text-primary-foreground shadow-sm"
                          >
                            {isCheckingOut ? (
                              <>
                                <Loader2 className="h-3.5 w-3.5 animate-spin" /> Processing…
                              </>
                            ) : (
                              <>
                                Upgrade <ArrowUpRight className="h-3.5 w-3.5" />
                              </>
                            )}
                          </Button>
                        ) : isLower ? (
                          <Button
                            onClick={() => setDowngradingPlan(plan)}
                            variant="outline"
                            className="w-full text-xs font-semibold text-muted-foreground hover:text-foreground"
                          >
                            Schedule Downgrade
                          </Button>
                        ) : null}
                      </CardFooter>
                    </Card>
                  );
                })}
            </div>
          </div>
        ) : activeTab === "invoices" ? (
          /* Invoices & Receipts Tab */
          <div className="space-y-6">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <h2 className="text-lg font-bold text-foreground">Tax Invoices & Receipts</h2>
                <p className="text-xs text-muted-foreground">
                  Official GST-compliant tax invoices and payment receipts for your SaaS subscription.
                </p>
              </div>
            </div>

            {invoicesLoading ? (
              <div className="py-16 flex items-center justify-center gap-2 text-muted-foreground text-sm">
                <Loader2 className="h-5 w-5 animate-spin text-primary" /> Loading invoices…
              </div>
            ) : (
              <div className="border-2 rounded-2xl overflow-hidden bg-background shadow-sm">
                <Table>
                  <TableHeader>
                    <TableRow className="bg-muted/30">
                      <TableHead>Invoice #</TableHead>
                      <TableHead>Date</TableHead>
                      <TableHead>Subscription Tier</TableHead>
                      <TableHead>Taxable Subtotal</TableHead>
                      <TableHead>Total Paid</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="text-right">Receipt / PDF</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {invoices.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={7} className="text-center py-12 text-muted-foreground text-xs">
                          No invoices generated yet. Invoices appear automatically upon successful payment.
                        </TableCell>
                      </TableRow>
                    ) : (
                      invoices.map((inv) => (
                        <TableRow key={inv._id}>
                          <TableCell className="font-mono text-xs font-bold text-primary">
                            {inv.invoiceNumber}
                          </TableCell>
                          <TableCell className="text-muted-foreground text-xs">
                            {new Date(inv.paidAt).toLocaleDateString()}
                          </TableCell>
                          <TableCell className="text-xs font-semibold capitalize">
                            {inv.planName} ({inv.billingCycle})
                          </TableCell>
                          <TableCell className="text-xs">
                            ₹{inv.subtotal?.toLocaleString()}
                          </TableCell>
                          <TableCell className="text-xs font-bold text-foreground">
                            ₹{inv.amount?.toLocaleString()}
                          </TableCell>
                          <TableCell>
                            <Badge variant="outline" className="text-[10px] uppercase font-bold text-emerald-600 border-emerald-500/30 bg-emerald-500/10">
                              {inv.status}
                            </Badge>
                            {inv.specimen && (
                              <Badge variant="outline" className="ml-1 text-[10px] uppercase font-bold text-amber-600 border-amber-500/30 bg-amber-500/10">
                                Specimen — not a tax invoice
                              </Badge>
                            )}
                          </TableCell>
                          <TableCell className="text-right">
                            <a
                              href={`/api/platform/billing/invoices/${inv._id}/pdf?v=${Date.now()}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-muted hover:bg-muted/80 text-foreground transition-colors border shadow-xs"
                            >
                              <Download className="h-3.5 w-3.5 text-primary" />
                              <span>Download PDF</span>
                            </a>
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>
        ) : (
          /* Billing History Tab */
          <div className="space-y-6">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <h2 className="text-lg font-bold text-foreground">Transaction & Subscription Log</h2>
                <p className="text-xs text-muted-foreground">
                  Immutable record of payments, renewals, upgrades, and scheduled changes.
                </p>
              </div>

              <DateRangeFilter
                dateFrom={dateFrom}
                dateTo={dateTo}
                onDateFromChange={setDateFrom}
                onDateToChange={setDateTo}
              />
            </div>

            {historyLoading ? (
              <div className="py-16 flex items-center justify-center gap-2 text-muted-foreground text-sm">
                <Loader2 className="h-5 w-5 animate-spin text-primary" /> Loading history…
              </div>
            ) : (
              <div className="border-2 rounded-2xl overflow-hidden bg-background shadow-sm">
                <Table>
                  <TableHeader>
                    <TableRow className="bg-muted/30">
                      <TableHead>Event Type</TableHead>
                      <TableHead>Plan</TableHead>
                      <TableHead>Amount</TableHead>
                      <TableHead>Timestamp</TableHead>
                      <TableHead>Identifier</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {events.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={5} className="text-center py-12 text-muted-foreground text-xs">
                          {dateFrom || dateTo
                            ? "No billing records match the selected date filter."
                            : "No billing events recorded yet."}
                        </TableCell>
                      </TableRow>
                    ) : (
                      events.map((e) => (
                        <TableRow key={e._id}>
                          <TableCell className="font-semibold text-xs">
                            {eventLabel(e)}
                          </TableCell>
                          <TableCell>
                            <Badge variant="outline" className="uppercase text-[10px] font-bold">
                              {e.meta?.toPlanKey || e.meta?.planKey || e.tier}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-xs font-medium">
                            {e.amount > 0 ? `${e.currency} ${e.amount.toLocaleString()}` : "—"}
                          </TableCell>
                          <TableCell className="text-muted-foreground text-xs">
                            {new Date(e.occurredAt).toLocaleString()}
                          </TableCell>
                          <TableCell className="font-mono text-[11px] text-muted-foreground">
                            {e.meta?.paymentId || e.meta?.orderId || e._id.slice(0, 8)}
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Downgrade Confirmation Modal */}
      {downgradingPlan && (
        <div className="fixed inset-0 z-50 bg-background/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-card border-2 shadow-2xl rounded-2xl max-w-md w-full p-6 space-y-4 animate-in zoom-in-95 duration-150">
            <div className="flex items-center gap-3 text-amber-500">
              <CalendarClock className="h-6 w-6" />
              <h3 className="text-lg font-bold text-foreground">
                Schedule Downgrade to {downgradingPlan.name}
              </h3>
            </div>

            <div className="text-xs text-muted-foreground space-y-2">
              <p>
                Downgrades do not terminate your service immediately. Your current{" "}
                <strong className="text-foreground capitalize">{currentPlanKey}</strong> features and user
                allowances will remain fully active until your current billing period ends on:
              </p>
              <div className="p-3 rounded-xl bg-muted border font-semibold text-foreground text-center">
                {subData?.subscription?.currentPeriodEnd
                  ? new Date(subData.subscription.currentPeriodEnd).toLocaleDateString()
                  : "Next billing cycle"}
              </div>
              <p>
                On that date, your plan will switch to {downgradingPlan.name} and your renewal billing will adjust
                accordingly.
              </p>
            </div>

            <div className="flex items-center justify-end gap-3 pt-3">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setDowngradingPlan(null)}
                disabled={downgradeSubmitting}
              >
                Keep Current Plan
              </Button>
              <Button
                size="sm"
                variant="destructive"
                onClick={confirmScheduledDowngrade}
                disabled={downgradeSubmitting}
                className="font-bold"
              >
                {downgradeSubmitting ? (
                  <>
                    <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> Scheduling…
                  </>
                ) : (
                  "Confirm Downgrade"
                )}
              </Button>
            </div>
          </div>
        </div>
      )}
    </DashboardLayout>
  );
}
