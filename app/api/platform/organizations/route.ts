import { NextResponse } from "next/server";
import { getAdminActorFromRequest } from "@/lib/platform/auth/adminSession";
import { listOrganizations } from "@/lib/platform/organizations/list";
import { createOrganization, OrganizationCreateError } from "@/lib/platform/organizations/create";
import { AdminForbiddenError } from "@/lib/platform/auth/adminRbac";
import {
  ORGANIZATION_STATUS_VALUES,
  ORGANIZATION_TYPE_VALUES,
  OrganizationStatus,
  OrganizationTypeKey,
  PLAN_KEY_VALUES,
} from "@/lib/constants/statuses";
import { INVALID_PARAM, parseEnumParam, parsePositiveInt } from "@/lib/platform/validation";

export async function GET(request: Request) {
  const actor = await getAdminActorFromRequest(request);
  if (!actor) {
    return NextResponse.json({ success: false, message: "Not authenticated." }, { status: 401 });
  }

  const url = new URL(request.url);
  const status = parseEnumParam(url.searchParams.get("status"), ORGANIZATION_STATUS_VALUES);
  if (status === INVALID_PARAM) {
    return NextResponse.json({ success: false, message: "Invalid status filter." }, { status: 400 });
  }
  const organizationType = parseEnumParam(
    url.searchParams.get("organizationType"),
    ORGANIZATION_TYPE_VALUES,
  );
  if (organizationType === INVALID_PARAM) {
    return NextResponse.json({ success: false, message: "Invalid organizationType filter." }, { status: 400 });
  }
  const planKey = parseEnumParam(url.searchParams.get("planKey"), PLAN_KEY_VALUES);
  if (planKey === INVALID_PARAM) {
    return NextResponse.json({ success: false, message: "Invalid planKey filter." }, { status: 400 });
  }

  try {
    const result = await listOrganizations(actor, "platform organisations list view", {
      page: parsePositiveInt(url.searchParams.get("page"), 1, 1000),
      pageSize: parsePositiveInt(url.searchParams.get("pageSize"), 25, 100),
      status: status as OrganizationStatus | undefined,
      organizationType: organizationType as OrganizationTypeKey | undefined,
      planKey,
      search: url.searchParams.get("search") || undefined,
    });
    return NextResponse.json({ success: true, data: result });
  } catch (err) {
    if (err instanceof AdminForbiddenError) {
      return NextResponse.json({ success: false, message: err.message }, { status: 403 });
    }
    throw err;
  }
}

export async function POST(request: Request) {
  const actor = await getAdminActorFromRequest(request);
  if (!actor) {
    return NextResponse.json({ success: false, message: "Not authenticated." }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  if (!body) {
    return NextResponse.json({ success: false, message: "Invalid request body." }, { status: 400 });
  }

  try {
    const result = await createOrganization(actor, body);
    return NextResponse.json({ success: true, data: result }, { status: 201 });
  } catch (err) {
    if (err instanceof OrganizationCreateError) {
      return NextResponse.json({ success: false, message: err.message }, { status: err.status });
    }
    if (err instanceof AdminForbiddenError) {
      return NextResponse.json({ success: false, message: err.message }, { status: 403 });
    }
    throw err;
  }
}
