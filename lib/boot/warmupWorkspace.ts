import { cachedFetch } from "@/lib/api/cachedFetch";

export type RouterPrefetchLike = {
  prefetch?: (href: string) => void;
};

type WarmTarget = {
  routes: string[];
  apis: string[];
};

const SHARED_SHELL_APIS = [
  "/api/auth/my-workspaces",
  "/api/admin/org-settings",
];

const MODULE_WARM_TARGETS: Record<string, WarmTarget> = {
  admin: {
    routes: ["/admin/dashboard"],
    apis: [
      "/api/admin/dashboard",
      "/api/admin/business-health",
      "/api/admin/org-settings",
    ],
  },
  sales: {
    routes: ["/sales/dashboard"],
    apis: ["/api/sales/summary", "/api/sales/orders?limit=5"],
  },
  finance: {
    routes: ["/finance/dashboard"],
    apis: ["/api/finance/summary"],
  },
  inventory: {
    routes: ["/inventory/dashboard"],
    apis: [
      "/api/inventory/summary",
      "/api/inventory/stock-moves",
      "/api/inventory/warehouse",
      "/api/inventory/alerts",
      "/api/inventory/stock",
    ],
  },
  manufacturing: {
    routes: ["/manufacturing/dashboard"],
    apis: ["/api/manufacturing/summary"],
  },
  hr: {
    routes: ["/hr/dashboard"],
    apis: ["/api/hr/summary", "/api/hr/leave?status=pending&limit=5"],
  },
  crm: {
    routes: ["/crm/dashboard"],
    apis: ["/api/crm/pipeline/analytics"],
  },
  project: {
    routes: ["/projects/dashboard"],
    apis: ["/api/projects"],
  },
};

const ROLE_MODULES: Record<string, string[]> = {
  admin: [
    "admin",
    "sales",
    "finance",
    "inventory",
    "manufacturing",
    "hr",
    "crm",
    "project",
  ],
  sales: ["sales", "crm"],
  finance: ["finance", "sales"],
  inventory: ["inventory", "manufacturing"],
  manufacturing: ["manufacturing", "inventory"],
  hr: ["hr"],
  employee: ["hr"],
  crm: ["crm", "sales"],
  project: ["project"],
  viewer: ["admin", "sales", "finance", "inventory"],
};

export function getDefaultDashboardForRole(role?: string | null): string {
  const normalized = (role || "admin").toLowerCase();
  const map: Record<string, string> = {
    admin: "/admin/dashboard",
    sales: "/sales/dashboard",
    finance: "/finance/dashboard",
    inventory: "/inventory/dashboard",
    manufacturing: "/manufacturing/dashboard",
    hr: "/hr/dashboard",
    employee: "/hr/dashboard",
    crm: "/crm/dashboard",
    project: "/projects/dashboard",
  };
  return map[normalized] || "/admin/dashboard";
}

function resolveLandingModuleKey(
  resolvedTarget: string,
  permittedModules: string[]
): string {
  const path = resolvedTarget.toLowerCase();
  const match = Object.keys(MODULE_WARM_TARGETS).find((key) => {
    const prefix = key === "project" ? "/projects" : `/${key}`;
    return path.startsWith(prefix);
  });
  if (match && permittedModules.includes(match)) {
    return match;
  }
  return permittedModules[0] || "admin";
}

async function runStaggeredBackgroundWarmup(
  urls: string[],
  batchSize = 3
): Promise<void> {
  if (typeof window === "undefined" || urls.length === 0) return;
  for (let i = 0; i < urls.length; i += batchSize) {
    const batch = urls.slice(i, i + batchSize);
    await Promise.allSettled(
      batch.map((url) =>
        cachedFetch(url, undefined, { ttl: 120_000 }).catch(() => undefined)
      )
    );
    if (i + batchSize < urls.length) {
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  }
}

/**
 * Two-stage boot warmup executed behind the Preloader:
 * 1) Critical Path (awaited up to maxWaitMs): prefetches permitted module routes
 *    and loads shared shell endpoints + the target landing module's APIs without
 *    saturating browser HTTP/Mongo connection limits.
 * 2) Background Staggered Warmup: primes remaining modules in small 3-request
 *    waves into the in-memory `cachedFetch` store so module tab switching is instant.
 */
export function warmupWorkspace({
  role,
  router,
  callbackUrl,
  maxWaitMs = 4500,
}: {
  role?: string | null;
  router?: RouterPrefetchLike | null;
  callbackUrl?: string | null;
  maxWaitMs?: number;
}): Promise<void> {
  if (typeof window === "undefined") {
    return Promise.resolve();
  }

  const normalizedRole = (role || "admin").toLowerCase();
  const permitted = ROLE_MODULES[normalizedRole] || ROLE_MODULES.admin;
  const resolvedTarget = callbackUrl || getDefaultDashboardForRole(normalizedRole);
  const landingKey = resolveLandingModuleKey(resolvedTarget, permitted);

  // Prefetch the landing route immediately, plus secondary module bundles
  try {
    router?.prefetch?.(resolvedTarget);
  } catch {
    // Ignore router prefetch errors during static/headless transitions
  }

  const routeSet = new Set<string>();
  const criticalApiSet = new Set<string>(SHARED_SHELL_APIS);
  const secondaryApiSet = new Set<string>();

  const landingTarget = MODULE_WARM_TARGETS[landingKey];
  if (landingTarget) {
    landingTarget.apis.forEach((api) => criticalApiSet.add(api));
  }

  for (const moduleKey of permitted) {
    const target = MODULE_WARM_TARGETS[moduleKey];
    if (!target) continue;
    for (const route of target.routes) {
      routeSet.add(route);
    }
    if (moduleKey !== landingKey) {
      for (const api of target.apis) {
        if (!criticalApiSet.has(api)) {
          secondaryApiSet.add(api);
        }
      }
    }
  }

  for (const route of routeSet) {
    if (route === resolvedTarget) continue;
    try {
      router?.prefetch?.(route);
    } catch {
      // Ignore router prefetch errors
    }
  }

  const criticalRequests = Array.from(criticalApiSet).map((url) =>
    cachedFetch(url, undefined, { ttl: 120_000 }).catch(() => undefined)
  );

  const timeoutPromise = new Promise<void>((resolve) => {
    setTimeout(resolve, maxWaitMs);
  });

  const criticalReady = Promise.race([
    Promise.allSettled(criticalRequests).then(() => undefined),
    timeoutPromise,
  ]);

  const backgroundUrls = Array.from(secondaryApiSet);
  void criticalReady.then(() => {
    void runStaggeredBackgroundWarmup(backgroundUrls, 3);
  });

  return criticalReady;
}
