import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import {
  getOrDefaultTenantSecuritySettings,
  SecurityControlError,
  updateTenantSecuritySettings,
} from "@/lib/security/tenantSecurity";

export const GET = withApiRoute(
  { roles: ["admin", "master-admin", "finance", "accountant"] },
  async (_req, ctx) => {
    await connectDB();
    const settings = await getOrDefaultTenantSecuritySettings(ctx.tenantId);
    return NextResponse.json({ settings });
  },
);

export const PATCH = withApiRoute(
  { roles: ["admin", "master-admin"] },
  async (req, ctx) => {
    await connectDB();
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
    try {
      const settings = await updateTenantSecuritySettings(
        ctx.tenantId,
        {
          mfaPolicy: body.mfaPolicy,
          sessionMinutes: body.sessionMinutes,
          ipAllowList: body.ipAllowList,
          supportAccessConsent: body.supportAccessConsent,
          auditRetentionDays: body.auditRetentionDays,
          booksRetentionYears: body.booksRetentionYears,
        },
        { kind: "user", id: ctx.userId, name: ctx.userName },
        { requestId: ctx.requestId, ip: ctx.ip, userAgent: ctx.userAgent },
      );
      return NextResponse.json({ settings });
    } catch (err) {
      if (err instanceof SecurityControlError) {
        return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
      }
      throw err;
    }
  },
);

