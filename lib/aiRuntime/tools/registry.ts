import crypto from "node:crypto";
import connectDB from "@/lib/db";
import AiToolCall, { AI_TOOL_CALL_STATUS } from "@/models/ai/AiToolCall";
import { findForbiddenToolArg, validateAgentToolCall } from "@/lib/security/promptInjection";
import {
  AI_AUTONOMY_LEVEL_ORDER,
  AI_AUTONOMY_LEVEL,
  AI_TOOL_SIDE_EFFECT,
  type AiAutonomyLevel,
  type AiToolSideEffect,
} from "@/lib/constants/statuses";

/**
 * The permissioned ERP tool registry (Part 2.4) — the ONLY way AI code
 * touches data. `lib/aiRuntime/workflows/**` must never import a Mongoose
 * model directly for a write; it calls a registered tool instead (enforced
 * for real by tests/ai/aiRuntime/safety.test.ts's source-grep test).
 *
 * The tool SET is populated incrementally, per Hard Rule "map to existing
 * service functions where they exist — wrap, don't rewrite." See
 * docs/ai/FOUNDATION-plan.md and docs/ai/BRIEF-02-BATCH-A.md Part C.
 */

export class ToolNotFoundError extends Error {
  constructor(name: string) {
    super(`No AI tool registered with name "${name}"`);
    this.name = "ToolNotFoundError";
  }
}

export class ToolAutonomyExceededError extends Error {
  constructor(toolName: string, requested: AiAutonomyLevel, max: AiAutonomyLevel) {
    super(`Tool "${toolName}" requires autonomy <= ${max}, but was called at ${requested}`);
    this.name = "ToolAutonomyExceededError";
  }
}

export class ToolPermissionDeniedError extends Error {
  constructor(toolName: string, reason: string) {
    super(`Permission denied calling tool "${toolName}": ${reason}`);
    this.name = "ToolPermissionDeniedError";
  }
}

/** Thrown when a second caller hits an idempotency key that's genuinely still executing
 *  (not timed out) — a real concurrent duplicate call, distinct from a safe replay. */
export class ToolCallInProgressError extends Error {
  constructor(toolName: string, idempotencyKey: string) {
    super(`Tool "${toolName}" is already in flight for idempotency key "${idempotencyKey}"`);
    this.name = "ToolCallInProgressError";
  }
}

export interface ToolCallContext {
  tenantId: string;
  runId: string;
  requestedAutonomy: AiAutonomyLevel;
  userId?: string;
  /** Registry agent making the call (AIG-08): the tool must be on that agent's allowlist. */
  agentId?: string;
}

export interface ToolCallRecord {
  tool: string;
  /** Requested tool/alias name (equals `tool` unless invoked via an AC-UPG-007 spec alias). */
  invokedTool?: string;
  /** Canonical runtime tool name after alias resolution (AC-UPG-007). */
  canonicalTool?: string;
  args: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: string | null;
  idempotencyKey?: string;
  startedAt: Date;
  durationMs: number;
}

export interface ToolDefinition<TArgs = Record<string, unknown>, TResult = unknown> {
  name: string;
  description: string;
  sideEffect: AiToolSideEffect;
  reversible: boolean;
  /** The ceiling autonomy level a caller may invoke this tool at. */
  maxAutonomyLevel: AiAutonomyLevel;
  /** Required for draft/execute tools — used by check_permission's per-module router (A.2). */
  module?: string;
  /**
   * `"internal_state"` (docs/ai/BRIEF-05-BATCH-D.md Part 0.3) — for tools whose writes target
   * `models/ai/**` only (the AI runtime's own audit/attention/schedule substrate, never a
   * financial record). These tools still register, still audit, still take an idempotency key —
   * they skip only the financial-module RBAC check in `callTool()`, since there is no financial
   * permission to check against AI-native infrastructure. Default (omitted) is the existing
   * behaviour: a financial-module write requiring `check_permission`'s routing.
   * `tests/ai/aiRuntime/safety.test.ts` proves every `internal_state` tool's handler writes only
   * to a model whose name starts with `Ai` — the exact, unbroken naming convention every model
   * under `models/ai/**` already follows.
   */
  category?: "internal_state";
  handler: (args: TArgs, ctx: ToolCallContext) => Promise<TResult>;
}

const registry = new Map<string, ToolDefinition<any, any>>();
const toolAliases = new Map<string, string>([
  // AC-UPG-007 / PRD §60.3 spec names -> canonical runtime tools (dual-logged on audit)
  ["bill.draft", "draft_bill"],
  ["journal.propose", "draft_journal"],
  ["journal.draft", "draft_journal"],
  ["journal.post", "post_journal"],
  ["account.assign", "set_draft_account"],
  ["bank.match", "reconcile_transaction"],
  ["bank.reconcile", "reconcile_transaction"],
  ["evidence.link", "link_evidence"],
  ["task.create", "create_task"],
  ["invoice.get", "get_invoice"],
  ["vendor.get", "get_vendor"],
  ["ledger.read", "get_ledger"],
  ["coa.read", "get_chart_of_accounts"],
  ["period.status", "get_period_status"],
  ["period.readiness", "calculate_close_readiness"],
  ["statement.get", "get_statement"],
  ["statement.drill", "drill_into_account"],
  ["receivables.allocate", "draft_receipt_allocation"],
  ["receivables.remind", "draft_communication"],
  ["receivables.hold", "open_dispute"],
]);

