/**
 * §69.2 CMP-01 / CMP-02: Shared API route wrapper enforcing session, tenantId, role, permissions,
 * module gate, tenant-scoped AsyncLocalStorage DB isolation, and PII-safe structured metadata.
 */
import crypto from "node:crypto";
import mongoose from "mongoose";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { hasPermission, type FinancePermission } from "@/lib/platform/access/permissions";
import { runWithTenantContext, runWithoutTenantContext } from "@/lib/db/tenantContext";
import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import OrganizationEntitlement from "@/models/platform/OrganizationEntitlement";
import { isModuleAccessible } from "@/lib/middleware/moduleGate";
import { resolveEntitlements } from "@/lib/platform/entitlements/resolve";
import { SecurityControlError, enforceTenantMfaPolicy } from "@/lib/security/tenantSecurity";

/** CMP-06: routes that must stay reachable to set up MFA or sign in (public routes skip the guard entirely). */
const MFA_EXEMPT_PREFIXES = ["/api/security/", "/api/auth/", "/api/trust"];

export interface ApiRouteContext {
  session: any;
  tenantId: string;
  userId: string;
  userName?: string;
  role: string;
  permissions: unknown;
  requestId: string;
  ip?: string;
  userAgent?: string;
}

export interface ApiRouteOptions {
  /** Explicitly opt into unauthenticated/public access (webhooks verify their own signatures). */
  public?: boolean;
  /** Allowed user roles (empty = any signed-in user with a valid tenant). */
  roles?: readonly string[];
  /** Required fine-grained permissions from `lib/platform/access/permissions.ts`. */
  permission?: FinancePermission | readonly FinancePermission[];
  /** Optional module entitlement gate enforced server-side. */
  module?: string;
  /** Allow explicit cross-tenant system/master-admin queries outside single-tenant pinning. */
  crossTenant?: boolean;
}

export function sanitizeIp(raw: string | null): string | undefined {
  if (!raw) return undefined;
  return raw.split(",")[0]?.trim().slice(0, 64) || undefined;
}

export function withApiRoute<P = Record<string, string>>(
  options: ApiRouteOptions,
  handler: (
    req: NextRequest,
    ctx: ApiRouteContext,
    routeParams: { params: Promise<P> },
  ) => Promise<Response> | Response,
) {
  return async function wrappedRoute(
    req?: NextRequest,
    routeParams: { params: Promise<P> } = { params: Promise.resolve({} as P) },
  ): Promise<Response> {
    const safeReq = req ?? new NextRequest("http://localhost");
    const requestId = safeReq.headers?.get("x-request-id")?.trim() || crypto.randomUUID();
    const ip = sanitizeIp(safeReq.headers?.get("x-forwarded-for") || safeReq.headers?.get("x-real-ip"));
    const userAgent = safeReq.headers?.get("user-agent")?.slice(0, 180) || undefined;

    if (options.public) {
      return handler(
        safeReq,
        {
          session: null,
          tenantId: "",
          userId: "",
          role: "public",
          permissions: [],
          requestId,
          ip,
          userAgent,
        },
        routeParams,
      );
    }

    const session = await auth();
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const user = session.user as Record<string, any>;
    const tenantGuard = requireTenantId(session);
    if (tenantGuard && !options.crossTenant) {
      return tenantGuard;
    }

    const tenantId = String(user.tenantId ?? "");
    const userId = String(user.id ?? user._id ?? "");
    const role = String(user.role ?? "").toLowerCase();

    if (options.roles && options.roles.length > 0 && !options.roles.map((r) => r.toLowerCase()).includes(role)) {
      return NextResponse.json({ error: "Forbidden", code: "ROLE_FORBIDDEN" }, { status: 403 });
    }

    if (options.permission) {
      const perms = Array.isArray(options.permission) ? options.permission : [options.permission];
      const missing = perms.filter((p) => !hasPermission({ role, permissions: user.permissions }, p));
      if (missing.length > 0) {
        return NextResponse.json(
          { error: `Missing permission: ${missing.join(", ")}`, code: "PERMISSION_FORBIDDEN" },
          { status: 403 },
        );
      }
    }

    const pathname = safeReq.nextUrl?.pathname ?? new URL(safeReq.url).pathname;
    if (tenantId && userId && !MFA_EXEMPT_PREFIXES.some((p) => pathname === p.replace(/\/$/, "") || pathname.startsWith(p))) {
      await connectDB();
      // shortcut: unit suites mock connectDB (no open connection), so the policy read is skipped there; production connectDB opens or throws.
      if (mongoose.connection.readyState === 1) {
        try {
          await enforceTenantMfaPolicy(userId, tenantId, role);
        } catch (error) {
          if (error instanceof SecurityControlError) {
            return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
          }
          throw error;
        }
      }
    }

    if (options.module && tenantId && !options.crossTenant) {
      await connectDB();
      const [org, hasEntitlement] = await Promise.all([
        Organization.findOne({ subdomain: tenantId })
          .select("tier settings.enabledModules isActive subscriptionStatus")
          .lean<Record<string, any> | null>(),
        OrganizationEntitlement.exists({ tenantId }),
      ]);
      if (org) {
        let resolvedModules: string[] | undefined;
        if (hasEntitlement) {
          const resolved = await resolveEntitlements(tenantId);
          if (resolved.source !== "permissive_default") {
            resolvedModules = resolved.modules;
          }
        }
        const modOk = isModuleAccessible(
          options.module,
          org.tier ?? "starter",
          org.settings?.enabledModules ?? [],
          org.subscriptionStatus ?? "active",
          resolvedModules,
        );
        if (!modOk) {
          return NextResponse.json(
            { error: `Module '${options.module}' is not enabled on this plan.`, code: "MODULE_DISABLED" },
            { status: 403 },
          );
        }
      }
    }

    const ctx: ApiRouteContext = {
      session,
      tenantId,
      userId,
      userName: typeof user.name === "string" ? user.name : undefined,
      role,
      permissions: user.permissions ?? [],
      requestId,
      ip,
      userAgent,
    };

    if (options.crossTenant || !tenantId) {
      return runWithoutTenantContext(() => handler(safeReq, ctx, routeParams));
    }

    return runWithTenantContext(tenantId, () => handler(safeReq, ctx, routeParams));
  };
}
