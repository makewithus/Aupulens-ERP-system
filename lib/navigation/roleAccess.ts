/**
 * Which pages a role can open. Mirrors the page rules in `middleware.ts` (the server gate), so a menu never offers a
 * link that bounces. Longest prefix wins; admins open everything; a path not listed is open to any signed-in user.
 */
const PAGE_ROLES: Record<string, readonly string[]> = {
  "/admin": [],
  "/master-admin": [],
  "/migration": [],
  "/integrations": [],
  "/document-intelligence": [],
  "/studio": [],
  "/marketplace": [],
  "/finance": ["finance", "accountant", "auditor"],
  "/procurement": ["finance", "accountant", "auditor", "inventory", "manager", "procurement"],
  "/sales": ["sales"],
  "/crm": ["sales", "crm"],
  "/inventory": ["inventory", "finance"],
  // These pages send finance users away themselves.
  "/inventory/alerts": ["inventory"],
  "/inventory/analytics": ["inventory"],
  "/inventory/batch": ["inventory"],
  "/inventory/orders": ["inventory"],
  "/inventory/reports": ["inventory"],
  "/manufacturing": ["manufacturing"],
  "/logistics": ["manufacturing", "inventory"],
  "/hr": ["hr"],
  "/hr/payroll": ["hr", "finance"],
  "/projects": ["project"],
};
const PREFIXES = Object.keys(PAGE_ROLES).sort((a, b) => b.length - a.length);

export function isAdminRole(role?: string | null): boolean {
  return role === "admin" || role === "master-admin";
}

export function canOpenHref(role: string | null | undefined, href: string): boolean {
  const r = String(role ?? "").trim().toLowerCase();
  if (!r) return false;
  if (isAdminRole(r)) return true;
  const path = href.split("?")[0];
  const prefix = PREFIXES.find((p) => path === p || path.startsWith(`${p}/`));
  return prefix === undefined || PAGE_ROLES[prefix].includes(r);
}
