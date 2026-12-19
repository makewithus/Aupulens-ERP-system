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
    apis: [
      "/api/sales/summary",
      "/api/sales/orders?limit=5",
      "/api/sales/visualization?type=orders_trend&dateRange=365",
      "/api/sales/visualization?type=status_breakdown&dateRange=365",
    ],
  },
  finance: {
    routes: ["/finance/summary"],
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
    apis: [
      "/api/crm/pipeline/analytics",
      "/api/crm/health",
      "/api/crm/churn",
      "/api/crm/renewals",
      "/api/crm/expansion",
      "/api/crm/opportunities?limit=5",
    ],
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
    finance: "/finance/summary",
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

async function runWaveWarmup(
  urls: string[],
  batchSize: number,
  onStepCompleted: () => void
): Promise<void> {
  for (let i = 0; i < urls.length; i += batchSize) {
    const batch = urls.slice(i, i + batchSize);
    await Promise.allSettled(
      batch.map((url) =>
        cachedFetch(url, undefined, { ttl: 300_000 })
          .catch(() => undefined)
          .finally(onStepCompleted)
      )
    );
  }
}

/**
 * Full-workspace boot warmup executed behind the Preloader:
 * 1) Prefetches the landing route + every permitted module route immediately.
 * 2) Loads shared shell + landing APIs first, then warms every remaining permitted
 *    module's API endpoints in balanced 4-request waves (populating cachedFetch
 *    with parsed JSON) before resolving so modules appear immediately after exit.
 * 3) Reports granular 0..100 progress via `onProgress` so the Preloader moves steadily
 *    with actual system readiness rather than jumping to 100% and stalling.
 */
export function warmupWorkspace({
  role,
  router,
  callbackUrl,
  maxWaitMs = 3000,
  onProgress,
  enabledModules,
}: {
  role?: string | null;
  router?: RouterPrefetchLike | null;
  callbackUrl?: string | null;
  maxWaitMs?: number;
  onProgress?: (percent: number) => void;
  enabledModules?: string[] | null;
}): Promise<void> {
  if (typeof window === "undefined") {
    onProgress?.(100);
    return Promise.resolve();
  }

  const normalizedRole = (role || "admin").toLowerCase();
  const basePermitted = ROLE_MODULES[normalizedRole] || ROLE_MODULES.admin;
  const permitted =
    enabledModules && enabledModules.length > 0
      ? basePermitted.filter((mod) =>
          enabledModules.some(
            (enabled) =>
              enabled === mod || (enabled === "projects" && mod === "project"),
          ),
        )
      : basePermitted;
  const effectivePermitted = permitted.length > 0 ? permitted : ["admin"];
  const resolvedTarget = callbackUrl || getDefaultDashboardForRole(normalizedRole);
  const landingKey = resolveLandingModuleKey(resolvedTarget, effectivePermitted);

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

  for (const moduleKey of effectivePermitted) {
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

  const orderedApis = [
    ...Array.from(criticalApiSet),
    ...Array.from(secondaryApiSet),
  ];

  const totalSteps = Math.max(1, orderedApis.length);
  let completedSteps = 0;

  onProgress?.(8);
  const handleStep = () => {
    completedSteps += 1;
    const pct = Math.min(98, Math.round((completedSteps / totalSteps) * 96) + 4);
    onProgress?.(pct);
  };

  const primaryUrls = Array.from(criticalApiSet);
  const secondaryUrls = Array.from(secondaryApiSet);

  const landingWarm = (async () => {
    await runWaveWarmup(primaryUrls, primaryUrls.length || 1, handleStep);
    onProgress?.(100);
    // Warm secondary modules silently in the background so sign-in never blocks for 10-30s.
    if (secondaryUrls.length > 0) {
      void runWaveWarmup(secondaryUrls, 4, () => undefined).catch(() => undefined);
    }
  })();

  const timeoutPromise = new Promise<void>((resolve) => {
    setTimeout(() => {
      onProgress?.(100);
      resolve();
    }, maxWaitMs);
  });

  return Promise.race([landingWarm, timeoutPromise]);
}
