import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import RetentionPolicy from "@/models/platform/RetentionPolicy";
import { getAdminActorFromRequest } from "@/lib/platform/auth/adminSession";
import { requireCapability, AdminForbiddenError } from "@/lib/platform/auth/adminRbac";
import {
  ADMIN_CAPABILITY,
  ORGANIZATION_TYPE_VALUES,
  PLATFORM_EVENT_CATEGORY,
  PLATFORM_EVENT_CATEGORY_VALUES,
  PLATFORM_EVENT_TYPE,
  PLATFORM_EVENT_TYPE_VALUES,
  PLATFORM_SEVERITY,
} from "@/lib/constants/statuses";
import { emitPlatformAuditEvent } from "@/lib/platform/audit/emit";
import { INVALID_PARAM, parseEnumParam } from "@/lib/platform/validation";

export async function GET(request: Request) {
  try {
    const actor = await getAdminActorFromRequest(request);
    if (!actor) {
      return NextResponse.json({ success: false, message: "Not authenticated." }, { status: 401 });
    }
    await requireCapability(actor, ADMIN_CAPABILITY.VIEW_AUDIT_LOGS);

    await connectDB();
    const policies = await RetentionPolicy.find({}).sort({ createdAt: -1 }).lean();
    return NextResponse.json({
      success: true,
      data: policies.map((p) => ({
        id: String(p._id),
        organizationType: p.organizationType,
        country: p.country,
        eventCategory: p.eventCategory,
        eventType: p.eventType,
        retentionDays: p.retentionDays,
        isDefault: p.isDefault,
      })),
    });
  } catch (err) {
    if (err instanceof AdminForbiddenError) {
      return NextResponse.json({ success: false, message: err.message }, { status: 403 });
    }
    console.error("[platform-retention-policies] GET failed", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ success: false, message: "Failed to load retention policies." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const actor = await getAdminActorFromRequest(request);
  if (!actor) {
    return NextResponse.json({ success: false, message: "Not authenticated." }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ success: false, message: "Invalid request body." }, { status: 400 });
  }
  if (
    typeof body.retentionDays !== "number" ||
    !Number.isInteger(body.retentionDays) ||
    body.retentionDays < 1 ||
    body.retentionDays > 36500
  ) {
    return NextResponse.json(
      { success: false, message: "retentionDays must be an integer between 1 and 36500." },
      { status: 400 },
    );
  }
  const organizationType = parseEnumParam(
    typeof body.organizationType === "string" ? body.organizationType : undefined,
    ORGANIZATION_TYPE_VALUES,
  );
  if (
    organizationType === INVALID_PARAM ||
    (body.organizationType !== undefined && typeof body.organizationType !== "string")
  ) {
    return NextResponse.json({ success: false, message: "Invalid organizationType." }, { status: 400 });
  }
  const eventCategory = parseEnumParam(
    typeof body.eventCategory === "string" ? body.eventCategory : undefined,
    PLATFORM_EVENT_CATEGORY_VALUES,
  );
  if (
    eventCategory === INVALID_PARAM ||
    (body.eventCategory !== undefined && typeof body.eventCategory !== "string")
  ) {
    return NextResponse.json({ success: false, message: "Invalid eventCategory." }, { status: 400 });
  }
  const eventType = parseEnumParam(
    typeof body.eventType === "string" ? body.eventType : undefined,
    PLATFORM_EVENT_TYPE_VALUES,
  );
  if (
    eventType === INVALID_PARAM ||
    (body.eventType !== undefined && typeof body.eventType !== "string")
  ) {
    return NextResponse.json({ success: false, message: "Invalid eventType." }, { status: 400 });
  }
  if (body.country !== undefined && typeof body.country !== "string") {
    return NextResponse.json({ success: false, message: "country must be a string." }, { status: 400 });
  }
  const country = typeof body.country === "string" && body.country.trim() ? body.country.trim() : undefined;

  try {
    await requireCapability(actor, ADMIN_CAPABILITY.MANAGE_RETENTION_POLICY);
    await connectDB();
    const policy = await RetentionPolicy.create({
      organizationType,
      country,
      eventCategory,
      eventType,
      retentionDays: body.retentionDays,
      isDefault: Boolean(body.isDefault),
    });

    await emitPlatformAuditEvent({
      actor,
      eventCategory: PLATFORM_EVENT_CATEGORY.SECURITY,
      eventType: PLATFORM_EVENT_TYPE.RETENTION_POLICY_APPLIED,
      severity: PLATFORM_SEVERITY.INFO,
      entityType: "RetentionPolicy",
      entityId: String(policy._id),
      newValue: { retentionDays: policy.retentionDays, organizationType: policy.organizationType, eventCategory: policy.eventCategory },
      ipAddress: actor.ip,
      userAgent: actor.userAgent,
    });

    return NextResponse.json({ success: true, data: { id: String(policy._id) } }, { status: 201 });
  } catch (err) {
    if (err instanceof AdminForbiddenError) {
      return NextResponse.json({ success: false, message: err.message }, { status: 403 });
    }
    throw err;
  }
}
