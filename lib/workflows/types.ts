import { evaluateConditions, getPath, interpolate, type WorkflowCondition } from "@/lib/studio/conditions";
import type { IWorkflowStep } from "@/models/studio/Workflow";

/**
 * PLT-08 / PLT-09 (CM03 pp. 9-10, 34): Unified workflow step normalization,
 * pure condition/JSONLogic evaluation (no eval/Function), and CRM event mapping.
 */

export class WorkflowError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "WorkflowError";
  }
}

export type NormalizedStep =
  | { kind: "action"; action: string; args: Record<string, unknown> }
  | { kind: "approval"; policyKey: string; args?: Record<string, unknown> }
  | { kind: "agent"; agentId: string; args?: Record<string, unknown> }
  | { kind: "wait"; until: { event: string; match?: unknown }; timeoutMs?: number };

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function readSafePath(obj: Record<string, unknown>, pathStr: string): unknown {
  if (!pathStr) return undefined;
  const parts = pathStr.split(".").filter(Boolean);
  let cur: unknown = obj;
  for (const part of parts) {
    if (FORBIDDEN_KEYS.has(part)) return undefined;
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = Object.prototype.hasOwnProperty.call(cur, part) ? (cur as Record<string, unknown>)[part] : undefined;
  }
  return cur;
}

function evalJsonLogicNode(node: unknown, ctx: Record<string, unknown>): unknown {
  if (node === null || node === undefined || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map((item) => evalJsonLogicNode(item, ctx));

  const obj = node as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 0) return true;

  // Support implicit AND object matcher e.g. `{ "doc.status": "draft", "event.entity": "PurchaseOrder" }`
  if (
    keys.length > 1 ||
    !["var", "and", "or", "!", "==", "===", "!=", "!==", ">", ">=", "<", "<=", "in", "contains"].includes(keys[0])
  ) {
    for (const [k, expected] of Object.entries(obj)) {
      if (FORBIDDEN_KEYS.has(k)) return false;
      const actual = readSafePath(ctx, k);
      if (actual === undefined) {
        const payloadVal = readSafePath((ctx.payload as Record<string, unknown>) ?? {}, k);
        if (payloadVal !== expected) return false;
      } else if (actual !== expected) {
        return false;
      }
    }
    return true;
  }

  const op = keys[0];
  const raw = obj[op];
  const args = Array.isArray(raw) ? raw : [raw];

  if (op === "var") {
    const varPath = String(args[0] ?? "");
    const direct = readSafePath(ctx, varPath);
    if (direct !== undefined) return direct;
    // Allow shorthand e.g. `amountMinor` referencing `payload.amountMinor` or `doc.amountMinor`
    const fromPayload = readSafePath((ctx.payload as Record<string, unknown>) ?? {}, varPath);
    if (fromPayload !== undefined) return fromPayload;
    const fromDoc = readSafePath((ctx.doc as Record<string, unknown>) ?? {}, varPath);
    return fromDoc !== undefined ? fromDoc : args[1];
  }

  if (op === "and") return args.every((item) => Boolean(evalJsonLogicNode(item, ctx)));
  if (op === "or") return args.some((item) => Boolean(evalJsonLogicNode(item, ctx)));
  if (op === "!") return !Boolean(evalJsonLogicNode(args[0], ctx));

  const left = evalJsonLogicNode(args[0], ctx);
  const right = evalJsonLogicNode(args[1], ctx);

  switch (op) {
    case "==":
    case "===":
      return left === right || String(left) === String(right);
    case "!=":
    case "!==":
      return !(left === right || String(left) === String(right));
    case ">":
      return Number(left) > Number(right);
    case ">=":
      return Number(left) >= Number(right);
    case "<":
      return Number(left) < Number(right);
    case "<=":
      return Number(left) <= Number(right);
    case "in":
      return Array.isArray(right) ? right.includes(left) : String(right ?? "").includes(String(left ?? ""));
    case "contains":
      return String(left ?? "").toLowerCase().includes(String(right ?? "").toLowerCase());
    default:
      return false;
  }
}

export function evaluateJsonLogic(expr: unknown, ctx: Record<string, unknown>): boolean {
  if (expr === undefined || expr === null || expr === "") return true;
  if (typeof expr === "string") {
    const trimmed = expr.trim();
    if (!trimmed) return true;
    try {
      const parsed = JSON.parse(trimmed);
      return Boolean(evalJsonLogicNode(parsed, ctx));
    } catch {
      return false;
    }
  }
  return Boolean(evalJsonLogicNode(expr, ctx));
}

