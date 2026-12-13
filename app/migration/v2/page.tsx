"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useSession, signOut } from "next-auth/react";
import { toast } from "sonner";
import { Loader2, RefreshCw } from "lucide-react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import {
  DASHBOARD_ACTION_BUTTON_CLASS,
  DashboardActionGroup,
  PAGE_EYEBROW_CLASS,
  PAGE_SUBTITLE_CLASS,
  PAGE_TITLE_CLASS,
} from "@/components/dashboard/DashboardActionGroup";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { adminSidebarConfig } from "@/config/sidebar/admin";
import { cardSurfaceClass, inputClass, selectClass } from "@/components/finance/statements/shared";
import { SOURCE_SYSTEMS } from "@/components/migration/v2";
import { migrationCall, jsonInit } from "@/components/migration/api";

/** Migration v2, screen 1 of 3 (MIG-12): the workspace's projects and a new project (name, source, cutover date). */
interface ProjectRow { _id: string; name: string; sourceSystem: string; status: string; cutoverDate: string | null; createdAt: string }

export default function MigrationV2Page() {
  const { data: session } = useSession();
  const router = useRouter();
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState({ name: "", sourceSystem: "tally", cutoverDate: "" });
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setProjects(await migrationCall("/api/migration/v2/projects"));
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const create = async () => {
    setSaving(true);
    try {
      const p = await migrationCall("/api/migration/v2/projects", jsonInit("POST", { ...form, cutoverDate: form.cutoverDate || undefined }));
      router.push(`/migration/v2/${p._id}`);
    } catch (e) {
      toast.error((e as Error).message);
      setSaving(false);
    }
  };

  return (
    <DashboardLayout
      sidebarSections={adminSidebarConfig}
      dashboardTitle="Admin"
      pageName="Data migration"
      breadcrumbs={[{ label: "Admin", href: "/admin/dashboard" }, { label: "Data migration" }]}
      userName={session?.user?.name || ""}
      userEmail={session?.user?.email || ""}
      userRole={(session?.user as { role?: string } | undefined)?.role}
      onSignOut={() => signOut({ callbackUrl: "/auth/admin" })}
      onRefresh={load}
    >
      <div className="p-4 sm:p-6 lg:p-8 max-w-6xl space-y-6 font-sans">
        <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
          <div>
            <div className={PAGE_EYEBROW_CLASS}>Admin · Migration v2</div>
            <h1 className={PAGE_TITLE_CLASS}>Data migration</h1>
            <p className={PAGE_SUBTITLE_CLASS}>
              Import ledgers, vouchers, and opening balances from Tally or spreadsheets with dry-run reconciliation before commit.
            </p>
          </div>
          <DashboardActionGroup count={1}>
            <Button variant="outline" size="sm" onClick={load} disabled={loading} className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden /> Refresh
            </Button>
          </DashboardActionGroup>
        </div>

        <section className={`${cardSurfaceClass} p-4 sm:p-5 space-y-4`}>
          <h2 className="text-base font-medium">New migration project</h2>
          <form
            className="flex flex-wrap items-end gap-3 text-sm"
            onSubmit={(e) => {
              e.preventDefault();
              if (form.name.trim() && form.cutoverDate && !saving) create();
            }}
          >
            <label className="flex flex-col gap-1 min-w-[220px] flex-1">
              <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">Name</span>
              <input id="mig-name" name="name" autoComplete="off" className={inputClass} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. FY 2025-26 from Tally" />
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">Source</span>
              <select id="mig-source" name="sourceSystem" className={selectClass} value={form.sourceSystem} onChange={(e) => setForm({ ...form, sourceSystem: e.target.value })}>
                {SOURCE_SYSTEMS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">Books cutover date</span>
              <input id="mig-cutover" name="cutoverDate" type="date" className={inputClass} value={form.cutoverDate} onChange={(e) => setForm({ ...form, cutoverDate: e.target.value })} />
            </label>
            <Button type="submit" size="sm" className="h-9 rounded-none font-mono text-xs bg-foreground text-background hover:bg-foreground/90 disabled:opacity-35" disabled={saving || !form.name.trim() || !form.cutoverDate}>
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />} Create and upload
            </Button>
          </form>
        </section>

        <section className="space-y-3">
          <h2 className="font-mono text-xs uppercase tracking-wider text-muted-foreground">Projects</h2>
          {loading && !projects.length ? (
            <div className="space-y-2">{[0, 1].map((i) => <Skeleton key={i} className="h-14 w-full rounded-none" />)}</div>
          ) : !projects.length ? (
            <div className={`${cardSurfaceClass} border-dashed p-8 text-center text-sm text-muted-foreground`}>
              No migration projects yet. Create one above to upload Tally XML or spreadsheet templates.
            </div>
          ) : (
            <div className={`${cardSurfaceClass} divide-y divide-border`}>
              {projects.map((p) => (
                <Link key={p._id} href={`/migration/v2/${p._id}`} className="flex items-center gap-3 px-4 py-3 text-sm hover:bg-muted/40 transition-colors">
                  <span className="flex-1 font-medium text-foreground">{p.name} <span className="font-mono text-xs text-muted-foreground ml-2">{p.sourceSystem}</span></span>
                  <span className="font-mono text-xs text-muted-foreground">{p.cutoverDate ? p.cutoverDate.slice(0, 10) : "no cutover"}</span>
                  <Badge variant="outline" className="rounded-none font-mono text-[11px] uppercase">{p.status.replace(/_/g, " ")}</Badge>
                </Link>
              ))}
            </div>
          )}
        </section>
      </div>
    </DashboardLayout>
  );
}
