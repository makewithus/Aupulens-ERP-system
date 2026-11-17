import type { AiToolSpec } from "@/lib/ai/claude";
import type { COMMAND_ACTIONS } from "@/lib/ai/commandActions";
import type { BrainScope } from "./routeAdapter";

/**
 * Building blocks for brain module files (lib/ai/brain/modules/*). A module file declares only reviewed tools:
 * reads delegate to existing query/search code or reviewed routes, writes to existing COMMAND_ACTIONS.
 */
export type { BrainScope };

/** "shared" = no module gate because the underlying code already scopes by role (e.g. universal search). */
export interface BrainModule {
  module: string;
  read?: Record<string, ReadTool>;
  write?: Record<string, WriteTool>;
}

export interface ReadTool { spec: AiToolSpec; run: (args: Record<string, any>, scope: BrainScope) => Promise<ReadResult | { error: string }> }
export interface WriteTool {
  spec: AiToolSpec;
  action: keyof typeof COMMAND_ACTIONS;
  /** CRM tools only: the same OR-list of permissions the CRM route passes to requireRole (lib/crm/rbac). */
  crmPermissions?: string[];
  /**
   * Property allowlist for downstream step references (e.g. {{step:N.property}}).
   * If omitted, downstream steps can only reference the primary id via {{step:N}} or {{step:N.id}}.
   */
  exportedProperties?: readonly string[];
  /**
   * Extra checks run at planning AND again just before execution (earlier-step refs resolved by then). `ask` stops:
   * at planning the user gets the question, at execution the step fails. `note` is added to the plan summary.
   */
  precheck?: (args: Record<string, any>, scope: BrainScope) => Promise<{ ask?: string; note?: string } | undefined>;
  /** Plan summary for a step that uses a record created by an earlier step (its normal preview can't run yet). */
  describeDependent?: (args: Record<string, any>, refLabel: (value: unknown) => string | undefined) => string;
  /** Confirms the persisted outcome before a step is reported as done. */
  verify: (resultRef: string, args: Record<string, any>, tenantId: string) => Promise<boolean>;
}

/**
 * Every read tool returns this shape so the planner can combine modules: each row has the record `id`, only
 * approved fields, and any field ending in `Id` (customerId, productId…) links to a record in another tool.
 */
export type ReadRow = { id: string } & Record<string, unknown>;
export interface ReadResult { entity: string; total: number; rows: ReadRow[]; truncated: boolean; sum?: number; note?: string; disclosure?: string }

export const MAX_READ_ROWS = 10;
export const readResult = (entity: string, rows: ReadRow[], total = rows.length, extra: { sum?: number } = {}): ReadResult => ({
  entity, total, rows: rows.slice(0, MAX_READ_ROWS), truncated: total > Math.min(rows.length, MAX_READ_ROWS), ...extra,
});

export const text = (description: string) => ({ type: "string", description });
export const boolean = (description: string) => ({ type: "boolean", description });
export const REF_NOTE = 'To use a record created by an earlier step of this plan, pass "{{step:N}}" (N = that step number) or "{{step:N.propertyName}}".';
export const exists = (model: any) => async (id: string, _args: unknown, tenantId: string) => Boolean(await model.exists({ _id: id, tenantId }));
export const idOf = (v: unknown) => (v ? String(v) : undefined);
export const isStepRef = (v: unknown): boolean => typeof v === "string" && /^\{\{step:\d+(\.[a-zA-Z0-9_]+)?\}\}$/.test(v.trim());