export function evaluateUnifiedConditions(
  legacyConditions: WorkflowCondition[] | undefined,
  jsonLogic: unknown,
  vars: Record<string, unknown>,
): boolean {
  if (Array.isArray(legacyConditions) && legacyConditions.length > 0) {
    // Support both `{ payload: { ... } }` dot-paths (Studio style) and bare field names (CRM rule style)
    const normalized = legacyConditions.map((c) => {
      if (getPath(vars, c.field) !== undefined) return c;
      if (!c.field.startsWith("payload.") && getPath(vars, `payload.${c.field}`) !== undefined) {
        return { ...c, field: `payload.${c.field}` };
      }
      if (!c.field.startsWith("doc.") && getPath(vars, `doc.${c.field}`) !== undefined) {
        return { ...c, field: `doc.${c.field}` };
      }
      return c;
    });
    if (!evaluateConditions(normalized, vars)) return false;
  }
  if (jsonLogic !== undefined && jsonLogic !== null && jsonLogic !== "") {
    if (!evaluateJsonLogic(jsonLogic, vars)) return false;
  }
  return true;
}

export function parseDurationMs(timeout: string | number | undefined): number | undefined {
  if (typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0) return timeout;
  if (typeof timeout !== "string" || !timeout.trim()) return undefined;
  const match = /^(\d+)\s*(ms|s|m|h|d)$/i.exec(timeout.trim());
  if (!match) return undefined;
  const n = Number(match[1]);
  switch (match[2].toLowerCase()) {
    case "ms":
      return n;
    case "s":
      return n * 1000;
    case "m":
      return n * 60_000;
    case "h":
      return n * 3_600_000;
    case "d":
      return n * 86_400_000;
    default:
      return undefined;
  }
}

export function normalizeWorkflowStep(step: IWorkflowStep): NormalizedStep {
  if (step.kind === "approval") {
    return {
      kind: "approval",
      policyKey: String(step.policyKey ?? step.params?.policyKey ?? step.args?.policyKey ?? "").trim(),
      args: step.args ?? step.params ?? {},
    };
  }
  if (step.kind === "agent") {
    return {
      kind: "agent",
      agentId: String(step.agentId ?? step.params?.agentId ?? step.args?.agentId ?? "").trim(),
      args: step.args ?? step.params ?? {},
    };
  }
  if (step.kind === "wait") {
    const until =
      typeof step.until === "string"
        ? { event: step.until }
        : step.until && typeof step.until === "object"
          ? { event: String(step.until.event ?? ""), match: step.until.match }
          : { event: String(step.params?.event ?? "") };
    return {
      kind: "wait",
      until,
      timeoutMs: parseDurationMs(step.timeout),
    };
  }

  const action = String(step.action ?? step.type ?? "log");
  const args = (step.args ?? step.params ?? {}) as Record<string, unknown>;
  if (action === "send_notification") {
    return { kind: "action", action: "notify", args };
  }
  if (action === "update_field" || action === "assign_owner" || action === "add_tag") {
    return { kind: "action", action: "set_field", args };
  }
  if (action === "send_email" || action === "send_whatsapp" || action === "send_sms") {
    return {
      kind: "action",
      action: "send_message",
      args: {
        ...args,
        channel: action === "send_email" ? "Email" : action === "send_whatsapp" ? "WhatsApp" : "SMS",
      },
    };
  }
  if (action === "trigger_approval") {
    return {
      kind: "approval",
      policyKey: String(args.policyKey ?? args.key ?? "crm.quote.approve"),
      args,
    };
  }
  return { kind: "action", action, args };
}

export function interpolateArgs(
  args: Record<string, unknown>,
  vars: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "string") {
      out[k] = interpolate(v, vars);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function canonicalCrmEventKey(entity: string, trigger: string): string {
  const cleanEntity = String(entity || "record")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_");
  const cleanTrigger = String(trigger || "record_created")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_");
  return `crm.${cleanEntity}.${cleanTrigger}`;
}

export function resolveTriggerEventKey(wf: {
  triggerType?: string;
  eventKey?: string;
  trigger?: { event?: string; cron?: string; manual?: boolean } | null;
}): string | null {
  if (wf.trigger && "event" in wf.trigger && wf.trigger.event) {
    return String(wf.trigger.event).trim();
  }
  if (wf.triggerType === "event" && wf.eventKey) {
    return String(wf.eventKey).trim();
  }
  return null;
}

export function slugifyWorkflowKey(name: string, suffix?: string): string {
  const base = String(name || "workflow")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return suffix ? `${base || "workflow"}-${suffix}` : base || "workflow";
}

