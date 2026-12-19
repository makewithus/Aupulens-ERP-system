import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { KernelError, getDocType, patchDocument } from "@/lib/kernel";
import { kernelErrorResponse, requireKernelSession } from "@/lib/kernel/http";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";
import { INVENTORY_TRANSFER_ROLES } from "@/lib/inventory/transferEngine";

/**
 * PLT-06: GET & PATCH /api/v2/docs/:type/:id.
 * PT-2: PATCH rejects any state/status key with HTTP 400 STATE_FIELD.
 */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ type: string; id: string }> },
) {
  try {
    const { type, id } = await params;
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;

    const def = getDocType(type);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new KernelError("DOC_NOT_FOUND", `Invalid document id "${id}".`);
    }

    const doc = await def.model.findOne({ _id: id, tenantId: ctx.tenantId }).lean();
    if (!doc) {
      throw new KernelError("DOC_NOT_FOUND", `${type} "${id}" was not found.`);
    }

    return NextResponse.json({ success: true, docType: type, doc });
  } catch (err) {
    return kernelErrorResponse(err);
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ type: string; id: string }> },
) {
  try {
    const { type, id } = await params;
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;

    if (type === "inventory.transfer") {
      if (!(await isKernelModuleEnabled(ctx.tenantId, "inventory"))) {
        return NextResponse.json(
          { error: "Module inventory is not enabled for this tenant", code: "MODULE_DISABLED" },
          { status: 403 },
        );
      }
      if (ctx.actor.kind !== "system" && !INVENTORY_TRANSFER_ROLES.includes(ctx.actor.role ?? "")) {
        return NextResponse.json(
          { error: `Role "${ctx.actor.role ?? "none"}" is not permitted to edit inventory transfers.`, code: "FORBIDDEN" },
          { status: 403 },
        );
      }
    }

    const body = await req.json();
    const result = await patchDocument({
      tenantId: ctx.tenantId,
      docType: type,
      docId: id,
      patch: body,
      actor: ctx.actor,
    });

    return NextResponse.json({
      success: true,
      docType: type,
      doc: result.doc,
      audit: result.audit,
    });
  } catch (err) {
    return kernelErrorResponse(err);
  }
}

