/**
 * §69.2 CMP-01: AsyncLocalStorage request-scoped tenant context for automatic Mongoose query isolation.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface TenantScopeState {
  tenantId: string;
  bypass?: boolean;
}

const tenantStore = new AsyncLocalStorage<TenantScopeState>();

/** Global platform/reference models that are intentionally not scoped to a single tenant. */
export const GLOBAL_UNSCOPED_MODELS = new Set([
  "Organization",
  "PlatformAuditLog",
  "PlatformJob",
  "PlatformSetting",
  "PlatformAlert",
  "CountryPack",
  "CountryPackRate",
  "StatementTemplate",
  "InvoiceTemplate",
  "AuditChainHead",
]);

/** Models whose read queries may fall back to platform-wide `"*"` seed rows alongside the active tenant. */
export const SHARED_PLATFORM_READ_MODELS = new Set([
  "PostingRule",
  "ModelRoute",
  "ClassificationRuleSet",
]);

export function runWithTenantContext<T>(tenantId: string, fn: () => T): T {
  if (!tenantId || !String(tenantId).trim()) {
    throw new Error("runWithTenantContext requires a non-empty tenantId.");
  }
  return tenantStore.run({ tenantId: String(tenantId), bypass: false }, fn);
}

/** Escape hatch exclusively for verified cross-tenant system/scheduler workers. */
export function runWithoutTenantContext<T>(fn: () => T): T {
  return tenantStore.run({ tenantId: "", bypass: true }, fn);
}

export function getCurrentTenantContext(): TenantScopeState | undefined {
  const ctx = tenantStore.getStore();
  if (!ctx || ctx.bypass || !ctx.tenantId) return undefined;
  return ctx;
}

