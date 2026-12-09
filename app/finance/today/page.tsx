"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useSession, signOut } from "next-auth/react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { Skeleton } from "@/components/ui/skeleton";
import { dayLabel, drCr, money } from "@/components/finance/statements/shared";
import { businessDate } from "@/lib/accounting/reportDate";

const QUICK_LINKS: Array<[string, string]> = [
  ["New journal", "/finance/accounting/vouchers"],
  ["Accounts", "/finance/accounting/accounts"],
  ["Profit & Loss", "/finance/accounting/statements/pl"],
  ["Balance Sheet", "/finance/accounting/statements/bs"],
  ["Opening balances", "/finance/accounting/opening-balances"],
  ["Vendor bills", "/finance/bills"],
];

/**
 * COA-10 (PRD §67.6): Finance opens on Today. Until the §61 work queue (Stage 6) it shows what is waiting in the
 * books, with one-step links; Accounts is also one step away through ⌘K.
 */
export default function FinanceTodayPage() {
  const { data: session } = useSession();
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/finance/today");
      const body = await res.json().catch(() => ({}));
      if (res.ok) setData(body);
      else setError(body.error || `Could not load Today (${res.status}).`);
    } catch {
      setError("Could not reach the server.");
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const cards: Array<[string, number, string]> = data
    ? [
        ["Awaiting approval", data.approvals.count, "/finance/accounting/vouchers"],
        ["Held by review flags", data.reviewCount, "/finance/accounting/vouchers"],
        ["Draft journals", data.draftCount, "/finance/accounting/journal-entries"],
        ["Balances to clear", data.toClear.length, "/finance/accounting/accounts"],
      ]
    : [];

  return (
    <DashboardLayout
      sidebarSections={financeSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Finance"
      pageName="Today"
      breadcrumbs={[{ label: "Finance", href: "/finance/today" }, { label: "Today" }]}
      userName={session?.user?.name ?? "User"}
      userEmail={session?.user?.email ?? ""}
      userRole={(session?.user as any)?.role ?? "finance"}
      onSignOut={() => signOut({ callbackUrl: "/auth/finance" })}
      onRefresh={load}
    >
      <div className="p-4 sm:p-6 lg:p-8 space-y-5 min-w-0 max-w-full">
        <div>
          <h1 className="font-sans text-3xl sm:text-4xl font-normal leading-tight tracking-[-0.04em] text-foreground">Today</h1>
          <p className="text-sm text-muted-foreground">What is waiting in the books. Press ⌘K (Ctrl K) to jump to Accounts or any page.</p>
        </div>
        <nav aria-label="Quick links" className="flex flex-wrap gap-2 text-sm">
          {QUICK_LINKS.map(([label, href]) => (
            <Link key={href} href={href} className="rounded-md border px-3 py-1.5 hover:bg-muted">{label}</Link>
          ))}
        </nav>
        {loading ? (
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-20 w-full" />)}</div>
        ) : error ? (
          <p role="alert" className="text-sm text-destructive">{error}</p>
        ) : data && (
          <>
            <div className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
              {cards.map(([label, count, href]) => (
                <Link key={label} href={href} className="rounded-md border p-3 hover:bg-muted">
                  <div className="text-xs text-muted-foreground">{label}</div>
                  <div className="text-2xl tabular-nums">{count}</div>
                </Link>
              ))}
            </div>
            {data.approvals.items.length > 0 && (
              <section aria-label="Awaiting approval" className="space-y-2">
                <h2 className="text-base font-medium">Awaiting approval</h2>
                <table className="w-full text-sm">
                  <thead><tr className="text-left text-xs text-muted-foreground"><th>Journal</th><th>Date</th><th>Reference</th><th className="text-right">Amount</th></tr></thead>
                  <tbody>
                    {data.approvals.items.map((j: any) => (
                      <tr key={j.journalId} className="border-t">
                        <td><Link className="underline" href="/finance/accounting/vouchers">{j.name}</Link></td>
                        <td>{j.date ? dayLabel(businessDate(j.date)) : "—"}</td>
                        <td>{j.ref ?? ""}</td>
                        <td className="text-right tabular-nums">{money(j.amountMinor)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            )}
            {data.toClear.length > 0 && (
              <section aria-label="Balances to clear" className="space-y-1 text-sm">
                <h2 className="text-base font-medium">Clear before the year-end close</h2>
                {data.toClear.map((a: any) => (
                  <p key={a.accountId}><Link className="underline" href={`/finance/accounting/accounts/${a.accountId}`}>{a.code} {a.name}</Link>: {drCr(a.closingMinor)}</p>
                ))}
              </section>
            )}
          </>
        )}
      </div>
    </DashboardLayout>
  );
}
