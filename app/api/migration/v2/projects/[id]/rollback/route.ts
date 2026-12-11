import { NextRequest, NextResponse } from "next/server";
import { planRollback, rollbackProject } from "@/lib/migration/v2/commit";
import { migrationError, migrationSession, unauthorized } from "@/lib/migration/v2/http";

export const maxDuration = 300;

/** GET /api/migration/v2/projects/:id/rollback: the form that applies (delete or reverse), why, later documents, next step. */
export async function GET(_req: Request, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const s = await migrationSession();
  if (!s) return unauthorized();
  try {
    const { mode, reasons, dependents, counts, nextStep } = await planRollback(s.tenantId, id);
    return NextResponse.json({ success: true, data: { mode, reasons, dependents, counts, nextStep } });
  } catch (e) {
    return migrationError(e);
  }
}

/** POST { step? }: a full rollback in one call, or the confirmed next checkpoint of a reversal rollback (MIG-10). */
export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const s = await migrationSession();
  if (!s) return unauthorized();
  const body = (await req.json().catch(() => ({}))) as { step?: unknown };
  try {
    return NextResponse.json({ success: true, data: await rollbackProject(s.tenantId, id, s.userId, typeof body.step === "string" ? body.step : undefined) });
  } catch (e) {
    return migrationError(e);
  }
}
