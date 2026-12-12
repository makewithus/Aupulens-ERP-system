import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import { requireKernelSession } from "@/lib/kernel/http";
import { sanitizeParty, updatePartyFields } from "@/lib/masters/partyService";
import { mastersErrorResponse } from "@/lib/masters/http";

async function loadResolvedParty(tenantId: string, id: string) {
  if (!mongoose.Types.ObjectId.isValid(id)) return null;
  let doc = await Party.findOne({ _id: id, tenantId }).lean<Record<string, any>>();
  const seen = new Set<string>();
  while (doc?.mergedInto && !seen.has(String(doc.mergedInto))) {
    seen.add(String(doc._id));
    doc = await Party.findOne({ _id: doc.mergedInto, tenantId }).lean<Record<string, any>>();
  }
  return doc;
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;

    const party = await loadResolvedParty(ctx.tenantId, id);
    if (!party) {
      return NextResponse.json({ error: "Party not found", code: "PARTY_NOT_FOUND" }, { status: 404 });
    }
    const roles = await PartyRole.find({ tenantId: ctx.tenantId, partyId: party._id }).lean();
    return NextResponse.json({ success: true, party: sanitizeParty(party), roles });
  } catch (err) {
    return mastersErrorResponse(err);
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;

    const party = await loadResolvedParty(ctx.tenantId, id);
    if (!party) {
      return NextResponse.json({ error: "Party not found", code: "PARTY_NOT_FOUND" }, { status: 404 });
    }

    const updated = await updatePartyFields(ctx.tenantId, party._id, await req.json());

    return NextResponse.json({ success: true, party: sanitizeParty(updated!) });
  } catch (err) {
    return mastersErrorResponse(err);
  }
}

