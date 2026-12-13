"use client";

import { useCallback, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { useSession, signOut } from "next-auth/react";
import { toast } from "sonner";
import { Loader2, Upload } from "lucide-react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { PAGE_EYEBROW_CLASS, PAGE_SUBTITLE_CLASS, PAGE_TITLE_CLASS } from "@/components/dashboard/DashboardActionGroup";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { adminSidebarConfig } from "@/config/sidebar/admin";
import { cardSurfaceClass, inputClass, money, selectClass } from "@/components/finance/statements/shared";
import { DATE_FORMATS, MIGRATION_V2_SCREENS, TEMPLATE_ENTITY_TYPES, isActive, viewFor, type ProjectView, type RunSummary } from "@/components/migration/v2";
import { jsonInit, migrationCall, uploadMigrationFile } from "@/components/migration/api";

/**
 * Migration v2 project page (MIG-12, §65): one view at a time from the project's status. A clean Tally file goes
 * upload → "Check and dry run" → report, i.e. screens 2 and 3 of `MIGRATION_V2_SCREENS` (AC-MIG-12a). Then approve
 * (a person's checkpoint), commit with progress and the live report, sign-off, and rollback. Every figure comes from
 * the server; the browser computes nothing.
 */

interface Issue { code: string; message: string; ruleId?: string; severity?: "block" | "warn" }
interface FileRow { _id: string; name: string; detectedSource: string; entityType: string | null; stage: { status: string; rows: number; withIssues: number; error: string | null } }
interface Project {
  _id: string; name: string; sourceSystem: string; status: string; cutoverDate: string | null;
  validation: { blockers: number; warnings: number; issues: Issue[] }; signOff: { by: string | null; at: string | null };
}
interface Run extends RunSummary { _id: string; summary: { checks: number; differences: number } | null; progress: { done: number } | null; error: string | null; created: Record<string, number> }
interface ReconLine { _id: string; check: string; key: string; label: string; sourceMinor: number; aupulensMinor: number; differenceMinor: number; contributing: string[]; note: string | null }
interface IssueRow { _id: string; entityType: string; sourceKey: string; issues: Issue[] }
interface RollbackPlan { mode: "delete" | "reverse"; reasons: string[]; dependents: Array<{ model: string; id: string; label: string }>; counts: Record<string, number>; nextStep: string | null }

const STAGES = ["Upload", "Check", "Dry run", "Approve", "Commit", "Sign off"];
const stageIndex = (status: string) => ({ draft: 0, staging: 1, validated: 2, dry_run_passed: 3, approved: 4, committing: 4, committed: 5, signed_off: 6, rolled_back: 6 } as Record<string, number>)[status] ?? 0;
const fmt = (l: ReconLine, v: number) => (l.check === "counts" ? String(v) : l.key.endsWith(":qty") ? (v / 1000).toLocaleString("en-IN") : money(v));

export default function MigrationProjectPage() {
  const { id } = useParams<{ id: string }>();
  const { data: session } = useSession();
  const [project, setProject] = useState<Project | null>(null);
  const [files, setFiles] = useState<FileRow[]>([]);
  const [run, setRun] = useState<Run | null>(null);
  const [lines, setLines] = useState<ReconLine[]>([]);
  const [issueRows, setIssueRows] = useState<IssueRow[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [p, recon] = await Promise.all([migrationCall(`/api/migration/v2/projects/${id}`), migrationCall(`/api/migration/v2/projects/${id}/recon`)]);
      setProject(p.project); setFiles(p.files); setRun(recon.run); setLines(recon.lines);
      if (p.project.validation?.blockers > 0) setIssueRows((await migrationCall(`/api/migration/v2/projects/${id}/issues?limit=200`)).rows);
    } catch (e) {
      toast.error((e as Error).message);
    }
  }, [id]);
  useEffect(() => { load(); }, [load]);

  // Poll while a file is being staged or a run is working (the migration worker runs them, not this tab).
  const working = isActive(run) || files.some((f) => f.stage.status === "queued" || f.stage.status === "staging");
  useEffect(() => {
    if (!working) return;
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [working, load]);

  const act = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    try {
      await fn();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
      await load();
    }
  };
  const post = (path: string, body?: unknown) => migrationCall(`/api/migration/v2/projects/${id}/${path}`, body === undefined ? { method: "POST" } : jsonInit("POST", body));

  /** "Check and dry run": validate; with no blocker, queue the dry run straight away (the clean path's one click). */
  const checkAndDryRun = () => act("check", async () => {
    const v = await post("validate");
    if (v.blockers > 0) return toast.error(`${v.blockers} row(s) block the migration; fix them below.`);
    await post("dry-run");
  });

  const view: ProjectView | null = project ? viewFor(project.status, project.validation?.blockers ?? 0, run) : null;
  const screen = view === "upload" || view === "issues" ? 1 : view === "report" ? 2 : null;

  return (
    <DashboardLayout
      sidebarSections={adminSidebarConfig}
      dashboardTitle="Admin"
      pageName="Data migration"
      breadcrumbs={[{ label: "Admin", href: "/admin/dashboard" }, { label: "Data migration", href: "/migration/v2" }, { label: project?.name ?? "Project" }]}
      userName={session?.user?.name || ""}
      userEmail={session?.user?.email || ""}
      userRole={(session?.user as { role?: string } | undefined)?.role}
      onSignOut={() => signOut({ callbackUrl: "/auth/admin" })}
      onRefresh={load}
    >
      {!project ? (
        <div className="p-4 sm:p-6 lg:p-8 max-w-6xl space-y-3">
          <Skeleton className="h-10 w-64 rounded-none" />
          <Skeleton className="h-32 w-full rounded-none" />
        </div>
      ) : (
        <div className="p-4 sm:p-6 lg:p-8 max-w-6xl space-y-6 font-sans">
          <header className="space-y-3">
            <div className={PAGE_EYEBROW_CLASS}>Admin · Migration Project</div>
            <h1 className={`${PAGE_TITLE_CLASS} flex flex-wrap items-center gap-3`}>
              <span>{project.name}</span>
              <Badge variant="outline" className="rounded-none font-mono text-xs uppercase">{project.status.replace(/_/g, " ")}</Badge>
            </h1>
            <p className={PAGE_SUBTITLE_CLASS}>
              {project.sourceSystem} · books start {project.cutoverDate ? project.cutoverDate.slice(0, 10) : "(no cutover date)"}
              {screen !== null && ` · screen ${screen + 1} of ${MIGRATION_V2_SCREENS.length}: ${MIGRATION_V2_SCREENS[screen]}`}
            </p>
            <ol className="flex flex-wrap gap-2 font-mono text-xs">
              {STAGES.map((s, i) => (
                <li key={s} className={`rounded-none border px-2.5 py-1 ${i < stageIndex(project.status) ? "border-border bg-card text-foreground" : i === stageIndex(project.status) ? "border-foreground bg-card text-foreground font-medium" : "border-border text-muted-foreground"}`}>{i + 1}. {s}</li>
              ))}
            </ol>
          </header>

          {(view === "upload" || view === "issues") && (
            <UploadPanel projectId={id} sourceSystem={project.sourceSystem} files={files} onUploaded={load}
              onCheck={checkAndDryRun} checking={busy === "check"} canCheck={files.some((f) => f.stage.status === "staged") && !working} />
          )}

          {view === "issues" && <IssuesPanel project={project} rows={issueRows} />}

          {(view === "report" || view === "issues") && (project.status === "validated" || project.status === "dry_run_passed") && (
            <section className="flex flex-wrap gap-2">
              <Button variant="outline" disabled={!!busy || isActive(run)} onClick={() => act("dry", () => post("dry-run"))}>Run the dry run again</Button>
              {project.status === "dry_run_passed" && (
                <Button disabled={!!busy} onClick={() => act("approve", () => post("approve"))}>Approve for commit</Button>
              )}
            </section>
          )}

          {view === "commit" && (
            <section className={`${cardSurfaceClass} p-4 sm:p-5 space-y-3`}>
              <h2 className="text-base font-medium">Commit to the live books</h2>
              {project.status === "approved" && (
                <Button disabled={!!busy} onClick={() => act("commit", () => post("commit"))}>Commit now</Button>
              )}
              {project.status === "committing" && (
                <p className="text-sm flex items-center gap-2">
                  {isActive(run) && <Loader2 className="h-4 w-4 animate-spin" />}
                  {run?.kind === "commit" ? `Commit ${run.status}: ${run.progress?.done ?? 0} record(s) written.` : "Waiting for the migration worker."}
                  {run?.status === "error" && <Button size="sm" variant="outline" onClick={() => act("commit", () => post("commit"))}>Resume</Button>}
                </p>
              )}
              {run?.error && <p className="text-sm text-[#F56868]">{run.error}</p>}
              {project.status === "committed" && (
                <Button disabled={!!busy || run?.status !== "passed"} onClick={() => act("sign", () => post("sign-off"))}>Sign off the migration</Button>
              )}
            </section>
          )}

          {(view === "report" || view === "commit" || view === "done") && <ReconPanel run={run} lines={lines} />}

          {view === "report" && project.status !== "dry_run_passed" && <AccountMapPanel projectId={id} />}

          {(view === "commit" || view === "done") && project.status !== "approved" && project.status !== "rolled_back" && (
            <RollbackPanel projectId={id} onDone={load} />
          )}

          {project.status === "signed_off" && project.signOff?.at && (
            <p className="font-mono text-sm text-muted-foreground">Signed off {new Date(project.signOff.at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}.</p>
          )}
        </div>
      )}
    </DashboardLayout>
  );
}

