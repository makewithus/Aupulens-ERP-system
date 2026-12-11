import { NextRequest, NextResponse } from "next/server";
import { profileProject } from "@/lib/migration/v2/profile";
import { migrationError, migrationSession, unauthorized } from "@/lib/migration/v2/http";

export const maxDuration = 300;

/** POST /api/migration/v2/projects/:id/profile { fileId? }: re-stage CSV/Excel files with the saved maps and profile them (MIG-06). */
export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const s = await migrationSession();
  if (!s) return unauthorized();
  const body = (await req.json().catch(() => null)) as { fileId?: unknown } | null;
  try {
    const files = await profileProject(s.tenantId, id, s.userId, typeof body?.fileId === "string" ? body.fileId : undefined);
    return NextResponse.json({ success: true, data: { files } });
  } catch (e) {
    return migrationError(e);
  }
}
