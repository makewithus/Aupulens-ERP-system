import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { checkJournal } from "@/lib/accounting/posting";

/**
 * ACC-06: POST /api/finance/journal-entries/check. Runs the posting guard on a draft journal and saves
 * nothing, so the journal form can show hard errors on their lines and soft flags as warnings before
 * submit. The same guard runs again when the journal is saved. Send `id` when checking an edit.
 */
export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const tenantIdCheck = requireTenantId(session);
    if (tenantIdCheck) return tenantIdCheck;
    const tenantId = (session.user as any).tenantId;

    const body = await req.json().catch(() => null);
    if (!body || !Array.isArray(body.lineIds)) return NextResponse.json({ error: "lineIds must be an array" }, { status: 400 });
    if (body.id && !mongoose.isValidObjectId(body.id)) return NextResponse.json({ error: "Invalid journal id" }, { status: 400 });

    await dbConnect();
    const result = await checkJournal({
      tenantId,
      origin: "manual", // this route serves the manual journal screen; origin is never taken from the client
      header: { date: body.header?.date, ref: body.header?.ref },
      lineIds: body.lineIds,
      voucherType: body.voucherType,
      isAdjustment: body.isAdjustment === true,
      adjustmentReason: body.adjustmentReason,
      createdBy: session.user.id,
      id: body.id,
    });
    return NextResponse.json(result);
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
