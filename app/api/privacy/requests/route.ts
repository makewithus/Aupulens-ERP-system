import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import PrivacyRequest from "@/models/security/PrivacyRequest";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import {
  createPrivacyRequest,
  resolvePrivacyRequest,
  SecurityControlError,
} from "@/lib/security/tenantSecurity";

const ADMIN_ROLES = new Set(["admin", "master-admin"]);

export const GET = withApiRoute({}, async (_req, ctx) => {
  await connectDB();
  const isAdmin = ADMIN_ROLES.has(ctx.role.toLowerCase());
  const filter = isAdmin
    ? { tenantId: ctx.tenantId }
    : { tenantId: ctx.tenantId, requestedBy: ctx.userId };
  const requests = await PrivacyRequest.find(filter).sort({ createdAt: -1 }).limit(100).lean();
  return NextResponse.json({ requests });
});

export const POST = withApiRoute({}, async (req, ctx) => {
  await connectDB();
  const body = await req.json().catch(() => null);
  const requestType = body?.requestType;
  const subjectEmail = String(body?.subjectEmail ?? ctx.session?.user?.email ?? "").trim();
  if (!["access", "correction", "erasure", "data_export"].includes(requestType) || !subjectEmail) {
    return NextResponse.json({ error: "Valid requestType and subjectEmail are required." }, { status: 400 });
  }
  const created = await createPrivacyRequest(
    ctx.tenantId,
    {
      requestType,
      subjectEmail,
      subjectPartyId: body?.subjectPartyId,
      legalHold: ADMIN_ROLES.has(ctx.role.toLowerCase()) ? Boolean(body?.legalHold) : false,
      notes: body?.notes,
    },
    { kind: "user", id: ctx.userId, name: ctx.userName },
  );
  return NextResponse.json({ request: created }, { status: 201 });
});

export const PATCH = withApiRoute({ roles: ["admin", "master-admin"] }, async (req, ctx) => {
  await connectDB();
  const body = await req.json().catch(() => null);
  const id = String(body?.id ?? "");
  const status = body?.status;
  if (!id || !["in_review", "completed", "rejected"].includes(status)) {
    return NextResponse.json({ error: "Valid id and status (in_review|completed|rejected) are required." }, { status: 400 });
  }
  try {
    const request = await resolvePrivacyRequest(
      ctx.tenantId,
      id,
      { status, resolutionNotes: body?.resolutionNotes },
      { kind: "user", id: ctx.userId, name: ctx.userName },
    );
    return NextResponse.json({ request });
  } catch (err) {
    if (err instanceof SecurityControlError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    throw err;
  }
});

