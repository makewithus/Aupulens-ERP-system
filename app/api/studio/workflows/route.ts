import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import Workflow from "@/models/studio/Workflow";
import { validateStep } from "@/lib/studio/catalog";
import { normalizeStudioWorkflowInput } from "@/lib/workflows/converters";
import { withWorkflowDeprecationHeaders } from "@/lib/workflows/http";
import { slugifyWorkflowKey } from "@/lib/workflows/types";

// GET /api/studio/workflows — list this tenant's workflows (unified engine).
export async function GET() {
  const session = await auth();
  if (!session?.user?.tenantId) return NextResponse.json({ success: false }, { status: 401 });
  await dbConnect();
  const workflows = await Workflow.find({ tenantId: session.user.tenantId }).sort({ createdAt: -1 }).lean();
  return withWorkflowDeprecationHeaders(NextResponse.json({ success: true, data: workflows }));
}

// POST /api/studio/workflows — create a workflow (steps validated against catalog, synced to unified engine).
export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.tenantId || !session.user.id) return NextResponse.json({ success: false }, { status: 401 });

  const body = await req.json();
  const name = (body.name as string)?.trim();
  if (!name) return NextResponse.json({ success: false, message: "Name is required." }, { status: 400 });

  const steps = Array.isArray(body.steps) ? body.steps : [];
  for (const s of steps) {
    const err = validateStep(s);
    if (err) return NextResponse.json({ success: false, message: err }, { status: 400 });
  }

  const unified = normalizeStudioWorkflowInput(body);

  await dbConnect();
  const wf = await Workflow.create({
    tenantId: session.user.tenantId,
    key: body.key ? String(body.key).trim() : slugifyWorkflowKey(name, Date.now().toString(36)),
    name,
    description: body.description || "",
    ...unified,
    conditions: Array.isArray(body.conditions) ? body.conditions : [],
    ...(body.conditionsJsonLogic !== undefined ? { conditionsJsonLogic: body.conditionsJsonLogic } : {}),
    steps,
    version: 1,
    createdBy: session.user.id,
  });

  return withWorkflowDeprecationHeaders(NextResponse.json({ success: true, data: wf }), String(wf._id));
}
