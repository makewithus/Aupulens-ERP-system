"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { FinancePageHeader } from "@/components/finance/FinancePageHeader";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ArrowLeft, ChevronRight, Loader2, TrendingUp } from "lucide-react";
import { formatInrExact } from "@/components/demo/demoFormat";

interface AccountRow {
  accountId: string;
  code: string;
  name: string;
  statementGroup: string;
  amount: number;
}

interface PnlSection {
  title: string;
  kind: "income" | "expense";
  total: number;
  accounts: AccountRow[];
}

interface DrillJournal {
  id: string;
  name: string;
  date: string;
  ref: string;
  memo: string;
  debit: number;
  credit: number;
}

export default function DemoScheduleThreePnlPage() {
  const [sections, setSections] = useState<PnlSection[]>([]);
  const [totals, setTotals] = useState({ totalIncome: 0, totalExpenses: 0, netProfit: 0 });
  const [loading, setLoading] = useState(true);
  const [selectedAccount, setSelectedAccount] = useState<AccountRow | null>(null);
  const [drillEntries, setDrillEntries] = useState<DrillJournal[]>([]);
  const [drillLoading, setDrillLoading] = useState(false);

  useEffect(() => {
    let active = true;
    fetch("/api/demo/finance", { cache: "no-store" })
      .then((r) => r.json())
      .then((json) => {
        if (!active || !json.pnl) return;
        setSections(json.pnl.sections || []);
        setTotals({
          totalIncome: json.pnl.totalIncome || 0,
          totalExpenses: json.pnl.totalExpenses || 0,
          netProfit: json.pnl.netProfit || 0,
        });
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleDrillAccount = async (account: AccountRow) => {
    setSelectedAccount(account);
    setDrillLoading(true);
    try {
      const res = await fetch(
        `/api/demo/finance?drillAccountId=${encodeURIComponent(account.accountId)}`,
        { cache: "no-store" },
      );
      const json = await res.json();
      setDrillEntries(json.entries || []);
    } finally {
      setDrillLoading(false);
    }
  };

  return (
    <DashboardLayout
      sidebarConfig={financeSidebarConfig}
      dashboardTitle="Finance · Demo Tour"
      pageName="Schedule III P&L Drill-Down"
      companyName="Kaveri Precision"
    >
      <div className="space-y-6 pb-28 sm:pb-24">
        <FinancePageHeader
          category="Stop 6 · Audited Statements from Posted Journals"
          title="Schedule III Statement of Profit & Loss"
          description="24-month cumulative P&L built live from 4,317 posted journals. Click any ledger line to inspect vouchers."
          actions={
            <Button asChild variant="outline" size="sm">
              <Link href="/finance">
                <ArrowLeft className="mr-1.5 h-4 w-4" />
                Back to Finance Home
              </Link>
            </Button>
          }
        />

        {loading ? (
          <Skeleton className="h-96 w-full rounded-xl" />
        ) : (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
            <Card className="lg:col-span-2">
              <CardHeader className="border-b pb-4">
                <CardTitle className="flex flex-wrap items-center justify-between gap-2 text-base">
                  <span className="flex items-center gap-2">
                    <TrendingUp className="h-4 w-4 text-purple-600" />
                    <span>Schedule III Line Items (INR)</span>
                  </span>
                  <span className="text-sm font-semibold tabular-nums text-emerald-600">
                    Net Profit: {formatInrExact(totals.netProfit)}
                  </span>
                </CardTitle>
              </CardHeader>
              <CardContent className="divide-y p-0">
                {sections.map((section) => (
                  <div key={section.title} className="p-4">
                    <div className="flex items-center justify-between gap-3 pb-2">
                      <h3 className="min-w-0 text-xs font-bold uppercase tracking-wider text-muted-foreground">
                        {section.title}
                      </h3>
                      <span className="shrink-0 font-mono text-sm font-bold tabular-nums">
                        {formatInrExact(section.total)}
                      </span>
                    </div>
                    <div className="space-y-1">
                      {section.accounts.map((acc) => {
                        const isSelected = selectedAccount?.accountId === acc.accountId;
                        return (
                          <button
                            key={acc.accountId}
                            type="button"
                            onClick={() => handleDrillAccount(acc)}
                            className={`flex w-full items-center justify-between gap-3 rounded-md px-2.5 py-1.5 text-left text-xs transition hover:bg-muted/60 ${
                              isSelected ? "bg-muted font-semibold" : ""
                            }`}
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                              <span className="shrink-0 font-mono text-muted-foreground">{acc.code}</span>
                              <span className="break-words">{acc.name}</span>
                            </span>
                            <span className="shrink-0 font-mono tabular-nums">{formatInrExact(acc.amount)}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
                <div className="flex flex-col gap-2 bg-muted/40 p-4 text-sm font-bold sm:flex-row sm:items-center sm:justify-between">
                  <span className="min-w-0">Profit Before Tax (Income {formatInrExact(totals.totalIncome)} − Expenses {formatInrExact(totals.totalExpenses)})</span>
                  <span className="shrink-0 font-mono tabular-nums text-emerald-600">{formatInrExact(totals.netProfit)}</span>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="border-b pb-4">
                <CardTitle className="text-base">
                  {selectedAccount
                    ? `${selectedAccount.code} · ${selectedAccount.name}`
                    : "Voucher Drill-Down"}
                </CardTitle>
              </CardHeader>
              <CardContent className="p-4 text-xs">
                {!selectedAccount ? (
                  <p className="text-muted-foreground">
                    Click any account row on the left to inspect its posted journal vouchers.
                  </p>
                ) : drillLoading ? (
                  <div className="flex items-center gap-2 py-6 text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>Loading posted vouchers...</span>
                  </div>
                ) : drillEntries.length === 0 ? (
                  <p className="text-muted-foreground">No posted vouchers found.</p>
                ) : (
                  <div className="divide-y">
                    {drillEntries.map((entry) => (
                      <div key={entry.id} className="space-y-1 py-2.5">
                        <div className="flex items-center justify-between font-mono font-semibold">
                          <span>{entry.name}</span>
                          <span>{entry.date}</span>
                        </div>
                        <p className="text-muted-foreground">{entry.memo || entry.ref}</p>
                        <div className="flex gap-4 font-mono text-[11px]">
                          {entry.debit > 0 && <span>Dr {formatInrExact(entry.debit)}</span>}
                          {entry.credit > 0 && <span>Cr {formatInrExact(entry.credit)}</span>}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
