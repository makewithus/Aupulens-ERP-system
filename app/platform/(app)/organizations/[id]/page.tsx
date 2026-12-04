"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useParams, useRouter } from "next/navigation";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AI_AT_LIMIT_BEHAVIOR,
  ORGANIZATION_STATUS_LABELS,
  ORGANIZATION_STATUS_TRANSITIONS,
  ORGANIZATION_TYPE_LABELS,
  OrganizationStatus,
  PLAN_KEY_LABELS,
  PLAN_KEY_VALUES,
} from "@/lib/constants/statuses";
import { formatInOrgTimezone, formatPlatformTimestamp } from "@/lib/platform/formatting/orgTimezone";
import { getCountryInfo, COUNTRY_NAMES } from "@/lib/constants/countries";
import { TypeToConfirm } from "@/components/platform/TypeToConfirm";

// Order matches source doc §7 verbatim: "Overview, Users, Subscription, AI
// Usage, Modules, Configuration, Activity, Audit Logs, Security, Billing,
// Usage" (docs/admin/BRIEF-PHASE-11-CLOSEOUT.md Part 0.1). "audit" here
// renders as the "Audit Logs" tab label below.
const TABS = [
  "overview",
  "users",
  "subscription",
  "ai-usage",
  "modules",
  "configuration",
  "activity",
  "audit",
  "security",
  "billing",
  "usage",
] as const;

