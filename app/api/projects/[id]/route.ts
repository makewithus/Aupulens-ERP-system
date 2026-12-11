import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Project from "@/models/shared/Project";
import {
  KernelError,
  patchDocument,
  transition,
  translateLegacyTransition,
  type KernelActor,
} from "@/lib/kernel";
import { kernelErrorResponse, readIdempotencyKey, withLegacyDeprecationHeaders } from "@/lib/kernel/http";

async function getSessionActor(): Promise<{ tenantId: string; actor: KernelActor } | null> {
  const session = await auth();
  const user = session?.user as Record<string, any> | undefined;
  const tenantId = user?.tenantId as string | undefined;
  if (!tenantId) return null;
  const actorId = String(user?.id ?? user?._id ?? user?.email ?? tenantId);
  return {
    tenantId,
    actor: {
      kind: "user",
      id: actorId,
      role: typeof user?.role === "string" ? user.role : undefined,
      name: typeof user?.name === "string" ? user.name : undefined,
    },
  };
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await getSessionActor();
  if (!ctx) return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });

  await connectDB();
  const project = await Project.findOne({ _id: id, tenantId: ctx.tenantId })
    .populate("ownerId", "name email")
    .populate("members", "name email")
    .lean();
  if (!project) return NextResponse.json({ success: false, message: "Project not found" }, { status: 404 });
  return NextResponse.json({ success: true, data: project });
}

const EDITABLE_NON_STATUS = ["name", "description", "priority", "progress", "startDate", "dueDate", "ownerId", "members"] as const;

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await getSessionActor();
  if (!ctx) return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });

  await connectDB();
  const existing = await Project.findOne({ _id: id, tenantId: ctx.tenantId }).lean();
  if (!existing) return NextResponse.json({ success: false, message: "Project not found" }, { status: 404 });

  const body = await req.json();
  const fieldPatch: Record<string, unknown> = {};
  for (const field of EDITABLE_NON_STATUS) {
    if (body[field] !== undefined) fieldPatch[field] = body[field];
  }
  const hasFieldPatch = Object.keys(fieldPatch).length > 0;
  const targetStatus = typeof body.status === "string" ? body.status : undefined;
  const isTransition = targetStatus !== undefined && targetStatus !== existing.status;

  try {
    let latestDoc: Record<string, any> = existing;

    if (isTransition) {
      const { action } = translateLegacyTransition("projects.project", existing.status, targetStatus);
      if (hasFieldPatch) {
        const patched = await patchDocument({
          tenantId: ctx.tenantId,
          docType: "projects.project",
          docId: id,
          patch: fieldPatch,
          actor: ctx.actor,
        });
        latestDoc = patched.doc;
      }
      const res = await transition({
        tenantId: ctx.tenantId,
        docType: "projects.project",
        docId: id,
        action,
        actor: ctx.actor,
        idempotencyKey: readIdempotencyKey(req, true),
        reason: typeof body.reason === "string" ? body.reason : undefined,
        skipDocTransitionEvent: true,
      });
      return withLegacyDeprecationHeaders(
        NextResponse.json({ success: true, data: res.doc }),
        "projects.project",
        id,
        action,
      );
    }

    if (hasFieldPatch) {
      const patched = await patchDocument({
        tenantId: ctx.tenantId,
        docType: "projects.project",
        docId: id,
        patch: fieldPatch,
        actor: ctx.actor,
      });
      latestDoc = patched.doc;
    }

    return NextResponse.json({ success: true, data: latestDoc });
  } catch (err) {
    if (err instanceof KernelError) return kernelErrorResponse(err);
    throw err;
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await getSessionActor();
  if (!ctx) return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });

  await connectDB();
  const project = await Project.findOneAndDelete({ _id: id, tenantId: ctx.tenantId });
  if (!project) return NextResponse.json({ success: false, message: "Project not found" }, { status: 404 });
  return NextResponse.json({ success: true });
}
