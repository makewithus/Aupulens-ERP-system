import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { getAccountBalances } from "@/lib/accounting/accountBalances";

/**
 * COA-06: Read-only Account Balances API backed by `ledger_balances`
 * (with `journal_lines` date-slice and indexed `JournalEntry.lineIds.accountId` fallback).
 */
export async function GET(req: NextRequest) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;

    const { searchParams } = new URL(req.url);
    const fiscalYear = searchParams.get("fiscalYear");
    const period = searchParams.get("period");
    const from = searchParams.get("from") || searchParams.get("startDate");
    const to = searchParams.get("to") || searchParams.get("endDate");
    const allTime = searchParams.get("range") === "all";
    const hideZeroParam = searchParams.get("hideZero");
    const hideZero = hideZeroParam === "1" || hideZeroParam === "true";
    const includeInactiveParam = searchParams.get("includeInactive");
    const includeInactive = includeInactiveParam === "1" || includeInactiveParam === "true";
    const yes = (k: string) => ["1", "true"].includes(searchParams.get(k) ?? "");

    await connectDB();

    const result = await getAccountBalances(tenantId, {
      fiscalYear,
      period,
      from,
      to,
      allTime,
      hideZero,
      includeInactive,
      flags: yes("flags"),
      flaggedOnly: yes("flaggedOnly"),
    });

    return NextResponse.json(result);
  } catch (error: any) {
    console.error("Account Balances GET Error:", error);
    return NextResponse.json({ error: error?.message || "Internal server error" }, { status: 500 });
  }
}

