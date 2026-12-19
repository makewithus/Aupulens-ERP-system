import { NextRequest, NextResponse } from "next/server";
import { createDocument, getDocType } from "@/lib/kernel";
import { kernelErrorResponse, readIdempotencyKey, requireKernelSession } from "@/lib/kernel/http";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";

/**
 * PLT-06: GET /api/v2/docs/:type (tenant-scoped list) & POST /api/v2/docs/:type (kernel create).
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ type: string }> },
) {
  try {
    const { type } = await params;
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;

    const def = getDocType(type);
    const sp = req.nextUrl.searchParams;
    const statusFilter = sp.get("status")?.trim();
    const limitRaw = Number(sp.get("limit") ?? 50);
    const skipRaw = Number(sp.get("skip") ?? 0);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 200) : 50;
    const skip = Number.isFinite(skipRaw) ? Math.max(Math.trunc(skipRaw), 0) : 0;

    const filter: Record<string, unknown> = { tenantId: ctx.tenantId };
    if (statusFilter) filter[def.statusField] = statusFilter;

    const items = await def.model.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean();
    const total = await def.model.countDocuments(filter);

    return NextResponse.json({
      success: true,
      docType: type,
      items,
      total,
      limit,
      skip,
    });
  } catch (err) {
    return kernelErrorResponse(err);
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ type: string }> },
) {
  try {
    const { type } = await params;
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;

    if (type === "inventory.transfer" && !(await isKernelModuleEnabled(ctx.tenantId, "inventory"))) {
      return NextResponse.json(
        { error: "Module inventory is not enabled for this tenant", code: "MODULE_DISABLED" },
        { status: 403 },
      );
    }

    const body = await req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Request body must be a JSON object", code: "VALIDATION_ERROR" }, { status: 422 });
    }

    const { proposalId, ...data } = body as Record<string, unknown>;
    const idempotencyKey = readIdempotencyKey(req) || undefined;

    const result = await createDocument({
      tenantId: ctx.tenantId,
      docType: type,
      data,
      actor: ctx.actor,
      idempotencyKey,
      proposalId: typeof proposalId === "string" ? proposalId : undefined,
    });

    return NextResponse.json(
      {
        success: true,
        docType: type,
        doc: result.doc,
        audit: result.audit,
        eventIds: result.eventIds,
      },
      { status: 201 },
    );
  } catch (err) {
    return kernelErrorResponse(err);
  }
}