function UploadPanel({ projectId, sourceSystem, files, onUploaded, onCheck, checking, canCheck }: {
  projectId: string; sourceSystem: string; files: FileRow[]; onUploaded: () => void; onCheck: () => void; checking: boolean; canCheck: boolean;
}) {
  const [entityType, setEntityType] = useState(sourceSystem === "tally" ? "" : "account");
  const [dateFormat, setDateFormat] = useState<string>("DD/MM/YYYY");
  const [uploading, setUploading] = useState(false);
  const onFile = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    try {
      const tabular = !/\.xml$/i.test(file.name);
      await uploadMigrationFile(projectId, file, tabular ? { entityType, dateFormat } : {});
      toast.success(`${file.name} uploaded.`);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setUploading(false);
      onUploaded();
    }
  };
  return (
    <section className={`${cardSurfaceClass} p-4 sm:p-5 space-y-4`}>
      <h2 className="text-base font-medium">Upload your data</h2>
      <p className="text-sm text-muted-foreground">
        A Tally XML export is read as it is. For CSV or Excel, pick what the file holds and how its dates are written; columns may be in any order.
      </p>
      <div className="flex flex-wrap items-end gap-3 text-sm">
        <label className="flex flex-col gap-1">
          <span className="font-mono text-xs text-muted-foreground">CSV / Excel holds</span>
          <select className={selectClass} value={entityType} onChange={(e) => setEntityType(e.target.value)}>
            <option value="">(Tally XML)</option>
            {TEMPLATE_ENTITY_TYPES.map((t) => <option key={t} value={t}>{t.replace(/_/g, " ")}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-mono text-xs text-muted-foreground">Dates written as</span>
          <select className={selectClass} value={dateFormat} onChange={(e) => setDateFormat(e.target.value)}>
            {DATE_FORMATS.map((f) => <option key={f} value={f}>{f}</option>)}
          </select>
        </label>
        <label className="inline-flex items-center gap-2 h-9 rounded-none border border-border px-3 font-mono text-xs cursor-pointer hover:bg-muted">
          {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />} Choose file
          <input type="file" className="sr-only" accept=".xml,.csv,.xlsx,.xls" disabled={uploading} onChange={(e) => onFile(e.target.files?.[0])} />
        </label>
        <Button size="sm" className="h-9 rounded-none font-mono text-xs" onClick={onCheck} disabled={!canCheck || checking}>
          {checking && <Loader2 className="h-4 w-4 animate-spin mr-1.5" />} Check and dry run
        </Button>
      </div>
      {files.length > 0 && (
        <table className="w-full text-sm">
          <thead className="font-mono text-xs text-muted-foreground text-left"><tr><th className="p-2">File</th><th className="p-2">Holds</th><th className="p-2">Status</th><th className="p-2 text-right">Rows</th><th className="p-2 text-right">With issues</th></tr></thead>
          <tbody className="divide-y">
            {files.map((f) => (
              <tr key={f._id}>
                <td className="p-2">{f.name}</td>
                <td className="p-2 font-mono text-xs">{f.entityType ?? f.detectedSource}</td>
                <td className="p-2 font-mono text-xs">{f.stage.status}{f.stage.error && <span className="text-[#F56868]"> {f.stage.error}</span>}</td>
                <td className="p-2 text-right tabular-nums">{f.stage.rows}</td>
                <td className="p-2 text-right tabular-nums">{f.stage.withIssues}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function IssuesPanel({ project, rows }: { project: Project; rows: IssueRow[] }) {
  const v = project.validation;
  return (
    <section className={`${cardSurfaceClass} p-4 sm:p-5 space-y-3`}>
      <h2 className="text-base font-medium">Issues</h2>
      <p className="font-mono text-sm"><span className={v.blockers ? "text-[#F56868]" : ""}>{v.blockers} blocking</span> · {v.warnings} warning(s)</p>
      {[...v.issues.map((i, n) => ({ key: `p${n}`, where: "project", i })), ...rows.flatMap((r) => r.issues.map((i, n) => ({ key: `${r._id}${n}`, where: `${r.entityType} ${r.sourceKey}`, i })))].slice(0, 300).map(({ key, where, i }) => (
        <p key={key} className="text-sm">
          <span className={`font-mono text-xs ${i.severity === "block" ? "text-[#F56868]" : "text-[#F1DF38]"}`}>{i.ruleId ?? i.code}</span>{" "}
          <span className="font-mono text-xs text-muted-foreground">{where}</span> {i.message}
        </p>
      ))}
    </section>
  );
}

function ReconPanel({ run, lines }: { run: Run | null; lines: ReconLine[] }) {
  if (!run) return null;
  const title = run.kind === "commit" ? "Reconciliation against the live books" : "Dry-run reconciliation";
  return (
    <section className="space-y-3">
      <h2 className="text-xl font-normal tracking-[-0.05em]">{title}</h2>
      <p className="text-sm flex items-center gap-2">
        {isActive(run) && <Loader2 className="h-4 w-4 animate-spin" />}
        <span className="font-mono uppercase">{run.status}</span>
        {run.summary && <span className="text-muted-foreground">{run.summary.checks} checks, <span className={run.summary.differences ? "text-[#F56868]" : "text-[#8AE06C]"}>{run.summary.differences} difference(s)</span></span>}
        {run.status === "queued" && <span className="text-muted-foreground">Waiting for the migration worker.</span>}
      </p>
      {run.error && <p className="text-sm text-[#F56868]">{run.error}</p>}
      {lines.length > 0 && (
        <div className="space-y-2">
          <p className="sm:hidden font-mono text-[11px] text-muted-foreground">
            Swipe horizontally to compare Source, Aupulens &amp; Difference →
          </p>
          <div className={`${cardSurfaceClass} overflow-x-auto`}>
            <table className="w-full min-w-[540px] text-sm">
              <thead className="font-mono text-xs text-muted-foreground text-left">
                <tr><th className="px-2.5 py-2 whitespace-nowrap">Check</th><th className="px-2.5 py-2">Line</th><th className="px-2.5 py-2 text-right whitespace-nowrap">Source</th><th className="px-2.5 py-2 text-right whitespace-nowrap">Aupulens</th><th className="px-2.5 py-2 text-right whitespace-nowrap">Difference</th><th className="px-2.5 py-2 whitespace-nowrap">Made up of</th></tr>
              </thead>
              <tbody className="divide-y">
                {lines.map((l) => (
                  <tr key={l._id}>
                    <td className="px-2.5 py-2 font-mono text-xs uppercase whitespace-nowrap">{l.check}</td>
                    <td className="px-2.5 py-2">{l.label}{l.note && <span className="font-mono text-xs text-muted-foreground"> ({l.note})</span>}</td>
                    <td className="px-2.5 py-2 text-right tabular-nums whitespace-nowrap">{fmt(l, l.sourceMinor)}</td>
                    <td className="px-2.5 py-2 text-right tabular-nums whitespace-nowrap">{fmt(l, l.aupulensMinor)}</td>
                    <td className={`px-2.5 py-2 text-right tabular-nums whitespace-nowrap ${l.differenceMinor ? "text-[#F56868]" : "text-muted-foreground"}`}>{fmt(l, l.differenceMinor)}</td>
                    <td className="px-2.5 py-2 font-mono text-xs text-muted-foreground">{l.differenceMinor ? l.contributing.slice(0, 5).join(", ") : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}

/** Fix a difference by mapping source ledgers to accounts: one `Source ledger => 6-digit code` per line; saved as a new map version. */
function AccountMapPanel({ projectId }: { projectId: string }) {
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    migrationCall(`/api/migration/v2/projects/${projectId}/maps/account`)
      .then((m) => setText(((m?.entries ?? []) as Array<{ from: string; to: string }>).map((e) => `${e.from} => ${e.to}`).join("\n")))
      .catch(() => undefined);
  }, [projectId]);
  const save = async () => {
    setSaving(true);
    try {
      const entries = text.split("\n").map((l) => l.split("=>").map((x) => x.trim())).filter(([from, to]) => from && to).map(([from, to]) => ({ from, to }));
      await migrationCall(`/api/migration/v2/projects/${projectId}/maps/account`, jsonInit("PUT", { entries }));
      toast.success("Account map saved. Run the dry run again.");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <section className={`${cardSurfaceClass} p-4 sm:p-5 space-y-3`}>
      <h2 className="text-base font-medium">Account map</h2>
      <p className="text-sm text-muted-foreground">One line per source ledger: <span className="font-mono">Rent =&gt; 400100</span>. Unmapped ledgers follow their Tally group.</p>
      <textarea className={`${inputClass} h-32 w-full font-mono py-2`} value={text} onChange={(e) => setText(e.target.value)} aria-label="Account map" />
      <Button variant="outline" onClick={save} disabled={saving}>{saving && <Loader2 className="h-4 w-4 animate-spin" />} Save map</Button>
    </section>
  );
}

function RollbackPanel({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const [plan, setPlan] = useState<RollbackPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const url = `/api/migration/v2/projects/${projectId}/rollback`;
  const check = async () => {
    try {
      setPlan(await migrationCall(url));
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  const confirm = async () => {
    setBusy(true);
    try {
      const r = await migrationCall(url, jsonInit("POST", plan?.mode === "reverse" ? { step: plan.nextStep } : {}));
      toast.success(r.finished ? "Migration rolled back." : `Checkpoint done: ${r.step.replace(/_/g, " ")}.`);
      if (r.finished) setPlan(null); else await check();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
      onDone();
    }
  };
  return (
    <section className={`${cardSurfaceClass} p-4 sm:p-5 space-y-3`}>
      <h2 className="text-base font-medium">Roll back</h2>
      {!plan ? (
        <Button variant="outline" onClick={check}>See what a rollback would do</Button>
      ) : (
        <div className="space-y-2 text-sm">
          <p>
            {plan.mode === "delete"
              ? "Full rollback: every migrated record is deleted, in reverse order. Nothing else in the workspace depends on it yet."
              : "Reversal rollback: migrated journals are reversed (never deleted) and migrated masters archived, one confirmed step at a time."}
          </p>
          {plan.reasons.map((r) => <p key={r} className="font-mono text-xs text-muted-foreground">{r}</p>)}
          {plan.dependents.length > 0 && (
            <div>
              <p className="font-mono text-xs text-muted-foreground">Later documents that may depend on migrated data:</p>
              <ul className="font-mono text-xs">{plan.dependents.slice(0, 50).map((d) => <li key={d.id}>{d.model} {d.label}</li>)}</ul>
            </div>
          )}
          <Button variant="destructive" disabled={busy} onClick={confirm}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}
            {plan.mode === "delete" ? "Delete the migrated data" : `Confirm: ${plan.nextStep?.replace(/_/g, " ")}`}
          </Button>
        </div>
      )}
    </section>
  );
}
