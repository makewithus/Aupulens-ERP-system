import { COMMAND_ACTIONS, AI_REFUSED_ACTIONS } from "@/lib/ai/commandActions";
import type { AiToolSpec } from "@/lib/ai/claude";
import { moduleRoles, requireCommandAccess, requireWorkspaceModuleAccess } from "@/lib/ai/commandAccess";
import { ErpToolError } from "@/lib/ai/erpQuery";
import { resolveEntitlements } from "@/lib/platform/entitlements/resolve";
import { requireRole } from "@/lib/crm/rbac";
import mongoose from "mongoose";
import User from "@/models/auth/User";
import CrmAuditLog from "@/models/crm/CrmAuditLog";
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
import { aupulens } from "./modules/aupulens";

/**
 * The AI brain's capability catalogue: the ONLY tools the model is offered. Each ERP module registers its reviewed
 * read and write tools in its own file under ./modules and is listed here; nothing else is reachable. Hard deletes,
 * role changes, posting journals and payments are absent until a module file adds them after review (finance registers
 * `create_journal_entry`, which only saves a DRAFT journal).
 */
export type { BrainScope, WriteTool };

const BRAIN_MODULES: BrainModule[] = [shared, aupulens, sales, crm, inventory, finance, hr, projects, manufacturing, admin];

export const READ_TOOLS: Record<string, ReadTool> = {};
export const WRITE_TOOLS: Record<string, WriteTool> = {};
const TOOL_MODULE: Record<string, string> = {};

for (const m of BRAIN_MODULES) {
  for (const [kind, tools] of [["read", m.read], ["write", m.write]] as const) {
    for (const [name, tool] of Object.entries(tools ?? {})) {
      if (TOOL_MODULE[name] || tool.spec.name !== name) throw new Error(`[ai-brain] duplicate or misnamed tool: ${name}`);
      // A write runs an existing action, so it must sit in that action's own module (same permission gate).
      if (kind === "write" && COMMAND_ACTIONS[(tool as WriteTool).action]?.module !== m.module) throw new Error(`[ai-brain] ${name} is registered outside its action's module`);
      if (kind === "write" && AI_REFUSED_ACTIONS.has((tool as WriteTool).action)) throw new Error(`[ai-brain] ${name} runs an action excluded from the AI`);
      TOOL_MODULE[name] = m.module;
      if (kind === "read") READ_TOOLS[name] = tool as ReadTool;
      else WRITE_TOOLS[name] = tool as WriteTool;
    }
  }
}

export const toolModule = (name: string): string | undefined => TOOL_MODULE[name];

/** Modules this user's role can enter and their workspace has enabled. Cross-module tools (PLT-11) filter their rows by it. */
export async function accessibleModules(scope: BrainScope): Promise<Set<string>> {
  const allowed = new Set<string>();
  const candidates = [...new Set(BRAIN_MODULES.map((m) => m.module))].filter((m) => m !== "shared" && moduleRoles(m).includes(scope.role));
  await Promise.all(candidates.map(async (m) => {
    try {
      await requireWorkspaceModuleAccess(m, scope.tenantId);
      allowed.add(m);
    } catch (error) {
      if (!(error instanceof ErpToolError)) throw error;
    }
  }));
  return allowed;
}

/** Tools this user may use: modules their role can enter and their workspace has enabled. Others are never offered. */
export async function toolSpecsFor(scope: BrainScope): Promise<AiToolSpec[]> {
  const allowed = await accessibleModules(scope);
  allowed.add("shared");
  return [...Object.values(READ_TOOLS), ...Object.values(WRITE_TOOLS)].filter((t) => allowed.has(TOOL_MODULE[t.spec.name])).map((t) => t.spec);
}

/**
 * Server-side gate for one tool call: the module gate, plus for CRM writes the same permission check the CRM screen
 * applies. Used for reads, at plan time and again at execution, because the model may name a tool it wasn't offered.
 */
