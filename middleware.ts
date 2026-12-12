import { NextRequest, NextResponse } from "next/server";
import { authConfig } from "./auth.config";
import NextAuth from "next-auth";
import {
  applyModuleGating,
  isPathAllowlisted,
  isSubscriptionBlocked,
  type OrgModuleInfo,
} from "@/lib/middleware/moduleGate";
import { createOrgTierCache } from "@/lib/middleware/orgTierCache";
import { checkRateLimit } from "@/lib/middleware/rateLimit";
import {
  buildAdminSessionClearCookie,
  extractAdminSessionCookie,
  verifyAdminSessionTokenEdge,
} from "@/lib/platform/auth/adminSessionEdge";
import { getTenantFromHost } from "@/lib/tenant/host";
import { isDemoMode, isDemoBlockedRequest } from "@/lib/demo/config";

const { auth } = NextAuth(authConfig);

// Mongoose can't run in the Edge middleware runtime, so tier/enabledModules
// are resolved via an internal HTTP call to /api/internal/org-tier — a full
// network hop out of Edge into a Node function that itself opens a Mongo
// connection and runs 1-2 queries. See lib/middleware/orgTierCache.ts for why
// this needed a real cache (stale-while-revalidate + request coalescing) —
// it used to run on nearly every navigation with only a 60s per-isolate TTL
// and no de-duplication, the concrete root cause of "everything is slow at
// first, then gets fast" reported across the whole system, not just login.
async function fetchOrgModuleData(tenantId: string, origin: string): Promise<OrgModuleInfo | null> {
  try {
    const secret = process.env.MIDDLEWARE_INTERNAL_SECRET;
    const res = await fetch(
      `${origin}/api/internal/org-tier?tenantId=${encodeURIComponent(tenantId)}`,
      {
        cache: "no-store",
        headers: {
          ...(secret ? { "x-middleware-secret": secret } : {}),
          "x-entitlement-check": "fresh",
        },
      },
    );
    if (!res.ok) return null;
    return (await res.json()) as OrgModuleInfo;
  } catch {
    return null;
  }
}

const orgTierCache = createOrgTierCache(fetchOrgModuleData);
const getOrgModuleData = (tenantId: string, origin: string) => orgTierCache.get(tenantId, origin);

const TENANT_AUTH_COOKIE_NAMES = [
  "authjs.session-token",
  "__Secure-authjs.session-token",
  "next-auth.session-token",
  "__Secure-next-auth.session-token",
];

function clearTenantAuthCookies(response: NextResponse): NextResponse {
  for (const name of TENANT_AUTH_COOKIE_NAMES) {
    response.cookies.set(name, "", { path: "/", maxAge: 0 });
  }
  return response;
}

function appendReturnToLogin(loginUrl: URL, req: NextRequest, error: string): URL {
  loginUrl.searchParams.set("error", error);
  const callbackPath = `${req.nextUrl.pathname}${req.nextUrl.search}`;
  if (!callbackPath.startsWith("/auth") && !callbackPath.startsWith("/api")) {
    loginUrl.searchParams.set("callbackUrl", callbackPath);
  }
  return loginUrl;
}

function sameOriginUrl(req: NextRequest, path: string): URL {
  const forwardedHost = req.headers.get("x-forwarded-host") || req.headers.get("host");
  if (forwardedHost) {
    const host = forwardedHost.split(",")[0].trim();
    const proto =
      req.headers.get("x-forwarded-proto")?.split(",")[0].trim() ||
      (host.startsWith("localhost") || host.startsWith("127.0.0.1") ? "http" : "https");
    return new URL(path, `${proto}://${host}`);
  }
  return new URL(path, req.nextUrl.origin);
}

function staleTenantSessionResponse(req: NextRequest, isApiRoute: boolean, role?: string): NextResponse {
  const wantsHtml = req.headers.get("accept")?.includes("text/html");
  if (isApiRoute && !wantsHtml) {
    return clearTenantAuthCookies(
      NextResponse.json(
        { error: "Session expired. Please sign in again.", code: "SESSION_EXPIRED" },
        { status: 401 },
      ),
    );
  }
  if (isDemoMode()) {
    return clearTenantAuthCookies(NextResponse.redirect(sameOriginUrl(req, "/")));
  }
  const loginUrl = sameOriginUrl(req, role === "master-admin" ? "/auth/master" : "/auth");
  appendReturnToLogin(loginUrl, req, "SessionExpired");
  return clearTenantAuthCookies(NextResponse.redirect(loginUrl));
}

