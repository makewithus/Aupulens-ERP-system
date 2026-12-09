import { NextResponse } from "next/server";
import { createAdjustment, planAdjustment } from "@/lib/accounting/adjustBalance";
import { yearEndError, yearEndSession } from "@/lib/accounting/yearEndHttp";

/**
 * COA-09 (§67.5 flow 2): `{ targetMinor | deltaMinor, reason, date?, partyId?, counterAccountId?, preview? }`.
 * `preview: true` drafts the adjustment journal for review (current balance, counter suggestions, statement effect,
 * approval) and writes nothing; otherwise it is posted, or saved as a draft awaiting approval.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const s = await yearEndSession();
  if (s instanceof NextResponse) return s;
  try {
    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    if (body?.preview === true) {
      const { lineIds: _omit, ...plan } = await planAdjustment(s.tenantId, id, body);
      return NextResponse.json(plan);
    }
    return NextResponse.json(await createAdjustment(s.tenantId, id, body, s.actor), { status: 201 });
  } catch (error) {
    return yearEndError(error);
  }
}