/** In-memory fast path in front of the persistent store — avoids a DB round-trip for a
 *  same-process repeat call. The persistent AiToolCall store (A.3) is the real cross-instance
 *  guarantee; this is purely a performance shortcut on top of it. */
const idempotencyCache = new Map<string, unknown>();

/** How long an `in_flight` row is trusted before being treated as abandoned and retried. */
const IN_FLIGHT_TIMEOUT_MS = 60_000;

export function registerToolAlias(alias: string, canonicalName: string): void {
  toolAliases.set(alias, canonicalName);
}

export function resolveToolName(name: string): { invokedTool: string; canonicalTool: string } {
  return { invokedTool: name, canonicalTool: toolAliases.get(name) ?? name };
}

export function listToolAliases(): Record<string, string> {
  return Object.fromEntries(toolAliases.entries());
}

export function registerTool<TArgs = Record<string, unknown>, TResult = unknown>(
  def: ToolDefinition<TArgs, TResult>,
): void {
  registry.set(def.name, def);
}

export function getTool(name: string): ToolDefinition | undefined {
  return registry.get(name) ?? registry.get(toolAliases.get(name) ?? "");
}

export function listTools(): ToolDefinition[] {
  return Array.from(registry.values());
}

function autonomyRank(level: AiAutonomyLevel): number {
  if (level === AI_AUTONOMY_LEVEL.NEVER_AUTONOMOUS) return Number.POSITIVE_INFINITY;
  const idx = AI_AUTONOMY_LEVEL_ORDER.indexOf(level);
  return idx < 0 ? Number.POSITIVE_INFINITY : idx;
}

function hashArgs(args: Record<string, unknown>): string {
  return crypto.createHash("sha256").update(JSON.stringify(args)).digest("hex");
}

const isWriteEffect = (sideEffect: AiToolSideEffect): boolean =>
  sideEffect === AI_TOOL_SIDE_EFFECT.DRAFT || sideEffect === AI_TOOL_SIDE_EFFECT.EXECUTE;

/** Persistent idempotency lock+execute for write-type tools (A.3). Returns the tool result,
 *  either freshly computed or replayed from a prior `succeeded` row. */
async function callWithPersistentIdempotency<TResult>(
  tool: ToolDefinition,
  args: Record<string, unknown>,
  ctx: ToolCallContext,
  idempotencyKey: string,
  invokedTool: string,
): Promise<TResult> {
  await connectDB();
  const argsHash = hashArgs(args);

  let lockRow;
  try {
    lockRow = await AiToolCall.create({
      tenantId: ctx.tenantId,
      runId: ctx.runId,
      toolName: tool.name,
      invokedTool,
      canonicalTool: tool.name,
      idempotencyKey,
      argsHash,
      status: AI_TOOL_CALL_STATUS.IN_FLIGHT,
    });
  } catch (err: unknown) {
    const isDuplicateKey = (err as { code?: number })?.code === 11000;
    if (!isDuplicateKey) throw err;

    const existing = await AiToolCall.findOne({ tenantId: ctx.tenantId, toolName: tool.name, idempotencyKey });
    if (existing?.status === AI_TOOL_CALL_STATUS.SUCCEEDED) {
      idempotencyCache.set(`${tool.name}::${idempotencyKey}`, existing.result);
      return existing.result as TResult;
    }
    if (existing?.status === AI_TOOL_CALL_STATUS.FAILED) {
      // Allow one retry: reclaim the row.
      existing.status = AI_TOOL_CALL_STATUS.IN_FLIGHT;
      existing.argsHash = argsHash;
      await existing.save();
      lockRow = existing;
    } else if (existing) {
      const ageMs = Date.now() - existing.createdAt.getTime();
      if (ageMs > IN_FLIGHT_TIMEOUT_MS) {
        existing.status = AI_TOOL_CALL_STATUS.IN_FLIGHT;
        existing.createdAt = new Date();
        await existing.save();
        lockRow = existing;
      } else {
        throw new ToolCallInProgressError(tool.name, idempotencyKey);
      }
    } else {
      throw err;
    }
  }

  try {
    const result = await tool.handler(args, ctx);
    lockRow.status = AI_TOOL_CALL_STATUS.SUCCEEDED;
    lockRow.result = (result as unknown as Record<string, unknown>) ?? null;
    lockRow.completedAt = new Date();
    await lockRow.save();
    idempotencyCache.set(`${tool.name}::${idempotencyKey}`, result);
    return result as TResult;
  } catch (err: unknown) {
    lockRow.status = AI_TOOL_CALL_STATUS.FAILED;
    lockRow.error = err instanceof Error ? err.message : String(err);
    lockRow.completedAt = new Date();
    await lockRow.save().catch(() => undefined);
    throw err;
  }
}

