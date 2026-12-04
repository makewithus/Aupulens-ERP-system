import { NextResponse } from "next/server";
import { getAdminActorFromRequest } from "@/lib/platform/auth/adminSession";
import { AdminForbiddenError } from "@/lib/platform/auth/adminRbac";
import { searchSecurityEvents } from "@/lib/platform/audit/search";
import { PLATFORM_EVENT_TYPE_VALUES, PLATFORM_SEVERITY_VALUES } from "@/lib/constants/statuses";
import { INVALID_PARAM, parseEnumParam, parsePositiveInt } from "@/lib/platform/validation";

export async function GET(request: Request) {
  const actor = await getAdminActorFromRequest(request);
  if (!actor) {
    return NextResponse.json({ success: false, message: "Not authenticated." }, { status: 401 });
  }

  const url = new URL(request.url);
  const severity = parseEnumParam(
    url.searchParams.get("severity"),
    PLATFORM_SEVERITY_VALUES,
    { lowercase: true },
  );
  if (severity === INVALID_PARAM) {
    return NextResponse.json({ success: false, message: "Invalid severity filter." }, { status: 400 });
  }
  const eventType = parseEnumParam(url.searchParams.get("eventType"), PLATFORM_EVENT_TYPE_VALUES);
  if (eventType === INVALID_PARAM) {
    return NextResponse.json({ success: false, message: "Invalid eventType filter." }, { status: 400 });
  }

  try {
    const result = await searchSecurityEvents(actor, "platform security log viewer", {
      page: parsePositiveInt(url.searchParams.get("page"), 1, 1000),
      pageSize: parsePositiveInt(url.searchParams.get("pageSize"), 50, 200),
      tenantId: url.searchParams.get("tenantId") || undefined,
      severity,
      eventType,
      actorRole: url.searchParams.get("actorRole") || undefined,
    });
    return NextResponse.json({ success: true, data: result });
  } catch (err) {
    if (err instanceof AdminForbiddenError) {
      return NextResponse.json({ success: false, message: err.message }, { status: 403 });
    }
    throw err;
  }
}
