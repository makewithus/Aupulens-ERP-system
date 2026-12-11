import { NextRequest, NextResponse } from "next/server";
import { addProjectFile } from "@/lib/migration/v2/staging";
import { migrationError, migrationSession, unauthorized } from "@/lib/migration/v2/http";

export const maxDuration = 300;

/**
 * POST /api/migration/v2/projects/:id/files?name=<file name>&entityType=<for CSV/Excel>&dateFormat=<declared>: the request body is the file
 * itself (any content type), streamed into storage and staged (MIG-03). Tally XML is detected from its content.
 */
export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const s = await migrationSession();
  if (!s) return unauthorized();
  const name = req.nextUrl.searchParams.get("name")?.trim();
  if (!name || !req.body) return NextResponse.json({ success: false, message: "Send the file as the request body and its name as ?name=." }, { status: 400 });
  try {
    const file = await addProjectFile({
      tenantId: s.tenantId,
      projectId: id,
      userId: s.userId,
      name: name.slice(0, 255),
      entityType: req.nextUrl.searchParams.get("entityType"),
      dateFormat: req.nextUrl.searchParams.get("dateFormat"),
      body: req.body as unknown as AsyncIterable<Uint8Array>,
    });
    const { ref: _ref, ...data } = file.toObject();
    return NextResponse.json({ success: true, data }, { status: 201 });
  } catch (e) {
    return migrationError(e);
  }
}
