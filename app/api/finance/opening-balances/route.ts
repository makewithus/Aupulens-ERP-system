import { NextResponse } from "next/server";
import { openingStatus } from "@/lib/accounting/openingBalances";
import { yearEndError, yearEndSession } from "@/lib/accounting/yearEndHttp";

/** COA-08: go-live date, the opening journal in force (as grid lines) and whether the opening is locked. */
export async function GET() {
  const s = await yearEndSession();
  if (s instanceof NextResponse) return s;
  try {
    return NextResponse.json(await openingStatus(s.tenantId));
  } catch (error) {
    return yearEndError(error);
  }
}
