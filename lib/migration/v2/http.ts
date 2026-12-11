/** Shared plumbing for /api/migration/v2 routes (MIG-03). Admin-only via middleware (RBAC-01). */
import { NextResponse } from "next/server";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import { MigrationProjectError } from "./projects";
import { StagingInputError } from "./staging";
import { MigrationFileTooLargeError } from "./fileStore";
import { XmlParseError } from "@/lib/parse/xmlSax";

export async function migrationSession(): Promise<{ tenantId: string; userId: string } | null> {
  const session = await auth();
  const tenantId = session?.user?.tenantId;
  const userId = session?.user?.id;
  if (!tenantId || !userId) return null;
  await dbConnect();
  return { tenantId, userId: String(userId) };
}

export const unauthorized = () => NextResponse.json({ success: false, message: "Sign in again." }, { status: 401 });

export function migrationError(e: unknown) {
  if (e instanceof MigrationProjectError) return NextResponse.json({ success: false, code: e.code, message: e.message }, { status: e.status });
  if (e instanceof StagingInputError) return NextResponse.json({ success: false, code: e.code, message: e.message }, { status: 422 });
  if (e instanceof XmlParseError) return NextResponse.json({ success: false, code: "INVALID_XML", message: e.message }, { status: 422 });
  if (e instanceof MigrationFileTooLargeError) return NextResponse.json({ success: false, code: "FILE_TOO_LARGE", message: e.message }, { status: 413 });
  if (e instanceof TypeError && /encoded data was not valid/i.test(e.message)) {
    return NextResponse.json({ success: false, code: "BAD_ENCODING", message: "The file's text encoding could not be read (UTF-8 or UTF-16 expected)." }, { status: 422 });
  }
  if ((e as { code?: number }).code === 11000) return NextResponse.json({ success: false, code: "DUPLICATE", message: "That already exists." }, { status: 409 });
  throw e;
}