export async function callTool<TResult = unknown>(
  toolName: string,
  args: Record<string, unknown>,
  ctx: ToolCallContext,
  opts?: { idempotencyKey?: string },
): Promise<{ result: TResult; record: ToolCallRecord }> {
  const startedAt = new Date();
  const { invokedTool, canonicalTool } = resolveToolName(toolName);
  const tool = registry.get(canonicalTool);

  if (!tool) {
    throw new ToolNotFoundError(toolName);
  }

  // The run's tenant is the only tenant. A tool never runs without one, or with arguments naming another.
  if (!ctx.tenantId || (args.tenantId !== undefined && args.tenantId !== ctx.tenantId)) {
    throw new ToolPermissionDeniedError(tool.name, "tenant mismatch");
  }

  // AIG-08: injected control keys never reach a handler; an agent may call only its allowlisted tools.
  const forbiddenKey = findForbiddenToolArg(args);
  if (forbiddenKey) {
    throw new ToolPermissionDeniedError(tool.name, `INJECTED_ARGUMENT_BLOCKED (${forbiddenKey})`);
  }
  if (ctx.agentId) {
    // shortcut: workflow runs (AI-xx) carry no agentId yet, so only agent-tagged calls hit the allowlist; set it in the executor once allowlists name canonical tools.
    const check = await validateAgentToolCall({
      agentId: ctx.agentId,
      toolName: invokedTool,
      toolAliases: [canonicalTool],
      tenantId: ctx.tenantId,
      args,
      recordAuditOnBlock: true,
    });
    if (check.allowed === false) throw new ToolPermissionDeniedError(tool.name, `${check.code}: ${check.reason}`);
  }

  if (autonomyRank(ctx.requestedAutonomy) > autonomyRank(tool.maxAutonomyLevel)) {
    throw new ToolAutonomyExceededError(tool.name, ctx.requestedAutonomy, tool.maxAutonomyLevel);
  }

  if (isWriteEffect(tool.sideEffect) && tool.category !== "internal_state") {
    // Structural enforcement (Hard Rule 4): every draft/execute tool call is permission-
    // checked here, inside callTool() itself — not left to each workflow to remember to
    // call check_permission first. A tool with no declared `module` fails closed.
    // `internal_state` tools (docs/ai/BRIEF-05-BATCH-D.md Part 0.3) skip this — there is no
    // financial-module permission to check against a write that only ever targets
    // `models/ai/**`, and `tests/ai/aiRuntime/safety.test.ts` proves that structurally.
    const { routePermissionCheck } = await import("@/lib/aiRuntime/tools/rbacRouter");
    const permission = await routePermissionCheck(ctx.tenantId, ctx.userId, tool.module ?? "", tool.name);
    if (!permission.allowed) {
      throw new ToolPermissionDeniedError(tool.name, permission.reason);
    }
  }

  const cacheKey = opts?.idempotencyKey ? `${tool.name}::${opts.idempotencyKey}` : undefined;
  if (cacheKey && idempotencyCache.has(cacheKey)) {
    const cached = idempotencyCache.get(cacheKey) as TResult;
    return {
      result: cached,
      record: {
        tool: tool.name,
        invokedTool,
        canonicalTool: tool.name,
        args,
        result: cached as Record<string, unknown>,
        error: null,
        idempotencyKey: opts?.idempotencyKey,
        startedAt,
        durationMs: 0,
      },
    };
  }

  try {
    const result =
      opts?.idempotencyKey && isWriteEffect(tool.sideEffect)
        ? await callWithPersistentIdempotency<TResult>(tool, args, ctx, opts.idempotencyKey, invokedTool)
        : await tool.handler(args, ctx);

    return {
      result,
      record: {
        tool: tool.name,
        invokedTool,
        canonicalTool: tool.name,
        args,
        result: (result as unknown as Record<string, unknown>) ?? null,
        error: null,
        idempotencyKey: opts?.idempotencyKey,
        startedAt,
        durationMs: Date.now() - startedAt.getTime(),
      },
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const record: ToolCallRecord = {
      tool: tool.name,
      invokedTool,
      canonicalTool: tool.name,
      args,
      result: null,
      error: message,
      idempotencyKey: opts?.idempotencyKey,
      startedAt,
      durationMs: Date.now() - startedAt.getTime(),
    };
    (err as { toolCallRecord?: ToolCallRecord }).toolCallRecord = record;
    throw err;
  }
}

/** Test-only escape hatch — never call from workflow code. */
export function __clearRegistryForTests(): void {
  registry.clear();
  idempotencyCache.clear();
}
