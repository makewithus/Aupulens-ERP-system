import { NextResponse } from "next/server";
import { signOffProject } from "@/lib/migration/v2/commit";
import { migrationError, migrationSession, unauthorized } from "@/lib/migration/v2/http";

/** POST /api/migration/v2/projects/:id/sign-off: final once the live report is clean and suspense/AR/AP tie (MIG-10). */
export async function POST(_req: Request, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const s = await migrationSession();
  if (!s) return unauthorized();
  try {
    return NextResponse.json({ success: true, data: await signOffProject(s.tenantId, id, s.userId) });
  } catch (e) {
    return migrationError(e);
  }
}
