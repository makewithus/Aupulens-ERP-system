import { NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { YearEndError, type Actor } from "@/lib/accounting/yearEndClose";
import { FiscalYearClosedError } from "@/lib/accounting/fiscalYearLock";
import { PostingRuleError } from "@/lib/accounting/posting";

/** ACC-15 routes: session tenant and actor (role gate for /api/finance comes from middleware). */
export async function yearEndSession(): Promise<{ tenantId: string; actor: Actor } | NextResponse> {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const guard = requireTenantId(session);
  if (guard) return guard;
  const u = session.user as any;
  await connectDB();
  return { tenantId: u.tenantId as string, actor: { userId: u.id, userName: u.name, userEmail: u.email, userRole: u.role } };
}

export function yearEndError(error: unknown) {
  if (error instanceof YearEndError) return NextResponse.json(error.body, { status: error.status });
  if (error instanceof FiscalYearClosedError) return NextResponse.json(error.body, { status: error.status });
  if (error instanceof PostingRuleError) return NextResponse.json(error.body, { status: error.status });
  console.error("year-end route failed", error);
  return NextResponse.json({ error: "Year-end request failed." }, { status: 500 });
}