export async function requireToolAccess(name: string, scope: BrainScope) {
  if (!scope.tenantId) throw new ErpToolError("PERMISSION_DENIED", "Workspace is required.", 403);
  const toolMod = TOOL_MODULE[name];
  if (!toolMod) throw new ErpToolError("PERMISSION_DENIED", "This action isn't available to the assistant.", 403);
  if (toolMod !== "shared") await requireCommandAccess(toolMod, scope.role, scope.tenantId);
  const perms = WRITE_TOOLS[name]?.crmPermissions;
  if (perms) {
    const user = await User.findOne({ _id: scope.userId, tenantId: scope.tenantId }).select("permissions").lean<{ permissions?: string[] }>();
    if (requireRole({ user: { role: scope.role, permissions: user?.permissions ?? [] } }, perms)) throw new ErpToolError("PERMISSION_DENIED", "Your CRM permissions don't allow this action.", 403);
  }
}

/** Modules whose Brain reads are audited: personal (HR, Admin users/activity) and financial data. */
const AUDITED_READ_MODULES = new Set(["finance", "hr", "admin"]);

export async function runReadTool(name: string, args: Record<string, unknown>, scope: BrainScope) {
  await requireToolAccess(name, scope);
  const result = await READ_TOOLS[name].run(args, scope);
  if (AUDITED_READ_MODULES.has(toolModule(name) ?? "")) await auditRead(name, args, result, scope);
  return result;
}

/**
 * Who ran which lookup, on which record type, and how many rows came back; the record id when exactly one was
 * returned. Never the filter values or any returned data (names, amounts, balances). A failed audit write never
 * blocks the read.
 */
async function auditRead(name: string, args: Record<string, unknown>, result: unknown, scope: BrainScope) {
  const r = result as { entity?: string; total?: number; rows?: { id?: string }[] } | undefined;
  const rows = Array.isArray(r?.rows) ? r.rows : [];
  const single = rows.length === 1 && mongoose.isValidObjectId(String(rows[0]?.id)) ? String(rows[0].id) : undefined;
  try {
    await CrmAuditLog.create({
      tenantId: scope.tenantId, user_id: scope.userId, action: "view", record_type: "BrainRead", record_id: single ?? scope.userId, field_name: name,
      new_value: `${typeof args.entity === "string" ? args.entity : r?.entity ?? name}; ${typeof args.operation === "string" ? args.operation : "list"}; ${typeof r?.total === "number" ? r.total : rows.length} record(s)`,
    });
  } catch (error) {
    console.error("[ai-brain] read audit failed", { tool: name, errorType: (error as Error)?.name });
  }
}

// AI Brain: active by default for all workspaces, subject to plan,
// module entitlements, RBAC, and available AI credit limits.
//
// Previous implementation (preserved for future reference):
// AI Brain availability was controlled by AI_BRAIN_ENABLED and featureFlags.ai_brain:
// export async function isBrainEnabled(tenantId: string): Promise<boolean> {
//   if (process.env.AI_BRAIN_ENABLED !== "true") return false;
//   try {
//     return (await resolveEntitlements(tenantId)).featureFlags?.ai_brain === true;
//   } catch {
//     return false; // fail closed
//   }
// }
// The old environment-based gate is intentionally commented out.
// It is not part of the current runtime availability logic.
//
// Current architecture: shared AI Brain is available automatically
// across Aupulens organisations and workspaces.
export async function isBrainEnabled(tenantId: string): Promise<boolean> {
  if (!tenantId) return false;

  try {
    const entitlements = await resolveEntitlements(tenantId);
    // Intentional negative isolation: if workspace explicitly opts out via ai_brain: false (e.g. qa-isolated-target)
    if (entitlements.featureFlags?.ai_brain === false) {
      return false;
    }
    // Shared Brain is active by default for all workspaces
    return true;
  } catch (error) {
    // If entitlements cannot be resolved, do not block the AI Brain (fail open for UI availability;
    // all module permissions, subscription gates, and credit deductions still fail closed server-side)
    return true;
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
