import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { Schedule3Error } from "./scheduleInputs";

/** Same roles as the country pack route: statement runs and mappings are finance work. */
export const SCHEDULE3_ROLES = new Set(["admin", "master-admin", "finance"]);
/** §62.1.11 / FIN-E12: read-only access for external/statutory auditors on finalized/draft runs and packs. */
export const AUDITOR_READ_ROLES = new Set(["admin", "master-admin", "finance", "accountant", "auditor"]);

export type FinanceUser = { tenantId: string; userId: string; role: string };

async function sessionWithRoles(allowed: Set<string>, forbiddenMsg: string): Promise<FinanceUser | NextResponse> {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const guard = requireTenantId(session);
  if (guard) return guard;
  const user = session.user as { id?: string; tenantId: string; role?: string };
  if (!user.id || !user.role || !allowed.has(user.role)) {
    return NextResponse.json({ error: forbiddenMsg }, { status: 403 });
  }
  return { tenantId: user.tenantId, userId: String(user.id), role: user.role };
}

/** Session user for the §62 /api/v1 routes (write actions stay finance/admin only unless readOnlyAuditor). */
export function financeUser(options: { readOnlyAuditor?: boolean } = {}): Promise<FinanceUser | NextResponse> {
  return sessionWithRoles(
    options.readOnlyAuditor ? AUDITOR_READ_ROLES : SCHEDULE3_ROLES,
    options.readOnlyAuditor ? "Forbidden: finance, accountant, or auditor role required." : "Forbidden: finance or admin role required.",
  );
}

export function schedule3ErrorResponse(error: unknown, where: string): NextResponse {
  if (error instanceof Schedule3Error) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
  console.error(`[${where}]`, error);
  return NextResponse.json({ error: "Internal server error" }, { status: 500 });
}
