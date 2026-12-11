import { NextResponse } from "next/server";
import { addProjectFile } from "@/lib/migration/v2/staging";
import { kickMigrationWorker } from "@/lib/migration/v2/worker";
import { migrationError, migrationSession, unauthorized } from "@/lib/migration/v2/http";

export const maxDuration = 300;

/**
 * POST /api/migration/v2/projects/:id/files/complete { blobName, name, entityType?, dateFormat? }: records a file the
 * browser PUT straight to Blob (MIG-12): measured (sha256, size, encoding), detected, then staged by the worker.
 */
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const s = await migrationSession();
  if (!s) return unauthorized();
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const name = str(body?.name);
  const blobName = str(body?.blobName);
  if (!name || !blobName) return NextResponse.json({ success: false, message: "Send blobName and name." }, { status: 400 });
  try {
    const file = await addProjectFile({ tenantId: s.tenantId, projectId: id, userId: s.userId, name: name.slice(0, 255), entityType: str(body?.entityType), dateFormat: str(body?.dateFormat), blobName });
    kickMigrationWorker(new URL(req.url).origin);
    const { ref: _ref, ...data } = file.toObject();
    return NextResponse.json({ success: true, data }, { status: 201 });
  } catch (e) {
    return migrationError(e);
  }
}
