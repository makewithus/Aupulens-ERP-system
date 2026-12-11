"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useSession, signOut } from "next-auth/react";
import { toast } from "sonner";
import { DatabaseZap, Loader2 } from "lucide-react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { AuthSplash } from "@/components/dashboard/AuthSplash";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { adminSidebarConfig } from "@/config/sidebar/admin";
import { inputClass, selectClass } from "@/components/finance/statements/shared";
import { SOURCE_SYSTEMS } from "@/components/migration/v2";
import { migrationCall, jsonInit } from "@/components/migration/api";

/** Migration v2, screen 1 of 3 (MIG-12): the workspace's projects and a new project (name, source, cutover date). */
interface ProjectRow { _id: string; name: string; sourceSystem: string; status: string; cutoverDate: string | null; createdAt: string }

export default function MigrationV2Page() {
  const { data: session, status } = useSession();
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

  if (status === "loading") return <AuthSplash />;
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
      <div className="max-w-5xl mx-auto space-y-8">
        <header>
          <h1 className="font-sans text-3xl sm:text-4xl font-normal leading-tight tracking-[-0.05em] text-foreground flex items-center gap-2">
            <DatabaseZap className="h-6 w-6" /> Data migration
          </h1>
          <p className="font-mono text-sm text-muted-foreground mt-1">
            Bring your books from Tally or spreadsheets. Every balance is checked in a dry run before anything reaches your live books.
          </p>
        </header>

        <section className="rounded-lg border p-4 space-y-3">
          <h2 className="text-xl font-normal tracking-[-0.05em]">New project</h2>
          <div className="flex flex-wrap items-end gap-3 text-sm">
            <label className="flex flex-col gap-1">
              <span className="font-mono text-xs text-muted-foreground">Name</span>
              <input className={inputClass} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="FY 2025-26 from Tally" />
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-mono text-xs text-muted-foreground">Source</span>
              <select className={selectClass} value={form.sourceSystem} onChange={(e) => setForm({ ...form, sourceSystem: e.target.value })}>
                {SOURCE_SYSTEMS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-mono text-xs text-muted-foreground">Books start in Aupulens on</span>
              <input type="date" className={inputClass} value={form.cutoverDate} onChange={(e) => setForm({ ...form, cutoverDate: e.target.value })} />
            </label>
            <Button onClick={create} disabled={saving || !form.name.trim() || !form.cutoverDate}>
              {saving && <Loader2 className="h-4 w-4 animate-spin" />} Create and upload
            </Button>
          </div>
        </section>

        <section>
          <h2 className="text-xl font-normal tracking-[-0.05em] mb-3">Projects</h2>
          {loading && !projects.length ? (
            <p className="text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>
          ) : !projects.length ? (
            <p className="text-sm text-muted-foreground">No migration projects yet.</p>
          ) : (
            <div className="rounded-lg border divide-y">
              {projects.map((p) => (
                <Link key={p._id} href={`/migration/v2/${p._id}`} className="flex items-center gap-3 px-4 py-2 text-sm hover:bg-accent">
                  <span className="flex-1 font-medium">{p.name} <span className="font-mono text-xs text-muted-foreground">{p.sourceSystem}</span></span>
                  <span className="font-mono text-xs text-muted-foreground">{p.cutoverDate ? p.cutoverDate.slice(0, 10) : "no cutover"}</span>
                  <Badge variant="outline" className="font-mono uppercase">{p.status.replace(/_/g, " ")}</Badge>
                </Link>
              ))}
            </div>
          )}
        </section>
      </div>
    </DashboardLayout>
  );
}
