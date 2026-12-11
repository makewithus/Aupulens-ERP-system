import { NextResponse } from "next/server";
import { signedBlobUploadUrl } from "@/lib/migration/v2/fileStore";
import { openForStaging } from "@/lib/migration/v2/projects";
import { migrationError, migrationSession, unauthorized } from "@/lib/migration/v2/http";

/**
 * POST /api/migration/v2/projects/:id/files/upload-url: a one-hour, write-only signed URL for ONE new blob of this
 * project (MIG-12). `{ direct: false }` when direct upload is not configured: send the file to POST .../files instead.
 */
export async function POST(_req: Request, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const s = await migrationSession();
  if (!s) return unauthorized();
  try {
    const project = await openForStaging(s.tenantId, id, s.userId);
    const signed = signedBlobUploadUrl({ tenantId: s.tenantId, projectId: String(project._id) });
    return NextResponse.json({ success: true, data: signed ? { direct: true, ...signed } : { direct: false } });
  } catch (e) {
    return migrationError(e);
  }
}
