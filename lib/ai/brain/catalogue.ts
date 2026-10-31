import { COMMAND_ACTIONS } from "@/lib/ai/commandActions";
import type { AiToolSpec } from "@/lib/ai/claude";
import { moduleRoles, requireCommandAccess, requireWorkspaceModuleAccess } from "@/lib/ai/commandAccess";
import { ErpToolError } from "@/lib/ai/erpQuery";
import { resolveEntitlements } from "@/lib/platform/entitlements/resolve";
import { requireRole } from "@/lib/crm/rbac";
import User from "@/models/auth/User";
import type { BrainModule, BrainScope, ReadTool, WriteTool } from "./tools";
import { shared } from "./modules/shared";
import { sales } from "./modules/sales";
import { crm } from "./modules/crm";
import { inventory } from "./modules/inventory";
import { finance } from "./modules/finance";
import { hr } from "./modules/hr";
import { projects } from "./modules/projects";
import { manufacturing } from "./modules/manufacturing";
import { admin } from "./modules/admin";

/**
 * The AI brain's capability catalogue: the ONLY tools the model is offered. Each ERP module registers its reviewed
 * read and write tools in its own file under ./modules and is listed here; nothing else is reachable. Deletes, role
 * changes, journals, payments… are absent until a module file adds them after review.
 */
export type { BrainScope, WriteTool };

const BRAIN_MODULES: BrainModule[] = [shared, sales, crm, inventory, finance, hr, projects, manufacturing, admin];

export const READ_TOOLS: Record<string, ReadTool> = {};
export const WRITE_TOOLS: Record<string, WriteTool> = {};
const TOOL_MODULE: Record<string, string> = {};

for (const m of BRAIN_MODULES) {
  for (const [kind, tools] of [["read", m.read], ["write", m.write]] as const) {
    for (const [name, tool] of Object.entries(tools ?? {})) {
      if (TOOL_MODULE[name] || tool.spec.name !== name) throw new Error(`[ai-brain] duplicate or misnamed tool: ${name}`);
      // A write runs an existing action, so it must sit in that action's own module (same permission gate).
      if (kind === "write" && COMMAND_ACTIONS[(tool as WriteTool).action]?.module !== m.module) throw new Error(`[ai-brain] ${name} is registered outside its action's module`);
      TOOL_MODULE[name] = m.module;
      if (kind === "read") READ_TOOLS[name] = tool as ReadTool;
      else WRITE_TOOLS[name] = tool as WriteTool;
    }
  }
}

export const toolModule = (name: string): string | undefined => TOOL_MODULE[name];

/** Tools this user may use: modules their role can enter and their workspace has enabled. Others are never offered. */
export async function toolSpecsFor(scope: BrainScope): Promise<AiToolSpec[]> {
  const allowed = new Set(["shared"]);
  const candidates = [...new Set(BRAIN_MODULES.map((m) => m.module))].filter((m) => m !== "shared" && moduleRoles(m).includes(scope.role));
  await Promise.all(candidates.map(async (m) => {
    try {
      await requireWorkspaceModuleAccess(m, scope.tenantId);
      allowed.add(m);
    } catch (error) {
      if (!(error instanceof ErpToolError)) throw error;
    }
  }));
  return [...Object.values(READ_TOOLS), ...Object.values(WRITE_TOOLS)].filter((t) => allowed.has(TOOL_MODULE[t.spec.name])).map((t) => t.spec);
}

/**
 * Server-side gate for one tool call: the module gate, plus for CRM writes the same permission check the CRM screen
 * applies. Used for reads, at plan time and again at execution, because the model may name a tool it wasn't offered.
 */
export async function requireToolAccess(name: string, scope: BrainScope) {
  const module = TOOL_MODULE[name];
  if (!module) throw new ErpToolError("PERMISSION_DENIED", "This action isn't available to the assistant.", 403);
  if (module !== "shared") await requireCommandAccess(module, scope.role, scope.tenantId);
  const perms = WRITE_TOOLS[name]?.crmPermissions;
  if (perms) {
    const user = await User.findOne({ _id: scope.userId, tenantId: scope.tenantId }).select("permissions").lean<{ permissions?: string[] }>();
    if (requireRole({ user: { role: scope.role, permissions: user?.permissions ?? [] } }, perms)) throw new ErpToolError("PERMISSION_DENIED", "Your CRM permissions don't allow this action.", 403);
  }
}

export async function runReadTool(name: string, args: Record<string, unknown>, scope: BrainScope) {
  await requireToolAccess(name, scope);
  return READ_TOOLS[name].run(args, scope);
}

/** Both switches must be on: the environment kill switch and the tenant's existing plan feature flag. */
export async function isBrainEnabled(tenantId: string): Promise<boolean> {
  if (process.env.AI_BRAIN_ENABLED !== "true") return false;
  try {
    return (await resolveEntitlements(tenantId)).featureFlags?.ai_brain === true;
  } catch {
    return false; // fail closed
  }
}

/**
 * Keep only the arguments a tool's schema declares (recursing into objects and arrays of objects). Protected
 * fields such as tenantId, owner or role can therefore never reach an action, whatever the model sends.
 */
export function allowlistArgs(value: unknown, schema: any): any {
  if (schema?.type === "object" && value && typeof value === "object" && !Array.isArray(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if ((value as any)[key] !== undefined) out[key] = allowlistArgs((value as any)[key], sub);
    }
    return out;
  }
  if (schema?.type === "array" && Array.isArray(value)) return value.slice(0, 50).map((v) => allowlistArgs(v, schema.items));
  if (schema?.type === "string") return typeof value === "string" ? value.slice(0, 500) : String(value ?? "");
  if (schema?.type === "number") return Number(value);
  if (schema?.type === "boolean") return value === true || value === "true";
  return undefined;
}
