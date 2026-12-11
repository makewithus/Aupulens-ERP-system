import { NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import { coaImport } from "./coaImport";

/** JSON chart import: `{ mapping, data, duplicateHandling }`, rows keyed by the file's headers (MIG-13, v2 pipeline). */
export async function POST(request: Request) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  await connectDB();
  const tenantIdGuard = requireTenantId(session);
  if (tenantIdGuard) return tenantIdGuard;

  const { mapping, data } = await request.json();
  if (!data || !Array.isArray(data) || !mapping) return NextResponse.json({ error: "Invalid data format" }, { status: 400 });
  const header = [...new Set(data.flatMap((r: Record<string, unknown>) => Object.keys(r ?? {})))];
  return coaImport(session.user.tenantId, String(session.user.id), mapping, header, data.map((r: Record<string, unknown>) => header.map((h) => r?.[h])));
}
