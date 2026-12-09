import { NextResponse } from "next/server";
import { planYearEndClose, yearEndStatus } from "@/lib/accounting/yearEndClose";
import { yearEndError, yearEndSession } from "@/lib/accounting/yearEndHttp";

/** ACC-15: the year's status and, while it is open, what closing it would post and which gates refuse it. */
export async function GET(_req: Request, { params }: { params: Promise<{ fy: string }> }) {
  const s = await yearEndSession();
  if (s instanceof NextResponse) return s;
  try {
    const { fy } = await params;
    const [record] = await yearEndStatus(s.tenantId, fy);
    const plan = record?.status === "closed" ? null : await planYearEndClose(s.tenantId, fy);
    return NextResponse.json({ fiscalYear: fy, status: record?.status ?? "open", record: record ?? null, plan });
  } catch (error) {
    return yearEndError(error);
  }
}
