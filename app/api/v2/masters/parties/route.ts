import { NextRequest, NextResponse } from "next/server";
import Party from "@/models/shared/Party";
import PartyRole, { PARTY_ROLES, type PartyRoleKind } from "@/models/shared/PartyRole";
import { requireKernelSession } from "@/lib/kernel/http";
import { sanitizeParty, upsertPartyWithRole } from "@/lib/masters/partyService";
import { mastersErrorResponse } from "@/lib/masters/http";

/**
 * PLT-01: GET & POST /api/v2/masters/parties (tenant-scoped unified party master).
 */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;

    const sp = req.nextUrl.searchParams;
    const roleFilter = sp.get("role")?.trim() as PartyRoleKind | undefined;
    const limitRaw = Number(sp.get("limit") ?? 50);
    const skipRaw = Number(sp.get("skip") ?? 0);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 200) : 50;
    const skip = Number.isFinite(skipRaw) ? Math.max(Math.trunc(skipRaw), 0) : 0;

    const filter: Record<string, unknown> = {
      tenantId: ctx.tenantId,
      mergedInto: { $exists: false },
    };

    if (roleFilter && (PARTY_ROLES as readonly string[]).includes(roleFilter)) {
      const partyIds = await PartyRole.distinct("partyId", { tenantId: ctx.tenantId, role: roleFilter });
      filter._id = { $in: partyIds };
    }

    const search = sp.get("search")?.trim();
    if (search) {
      filter.$or = [
        { legalName: { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" } },
        { displayName: { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" } },
        { "gstins.gstin": search.toUpperCase() },
      ];
    }

    const parties = await Party.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean();
    const total = await Party.countDocuments(filter);

    const ids = parties.map((p) => p._id);
    const roles = ids.length > 0 ? await PartyRole.find({ tenantId: ctx.tenantId, partyId: { $in: ids } }).lean() : [];
    const rolesByParty = new Map<string, typeof roles>();
    for (const r of roles) {
      const k = String(r.partyId);
      const arr = rolesByParty.get(k) ?? [];
      arr.push(r);
      rolesByParty.set(k, arr);
    }

    return NextResponse.json({
      success: true,
      items: parties.map((p) => ({
        ...sanitizeParty(p),
        roles: rolesByParty.get(String(p._id)) ?? [],
      })),
      total,
      limit,
      skip,
    });
  } catch (err) {
    return mastersErrorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;

    const body = await req.json();
    const legalName = typeof body?.legalName === "string" ? body.legalName : body?.name;
    const role = (typeof body?.role === "string" ? body.role : "customer") as PartyRoleKind;
    if (!legalName || typeof legalName !== "string") {
      return NextResponse.json({ error: "legalName is required", code: "VALIDATION_ERROR" }, { status: 422 });
    }
    if (!(PARTY_ROLES as readonly string[]).includes(role)) {
      return NextResponse.json({ error: `Invalid party role "${role}"`, code: "VALIDATION_ERROR" }, { status: 422 });
    }

    const res = await upsertPartyWithRole({
      tenantId: ctx.tenantId,
      kind: body.kind,
      legalName,
      displayName: body.displayName,
      gstin: body.gstin,
      pan: body.pan,
      msme: body.msme,
      email: body.email,
      phone: body.phone,
      addresses: body.addresses,
      contacts: body.contacts,
      role,
      roleStatus: body.roleStatus,
      terms: body.terms,
      tax: body.tax,
      accounts: body.accounts,
      tags: body.tags,
      source: body.source ?? { module: "api" },
      actorUserId: ctx.actor.id,
      enrichFromGsp: body.enrichFromGsp,
      createProposalOnFuzzy: body.createProposalOnFuzzy,
    });

    return NextResponse.json(
      {
        success: true,
        party: res.party,
        role: res.role,
        resolution: res.resolution,
      },
      { status: res.resolution.action === "link" ? 200 : 201 },
    );
  } catch (err) {
    return mastersErrorResponse(err);
  }
}

