"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { signOut, useSession } from "next-auth/react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import type { SidebarSection } from "@/components/dashboard/DashboardSidebar";
import { PAGE_SUBTITLE_CLASS, PAGE_TITLE_CLASS } from "@/components/dashboard/DashboardActionGroup";
import { alertBannerClass, cardSurfaceClass } from "@/components/finance/statements/shared";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

/** GET a JSON body, or throw a message a person can act on. */
export async function getJson(url: string): Promise<any> {
  const res = await fetch(url);
  const body = await res.json().catch(() => ({}));
  if (res.ok) return body;
  if (body.error === "MODULE_DISABLED" || body.code === "MODULE_DISABLED") throw new Error("This page is not switched on for your company yet. Ask your administrator to turn it on.");
  throw new Error(res.status === 403 ? "Your role can't see this list." : body.message || body.error || `Could not load this list (${res.status}).`);
}

/** Loads once per mount; `load` must be a stable function (declare it outside the component). */
export function useLoad<T>(load: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    setError(null);
    setData(null);
    try {
      setData(await load());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not reach the server.");
    }
  }, [load]);
  useEffect(() => void reload(), [reload]);
  return { data, error, reload };
}

export interface Column {
  label: string;
  cell: (row: any) => ReactNode;
  /** Numbers and money. */
  right?: boolean;
}

export interface EmptyState {
  text: string;
  link?: { label: string; href: string };
}

export function RecordTable({ rows, columns, empty }: { rows: any[]; columns: Column[]; empty: EmptyState }) {
  if (rows.length === 0) {
    return (
      <div className={`${cardSurfaceClass} space-y-3 p-8 text-center text-sm text-muted-foreground`}>
        <p>{empty.text}</p>
        {empty.link && <Button asChild size="sm" variant="outline" className="rounded-none"><Link href={empty.link.href}>{empty.link.label}</Link></Button>}
      </div>
    );
  }
  const align = (c: Column) => (c.right ? "text-right font-mono tabular-nums" : "");
  return (
    <div className={cardSurfaceClass}>
      <Table>
        <TableHeader>
          <TableRow>{columns.map((c) => <TableHead key={c.label} className={c.right ? "text-right" : ""}>{c.label}</TableHead>)}</TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row, i) => (
            <TableRow key={row._id ?? i}>{columns.map((c) => <TableCell key={c.label} className={align(c)}>{c.cell(row) ?? "Not recorded"}</TableCell>)}</TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

/** Title, then a loading, error or loaded body. */
export function ListPage<T>({ title, subtitle, load, children }: { title: string; subtitle: string; load: () => Promise<T>; children: (data: T) => ReactNode }) {
  const { data, error, reload } = useLoad(load);
  return (
    <div className="min-w-0 space-y-6 py-4">
      <div>
        <h1 className={PAGE_TITLE_CLASS}>{title}</h1>
        <p className={PAGE_SUBTITLE_CLASS}>{subtitle}</p>
      </div>
      {error ? (
        <div role="alert" className={`${alertBannerClass} flex items-center justify-between gap-3`}>
          <span>{error}</span>
          <Button size="sm" variant="outline" className="rounded-none" onClick={() => void reload()}>Try again</Button>
        </div>
      ) : data === null ? (
        <div aria-busy="true" aria-label="Loading" className="space-y-2">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-10 w-full rounded-none" />)}</div>
      ) : (
        children(data)
      )}
    </div>
  );
}

/** The dashboard shell for modules without a shared `layout.tsx`. */
export function ModuleShell({ sections, module, page, children }: { sections: SidebarSection[]; module: string; page: string; children: ReactNode }) {
  const { data: session } = useSession();
  return (
    <DashboardLayout
      sidebarSections={sections}
      companyName="Aupulens"
      dashboardTitle={module}
      pageName={page}
      userName={session?.user?.name || ""}
      userEmail={session?.user?.email || ""}
      userRole={session?.user?.role}
      onSignOut={() => signOut({ callbackUrl: "/auth" })}
    >
      {children}
    </DashboardLayout>
  );
}
