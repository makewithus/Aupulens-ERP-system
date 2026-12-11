/** Shared plumbing for /api/export/v1 routes (EXP-01): an admin session of a tenant, and ExportError responses. */
import { NextResponse } from "next/server";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import { ExportError, type ExportActor } from "./jobs";

/** The caller as an export actor, or the response to send (401 signed out, 403 not admin). */
export async function exportActor(): Promise<ExportActor | NextResponse> {
  const session = await auth();
  const u = session?.user as { id?: string; tenantId?: string; role?: string; name?: string; email?: string } | undefined;
  if (!u?.tenantId || !u.id) return NextResponse.json({ success: false, message: "Sign in again." }, { status: 401 });
  if (u.role !== "admin" && u.role !== "master-admin") return NextResponse.json({ success: false, code: "ADMIN_ONLY", message: "Exports are for workspace admins." }, { status: 403 });
  await dbConnect();
  return { tenantId: u.tenantId, userId: String(u.id), role: u.role, userName: u.name ?? null, userEmail: u.email ?? null };
}

export function exportError(e: unknown) {
  if (e instanceof ExportError) return NextResponse.json({ success: false, code: e.code, message: e.message }, { status: e.status });
  throw e;
}
