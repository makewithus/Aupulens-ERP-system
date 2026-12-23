import type { ClientSession } from "mongoose";
import mongoose from "mongoose";
import Organization from "@/models/admin/Organization";

export type KernelModuleName =
  | "inventory"
  | "procurement"
  | "sales"
  | "hr"
  | "manufacturing"
  | "crm"
  | "projects"
  | "logistics";

/** Core engines enabled on newly created workspaces; optional modules (projects, logistics) stay opt-in per entity. */
export const NEW_COMPANY_KERNEL_SETTINGS = {
  inventory: { enabled: true },
  procurement: { enabled: true },
  sales: { enabled: true },
  hr: { enabled: true },
  manufacturing: { enabled: true },
  crm: { enabled: true },
} as const;

/**
 * Checks Stage 7 per-tenant `Organization.settings.kernel.<module>.enabled` toggle.
 * Defaults strictly to `false` when unset or when queried outside a full DB fixture.
 */
export async function isKernelModuleEnabled(
  tenantId: string,
  moduleName: KernelModuleName,
  session?: ClientSession | null,
): Promise<boolean> {
  if (!tenantId || !mongoose.models?.Organization || typeof Organization?.findOne !== "function") {
    return false;
  }
  try {
    const q = Organization.findOne({ subdomain: tenantId }).select(`settings.kernel.${moduleName}.enabled`);
    if (session && typeof (q as any).session === "function") (q as any).session(session);
    const org = await q.lean<{ settings?: { kernel?: Record<string, { enabled?: boolean } | undefined> } } | null>();
    return org?.settings?.kernel?.[moduleName]?.enabled === true;
  } catch {
    return false;
  }
}

/** Checks optional module visibility flag (`settings.modules.<module>.enabled`, default false). */
export async function isOptionalModuleEnabled(
  tenantId: string,
  moduleName: "logistics",
  session?: ClientSession | null,
): Promise<boolean> {
  if (!tenantId || !mongoose.models?.Organization || typeof Organization?.findOne !== "function") {
    return false;
  }
  try {
    const q = Organization.findOne({ subdomain: tenantId }).select(`settings.modules.${moduleName}.enabled`);
    if (session && typeof (q as any).session === "function") (q as any).session(session);
    const org = await q.lean<{ settings?: { modules?: Record<string, { enabled?: boolean } | undefined> } } | null>();
    return org?.settings?.modules?.[moduleName]?.enabled === true;
  } catch {
    return false;
  }
}

