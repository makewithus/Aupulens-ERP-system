import { NextResponse } from "next/server";
import { closeFiscalYear } from "@/lib/accounting/yearEndClose";
import { yearEndError, yearEndSession } from "@/lib/accounting/yearEndHttp";

/** ACC-15 AT-28: close the fiscal year (422 with the failing gates otherwise). */
export async function POST(_req: Request, { params }: { params: Promise<{ fy: string }> }) {
  const s = await yearEndSession();
  if (s instanceof NextResponse) return s;
  try {
    const { fy } = await params;
    return NextResponse.json(await closeFiscalYear(s.tenantId, fy, s.actor));
  } catch (error) {
    return yearEndError(error);
  }
}
