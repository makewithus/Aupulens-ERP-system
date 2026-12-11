import { NextRequest, NextResponse } from "next/server";
import { exportActor } from "@/lib/export/http";
import { ChangeFeedError, readChanges } from "@/lib/export/changes";

/** GET /api/export/v1/changes?since=<cursor>&limit=: business events after the cursor, in feed order (EXP-03). */
export async function GET(req: NextRequest) {
  const actor = await exportActor();
  if (actor instanceof NextResponse) return actor;
  const q = req.nextUrl.searchParams;
  try {
    return NextResponse.json({ success: true, data: await readChanges(actor.tenantId, q.get("since"), q.get("limit")) });
  } catch (e) {
    if (e instanceof ChangeFeedError) return NextResponse.json({ success: false, code: "BAD_CURSOR", message: e.message }, { status: 400 });
    throw e;
  }
}
