import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import { reverseCanonicalEvents, REVERSE_MAX } from "@/lib/connect/postEvents";

/**
 * POST /api/integrations/canonical-events/reverse (INT-04, §64.8/§64.11 `POST /events/reverse`): a person reverses
 * automatic Connect journals through the posting engine. Body `{ ids: string[] }` or `{ connectionId, from, to }`
 * (ISO dates). Admin-only like the rest of Connect (middleware RBAC-01); scoped to the session's workspace.
 */
export async function POST(req: NextRequest) {
  const session = await auth();
  const tenantId = session?.user?.tenantId;
  if (!tenantId) return NextResponse.json({ success: false }, { status: 401 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const bad = (message: string) => NextResponse.json({ success: false, code: "INVALID_SCOPE", message }, { status: 400 });

  let scope: Parameters<typeof reverseCanonicalEvents>[1];
  if (Array.isArray(body?.ids)) {
    const ids = body.ids.filter((id): id is string => typeof id === "string" && mongoose.isValidObjectId(id));
    if (!ids.length || ids.length !== body.ids.length) return bad("ids must be canonical event ids.");
    scope = { ids };
  } else {
    const from = new Date(String(body?.from ?? ""));
    const to = new Date(String(body?.to ?? ""));
    if (typeof body?.connectionId !== "string" || !mongoose.isValidObjectId(body.connectionId) || Number.isNaN(+from) || Number.isNaN(+to) || from > to) {
      return bad("Send ids, or connectionId with from and to dates.");
    }
    scope = { connectionId: body.connectionId, from, to };
  }

  await dbConnect();
  const result = await reverseCanonicalEvents(tenantId, scope, { userId: session?.user?.id });
  if (result.tooMany) return NextResponse.json({ success: false, code: "TOO_MANY_EVENTS", message: `More than ${REVERSE_MAX} events; narrow the date range.` }, { status: 422 });
  return NextResponse.json({ success: true, data: { reversed: result.reversed } });
}
