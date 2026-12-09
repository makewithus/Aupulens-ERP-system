import { NextResponse } from "next/server";
import { yearEndStatus } from "@/lib/accounting/yearEndClose";
import { yearEndError, yearEndSession } from "@/lib/accounting/yearEndHttp";

/** ACC-15: every closed or reopened fiscal year of this workspace, newest first. */
export async function GET() {
  const s = await yearEndSession();
  if (s instanceof NextResponse) return s;
  try {
    return NextResponse.json({ years: await yearEndStatus(s.tenantId) });
  } catch (error) {
    return yearEndError(error);
  }
}
