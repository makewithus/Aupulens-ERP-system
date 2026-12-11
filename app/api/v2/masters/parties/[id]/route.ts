import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import { requireKernelSession } from "@/lib/kernel/http";
import { normalizePartyName, sanitizeParty } from "@/lib/masters/partyService";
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

    const body = await req.json();
    const $set: Record<string, unknown> = {};
    if (typeof body.legalName === "string" && body.legalName.trim()) {
      $set.legalName = body.legalName.trim();
      $set.nameNorm = normalizePartyName(body.legalName);
    }
    if (typeof body.displayName === "string" && body.displayName.trim()) {
      $set.displayName = body.displayName.trim();
    }
    if (typeof body.email === "string") $set.emailPrimary = body.email.trim().toLowerCase();
    if (typeof body.phone === "string") $set.phonePrimary = body.phone.trim();
    if (Array.isArray(body.tags)) $set.tags = body.tags.map(String);
    if (body.msme !== undefined) $set.msme = body.msme;

    const updated = await Party.findOneAndUpdate(
      { _id: party._id, tenantId: ctx.tenantId },
      { ...(Object.keys($set).length ? { $set } : {}), $inc: { version: 1 } },
      { new: true, runValidators: true },
    ).lean();

    return NextResponse.json({ success: true, party: sanitizeParty(updated!) });
  } catch (err) {
    return mastersErrorResponse(err);
  }
}

