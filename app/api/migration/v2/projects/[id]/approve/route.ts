import { NextResponse } from "next/server";
import { approveProject } from "@/lib/migration/v2/commit";
import { migrationError, migrationSession, unauthorized } from "@/lib/migration/v2/http";

/** POST /api/migration/v2/projects/:id/approve: the person's checkpoint after a clean dry run (MIG-10). */
export async function POST(_req: Request, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const s = await migrationSession();
  if (!s) return unauthorized();
  try {
    return NextResponse.json({ success: true, data: await approveProject(s.tenantId, id, s.userId) });
  } catch (e) {
    return migrationError(e);
  }
}
