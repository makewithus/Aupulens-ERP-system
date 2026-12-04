import { NextResponse } from "next/server";
import AiLimit from "@/models/platform/AiLimit";
import AiOverageConfig from "@/models/platform/AiOverageConfig";
import { getAdminActorFromRequest } from "@/lib/platform/auth/adminSession";
import { AdminForbiddenError } from "@/lib/platform/auth/adminRbac";
import { assertOrganizationDetailAccess, AdminAccessGrantRequiredError } from "@/lib/platform/access/status";
import { withCrossTenantRead } from "@/lib/platform/tenancy/crossTenant";
import { ADMIN_CAPABILITY, PLATFORM_EVENT_TYPE } from "@/lib/constants/statuses";
import { setAiLimit, setAiOverageConfig, ManageAiLimitError } from "@/lib/platform/ai/manageLimits";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getAdminActorFromRequest(request);
  if (!actor) {
    return NextResponse.json({ success: false, message: "Not authenticated." }, { status: 401 });
  }

  const { id: subdomain } = await params;
  try {
    await assertOrganizationDetailAccess(actor, subdomain);
    const data = await withCrossTenantRead({
      actor,
      capability: ADMIN_CAPABILITY.VIEW_AI_USAGE,
      reason: "platform organisation ai limits view",
      eventType: PLATFORM_EVENT_TYPE.ORGANIZATION_VIEWED,
      entityType: "Organization",
      entityId: subdomain,
      tenantId: subdomain,
      run: async () => {
        const [limit, overage] = await Promise.all([
          AiLimit.findOne({ tenantId: subdomain }).lean(),
          AiOverageConfig.findOne({ tenantId: subdomain }).lean(),
        ]);
        return {
          limit: limit
            ? {
                monthlyCreditsUsd: limit.monthlyCreditsUsd ?? null,
                dailyCreditsUsd: limit.dailyCreditsUsd ?? null,
                maxRequestsPerMonth: limit.maxRequestsPerMonth ?? null,
                maxTokensPerMonth: limit.maxTokensPerMonth ?? null,
                maxCostUsdPerMonth: limit.maxCostUsdPerMonth ?? null,
                atLimitBehavior: limit.atLimitBehavior,
              }
            : null, // absent row = exactly pre-Phase-4 behaviour (BLOCK at the tier cap)
          overage: overage
            ? {
                enabled: overage.enabled,
                ratePerCreditUsd: overage.ratePerCreditUsd,
                softLimitUsd: overage.softLimitUsd,
                hardLimitUsd: overage.hardLimitUsd,
                alertThresholds: overage.alertThresholds,
              }
            : null,
        };
      },
    });

    return NextResponse.json({ success: true, data });
  } catch (err) {
    if (err instanceof AdminForbiddenError || err instanceof AdminAccessGrantRequiredError) {
      return NextResponse.json({ success: false, message: err.message }, { status: 403 });
    }
    throw err;
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getAdminActorFromRequest(request);
  if (!actor) {
    return NextResponse.json({ success: false, message: "Not authenticated." }, { status: 401 });
  }

  const { id: subdomain } = await params;
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || (!body.limit && !body.overage)) {
    return NextResponse.json(
      { success: false, message: "Valid JSON body with limit or overage payload is required." },
      { status: 400 },
    );
  }

  try {
    if (body.limit && typeof body.limit === "object") {
      await setAiLimit(actor, subdomain, body.limit, body.reason);
    }
    if (body.overage && typeof body.overage === "object") {
      await setAiOverageConfig(actor, subdomain, body.overage, body.reason);
    }
    return NextResponse.json({ success: true });
  } catch (err) {
    if (err instanceof AdminForbiddenError) {
      return NextResponse.json({ success: false, message: err.message }, { status: 403 });
    }
    if (err instanceof ManageAiLimitError) {
      return NextResponse.json({ success: false, message: err.message }, { status: err.status });
    }
    throw err;
  }
}
