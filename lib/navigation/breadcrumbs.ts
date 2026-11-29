export interface BreadcrumbItem {
  label: string;
  href?: string;
}

export interface SidebarSectionLike {
  title?: string;
  items: ReadonlyArray<{ title: string; href: string }>;
}

interface ModuleHomeEntry {
  label: string;
  href: string;
}

const MODULE_HOME: Record<string, ModuleHomeEntry> = {
  sales: { label: "Sales", href: "/sales/summary" },
  inventory: { label: "Inventory", href: "/inventory/dashboard" },
  finance: { label: "Finance", href: "/finance/summary" },
  manufacturing: { label: "Manufacturing", href: "/manufacturing/dashboard" },
  hr: { label: "HR & Payroll", href: "/hr/dashboard" },
  admin: { label: "Admin", href: "/admin/dashboard" },
  crm: { label: "CRM", href: "/crm/dashboard" },
  projects: { label: "Projects", href: "/projects/dashboard" },
};

const DASHBOARD_PATHS = new Set<string>([
  "/sales/summary",
  "/sales/dashboard",
  "/inventory/dashboard",
  "/finance/summary",
  "/finance/dashboard",
  "/manufacturing/dashboard",
  "/hr/dashboard",
  "/admin/dashboard",
  "/crm/dashboard",
  "/projects/dashboard",
  "/projects",
]);

function toTitleCase(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function formatSlug(segment: string): string {
  if (/^[a-f0-9]{24}$/i.test(segment) || /^\d+$/.test(segment)) {
    return "Details";
  }
  return segment
    .split("-")
    .filter(Boolean)
    .map((word) => {
      const upper = word.toUpperCase();
      if (["CRM", "HR", "GST", "HSN", "SAC", "BOM", "AI", "ROI", "SLA", "CSV", "PDF", "GRN", "API"].includes(upper)) {
        return upper;
      }
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(" ");
}

function findBestSidebarMatch(
  pathname: string,
  sections: ReadonlyArray<SidebarSectionLike>,
): { sectionTitle?: string; item: { title: string; href: string } } | null {
  let best: { sectionTitle?: string; item: { title: string; href: string } } | null = null;
  let bestLen = -1;

  for (const section of sections) {
    for (const item of section.items || []) {
      if (!item?.href) continue;
      if (pathname === item.href) {
        return { sectionTitle: section.title, item };
      }
      if (pathname.startsWith(`${item.href}/`) && item.href.length > bestLen) {
        best = { sectionTitle: section.title, item };
        bestLen = item.href.length;
      }
    }
  }
  return best;
}

function sameLabel(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export interface BuildBreadcrumbsParams {
  pathname: string;
  sidebarSections?: ReadonlyArray<SidebarSectionLike>;
  explicitBreadcrumbs?: ReadonlyArray<BreadcrumbItem>;
  dashboardTitle?: string;
  pageName?: string;
  userRole?: string;
}

/**
 * Build a clean hierarchical breadcrumb trail (`Home > Module > Subcategory > Current Page`)
 * with clickable parent links across every page, even when shared layouts omit explicit breadcrumbs.
 */
export function buildDashboardBreadcrumbs({
  pathname,
  sidebarSections = [],
  explicitBreadcrumbs,
  dashboardTitle,
  pageName,
  userRole,
}: BuildBreadcrumbsParams): BreadcrumbItem[] {
  const cleanPath = (pathname || "/").split("?")[0];
  const segments = cleanPath.split("/").filter(Boolean);
  const firstSegment = segments[0] || "";
  const moduleEntry = MODULE_HOME[firstSegment];
  const isAdminUser = userRole === "admin" || userRole === "master-admin";
  const homeHref = isAdminUser ? "/admin/dashboard" : (moduleEntry?.href ?? "/");

  const trail: BreadcrumbItem[] = [{ label: "Home", href: homeHref }];
  const match = findBestSidebarMatch(cleanPath, sidebarSections);
  const sectionLabel = match?.sectionTitle ? toTitleCase(match.sectionTitle) : undefined;

  const pushUnique = (item: BreadcrumbItem) => {
    const label = item.label.trim();
    if (!label) return;
    const prev = trail[trail.length - 1];
    if (prev && sameLabel(prev.label, label)) {
      if (!prev.href && item.href) prev.href = item.href;
      return;
    }
    trail.push({ label, href: item.href });
  };

  if (moduleEntry) {
    pushUnique({ label: moduleEntry.label, href: moduleEntry.href });
  } else if (dashboardTitle) {
    pushUnique({ label: dashboardTitle, href: homeHref });
  }

  if (explicitBreadcrumbs && explicitBreadcrumbs.length > 0) {
    const normalized = [...explicitBreadcrumbs];
    const firstExplicit = normalized[0];
    if (
      firstExplicit &&
      (sameLabel(firstExplicit.label, "Dashboard") ||
        (moduleEntry && sameLabel(firstExplicit.label, moduleEntry.label)) ||
        (dashboardTitle && sameLabel(firstExplicit.label, dashboardTitle)))
    ) {
      normalized.shift();
    }

    // Add sidebar section subcategory when an explicit crumb only gave [Module, Page]
    if (
      normalized.length === 1 &&
      sectionLabel &&
      sectionLabel !== "Overview" &&
      !sameLabel(sectionLabel, moduleEntry?.label || "") &&
      !sameLabel(sectionLabel, normalized[0].label) &&
      !DASHBOARD_PATHS.has(cleanPath)
    ) {
      pushUnique({ label: sectionLabel });
    }

    for (let i = 0; i < normalized.length; i++) {
      const c = normalized[i];
      const isLastExplicit = i === normalized.length - 1;
      pushUnique({
        label: c.label,
        href: isLastExplicit ? undefined : c.href,
      });
    }
  } else {
    if (sectionLabel && !sameLabel(sectionLabel, moduleEntry?.label || "")) {
      const isModuleLanding = DASHBOARD_PATHS.has(cleanPath);
      if (!isModuleLanding || sectionLabel !== "Overview") {
        pushUnique({ label: sectionLabel });
      }
    }

    if (match) {
      const isExactItem = cleanPath === match.item.href;
      pushUnique({
        label: match.item.title,
        href: isExactItem ? undefined : match.item.href,
      });
      if (!isExactItem) {
        const trailing = segments.slice(match.item.href.split("/").filter(Boolean).length);
        const lastSlug = trailing[trailing.length - 1];
        pushUnique({
          label: pageName || (lastSlug ? formatSlug(lastSlug) : "Details"),
        });
      }
    } else if (pageName) {
      pushUnique({ label: pageName });
    } else if (segments.length > 1) {
      const lastSlug = segments[segments.length - 1];
      pushUnique({ label: formatSlug(lastSlug) });
    }
  }

  // Ensure last crumb is never a clickable link and ancestors stay navigable where applicable.
  if (trail.length > 0) {
    const lastIdx = trail.length - 1;
    trail[lastIdx] = { label: trail[lastIdx].label };
  }

  return trail;
}

