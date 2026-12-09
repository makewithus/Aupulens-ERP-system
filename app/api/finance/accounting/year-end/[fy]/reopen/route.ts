import { NextResponse } from "next/server";
import { reopenFiscalYear } from "@/lib/accounting/yearEndClose";
import { yearEndError, yearEndSession } from "@/lib/accounting/yearEndHttp";

/** ACC-15 AT-30: reopen a closed year. Administrators only; body { reason }. */
export async function POST(req: Request, { params }: { params: Promise<{ fy: string }> }) {
  const s = await yearEndSession();
  if (s instanceof NextResponse) return s;
  try {
    const { fy } = await params;
    const body = await req.json().catch(() => ({}));
    return NextResponse.json(await reopenFiscalYear(s.tenantId, fy, s.actor, String(body?.reason ?? "")));
  } catch (error) {
    return yearEndError(error);
  }
}
