import { NextRequest, NextResponse } from "next/server";
import { downloadExport } from "@/lib/export/jobs";
import { exportActor, exportError } from "@/lib/export/http";

export const maxDuration = 300;

/** GET /api/export/v1/jobs/:id/download?token=: the decrypted package, while its 24-hour signed link is valid. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const actor = await exportActor();
  if (actor instanceof NextResponse) return actor;
  const { id } = await params;
  try {
    const { fileName, bytes } = await downloadExport(actor, id, req.nextUrl.searchParams.get("token") ?? "");
    return new NextResponse(new Uint8Array(bytes), {
      headers: { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="${fileName.replace(/[^\w.-]/g, "_")}"`, "Cache-Control": "no-store" },
    });
  } catch (e) {
    return exportError(e);
  }
}
