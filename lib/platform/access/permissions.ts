/**
 * SEC-01 (FTG p. 55): finance permissions a route declares and checks. Users have one role (FTG p. 61), so a role
 * grants a fixed set; `User.permissions` (reserved until now) may add more. Routes check with `hasPermission`.
 */
export const FINANCE_PERMISSIONS = ["finance.ai.policy", "finance.coa.edit", "finance.rules.edit", "finance.close.override"] as const;
export type FinancePermission = (typeof FINANCE_PERMISSIONS)[number];

const ROLE_PERMISSIONS: Record<string, readonly FinancePermission[]> = {
  "master-admin": FINANCE_PERMISSIONS,
  admin: FINANCE_PERMISSIONS,
  // Finance users edit the chart; AI policies, posting rules and soft-close overrides stay with admins.
  finance: ["finance.coa.edit"],
  accountant: ["finance.coa.edit"],
};

export function permissionsFor(role: string | undefined, extra: unknown = []): FinancePermission[] {
  const fromRole = ROLE_PERMISSIONS[role ?? ""] ?? [];
  const added = Array.isArray(extra) ? extra.filter((p): p is FinancePermission => (FINANCE_PERMISSIONS as readonly string[]).includes(p)) : [];
  return [...new Set([...fromRole, ...added])];
}

export function hasPermission(actor: { role?: string; permissions?: unknown } | null | undefined, permission: FinancePermission): boolean {
  return permissionsFor(actor?.role, actor?.permissions).includes(permission);
}
