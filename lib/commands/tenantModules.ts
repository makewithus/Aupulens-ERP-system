import Organization from "@/models/admin/Organization";

/**
 * Resolves opted-in Stage 7 kernel/module flags for Describe & Approve so unmigrated tenants
 * and default tests see only launch Finance/Ask/Admin commands while kernel-enabled tenants
 * unlock cross-module commands cleanly.
 */
export async function resolveEnabledCommandModules(tenantId: string): Promise<string[] | undefined> {
  const org = await Organization.findOne({ subdomain: tenantId })
    .select("settings.kernel settings.modules")
    .lean<{
      settings?: {
        kernel?: Record<string, { enabled?: boolean } | undefined>;
        modules?: Record<string, { enabled?: boolean } | undefined>;
      };
    } | null>();
  if (!org?.settings) return undefined;

  const kernel = org.settings.kernel ?? {};
  const modules = org.settings.modules ?? {};
  const stage7: string[] = [];
  for (const key of ["sales", "procurement", "inventory", "manufacturing", "hr", "crm", "projects", "project"] as const) {
    if (kernel[key]?.enabled) {
      stage7.push(key === "project" ? "projects" : key);
    }
  }
  if (modules.logistics?.enabled || kernel.logistics?.enabled) {
    stage7.push("logistics");
  }
  if (stage7.length === 0) return undefined;
  return ["finance", "admin", ...new Set(stage7)];
}


/** The actor with the tenant's enabled modules attached (resolved here when the caller did not pass them). */
export async function withEnabledModules<T extends { enabledModules?: string[] }>(tenantId: string, actor: T): Promise<T> {
  return actor.enabledModules ? actor : { ...actor, enabledModules: await resolveEnabledCommandModules(tenantId) };
}
