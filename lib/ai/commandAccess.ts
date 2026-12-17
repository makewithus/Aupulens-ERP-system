import Organization from "@/models/admin/Organization";
import OrganizationEntitlement from "@/models/platform/OrganizationEntitlement";
import { resolveEntitlements } from "@/lib/platform/entitlements/resolve";
import { isModuleAccessible, isSubscriptionBlocked } from "@/lib/middleware/moduleGate";
import { ErpToolError } from "./erpQuery";

/** Mirrors middleware: assigned plans are authoritative; untouched active trials
 * retain the existing selected-module policy rather than a paid-tier ceiling. */
export async function requireWorkspaceModuleAccess(moduleName: string, tenantId: string) {
  const org = await Organization.findOne({ subdomain: tenantId }).select("tier isActive subscriptionStatus trialEndDate settings.enabledModules").lean();
  if (!org || org.isActive === false) throw new ErpToolError("PERMISSION_DENIED", "This workspace is not available.", 403);
  if (isSubscriptionBlocked({ tier: org.tier, enabledModules: org.settings?.enabledModules || [], subscriptionStatus: org.subscriptionStatus, trialEndDate: org.trialEndDate?.toISOString() })) throw new ErpToolError("SUBSCRIPTION_INACTIVE", "Your workspace subscription is inactive.", 402);
  let modules: string[] | undefined;
  if (await OrganizationEntitlement.exists({ tenantId })) {
    const access = await resolveEntitlements(tenantId);
    if (access.source === "permissive_default") throw new ErpToolError("CONFIGURATION_UNAVAILABLE", "Workspace access settings are temporarily unavailable.", 503);
    modules = access.modules;
  }
  const mod = moduleName === "projects" ? "project" : moduleName;
  if (!isModuleAccessible(mod, org.tier, org.settings?.enabledModules || [], org.subscriptionStatus, modules)) throw new ErpToolError("PERMISSION_DENIED", "This module is not enabled for your workspace.", 403);
}

/** Roles allowed into a module; mirrors the existing module route role gates. */
export const moduleRoles = (moduleName: string) => {
  if (moduleName === "crm") return ["sales", "crm", "admin", "master-admin"];
  if (moduleName === "procurement") return ["procurement", "buyer", "finance", "admin", "master-admin"];
  // Session roles are module roles (User.role). Sub-roles such as project-member live in User.userRole and are
  // checked by the actions themselves; middleware admits only the "project" role to /api/projects.
  if (moduleName === "projects" || moduleName === "project") return ["project", "admin", "master-admin"];
  return [moduleName, "admin", "master-admin"];
};

/** Mirrors the existing module route role gates for confirmed native actions. */
export async function requireCommandAccess(moduleName: string, role: string, tenantId: string) {
  if (!moduleRoles(moduleName).includes(role)) throw new ErpToolError("PERMISSION_DENIED", "Your current role does not permit this action.", 403);
  await requireWorkspaceModuleAccess(moduleName, tenantId);
}