export default auth(async (req) => {
  const { hostname, pathname } = req.nextUrl;
  const tenantId = getTenantFromHost(hostname);

  // Store tenant info in headers for API routes
  const requestHeaders = new Headers(req.headers);
  if (tenantId) {
    requestHeaders.set("x-tenant-id", tenantId);
  }

  // req.auth is the session object. Sessions created under an older
  // deployment/security policy are deliberately treated as signed out so a
  // redeploy or AUTH_SESSION_VERSION rotation forces fresh credentials while
  // still allowing normal tab-close persistence for current sessions.
  const session = req.auth;
  const rawUser = session?.user;
  const isStaleTenantSession = (rawUser as any)?.sessionStale === true;
  const user = isStaleTenantSession ? undefined : rawUser;

  const isApiRoute = pathname.startsWith("/api");
  const isAuthApi = pathname.startsWith("/api/auth");
  // Cron routes authenticate themselves via a Bearer CRON_SECRET header (no
  // browser session exists when an external scheduler calls them) — each
  // route enforces its own check, this only lets the request reach it.
  const isCronApi = pathname.startsWith("/api/cron/");
  // /api/internal/* is called BY this middleware itself (e.g. org-tier for
  // module gating below) — it has no browser session to carry, and the route
  // enforces its own x-middleware-secret check. Without this exemption the
  // blanket session check below would reject middleware's own internal call,
  // silently fail-opening module gating.
  
  
  const isInternalApi = pathname.startsWith("/api/internal/");


  // /api/public/* is intentionally session-less — access is gated by a
  // per-resource HMAC-signed token the route verifies itself (see
  // lib/publicLinks.ts + app/api/public/invoice/[id]). Used for
  // externally-shareable links (e.g. a WhatsApp-shared invoice a recipient
  // with no ERP login must be able to open).
  const isPublicSignedApi = pathname.startsWith("/api/public/");
  // /api/platform/* carries no tenant session at all by design (a separate
  // admin session domain, see lib/platform/auth/adminSessionEdge.ts) — the
  // blanket tenant-session check below must not 401 it. Auth is enforced
  // for it separately, right after this block.
  const isPlatformApi = pathname.startsWith("/api/platform");
  // Customer billing routes run on tenant NextAuth sessions, so they keep the stale-session and tenant-isolation checks.
  const isTenantBillingApi =
    pathname.startsWith("/api/platform/billing") && !pathname.startsWith("/api/platform/billing/admin");
  const isPlatformSurface = (pathname.startsWith("/platform") || isPlatformApi) && !isTenantBillingApi;
  const isDemoPublicPage =
    isDemoMode() && (pathname === "/demo" || pathname.startsWith("/demo/"));
  const isPublicApi =
    pathname === "/api/tenant/status" ||
    isCronApi ||
    isInternalApi ||
    isPublicSignedApi ||
    isPlatformApi ||
    (isDemoMode() && pathname === "/api/demo/waitlist");

  if (isDemoPublicPage) {
    return NextResponse.next({ request: { headers: requestHeaders } });
  }

  if (isStaleTenantSession && !isPlatformSurface) {
    if (pathname.startsWith("/auth") || pathname.startsWith("/onboarding")) {
      return clearTenantAuthCookies(NextResponse.next({ request: { headers: requestHeaders } }));
    }
    return staleTenantSessionResponse(req, isApiRoute, (rawUser as any)?.role);
  }

  // Enforce strict tenant isolation
  if (user && tenantId && !isPlatformSurface) {
    const userTenant = (user as any).tenantId || "default-tenant";
    if (user.role !== "master-admin" && userTenant.toLowerCase() !== tenantId.toLowerCase()) {
      if (isApiRoute) {
        return NextResponse.json({ error: "Forbidden: Tenant mismatch" }, { status: 403 });
      }
      const loginUrl = sameOriginUrl(req, user.role === "master-admin" ? "/auth/master" : "/auth");
      loginUrl.searchParams.set("error", "TenantMismatch");
      return NextResponse.redirect(loginUrl);
    }
  }

  // Helper function to get role-based dashboard
  const getRoleDashboard = (role: string) => {
    switch (role) {
      case "admin":
        return "/admin/dashboard";
      case "master-admin":
        return "/master-admin";
      case "finance":
        return isDemoMode() ? "/finance" : "/finance/summary";
      case "sales":
        return "/sales/summary";
      case "crm":
        return "/crm/dashboard";
      case "inventory":
        return "/inventory/dashboard";
      case "manufacturing":
        return "/manufacturing/dashboard";
      case "hr":
        return "/hr/dashboard";
      case "project":
        return "/projects/dashboard";
      case "user":
        return "/calendar";
      default:
        return role === "master-admin" ? "/master-admin" : "/auth";
    }
  };

  // Helper function to handle authorization failure
  const handleUnauthorized = (isApi: boolean, redirectPath: string) => {
    if (isApi) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (isDemoMode()) {
      return clearTenantAuthCookies(NextResponse.redirect(sameOriginUrl(req, "/")));
    }
    return clearTenantAuthCookies(
      NextResponse.redirect(
        appendReturnToLogin(sameOriginUrl(req, redirectPath), req, "SessionRequired"),
      ),
    );
  };

  const handleForbidden = (isApi: boolean, role: string) => {
    if (isApi) {
      return NextResponse.json({ error: "Forbidden: Access denied" }, { status: 403 });
    }
    return NextResponse.redirect(sameOriginUrl(req, getRoleDashboard(role)));
  };

  // Block all /api/debug/* routes — removed from codebase, always 404
  if (pathname.startsWith("/api/debug")) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  // Minimal rate limiting on login, search, and AI-assistant endpoints —
  // checked before the session gate so it also covers unauthenticated login
  // attempts.
  const rateLimitResponse = checkRateLimit(req, pathname, (user as any)?.id);
  if (rateLimitResponse) return rateLimitResponse;

  // Demo mode guardrails: refuse restricted endpoints/actions with HTTP 403
  if (isDemoMode() && isDemoBlockedRequest(pathname, req.method, req.nextUrl.search)) {
    return NextResponse.json({ error: "Not available in the demo" }, { status: 403 });
  }

  // A document navigation should open the app, while toolbar fetches and
  // other API clients must retain the authenticated JSON contract.
  if (pathname === "/api/ai/usage" && (req.method === "GET" || req.method === "HEAD")) {
    const mode = req.headers.get("sec-fetch-mode");
    const isDocument = mode === "navigate" || (!mode && req.headers.get("accept")?.includes("text/html"));
    if (isDocument) {
      const assistantRoles = ["admin", "finance", "sales", "crm", "inventory", "manufacturing", "hr"];
      const destination = !user ? "/auth" : assistantRoles.includes(user.role as string)
        ? `/${user.role}/ai-assistant` : getRoleDashboard(user.role as string);
      const response = NextResponse.redirect(sameOriginUrl(req, destination));
      response.headers.set("Cache-Control", "private, no-store");
      response.headers.set("Vary", "Accept, Sec-Fetch-Mode");
      return response;
    }
  }

  // Central Session Check for API routes (exclude auth endpoints and public APIs)
  if (isApiRoute && !isAuthApi && !isPublicApi && !user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Handle root path
  if (pathname === "/") {
    if (isDemoMode()) {
      if (user) {
        return NextResponse.redirect(sameOriginUrl(req, "/finance"));
      }
      return NextResponse.next();
    }
    return NextResponse.redirect(
      sameOriginUrl(
        req,
        user ? getRoleDashboard(user.role as string) : "/auth/admin",
      ),
    );
  }

  // In demo mode, send visitors hitting /auth directly to the zero-login landing card
  if (isDemoMode() && !user && (pathname === "/auth" || pathname.startsWith("/auth/"))) {
    return NextResponse.redirect(sameOriginUrl(req, "/"));
  }

  // Redirect authenticated users away from auth and onboarding pages
  if ((pathname.startsWith("/auth") || pathname.startsWith("/onboarding")) && user) {
    return NextResponse.redirect(
      sameOriginUrl(
        req,
        isDemoMode() ? "/finance" : getRoleDashboard(user.role as string),
      ),
    );
  }

  if (pathname.startsWith("/admin") || pathname.startsWith("/api/users") || pathname.startsWith("/api/admin")) {
    if (!user) {
      return handleUnauthorized(isApiRoute, "/auth");
    }
    if (user.role !== "admin" && user.role !== "master-admin") {
      return handleForbidden(isApiRoute, user.role as string);
    }
  }

  // Check if user is accessing master-admin routes / APIs
  if (pathname.startsWith("/master-admin") || pathname.startsWith("/api/master-admin")) {
    // Block for any tenant other than default-tenant (main application)
    if (tenantId) {
      if (isApiRoute) {
        return NextResponse.json({ error: "Forbidden: Main domain access only" }, { status: 403 });
      }
      return NextResponse.redirect(sameOriginUrl(req, "/"));
    }

    if (!user) {
      return handleUnauthorized(isApiRoute, "/auth/master");
    }
    if (user.role !== "master-admin") {
      return handleForbidden(isApiRoute, user.role as string);
    }
  }

  // Global Admin control plane — a physically separate system from every
  // tenant-facing route above (brief Part 2.1/2.2). Deliberately does NOT
  // read `user`/`req.auth` (the TENANT session) at all — a tenant session
  // must never grant access here, and an admin session must never be usable
  // as a tenant session, by construction (different cookie, different
  // signing secret, different claim shape). This is only a fast-path guard
  // (Edge-safe: JWT signature/expiry only, no DB) — the authoritative check,
  // including DB-tracked session revocation and admin-account status, runs
  // in app/platform/(app)/layout.tsx and every app/api/platform/** route
  // handler (Node runtime), matching this repo's existing convention that
  // every protected surface self-checks auth rather than trusting
  // middleware alone.
  if (pathname.startsWith("/platform") || pathname.startsWith("/api/platform")) {
    // The login/MFA pages and their APIs must stay reachable while signed out.
    const isPlatformAuthPath =
      pathname.startsWith("/platform/login") || pathname.startsWith("/api/platform/auth");
    // The external cron trigger must be exempted from the browser session check
    // (it authenticates itself via a Bearer CRON_SECRET token checked in the route handler).
    const isPlatformCronPath =
      pathname === "/api/platform/scheduler/run-due" ||
      pathname === "/api/platform/billing/cron/process-scheduled-changes";
    // Customer SaaS billing routes (webhooks with HMAC signatures, checkout, customer invoices/subscriptions)
    // self-enforce authentication inside their Node route handlers; platform-admin analytics stays gated here.
    const isPlatformBillingPath =
      pathname.startsWith("/api/platform/billing") &&
      !pathname.startsWith("/api/platform/billing/admin");

    if (isPlatformAuthPath || isPlatformCronPath || isPlatformBillingPath) {
      return NextResponse.next({ request: { headers: requestHeaders } });
    }

    const adminToken = extractAdminSessionCookie(req.headers.get("cookie"));
    const adminPayload = adminToken ? await verifyAdminSessionTokenEdge(adminToken) : null;
    if (!adminPayload) {
      const response = isApiRoute
        ? NextResponse.json({ error: "Unauthorized" }, { status: 401 })
        : NextResponse.redirect(sameOriginUrl(req, "/platform/login"));
      if (adminToken) {
        response.headers.append("Set-Cookie", buildAdminSessionClearCookie());
      }
      return response;
    }
    return NextResponse.next({ request: { headers: requestHeaders } });
  }

  // Check if user is accessing finance routes / APIs
  if (pathname.startsWith("/finance") || pathname.startsWith("/api/finance")) {
    if (!user) {
      return handleUnauthorized(isApiRoute, "/auth");
    }
    if (
      user.role !== "finance" &&
      user.role !== "admin" &&
      user.role !== "master-admin"
    ) {
      return handleForbidden(isApiRoute, user.role as string);
    }
  }

  // Check if user is accessing CRM routes / APIs
  // CRM is the sales-pipeline tool (leads/opportunities/quotes/accounts) —
  // gated the same as /sales. Per-handler write enforcement additionally
  // lives in lib/crm/rbac.ts (requireRole).
  if (pathname.startsWith("/crm") || pathname.startsWith("/api/crm")) {
    if (!user) {
      return handleUnauthorized(isApiRoute, "/auth");
    }
    if (
      user.role !== "sales" &&
      user.role !== "crm" &&
      user.role !== "admin" &&
      user.role !== "master-admin"
    ) {
      return handleForbidden(isApiRoute, user.role as string);
    }
  }

  // Check if user is accessing sales routes / APIs
  if (pathname.startsWith("/sales") || pathname.startsWith("/api/sales")) {
    if (!user) {
      return handleUnauthorized(isApiRoute, "/auth");
    }
    if (
      user.role !== "sales" &&
      user.role !== "admin" &&
      user.role !== "master-admin"
    ) {
      return handleForbidden(isApiRoute, user.role as string);
    }
  }

  // Check if user is accessing inventory routes / APIs
  if (pathname.startsWith("/inventory") || pathname.startsWith("/api/inventory")) {
    if (!user) {
      return handleUnauthorized(isApiRoute, "/auth");
    }
    if (
      user.role !== "inventory" &&
      user.role !== "finance" &&
      user.role !== "admin" &&
      user.role !== "master-admin"
    ) {
      return handleForbidden(isApiRoute, user.role as string);
    }
  }

  // Check if user is accessing manufacturing routes / APIs
  if (pathname.startsWith("/manufacturing") || pathname.startsWith("/api/manufacturing")) {
    if (!user) {
      return handleUnauthorized(isApiRoute, "/auth");
    }
    if (
      user.role !== "manufacturing" &&
      user.role !== "admin" &&
      user.role !== "master-admin"
    ) {
      return handleForbidden(isApiRoute, user.role as string);
    }
  }

  // Check if user is accessing HR routes / APIs
  if (pathname.startsWith("/hr") || pathname.startsWith("/api/hr")) {
    if (!user) {
      return handleUnauthorized(isApiRoute, "/auth");
    }
    if (
      user.role !== "hr" &&
      user.role !== "admin" &&
      user.role !== "master-admin"
    ) {
      return handleForbidden(isApiRoute, user.role as string);
    }
  }

  // Check if user is accessing Projects routes / APIs
  if (pathname.startsWith("/projects") || pathname.startsWith("/api/projects")) {
    if (!user) {
      return handleUnauthorized(isApiRoute, "/auth");
    }
    if (
      user.role !== "project" &&
      user.role !== "admin" &&
      user.role !== "master-admin"
    ) {
      return handleForbidden(isApiRoute, user.role as string);
    }
  }

  // Cross-role top-level pages/APIs (Smart Enterprise Calendar, Marketplace) —
  // available to ANY authenticated user (data is role-scoped inside each route).
  // Without this, these unmatched top-level routes would render their shell for
  // an unauthenticated visitor (the API calls 401, leaving a blank/loading page).
  if (
    pathname.startsWith("/calendar") ||
    pathname.startsWith("/marketplace") ||
    pathname.startsWith("/migration") ||
    pathname.startsWith("/integrations") ||
    pathname.startsWith("/document-intelligence") ||
    pathname.startsWith("/studio")
  ) {
    if (!user) {
      return handleUnauthorized(isApiRoute, "/auth");
    }
  }

  // RBAC-01 (Phase 2): Migration Center, Integrations, Document Intelligence and Studio are admin tools (admin sidebar
  // only), but their APIs were open to every role: migration imports/rolls back invoices, bills, payments, journals,
  // accounts and employees; Document Intelligence creates vendor bills; Integrations stores connector credentials.
  if (
    user &&
    user.role !== "admin" &&
    user.role !== "master-admin" &&
    ["/migration", "/api/migration", "/integrations", "/api/integrations", "/document-intelligence", "/api/document-intelligence", "/studio", "/api/studio"].some(
      (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
    )
  ) {
    return handleForbidden(isApiRoute, user.role as string);
  }

  // Subscription/trial enforcement + tier/module gating share one cached
  // org-data fetch. Applied after role checks so it only ever narrows access
  // a role check already granted, never widens it.
  const userTenantIdForOrgCheck = (user as any)?.tenantId as string | undefined;
  const needsOrgCheck =
    !!user &&
    !!userTenantIdForOrgCheck &&
    user.role !== "master-admin" &&
    !isPathAllowlisted(pathname);
  const orgData = needsOrgCheck
    ? await getOrgModuleData(userTenantIdForOrgCheck, req.nextUrl.origin)
    : null;

  if (orgData && isSubscriptionBlocked(orgData)) {
    if (isApiRoute) {
      return NextResponse.json(
        {
          error: "Your organization's subscription is inactive. Please contact your administrator to renew.",
          code: "SUBSCRIPTION_INACTIVE",
        },
        { status: 402 },
      );
    }
    return NextResponse.redirect(sameOriginUrl(req, "/subscription-inactive"));
  }

  const gateResponse = await applyModuleGating(
    pathname,
    user,
    async () => orgData,
    isApiRoute,
    sameOriginUrl(req, pathname).toString(),
  );
  if (gateResponse) return gateResponse;

  // Apply tenant context to the response
  if (tenantId) {
    return NextResponse.next({
      request: {
        headers: requestHeaders,
      },
    });
  }

  return NextResponse.next();
});

export const config = {
  matcher: [
    "/admin/:path*",
    "/finance/:path*",
    "/sales/:path*",
    "/crm/:path*",
    "/api/crm/:path*",
    "/inventory/:path*",
    "/manufacturing/:path*",
    "/hr/:path*",
    "/master-admin/:path*",
    "/platform/:path*",
    "/((?!_next/static|_next/image|favicon.ico).*)",
  ],
};
