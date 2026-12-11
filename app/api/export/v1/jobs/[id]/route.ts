import { NextResponse } from "next/server";
import mongoose from "mongoose";
import ExportJob from "@/models/admin/ExportJob";
import { publicJob } from "@/lib/export/jobs";
import { exportActor } from "@/lib/export/http";

/** GET /api/export/v1/jobs/:id: status, counts and (when done, for 24 hours) a signed download URL. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await exportActor();
  if (actor instanceof NextResponse) return actor;
  const { id } = await params;
  const job = mongoose.isValidObjectId(id) ? await ExportJob.findOne({ _id: id, tenantId: actor.tenantId }).lean() : null;
  if (!job) return NextResponse.json({ success: false, code: "NOT_FOUND", message: "Export not found." }, { status: 404 });
  return NextResponse.json({ success: true, data: publicJob(job) });
}
