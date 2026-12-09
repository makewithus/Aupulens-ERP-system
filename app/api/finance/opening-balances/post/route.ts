import { NextResponse } from "next/server";
import { postOpening } from "@/lib/accounting/openingBalances";
import { yearEndError, yearEndSession } from "@/lib/accounting/yearEndHttp";

/** COA-08: posts the OPENING journal (a new version reverses the previous one); 422 with the issues and gaps otherwise. */
export async function POST(req: Request) {
  const s = await yearEndSession();
  if (s instanceof NextResponse) return s;
  try {
    const body = await req.json().catch(() => ({}));
    return NextResponse.json(await postOpening(s.tenantId, body, s.actor));
  } catch (error) {
    return yearEndError(error);
  }
}
