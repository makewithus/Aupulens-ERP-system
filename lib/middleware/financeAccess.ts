/** Finance area gate for middleware (edge-safe, no imports). Auditors read only. */
const FINANCE_WRITE_ROLES = new Set(["finance", "accountant", "admin", "master-admin"]);
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function financeRouteAccess(role: string | undefined, method: string): "allow" | "read_only" | "deny" {
  if (role && FINANCE_WRITE_ROLES.has(role)) return "allow";
  if (role === "auditor") return READ_METHODS.has(method.toUpperCase()) ? "allow" : "read_only";
  return "deny";
}
