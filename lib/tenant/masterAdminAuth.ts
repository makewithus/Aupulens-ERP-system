import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { getTenantFromHost } from "@/lib/tenant/host";

export interface MasterAdminAuthResult {
  errorResponse?: NextResponse;
  actor?: {
    id: string;
    role: string;
    ip?: string;
    userAgent?: string;
  };
}

/**
 * Authoritative guard for legacy `/api/master-admin/**` routes:
 * rejects tenant subdomains (403), rejects unauthenticated or stale NextAuth
 * sessions (401), and rejects non-master-admin roles (403).
 */
export async function requireMasterAdminSession(
  req: NextRequest,
): Promise<MasterAdminAuthResult> {
  const hostHeader = req.headers?.get?.("host") || req.nextUrl?.hostname || "";
  if (hostHeader && getTenantFromHost(hostHeader)) {
    return {
      errorResponse: NextResponse.json(
        { error: "Forbidden: Main domain access only" },
        { status: 403 },
      ),
    };
  }

  const session = await auth();
  const user = session?.user as { id?: string; role?: string; sessionStale?: boolean } | undefined;
  if (!user || user.sessionStale === true) {
    return {
      errorResponse: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    };
  }
  if (user.role !== "master-admin") {
    return {
      errorResponse: NextResponse.json(
        { error: "Forbidden: Master admin access required" },
        { status: 403 },
      ),
    };
  }

  return {
    actor: {
      id: user.id ? String(user.id) : "master-admin",
      role: "master-admin",
      ip: req.headers?.get?.("x-forwarded-for")?.split(",")[0]?.trim() || undefined,
      userAgent: req.headers?.get?.("user-agent") || undefined,
    },
  };
}