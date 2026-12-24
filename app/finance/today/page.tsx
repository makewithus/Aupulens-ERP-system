"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useSession, signOut } from "next-auth/react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { Skeleton } from "@/components/ui/skeleton";
import { FinanceHome } from "@/components/finance/FinanceHome";
import { alertBannerClass } from "@/components/finance/statements/shared";
import { isBusinessOwnerL0Role } from "@/lib/finance/displayLabels";
import type { FinanceDigestSummary } from "@/lib/agents/digest";

/** Finance home (COA-10 landing, SCR-01). */
export default function FinanceTodayPage() {
  const { data: session } = useSession();
  const role = (session?.user as { role?: string } | undefined)?.role;
  const [data, setData] = useState<any>(null);
  const [digest, setDigest] = useState<FinanceDigestSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const shownAt = useRef(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [todayRes, digestRes] = await Promise.all([fetch("/api/finance/today"), fetch("/api/v2/agents/digest")]);
      const [body, digestBody] = await Promise.all([todayRes, digestRes].map((r) => r.json().catch(() => ({}))));
      if (todayRes.ok) setData(body);
      else setError(body.error || `Could not load Home (${todayRes.status}).`);
      setDigest(digestRes.ok ? (digestBody.digest ?? null) : null);
      shownAt.current = Date.now();
    } catch {
      setError("Could not reach the server.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /** Runs one action, then reloads. A refusal (limits, second person, locked period) stays on screen. */
  async function act(url: string, payload: Record<string, unknown>) {
    let failure: string | null = null;
    try {
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      if (!res.ok) failure = (await res.json().catch(() => ({}))).error || `Request failed (${res.status}).`;
    } catch {
      failure = "Could not reach the server.";
    }
    await load();
    if (failure) setError(failure);
  }

  return (
    <DashboardLayout
      sidebarSections={financeSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Finance"
      pageName="Home"
      breadcrumbs={[{ label: "Finance", href: "/finance/today" }, { label: "Home" }]}
      userName={session?.user?.name ?? "User"}
      userEmail={session?.user?.email ?? ""}
      userRole={role ?? "finance"}
      onSignOut={() => signOut({ callbackUrl: "/auth/finance" })}
      onRefresh={load}
    >
      <div className="min-w-0 max-w-full space-y-6 p-4 font-sans sm:p-6 lg:p-8">
        {error ? <p role="alert" className={alertBannerClass}>{error}</p> : null}
        {data ? (
          <FinanceHome
            data={data}
            digest={digest}
            loading={loading}
            hideAccountCodes={isBusinessOwnerL0Role(role)}
            onReload={() => void load()}
            onApprove={(id) => act(`/api/v2/proposals/${id}/decide`, { decision: "approve", reviewMs: Date.now() - shownAt.current })}
            onUndo={(id) => act(`/api/v2/actions/${id}/undo`, { reasonCode: "owner_undo", note: "Reversed from Finance home" })}
          />
        ) : loading ? (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
            <Skeleton className="h-72 w-full rounded-none lg:col-span-2" />
            <Skeleton className="h-72 w-full rounded-none" />
          </div>
        ) : null}
      </div>
    </DashboardLayout>
  );
}
