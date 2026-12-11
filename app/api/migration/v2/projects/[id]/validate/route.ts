import { NextResponse } from "next/server";
import { validateProject } from "@/lib/migration/v2/validation";
import { migrationError, migrationSession, unauthorized } from "@/lib/migration/v2/http";

export const maxDuration = 300;

/** POST /api/migration/v2/projects/:id/validate: §65.5 rules on staging (MIG-07); writes no business data. */
export async function POST(_req: Request, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const s = await migrationSession();
  if (!s) return unauthorized();
  try {
    return NextResponse.json({ success: true, data: await validateProject(s.tenantId, id, s.userId) });
  } catch (e) {
    return migrationError(e);
  }
}