export default function OrganizationDetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const subdomain = params.id;

  const [tab, setTab] = useState<(typeof TABS)[number]>("overview");
  const [overview, setOverview] = useState<any>(null);
  const [tabData, setTabData] = useState<Record<string, unknown>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusDialogOpen, setStatusDialogOpen] = useState(false);
  const [targetStatus, setTargetStatus] = useState<string>("");
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [entitlements, setEntitlements] = useState<any>(null);
  const [planDialogOpen, setPlanDialogOpen] = useState(false);
  const [targetPlan, setTargetPlan] = useState<string>("");
  const [planReason, setPlanReason] = useState("");
  const [accessGrant, setAccessGrant] = useState<{ active: boolean; adminName?: string; reason?: string; expiresAt?: string } | null>(null);
  const [overrideDialogOpen, setOverrideDialogOpen] = useState(false);
  const [overrideMaxUsers, setOverrideMaxUsers] = useState("");
  const [overrideMaxCompanies, setOverrideMaxCompanies] = useState("");
  const [overrideAiCredits, setOverrideAiCredits] = useState("");
  const [overrideAiSessionCredits, setOverrideAiSessionCredits] = useState("");
  const [overrideAiWeeklyCredits, setOverrideAiWeeklyCredits] = useState("");
  const [overrideModules, setOverrideModules] = useState("");
  const [overrideReason, setOverrideReason] = useState("");
  const [aiLimits, setAiLimits] = useState<{
    limit: {
      monthlyCreditsUsd: number | null;
      dailyCreditsUsd: number | null;
      maxRequestsPerMonth: number | null;
      maxTokensPerMonth: number | null;
      maxCostUsdPerMonth: number | null;
      atLimitBehavior: string;
    } | null;
    overage: {
      enabled: boolean;
      ratePerCreditUsd: number;
      softLimitUsd: number;
      hardLimitUsd: number;
      alertThresholds: number[];
    } | null;
  } | null>(null);
  const [aiLimitDialogOpen, setAiLimitDialogOpen] = useState(false);
  const [aiLimitForm, setAiLimitForm] = useState({
    monthlyCreditsUsd: "",
    dailyCreditsUsd: "",
    maxRequestsPerMonth: "",
    maxTokensPerMonth: "",
    maxCostUsdPerMonth: "",
    atLimitBehavior: AI_AT_LIMIT_BEHAVIOR.BLOCK as string,
  });
  const [overageForm, setOverageForm] = useState({
    enabled: false,
    ratePerCreditUsd: "",
    softLimitUsd: "",
    hardLimitUsd: "",
  });
  const [aiLimitReason, setAiLimitReason] = useState("");
  const [moduleDialogOpen, setModuleDialogOpen] = useState(false);
  const [moduleSelection, setModuleSelection] = useState<string[]>([]);
  const [moduleReason, setModuleReason] = useState("");
  const [configDialogOpen, setConfigDialogOpen] = useState(false);
  const [configForm, setConfigForm] = useState({ country: "", currency: "", timezone: "", taxJurisdiction: "" });
  const [configReason, setConfigReason] = useState("");
  const [mlDialogOpen, setMlDialogOpen] = useState(false);
  const [mlReason, setMlReason] = useState("");
  const [configCountryChanged, setConfigCountryChanged] = useState(false);
  const [activityFilters, setActivityFilters] = useState({ userId: "", dateFrom: "", dateTo: "", ip: "", device: "", action: "", module: "" });
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false);

  async function loadTab(t: string) {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/platform/organizations/${subdomain}?tab=${t}`);
      const body = await res.json();
      if (!body.success) {
        setError(body.message ?? "Failed to load.");
        return;
      }
      if (t === "overview") setOverview(body.data);
      setTabData((prev) => ({ ...prev, [t]: body.data }));
    } catch {
      setError("Failed to load.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadTab("overview");
    fetch(`/api/platform/organizations/${subdomain}/access-status`)
      .then((res) => res.json())
      .then((body) => {
        if (body.success) setAccessGrant(body.data);
      });
  }, [subdomain]);

  useEffect(() => {
    if (!tabData[tab]) loadTab(tab);
    if (tab === "subscription") loadEntitlements();
    if (tab === "ai-usage") loadAiLimits();
    if (tab === "activity" && !tabData.users) loadTab("users"); // populates the User filter dropdown
  }, [tab]);

  async function loadActivity() {
    setLoading(true);
    try {
      const params = new URLSearchParams({ tab: "activity" });
      for (const [key, value] of Object.entries(activityFilters)) {
        if (value.trim()) params.set(key, value.trim());
      }
      const res = await fetch(`/api/platform/organizations/${subdomain}?${params}`);
      const body = await res.json();
      if (body.success) setTabData((prev) => ({ ...prev, activity: body.data }));
      else setError(body.message ?? "Failed to load activity.");
    } finally {
      setLoading(false);
    }
  }

  async function loadAiLimits() {
    const res = await fetch(`/api/platform/organizations/${subdomain}/ai-limits`);
    const body = await res.json();
    if (body.success) setAiLimits(body.data);
  }

  function openAiLimitDialog() {
    const l = aiLimits?.limit;
    setAiLimitForm({
      monthlyCreditsUsd: l?.monthlyCreditsUsd != null ? String(l.monthlyCreditsUsd) : "",
      dailyCreditsUsd: l?.dailyCreditsUsd != null ? String(l.dailyCreditsUsd) : "",
      maxRequestsPerMonth: l?.maxRequestsPerMonth != null ? String(l.maxRequestsPerMonth) : "",
      maxTokensPerMonth: l?.maxTokensPerMonth != null ? String(l.maxTokensPerMonth) : "",
      maxCostUsdPerMonth: l?.maxCostUsdPerMonth != null ? String(l.maxCostUsdPerMonth) : "",
      atLimitBehavior:
        typeof l?.atLimitBehavior === "string" && l.atLimitBehavior.trim()
          ? l.atLimitBehavior.trim().toUpperCase()
          : AI_AT_LIMIT_BEHAVIOR.BLOCK,
    });
    const o = aiLimits?.overage;
    setOverageForm({
      enabled: o?.enabled ?? false,
      ratePerCreditUsd: o?.ratePerCreditUsd != null ? String(o.ratePerCreditUsd) : "",
      softLimitUsd: o?.softLimitUsd != null ? String(o.softLimitUsd) : "",
      hardLimitUsd: o?.hardLimitUsd != null ? String(o.hardLimitUsd) : "",
    });
    setAiLimitReason("");
    setAiLimitDialogOpen(true);
  }

  async function handleSaveAiLimits() {
    setSubmitting(true);
    try {
      const num = (v: string) => (v.trim() ? Number(v) : null);
      const res = await fetch(`/api/platform/organizations/${subdomain}/ai-limits`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reason: aiLimitReason,
          limit: {
            monthlyCreditsUsd: num(aiLimitForm.monthlyCreditsUsd),
            dailyCreditsUsd: num(aiLimitForm.dailyCreditsUsd),
            maxRequestsPerMonth: num(aiLimitForm.maxRequestsPerMonth),
            maxTokensPerMonth: num(aiLimitForm.maxTokensPerMonth),
            maxCostUsdPerMonth: num(aiLimitForm.maxCostUsdPerMonth),
            atLimitBehavior: aiLimitForm.atLimitBehavior,
          },
          overage: {
            enabled: overageForm.enabled,
            ratePerCreditUsd: overageForm.ratePerCreditUsd.trim() ? Number(overageForm.ratePerCreditUsd) : 0,
            softLimitUsd: overageForm.softLimitUsd.trim() ? Number(overageForm.softLimitUsd) : 0,
            hardLimitUsd: overageForm.hardLimitUsd.trim() ? Number(overageForm.hardLimitUsd) : 0,
          },
        }),
      });
      const body = await res.json().catch(() => null);
      if (!body?.success) {
        toast.error(body?.message ?? "Failed to save AI limits.");
        return;
      }
      toast.success("AI limits saved successfully.");
      setAiLimitDialogOpen(false);
      await loadAiLimits();
    } catch {
      toast.error("Failed to save AI limits.");
    } finally {
      setSubmitting(false);
    }
  }

  async function loadEntitlements() {
    const res = await fetch(`/api/platform/organizations/${subdomain}/plan`);
    const body = await res.json();
    if (body.success) setEntitlements(body.data);
  }

  async function refreshEntitlementViews() {
    setTabData((prev) => {
      const next = { ...prev };
      delete next.overview;
      delete next.modules;
      delete next.subscription;
      delete next.usage;
      delete next["ai-usage"];
      return next;
    });
    await loadEntitlements();
    await loadTab("overview");
    if (tab === "modules") await loadTab("modules");
    if (tab === "usage") await loadTab("usage");
    if (tab === "ai-usage") await loadTab("ai-usage");
  }

  async function handleAssignPlan() {
    setSubmitting(true);
    try {
      const res = await fetch(`/api/platform/organizations/${subdomain}/plan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planKey: targetPlan, reason: planReason, effective: "immediately" }),
      });
      const body = await res.json().catch(() => null);
      if (!body?.success) {
        toast.error(body?.message ?? "Plan assignment failed.");
        return;
      }
      toast.success("Plan assigned successfully.");
      setPlanDialogOpen(false);
      setPlanReason("");
      await refreshEntitlementViews();
    } catch {
      toast.error("Plan assignment failed.");
    } finally {
      setSubmitting(false);
    }
  }

  function openOverrideDialog() {
    setOverrideMaxUsers(entitlements?.overrides?.maxUsers != null ? String(entitlements.overrides.maxUsers) : "");
    setOverrideMaxCompanies(
      entitlements?.overrides?.maxCompanies != null ? String(entitlements.overrides.maxCompanies) : "",
    );
    setOverrideAiCredits(
      entitlements?.overrides?.aiCreditsPerMonth != null ? String(entitlements.overrides.aiCreditsPerMonth) : "",
    );
    setOverrideAiSessionCredits(entitlements?.overrides?.aiCreditsPerSession != null ? String(entitlements.overrides.aiCreditsPerSession) : "");
    setOverrideAiWeeklyCredits(entitlements?.overrides?.aiCreditsPerWeek != null ? String(entitlements.overrides.aiCreditsPerWeek) : "");
    setOverrideModules((entitlements?.overrides?.modules ?? []).join(", "));
    setOverrideReason("");
    setOverrideDialogOpen(true);
  }

  async function handleSetOverride() {
    setSubmitting(true);
    try {
      const overrides: Record<string, unknown> = {};
      if (overrideMaxUsers.trim()) overrides.maxUsers = Number(overrideMaxUsers);
      if (overrideMaxCompanies.trim()) overrides.maxCompanies = Number(overrideMaxCompanies);
      if (overrideAiCredits.trim()) overrides.aiCreditsPerMonth = Number(overrideAiCredits);
      if (overrideAiSessionCredits.trim()) overrides.aiCreditsPerSession = Number(overrideAiSessionCredits);
      if (overrideAiWeeklyCredits.trim()) overrides.aiCreditsPerWeek = Number(overrideAiWeeklyCredits);
      if (overrideModules.trim()) {
        overrides.modules = overrideModules.split(",").map((m) => m.trim()).filter(Boolean);
      }
      const res = await fetch(`/api/platform/organizations/${subdomain}/entitlement-override`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ overrides, reason: overrideReason }),
      });
      const body = await res.json().catch(() => null);
      if (!body?.success) {
        toast.error(body?.message ?? "Failed to set override.");
        return;
      }
      toast.success("Override set successfully.");
      setOverrideDialogOpen(false);
      await refreshEntitlementViews();
    } catch {
      toast.error("Failed to set override.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleClearOverride() {
    setSubmitting(true);
    try {
      const res = await fetch(
        `/api/platform/organizations/${subdomain}/entitlement-override?reason=${encodeURIComponent(
          "cleared from Subscription tab",
        )}`,
        { method: "DELETE" },
      );
      const body = await res.json().catch(() => null);
      if (!body?.success) {
        toast.error(body?.message ?? "Failed to clear override.");
        return;
      }
      toast.success("Override cleared.");
      await refreshEntitlementViews();
    } catch {
      toast.error("Failed to clear override.");
    } finally {
      setSubmitting(false);
    }
  }

  function openModuleDialog() {
    const m = tabData.modules as any;
    setModuleSelection(m?.effectiveModules ?? []);
    setModuleReason("");
    setModuleDialogOpen(true);
  }

  async function handleSaveModules() {
    setSubmitting(true);
    try {
      const res = await fetch(`/api/platform/organizations/${subdomain}/entitlement-override`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ overrides: { modules: moduleSelection }, reason: moduleReason }),
      });
      const body = await res.json().catch(() => null);
      if (!body?.success) {
        toast.error(body?.message ?? "Failed to update modules.");
        return;
      }
      toast.success("Modules updated.");
      setModuleDialogOpen(false);
      await refreshEntitlementViews();
    } catch {
      toast.error("Failed to update modules.");
    } finally {
      setSubmitting(false);
    }
  }

  function openConfigDialog() {
    const c = tabData.configuration as any;
    setConfigForm({
      country: c?.country ?? "",
      currency: c?.currency ?? "",
      timezone: c?.timezone ?? "",
      taxJurisdiction: c?.taxJurisdiction ?? "",
    });
    setConfigCountryChanged(false);
    setConfigReason("");
    setConfigDialogOpen(true);
  }

  async function handleSaveConfiguration() {
    setSubmitting(true);
    try {
      const res = await fetch(`/api/platform/organizations/${subdomain}/configuration`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...configForm, reason: configReason }),
      });
      const body = await res.json().catch(() => null);
      if (!body?.success) {
        toast.error(body?.message ?? "Failed to update configuration.");
        return;
      }
      toast.success("Configuration updated.");
      setConfigDialogOpen(false);
      delete tabData.configuration;
      await loadTab("configuration");
      await loadTab("overview");
    } catch {
      toast.error("Failed to update configuration.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleToggleMultilingual() {
    const ml = (tabData.configuration as any)?.multilingual;
    if (!ml) return;
    setSubmitting(true);
    try {
      const res = await fetch(`/api/platform/organizations/${subdomain}/multilingual`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !ml.tenantEnabled, reason: mlReason }),
      });
      const body = await res.json().catch(() => null);
      if (!body?.success) {
        toast.error(body?.message ?? "Failed to update multilingual setting.");
        return;
      }
      toast.success(ml.tenantEnabled ? "Multilingual support disabled for this organisation." : "Multilingual support enabled for this organisation.");
      setMlDialogOpen(false);
      setMlReason("");
      delete tabData.configuration;
      await loadTab("configuration");
    } catch {
      toast.error("Failed to update multilingual setting.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleStatusChange() {
    setSubmitting(true);
    try {
      const res = await fetch(`/api/platform/organizations/${subdomain}/status`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: targetStatus, reason }),
      });
      const body = await res.json().catch(() => null);
      if (!body?.success) {
        toast.error(body?.message ?? "Status change failed.");
        return;
      }
      toast.success("Status changed.");
      setStatusDialogOpen(false);
      setReason("");
      await loadTab("overview");
    } catch {
      toast.error("Status change failed.");
    } finally {
      setSubmitting(false);
    }
  }

  const availableTransitions = overview
    ? ORGANIZATION_STATUS_TRANSITIONS[overview.status as OrganizationStatus] ?? []
    : [];

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <Button variant="ghost" size="sm" onClick={() => router.push("/platform/organizations")}>
            ← Back to organisations
          </Button>
          <h1 className="text-2xl font-semibold mt-1">{overview?.name ?? subdomain}</h1>
          {overview && (
            <div className="flex items-center gap-2 mt-1">
              <Badge
                variant={
                  overview.status === "suspended" || overview.status === "payment_hold"
                    ? "destructive"
                    : "secondary"
                }
              >
                {ORGANIZATION_STATUS_LABELS[overview.status as OrganizationStatus]}
              </Badge>
              <span className="text-sm text-neutral-500">{overview.subdomain}</span>
            </div>
          )}
        </div>
        {availableTransitions.length > 0 && (
          <Button variant="outline" onClick={() => setStatusDialogOpen(true)}>
            Change status
          </Button>
        )}
      </div>

      {error && <p className="text-sm text-red-600">{error}</p>}

      {overview?.planAssignmentPending && (
        <div className="rounded-md border border-red-400 bg-red-50 dark:bg-red-950 px-4 py-3 text-sm">
          <p className="font-medium text-red-800 dark:text-red-200">
            Plan not assigned — the initial plan assignment attempted at creation failed.
          </p>
          <p className="text-xs text-red-700 dark:text-red-300">
            This organisation resolves entitlements via the legacy tier fallback in the meantime.
            Assign a plan from the Subscription tab to resolve this.
          </p>
        </div>
      )}

      {accessGrant?.active && (
        <div className="rounded-md border border-amber-400 bg-amber-50 dark:bg-amber-950 px-4 py-3 text-sm">
          <p className="font-medium text-amber-800 dark:text-amber-200">
            Elevated access session active — {accessGrant.adminName} ({accessGrant.reason})
          </p>
          <p className="text-xs text-amber-700 dark:text-amber-300">
            Expires {accessGrant.expiresAt ? formatPlatformTimestamp(accessGrant.expiresAt) : "—"}
          </p>
        </div>
      )}

      <Tabs value={tab} onValueChange={(v) => setTab(v as (typeof TABS)[number])}>
        <TabsList className="flex-wrap h-auto">
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="users">Users</TabsTrigger>
          <TabsTrigger value="subscription">Subscription</TabsTrigger>
          <TabsTrigger value="ai-usage">AI Usage</TabsTrigger>
          <TabsTrigger value="modules">Modules</TabsTrigger>
          <TabsTrigger value="configuration">Configuration</TabsTrigger>
          <TabsTrigger value="activity">Activity</TabsTrigger>
          <TabsTrigger value="audit">Audit Logs</TabsTrigger>
          <TabsTrigger value="security">Security</TabsTrigger>
          <TabsTrigger value="billing">Billing</TabsTrigger>
          <TabsTrigger value="usage">Usage</TabsTrigger>
        </TabsList>

        <TabsContent value="overview">
          {overview && (
            <Card>
              <CardContent className="pt-6 grid grid-cols-2 gap-4 text-sm">
                <Field label="Type" value={overview.organizationType ? ORGANIZATION_TYPE_LABELS[overview.organizationType] : "—"} />
                <Field label="Tier" value={overview.tier} />
                <Field label="Max users" value={overview.maxUsers} />
                <Field label="AI calls / month" value={overview.aiCallsPerMonth} />
                <Field label="Country" value={overview.settings?.country ?? "—"} />
                <Field label="Currency" value={overview.settings?.currency ?? "—"} />
                <Field label="Tax jurisdiction" value={overview.settings?.taxJurisdiction ?? "—"} />
                <Field label="Enabled modules" value={(overview.settings?.enabledModules ?? []).join(", ") || "—"} />
                <Field label="Created" value={formatInOrgTimezone(overview.createdAt, overview.settings?.timezone)} />
                <Field
                  label="Storage"
                  value={
                    <span className="text-neutral-400 italic text-xs" title="File size is known for an instant at upload time but never persisted or aggregated per organisation.">
                      Not tracked — see Usage tab
                    </span>
                  }
                />
                <Field
                  label="Monthly Revenue"
                  value={
                    <span className="text-neutral-400 italic text-xs" title="No platform billing exists in this codebase — nothing charges a tenant for platform access.">
                      Not available — platform billing not integrated
                    </span>
                  }
                />
              </CardContent>
            </Card>
          )}
        </TabsContent>

        <TabsContent value="users">
          <SimpleTable
            rows={(tabData.users as any[]) ?? []}
            columns={["name", "email", "role", "status"]}
            loading={loading && tab === "users"}
          />
        </TabsContent>

        <TabsContent value="subscription" className="space-y-4">
          <Card>
            <CardHeader className="flex flex-row items-center justify-between">
              <CardTitle className="text-base">Current plan</CardTitle>
              <Button size="sm" variant="outline" onClick={() => setPlanDialogOpen(true)}>
                Assign plan
              </Button>
            </CardHeader>
            <CardContent className="text-sm">
              {entitlements ? (
                <div className="grid grid-cols-2 gap-4">
                  <Field label="Plan" value={PLAN_KEY_LABELS[entitlements.planKey as keyof typeof PLAN_KEY_LABELS]} />
                  <Field label="Source" value={entitlements.source} />
                  <Field label="Max users" value={entitlements.limits.maxUsers} />
                  <Field label="AI credits / month" value={entitlements.limits.aiCreditsPerMonth} />
                  <Field label="AI credits / 5 hours" value={entitlements.limits.aiCreditsPerSession} />
                  <Field label="AI credits / 7 days" value={entitlements.limits.aiCreditsPerWeek} />
                  <Field label="Modules" value={entitlements.modules.join(", ")} />
                </div>
              ) : (
                <p className="text-neutral-500">Loading…</p>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="flex flex-row items-center justify-between">
              <CardTitle className="text-base">Custom override</CardTitle>
              <div className="flex gap-2">
                {entitlements?.overrides && (
                  <Button size="sm" variant="ghost" disabled={submitting} onClick={handleClearOverride}>
                    Clear override
                  </Button>
                )}
                <Button size="sm" variant="outline" onClick={openOverrideDialog} disabled={!entitlements}>
                  {entitlements?.overrides ? "Edit override" : "Add override"}
                </Button>
              </div>
            </CardHeader>
            <CardContent className="text-sm">
              {entitlements?.overrides ? (
                <div className="grid grid-cols-2 gap-4">
                  {entitlements.overrides.maxUsers != null && (
                    <Field label="Max users (override)" value={entitlements.overrides.maxUsers} />
                  )}
                  {entitlements.overrides.maxCompanies != null && (
                    <Field label="Max companies (override)" value={entitlements.overrides.maxCompanies} />
                  )}
                  {entitlements.overrides.aiCreditsPerMonth != null && (
                    <Field label="AI credits/mo (override)" value={entitlements.overrides.aiCreditsPerMonth} />
                  )}
                  {entitlements.overrides.aiCreditsPerSession != null && (
                    <Field label="AI credits/5h (override)" value={entitlements.overrides.aiCreditsPerSession} />
                  )}
                  {entitlements.overrides.aiCreditsPerWeek != null && (
                    <Field label="AI credits/7d (override)" value={entitlements.overrides.aiCreditsPerWeek} />
                  )}
                  {entitlements.overrides.modules && (
                    <Field label="Modules (override)" value={entitlements.overrides.modules.join(", ")} />
                  )}
                </div>
              ) : (
                <p className="text-neutral-500">
                  No custom override — this organisation resolves entirely from its base plan
                  ({entitlements ? PLAN_KEY_LABELS[entitlements.planKey as keyof typeof PLAN_KEY_LABELS] : "—"}).
                </p>
              )}
            </CardContent>
          </Card>
          <div>
            <p className="text-sm font-medium mb-2">History</p>
            <SimpleTable
              rows={(tabData.subscription as any[]) ?? []}
              columns={["type", "tier", "occurredAt"]}
              loading={loading && tab === "subscription"}
            />
          </div>
        </TabsContent>

        <TabsContent value="modules" className="space-y-4">
          {loading && tab === "modules" && (
            <div className="flex flex-col items-center justify-center min-h-[15vh] gap-3 py-4">
              <div className="h-6 w-6 animate-spin rounded-full border-4 border-muted-foreground/20 border-t-primary" />
              <p className="text-sm text-muted-foreground animate-pulse">Loading modules...</p>
            </div>
          )}
          {tabData.modules && (
            <Card>
              <CardHeader className="flex flex-row items-center justify-between">
                <CardTitle className="text-base">Enabled modules</CardTitle>
                <Button size="sm" variant="outline" onClick={openModuleDialog} disabled={!(tabData.modules as any).hasBasePlan}>
                  Edit modules
                </Button>
              </CardHeader>
              <CardContent className="text-sm space-y-4">
                {(tabData.modules as any).planSource === "tier_fallback" && (
                  <p className="text-xs text-amber-600">
                    This organisation uses its {PLAN_KEY_LABELS[(tabData.modules as any).planKey as keyof typeof PLAN_KEY_LABELS] ?? (tabData.modules as any).planKey} tier fallback as its base plan. Saving a module override will record that plan explicitly.
                  </p>
                )}
                <div className="grid grid-cols-2 gap-2">
                  {((tabData.modules as any).allModules as string[]).map((m) => {
                    const fromPlan = ((tabData.modules as any).planModules as string[]).includes(m);
                    const overrideList = (tabData.modules as any).overrideModules as string[] | null;
                    const effective = ((tabData.modules as any).effectiveModules as string[]).includes(m);
                    const source = overrideList ? (overrideList.includes(m) ? "override" : "removed by override") : fromPlan ? "plan" : "not granted";
                    return (
                      <div key={m} className="flex items-center justify-between border rounded-md px-3 py-2">
                        <span className={effective ? "font-medium" : "text-neutral-400 line-through"}>{m}</span>
                        <Badge variant={effective ? "secondary" : "outline"} className="text-[10px] uppercase">
                          {source}
                        </Badge>
                      </div>
                    );
                  })}
                </div>
                <p className="text-xs text-neutral-400">
                  Plan: {PLAN_KEY_LABELS[(tabData.modules as any).planKey as keyof typeof PLAN_KEY_LABELS] ?? (tabData.modules as any).planKey}.
                  {(tabData.modules as any).overrideModules ? " An override has replaced the plan's own module set." : " No override — modules come entirely from the plan."}
                </p>
              </CardContent>
            </Card>
          )}
        </TabsContent>

        <TabsContent value="configuration" className="space-y-4">
          {loading && tab === "configuration" && (
            <div className="flex flex-col items-center justify-center min-h-[15vh] gap-3 py-4">
              <div className="h-6 w-6 animate-spin rounded-full border-4 border-muted-foreground/20 border-t-primary" />
              <p className="text-sm text-muted-foreground animate-pulse">Loading configuration...</p>
            </div>
          )}
          {tabData.configuration === null && (
            <Card>
              <CardContent className="pt-6">
                <p className="text-sm text-red-600">Organisation not found.</p>
              </CardContent>
            </Card>
          )}
          {tabData.configuration && (
            <>
              <Card>
                <CardHeader className="flex flex-row items-center justify-between">
                  <CardTitle className="text-base">Configuration</CardTitle>
                  <Button size="sm" variant="outline" onClick={openConfigDialog}>
                    Edit
                  </Button>
                </CardHeader>
                <CardContent className="text-sm grid grid-cols-2 gap-4">
                  <Field label="Country" value={(tabData.configuration as any).country ?? "—"} />
                  <Field label="Currency" value={(tabData.configuration as any).currency ?? "—"} />
                  <Field label="Timezone" value={(tabData.configuration as any).timezone ?? "—"} />
                  <Field label="Tax jurisdiction" value={(tabData.configuration as any).taxJurisdiction ?? "—"} />
                </CardContent>
              </Card>
              {(tabData.configuration as any).multilingual && (
                <Card>
                  <CardHeader className="flex flex-row items-center justify-between">
                    <CardTitle className="text-base">Multilingual support (Sarvam)</CardTitle>
                    <Button size="sm" variant="outline" onClick={() => { setMlReason(""); setMlDialogOpen(true); }}>
                      {(tabData.configuration as any).multilingual.tenantEnabled ? "Disable for this organisation" : "Enable for this organisation"}
                    </Button>
                  </CardHeader>
                  <CardContent className="text-sm space-y-4">
                    <div className="grid grid-cols-2 gap-4">
                      <Field label="Effective status" value={(tabData.configuration as any).multilingual.active ? "Active" : "Inactive"} />
                      <Field label="This organisation" value={(tabData.configuration as any).multilingual.tenantEnabled ? "Enabled" : "Disabled"} />
                      <Field label="Platform switch (SARVAM_ENABLED)" value={(tabData.configuration as any).multilingual.globalEnabled ? "On" : "Off"} />
                      <Field label="Sarvam API key" value={(tabData.configuration as any).multilingual.keyConfigured ? "Configured" : "Not configured — English only"} />
                    </div>
                    <div>
                      <p className="text-sm font-medium mb-2">Languages actually used</p>
                      {(tabData.configuration as any).multilingual.languagesUsed.length === 0 ? (
                        <p className="text-sm text-neutral-500">No regional-language requests yet.</p>
                      ) : (
                        <SimpleTable
                          rows={(tabData.configuration as any).multilingual.languagesUsed.map((l: any) => ({
                            language: l.language,
                            requests: l.interactions,
                            degraded: l.degraded,
                            lastUsed: formatInOrgTimezone(l.lastUsedAt, (tabData.configuration as any).timezone),
                          }))}
                          columns={["language", "requests", "degraded", "lastUsed"]}
                          loading={false}
                        />
                      )}
                      <p className="text-xs text-neutral-400 mt-2">
                        &quot;Degraded&quot; = the original text was passed to the AI untranslated (translation unavailable, disabled or over the spend cap).
                      </p>
                    </div>
                  </CardContent>
                </Card>
              )}
              {(tabData.configuration as any).organizationTypeDefaults && (
                <Card>
                  <CardHeader>
                    <CardTitle className="text-sm text-neutral-500">
                      Defaults for this organisation type ({(tabData.configuration as any).organizationType})
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="text-xs text-neutral-400 space-y-1">
                    <p>Applied at creation time only — editing the fields above never re-applies these.</p>
                    <p>Max users: {(tabData.configuration as any).organizationTypeDefaults.maxUsers}, AI calls/month: {(tabData.configuration as any).organizationTypeDefaults.aiCallsPerMonth}</p>
                  </CardContent>
                </Card>
              )}
            </>
          )}
        </TabsContent>

        <TabsContent value="activity">
          <Card>
            <CardContent className="pt-6 space-y-4">
              <p className="text-xs text-neutral-400 italic">
                {(tabData.activity as any)?.definitionNote}
              </p>
              <p className="text-xs text-neutral-400 italic">
                {(tabData.activity as any)?.moduleFilterNote}
              </p>

              <div className="flex flex-wrap items-end gap-3 border rounded-md p-3">
                <div className="space-y-1">
                  <Label className="text-xs">From</Label>
                  <Input
                    type="date"
                    className="h-8 w-36"
                    value={activityFilters.dateFrom}
                    onChange={(e) => setActivityFilters((f) => ({ ...f, dateFrom: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">To</Label>
                  <Input
                    type="date"
                    className="h-8 w-36"
                    value={activityFilters.dateTo}
                    onChange={(e) => setActivityFilters((f) => ({ ...f, dateTo: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">User</Label>
                  <Select
                    value={activityFilters.userId || "all"}
                    onValueChange={(v) => setActivityFilters((f) => ({ ...f, userId: v === "all" ? "" : v }))}
                  >
                    <SelectTrigger className="h-8 w-40">
                      <SelectValue placeholder="All users" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All users</SelectItem>
                      {((tabData.users as any[]) ?? []).map((u) => (
                        <SelectItem key={u.id} value={u.id}>
                          {u.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">IP</Label>
                  <Input
                    className="h-8 w-32"
                    placeholder="e.g. 10.0.0.1"
                    value={activityFilters.ip}
                    onChange={(e) => setActivityFilters((f) => ({ ...f, ip: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs" title="Substring match on the raw user-agent string — not device-type classification.">
                    Device
                  </Label>
                  <Input
                    className="h-8 w-32"
                    placeholder="e.g. iPhone"
                    value={activityFilters.device}
                    onChange={(e) => setActivityFilters((f) => ({ ...f, device: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Action</Label>
                  <Input
                    className="h-8 w-32"
                    placeholder="e.g. created"
                    value={activityFilters.action}
                    onChange={(e) => setActivityFilters((f) => ({ ...f, action: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs" title="ActivityLog has no first-class module field, so this filters by the acting user's module role.">
                    Module
                  </Label>
                  <Select
                    value={activityFilters.module || "all"}
                    onValueChange={(v) => setActivityFilters((f) => ({ ...f, module: v === "all" ? "" : v }))}
                  >
                    <SelectTrigger className="h-8 w-32">
                      <SelectValue placeholder="All modules" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All modules</SelectItem>
                      {["admin", "finance", "hr", "sales", "inventory", "manufacturing", "project"].map((m) => (
                        <SelectItem key={m} value={m}>
                          {m}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {(((tabData.activity as any)?.unavailableFilters as { field: string; reason: string }[]) ?? []).map((f) => (
                  <div key={f.field} className="space-y-1">
                    <Label className="text-xs text-neutral-400">{f.field}</Label>
                    <Input className="h-8 w-28" disabled placeholder="Unavailable" title={f.reason} />
                  </div>
                ))}
                <Button size="sm" onClick={loadActivity} disabled={loading}>
                  Apply
                </Button>
              </div>

              <SimpleTable
                rows={(tabData.activity as any)?.entries ?? []}
                columns={["activity", "userName", "userRole", "ipAddress", "timestamp"]}
                loading={loading && tab === "activity"}
              />
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="audit">
          <SimpleTable
            rows={(tabData.audit as any[]) ?? []}
            columns={["eventType", "severity", "actorRole", "createdAt"]}
            loading={loading && tab === "audit"}
          />
        </TabsContent>

        <TabsContent value="security" className="space-y-4">
          {loading && tab === "security" && (
            <div className="flex flex-col items-center justify-center min-h-[15vh] gap-3 py-4">
              <div className="h-6 w-6 animate-spin rounded-full border-4 border-muted-foreground/20 border-t-primary" />
              <p className="text-sm text-muted-foreground animate-pulse">Loading security data...</p>
            </div>
          )}
          {tabData.security && (
            <>
              <div>
                <p className="text-sm font-medium mb-2">Tenant users</p>
                <SimpleTable
                  rows={(tabData.security as any).users ?? []}
                  columns={["name", "email", "role", "active"]}
                  loading={false}
                />
              </div>
              <Card>
                <CardHeader>
                  <CardTitle className="text-sm text-neutral-500">Not available for tenant users</CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  {((tabData.security as any).unavailable as { field: string; reason: string }[]).map((u) => (
                    <div key={u.field}>
                      <p className="text-sm font-medium text-neutral-600">{u.field}</p>
                      <p className="text-xs text-neutral-400 italic">{u.reason}</p>
                    </div>
                  ))}
                </CardContent>
              </Card>
            </>
          )}
        </TabsContent>

        <TabsContent value="ai-usage" className="space-y-4">
          {loading && tab === "ai-usage" && (
            <div className="flex flex-col items-center justify-center min-h-[15vh] gap-3 py-4">
              <div className="h-6 w-6 animate-spin rounded-full border-4 border-muted-foreground/20 border-t-primary" />
              <p className="text-sm text-muted-foreground animate-pulse">Loading AI usage...</p>
            </div>
          )}
          {tabData["ai-usage"] && (
            <>
              <Card>
                <CardContent className="pt-6 grid grid-cols-2 gap-4 text-sm">
                  <Field label="Plan" value={(tabData["ai-usage"] as any).planKey} />
                  <Field label="Monthly allocation" value={(tabData["ai-usage"] as any).allocation} />
                  <Field label="Used" value={(tabData["ai-usage"] as any).used} />
                  <Field label="Remaining" value={(tabData["ai-usage"] as any).remaining} />
                </CardContent>
                {(tabData["ai-usage"] as any).dataSource === "live" && (
                  <CardContent className="pt-0">
                    <p className="text-xs text-amber-600">
                      Computed live from raw usage records — the scheduled rollup hasn&apos;t run
                      recently (see the Scheduled Jobs panel on the main dashboard).
                    </p>
                  </CardContent>
                )}
              </Card>
              {Array.isArray((tabData["ai-usage"] as any).byProvider) && (
                <div>
                  <p className="text-sm font-medium mb-2">By provider (this month)</p>
                  {(tabData["ai-usage"] as any).byProvider.every((r: any) => r.requestCount === 0) ? (
                    <p className="text-sm text-neutral-500 py-2">No AI usage recorded yet this month.</p>
                  ) : (
                    <SimpleTable
                      rows={(tabData["ai-usage"] as any).byProvider.map((r: any) => ({
                        provider: r.label,
                        requests: r.requestCount,
                        tokens: r.inputTokens + r.outputTokens,
                        characters: r.characters,
                        failed: r.failedRequests,
                        cost: `₹${Number(r.estimatedCostUsd.toFixed(4)).toLocaleString("en-IN", { maximumFractionDigits: 4 })}`,
                      }))}
                      columns={["provider", "requests", "tokens", "characters", "failed", "cost"]}
                      loading={false}
                    />
                  )}
                  <p className="text-xs text-neutral-500 mt-2">
                    Combined spend: ₹{Number(((tabData["ai-usage"] as any).combinedCostUsd ?? 0).toFixed(4)).toLocaleString("en-IN", { maximumFractionDigits: 4 })}
                    {(tabData["ai-usage"] as any).costCapUsd != null
                      ? ` of the ₹${Number((tabData["ai-usage"] as any).costCapUsd).toLocaleString("en-IN")} monthly cost cap — regional-language translation pauses once the cap is reached.`
                      : " — no monthly cost cap is configured for this organisation."}
                  </p>
                </div>
              )}
              <div>
                <p className="text-sm font-medium mb-2">Feature breakdown (this month)</p>
                <p className="text-xs text-neutral-400 italic mb-2">
                  AI Agents shows zero requests by design — it has no signal distinct from AI
                  Automation in this codebase (both are the same underlying mechanism). AI
                  Automation has real request counts but no token/cost figures — nothing upstream
                  tracks per-run token usage for it. This is a documented data ceiling, not a bug
                  — see docs/admin/AI_FEATURE_MAP.md.
                </p>
                <SimpleTable
                  rows={(tabData["ai-usage"] as any).featureBreakdown}
                  columns={["feature", "requestCount", "inputTokens", "outputTokens", "estimatedCostUsd", "errorCount"]}
                  loading={false}
                />
              </div>
            </>
          )}

          <Card>
            <CardHeader className="flex flex-row items-center justify-between">
              <CardTitle className="text-base">AI limits & overage</CardTitle>
              <Button size="sm" variant="outline" onClick={openAiLimitDialog}>
                Configure
              </Button>
            </CardHeader>
            <CardContent className="text-sm space-y-4">
              {aiLimits?.limit ? (
                <div className="grid grid-cols-2 gap-4">
                  {aiLimits.limit.monthlyCreditsUsd != null && (
                    <Field label="Monthly credits (₹)" value={aiLimits.limit.monthlyCreditsUsd} />
                  )}
                  {aiLimits.limit.dailyCreditsUsd != null && (
                    <Field label="Daily credits (₹)" value={aiLimits.limit.dailyCreditsUsd} />
                  )}
                  {aiLimits.limit.maxRequestsPerMonth != null && (
                    <Field label="Max requests/mo" value={aiLimits.limit.maxRequestsPerMonth} />
                  )}
                  {aiLimits.limit.maxTokensPerMonth != null && (
                    <Field label="Max tokens/mo" value={aiLimits.limit.maxTokensPerMonth} />
                  )}
                  {aiLimits.limit.maxCostUsdPerMonth != null && (
                    <Field label="Max cost/mo (₹)" value={aiLimits.limit.maxCostUsdPerMonth} />
                  )}
                  <Field label="At-limit behaviour" value={formatAtLimitBehavior(aiLimits.limit.atLimitBehavior)} />
                </div>
              ) : (
                <p className="text-neutral-500">
                  No custom limit row — this organisation is governed only by its plan&apos;s tier cap
                  (default behaviour: BLOCK once exhausted).
                </p>
              )}
              <div className="border-t pt-3">
                {aiLimits?.overage?.enabled ? (
                  <div className="grid grid-cols-2 gap-4">
                    <Field label="Overage" value="Enabled" />
                    <Field label="Rate / credit (₹)" value={aiLimits.overage.ratePerCreditUsd} />
                    <Field label="Soft limit (₹)" value={aiLimits.overage.softLimitUsd} />
                    <Field label="Hard limit (₹)" value={aiLimits.overage.hardLimitUsd} />
                  </div>
                ) : (
                  <p className="text-neutral-500">Overage is not enabled for this organisation.</p>
                )}
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="billing" className="space-y-4">
          {!tabData.billing && <EmptyStateCard />}
          {tabData.billing && <BillingTab data={tabData.billing as any} />}
        </TabsContent>

        <TabsContent value="usage" className="space-y-4">
          {loading && tab === "usage" && (
            <div className="flex flex-col items-center justify-center min-h-[15vh] gap-3 py-4">
              <div className="h-6 w-6 animate-spin rounded-full border-4 border-muted-foreground/20 border-t-primary" />
              <p className="text-sm text-muted-foreground animate-pulse">Loading usage data...</p>
            </div>
          )}
          {tabData.usage && (
            <>
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Users against plan limit</CardTitle>
                </CardHeader>
                <CardContent className="grid grid-cols-3 gap-4 text-sm">
                  <Field label="Active users" value={(tabData.usage as any).users.used} />
                  <Field label="Limit" value={(tabData.usage as any).users.limit} />
                  <Field
                    label="Usage %"
                    value={
                      (tabData.usage as any).users.percent !== null ? (
                        `${(tabData.usage as any).users.percent}%`
                      ) : (
                        <span title="No user limit is configured for this organisation.">—</span>
                      )
                    }
                  />
                </CardContent>
              </Card>
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Storage used</CardTitle>
                  <p className="text-xs text-neutral-400">Counting since {(tabData.usage as any).storage.countingSince}.</p>
                </CardHeader>
                <CardContent className="grid grid-cols-3 gap-4 text-sm">
                  <Field label="Used" value={formatBytes((tabData.usage as any).storage.usedBytes)} />
                  <Field label="Limit" value={formatBytes((tabData.usage as any).storage.limitBytes)} />
                  <Field
                    label="Usage %"
                    value={
                      (tabData.usage as any).storage.percent !== null ? (
                        `${(tabData.usage as any).storage.percent}%`
                      ) : (
                        <span title="No storage limit is configured for this organisation's plan.">—</span>
                      )
                    }
                  />
                </CardContent>
              </Card>
              <Card>
                <CardHeader>
                  <CardTitle className="text-sm text-neutral-500">Not available</CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  {((tabData.usage as any).unavailable as { field: string; reason: string }[]).map((u) => (
                    <div key={u.field}>
                      <p className="text-sm font-medium text-neutral-600">{u.field}</p>
                      <p className="text-xs text-neutral-400 italic">{u.reason}</p>
                    </div>
                  ))}
                </CardContent>
              </Card>
            </>
          )}
        </TabsContent>
      </Tabs>

      <Dialog open={statusDialogOpen} onOpenChange={setStatusDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Change organisation status</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1">
              <Label>New status</Label>
              <Select value={targetStatus} onValueChange={setTargetStatus}>
                <SelectTrigger>
                  <SelectValue placeholder="Select a status" />
                </SelectTrigger>
                <SelectContent>
                  {availableTransitions.map((s) => (
                    <SelectItem key={s} value={s}>
                      {ORGANIZATION_STATUS_LABELS[s]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>Reason (required, audited)</Label>
              <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setStatusDialogOpen(false)}>
              Cancel
            </Button>
            <Button
              disabled={!targetStatus || !reason.trim() || submitting}
              onClick={() => {
                if (targetStatus === "archived") {
                  setStatusDialogOpen(false);
                  setArchiveConfirmOpen(true);
                } else {
                  handleStatusChange();
                }
              }}
            >
              {submitting ? "Saving…" : "Confirm"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={planDialogOpen} onOpenChange={setPlanDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Assign plan</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1">
              <Label>New plan</Label>
              <Select value={targetPlan} onValueChange={setTargetPlan}>
                <SelectTrigger>
                  <SelectValue placeholder="Select a plan" />
                </SelectTrigger>
                <SelectContent>
                  {PLAN_KEY_VALUES.map((key) => (
                    <SelectItem key={key} value={key}>
                      {PLAN_KEY_LABELS[key]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>Reason (required, audited)</Label>
              <Textarea value={planReason} onChange={(e) => setPlanReason(e.target.value)} rows={3} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPlanDialogOpen(false)}>
              Cancel
            </Button>
            <Button disabled={!targetPlan || !planReason.trim() || submitting} onClick={handleAssignPlan}>
              {submitting ? "Saving…" : "Confirm"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={overrideDialogOpen} onOpenChange={setOverrideDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Custom entitlement override</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <p className="text-xs text-neutral-500">
              Leave a field blank to leave it un-overridden — it will keep resolving from the base
              plan ({entitlements ? PLAN_KEY_LABELS[entitlements.planKey as keyof typeof PLAN_KEY_LABELS] : "—"}).
            </p>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label>Max users</Label>
                <Input value={overrideMaxUsers} onChange={(e) => setOverrideMaxUsers(e.target.value)} placeholder="e.g. 999999 for unlimited" />
              </div>
              <div className="space-y-1">
                <Label>Max companies</Label>
                <Input value={overrideMaxCompanies} onChange={(e) => setOverrideMaxCompanies(e.target.value)} />
              </div>
              <div className="space-y-1">
                <Label>AI credits / month</Label>
                <Input value={overrideAiCredits} onChange={(e) => setOverrideAiCredits(e.target.value)} />
              </div>
              <div className="space-y-1">
                <Label>AI credits / session (5 hours)</Label>
                <Input value={overrideAiSessionCredits} onChange={(e) => setOverrideAiSessionCredits(e.target.value)} />
              </div>
              <div className="space-y-1">
                <Label>AI credits / week (7 days)</Label>
                <Input value={overrideAiWeeklyCredits} onChange={(e) => setOverrideAiWeeklyCredits(e.target.value)} />
              </div>
              <div className="space-y-1 col-span-2">
                <Label>Modules (comma-separated, replaces the base plan&apos;s list)</Label>
                <Input value={overrideModules} onChange={(e) => setOverrideModules(e.target.value)} placeholder="admin, finance, sales" />
              </div>
            </div>
            <div className="space-y-1">
              <Label>Reason (required, audited)</Label>
              <Textarea value={overrideReason} onChange={(e) => setOverrideReason(e.target.value)} rows={3} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOverrideDialogOpen(false)}>
              Cancel
            </Button>
            <Button disabled={!overrideReason.trim() || submitting} onClick={handleSetOverride}>
              {submitting ? "Saving…" : "Save override"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={aiLimitDialogOpen} onOpenChange={setAiLimitDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>AI limits &amp; overage</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 max-h-[60vh] overflow-y-auto pr-1">
            <p className="text-xs text-neutral-500">Leave a field blank to leave it un-set (governed by the plan&apos;s tier cap).</p>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label>Monthly credits (₹)</Label>
                <Input value={aiLimitForm.monthlyCreditsUsd} onChange={(e) => setAiLimitForm((f) => ({ ...f, monthlyCreditsUsd: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <Label>Daily credits (₹)</Label>
                <Input value={aiLimitForm.dailyCreditsUsd} onChange={(e) => setAiLimitForm((f) => ({ ...f, dailyCreditsUsd: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <Label>Max requests / month</Label>
                <Input value={aiLimitForm.maxRequestsPerMonth} onChange={(e) => setAiLimitForm((f) => ({ ...f, maxRequestsPerMonth: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <Label>Max tokens / month</Label>
                <Input value={aiLimitForm.maxTokensPerMonth} onChange={(e) => setAiLimitForm((f) => ({ ...f, maxTokensPerMonth: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <Label>Max cost / month (₹)</Label>
                <Input value={aiLimitForm.maxCostUsdPerMonth} onChange={(e) => setAiLimitForm((f) => ({ ...f, maxCostUsdPerMonth: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <Label>At-limit behaviour</Label>
                <Select value={aiLimitForm.atLimitBehavior} onValueChange={(v) => setAiLimitForm((f) => ({ ...f, atLimitBehavior: v }))}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={AI_AT_LIMIT_BEHAVIOR.BLOCK}>Block</SelectItem>
                    <SelectItem value={AI_AT_LIMIT_BEHAVIOR.THROTTLE}>Throttle</SelectItem>
                    <SelectItem value={AI_AT_LIMIT_BEHAVIOR.ALLOW_WITH_OVERAGE}>Allow with overage</SelectItem>
                    <SelectItem value={AI_AT_LIMIT_BEHAVIOR.ALLOW_AND_LOG}>Allow and log</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="border-t pt-3 space-y-3">
              <div className="flex items-center gap-2">
                <Checkbox checked={overageForm.enabled} onCheckedChange={(v) => setOverageForm((f) => ({ ...f, enabled: Boolean(v) }))} />
                <Label className="font-normal">Overage enabled</Label>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div className="space-y-1">
                  <Label>Rate / credit (₹)</Label>
                  <Input value={overageForm.ratePerCreditUsd} onChange={(e) => setOverageForm((f) => ({ ...f, ratePerCreditUsd: e.target.value }))} />
                </div>
                <div className="space-y-1">
                  <Label>Soft limit (₹)</Label>
                  <Input value={overageForm.softLimitUsd} onChange={(e) => setOverageForm((f) => ({ ...f, softLimitUsd: e.target.value }))} />
                </div>
                <div className="space-y-1">
                  <Label>Hard limit (₹)</Label>
                  <Input value={overageForm.hardLimitUsd} onChange={(e) => setOverageForm((f) => ({ ...f, hardLimitUsd: e.target.value }))} />
                </div>
              </div>
            </div>

            <div className="space-y-1">
              <Label>Reason (required, audited)</Label>
              <Textarea value={aiLimitReason} onChange={(e) => setAiLimitReason(e.target.value)} rows={2} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAiLimitDialogOpen(false)}>
              Cancel
            </Button>
            <Button disabled={!aiLimitReason.trim() || submitting} onClick={handleSaveAiLimits}>
              {submitting ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={moduleDialogOpen} onOpenChange={setModuleDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit enabled modules</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <p className="text-xs text-neutral-500">
              This replaces the module set as an override on top of the current plan — it does not change the plan itself.
            </p>
            <div className="grid grid-cols-2 gap-2">
              {((tabData.modules as any)?.allModules as string[] | undefined)?.map((m) => (
                <div key={m} className="flex items-center gap-2">
                  <Checkbox
                    checked={moduleSelection.includes(m)}
                    onCheckedChange={(v) =>
                      setModuleSelection((prev) => (v ? [...prev, m] : prev.filter((x) => x !== m)))
                    }
                  />
                  <Label className="font-normal">{m}</Label>
                </div>
              ))}
            </div>
            <div className="space-y-1">
              <Label>Reason (required, audited)</Label>
              <Textarea value={moduleReason} onChange={(e) => setModuleReason(e.target.value)} rows={2} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setModuleDialogOpen(false)}>
              Cancel
            </Button>
            <Button disabled={!moduleReason.trim() || submitting} onClick={handleSaveModules}>
              {submitting ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={configDialogOpen} onOpenChange={setConfigDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit configuration</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1">
              <Label>Country</Label>
              <Select
                value={configForm.country}
                onValueChange={(v) => {
                  setConfigForm((f) => ({ ...f, country: v }));
                  setConfigCountryChanged(true);
                }}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Select a country" />
                </SelectTrigger>
                <SelectContent>
                  {COUNTRY_NAMES.map((c) => (
                    <SelectItem key={c} value={c}>
                      {c}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {configCountryChanged &&
              (() => {
                const info = getCountryInfo(configForm.country);
                return (
                  <p className="text-xs text-amber-600 border border-amber-300 bg-amber-50 dark:bg-amber-950 rounded-md p-2">
                    Changing country does not automatically update currency or timezone below —
                    review them yourself. {configForm.country}&apos;s usual defaults are{" "}
                    {info.currencyLabel} / {info.timezoneLabel}.
                  </p>
                );
              })()}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label>Currency</Label>
                <Input value={configForm.currency} onChange={(e) => setConfigForm((f) => ({ ...f, currency: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <Label>Timezone</Label>
                <Input value={configForm.timezone} onChange={(e) => setConfigForm((f) => ({ ...f, timezone: e.target.value }))} />
              </div>
            </div>
            <div className="space-y-1">
              <Label>Tax jurisdiction</Label>
              <Input value={configForm.taxJurisdiction} onChange={(e) => setConfigForm((f) => ({ ...f, taxJurisdiction: e.target.value }))} />
            </div>
            <div className="space-y-1">
              <Label>Reason (required, audited)</Label>
              <Textarea value={configReason} onChange={(e) => setConfigReason(e.target.value)} rows={2} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfigDialogOpen(false)}>
              Cancel
            </Button>
            <Button disabled={!configReason.trim() || submitting} onClick={handleSaveConfiguration}>
              {submitting ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={mlDialogOpen} onOpenChange={setMlDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {(tabData.configuration as any)?.multilingual?.tenantEnabled ? "Disable" : "Enable"} multilingual support
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3 text-sm">
            <p className="text-muted-foreground">
              {(tabData.configuration as any)?.multilingual?.tenantEnabled
                ? "Users will still get answers; regional-language text is passed to the AI untranslated."
                : "Regional-language input will be translated to English for the AI (subject to the platform switch, API key and spend cap)."}
            </p>
            <div className="space-y-1">
              <Label>Reason (required, audited)</Label>
              <Textarea value={mlReason} onChange={(e) => setMlReason(e.target.value)} rows={2} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setMlDialogOpen(false)}>Cancel</Button>
            <Button disabled={!mlReason.trim() || submitting} onClick={handleToggleMultilingual}>
              {submitting ? "Saving…" : "Confirm"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <TypeToConfirm
        open={archiveConfirmOpen}
        onOpenChange={setArchiveConfirmOpen}
        title="Archive this organisation"
        consequence={`Archiving is this platform's supported way to retire an organisation (there is no delete-organisation feature — see docs/admin/OPEN_QUESTIONS.md). Every user at "${subdomain}" will immediately lose access, the same as suspension. This is reversible — restoring to Active from the Archived state undoes it — but treat it as a real, disruptive action, not a label change.`}
        confirmText={subdomain}
        reason={reason}
        onReasonChange={setReason}
        submitting={submitting}
        confirmLabel="Archive organisation"
        onConfirm={async () => {
          await handleStatusChange();
          setArchiveConfirmOpen(false);
        }}
      />
    </div>
  );
}

function Field({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div>
      <p className="text-xs text-neutral-400">{label}</p>
      <p>{value}</p>
    </div>
  );
}

function SimpleTable({ rows, columns, loading }: { rows: any[]; columns: string[]; loading: boolean }) {
  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[20vh] gap-3 py-8">
        <div className="h-6 w-6 animate-spin rounded-full border-4 border-muted-foreground/20 border-t-primary" />
        <p className="text-sm text-muted-foreground animate-pulse">Loading data...</p>
      </div>
    );
  }
  if (rows.length === 0) return <p className="text-sm text-neutral-500 py-4">No records.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b text-left text-neutral-500">
            {columns.map((c) => (
              <th key={c} className="py-2 pr-4 font-medium capitalize">
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className="border-b last:border-0">
              {columns.map((c) => (
                <td key={c} className="py-2 pr-4">
                  {typeof row[c] === "object" ? JSON.stringify(row[c]) : String(row[c] ?? "—")}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

const formatBillingDate = (d?: string | null) => (d ? new Date(d).toLocaleDateString() : "—");
const formatInr = (n?: number | null) => (typeof n === "number" ? `₹${n.toLocaleString("en-IN")}` : "—");

function BillingTab({ data }: { data: any }) {
  const sub = data.subscription;
  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Platform subscription</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
          {sub ? (
            <>
              <Field label="Plan" value={`${sub.planKey} (${sub.billingCycle})`} />
              <Field label="Status" value={<Badge variant="outline" className="capitalize">{sub.status}</Badge>} />
              <Field label="Amount" value={formatInr(sub.amount)} />
              <Field label="AutoPay" value={sub.autoPay ? (sub.cancelAtPeriodEnd ? "Canceled at period end" : "Active") : "Not enrolled"} />
              <Field label="Current period" value={`${formatBillingDate(sub.currentPeriodStart)} – ${formatBillingDate(sub.currentPeriodEnd)}`} />
              <Field label="Paid access until" value={formatBillingDate(data.paidAccessEndsAt)} />
              <Field label="Grace ends" value={formatBillingDate(sub.gracePeriodEndsAt)} />
              <Field label="Razorpay subscription" value={sub.razorpaySubscriptionId ?? "—"} />
            </>
          ) : (
            <p className="text-sm text-neutral-400 italic col-span-full">No platform subscription has been purchased.</p>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Invoices</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          {data.invoices.length === 0 && <p className="text-neutral-400 italic">No invoices.</p>}
          {data.invoices.map((i: any) => (
            <div key={i.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
              <span className="font-medium">{i.invoiceNumber}</span>
              <span>{formatInr(i.amount)}</span>
              <span className="text-neutral-500">{formatBillingDate(i.paidAt)}</span>
              {i.specimen && <Badge variant="outline">Specimen — not a tax invoice</Badge>}
              <a className="text-primary underline" href={`/api/platform/billing/invoices/${i.id}/pdf`} target="_blank" rel="noreferrer">
                PDF
              </a>
            </div>
          ))}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Payments</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          {data.payments.length === 0 && <p className="text-neutral-400 italic">No payments.</p>}
          {data.payments.map((p: any) => (
            <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
              <span className="font-mono text-xs break-all">{p.razorpayPaymentId}</span>
              <span>{formatInr(p.amount)}</span>
              <Badge variant="outline" className="capitalize">{p.status}</Badge>
              <span className="text-neutral-500">{formatBillingDate(p.capturedAt)}</span>
              {p.errorDescription && <span className="text-destructive text-xs">{p.errorDescription}</span>}
            </div>
          ))}
        </CardContent>
      </Card>
    </>
  );
}

function formatAtLimitBehavior(value?: string | null): string {
  switch (value?.trim().toUpperCase()) {
    case AI_AT_LIMIT_BEHAVIOR.BLOCK:
      return "Block";
    case AI_AT_LIMIT_BEHAVIOR.THROTTLE:
      return "Throttle";
    case AI_AT_LIMIT_BEHAVIOR.ALLOW_WITH_OVERAGE:
      return "Allow with overage";
    case AI_AT_LIMIT_BEHAVIOR.ALLOW_AND_LOG:
      return "Allow and log warning";
    default:
      return value ?? "—";
  }
}

function EmptyStateCard({ data }: { data?: { available: boolean; reason: string } }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm text-neutral-500">Not yet available</CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-sm text-neutral-400 italic">{data?.reason ?? "Loading…"}</p>
      </CardContent>
    </Card>
  );
}
