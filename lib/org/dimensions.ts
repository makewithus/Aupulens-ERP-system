import mongoose from "mongoose";
import OrgUnit, { type OrgLevel } from "@/models/admin/OrgUnit";
import Dimension, { type DimensionKind } from "@/models/finance/Dimension";
import DimensionRule from "@/models/finance/DimensionRule";
import { evaluateCondition } from "@/lib/accounting/ruleEvaluator";
import { validateGstin } from "@/lib/sales/gstinLookup";

/**
 * PLT-04 (CM03 pp. 7, 33): Org unit GSTIN inheritance, dimension links, and `dimension_rules` evaluator.
 * Pure condition evaluation never uses eval/Function.
 */

export type DocumentDimensions = Partial<Record<DimensionKind, string>>;

export class DimensionError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "DimensionError";
  }
}

const ORG_LEVEL_TO_DIM_KIND: Partial<Record<OrgLevel, DimensionKind>> = {
  Company: "branch",
  Registration: "branch",
  Branch: "branch",
  Office: "branch",
  Warehouse: "warehouse",
  Department: "department",
  CostCentre: "costCentre",
};

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function readPath(obj: Record<string, unknown>, pathStr: string): unknown {
  const parts = pathStr.split(".").filter(Boolean);
  let cur: unknown = obj;
  for (const p of parts) {
    if (FORBIDDEN_KEYS.has(p)) return undefined;
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = Object.prototype.hasOwnProperty.call(cur, p) ? (cur as Record<string, unknown>)[p] : undefined;
  }
  return cur;
}

/**
 * Evaluates a DimensionRule `when` predicate safely:
 *  - undefined / null / "" -> true
 *  - string expression -> sandboxed `evaluateCondition` from `ruleEvaluator.ts`
 *  - structured JSONLogic / object matcher -> `{ "==": [{ "var": "a.b" }, val] }`, `{ "in": [...] }`, `{ "and": [...] }`, `{ "or": [...] }`, or `{ field: exactVal }`
 */
export function evaluateDimensionWhen(when: unknown, context: Record<string, unknown>): boolean {
  if (when === undefined || when === null || when === "") return true;
  if (typeof when === "string") {
    return evaluateCondition(when, { payload: context });
  }
  if (typeof when !== "object" || Array.isArray(when)) return false;

  const obj = when as Record<string, unknown>;
  const evalArg = (v: unknown): unknown => {
    if (v && typeof v === "object" && !Array.isArray(v) && "var" in (v as any)) {
      return readPath(context, String((v as any).var));
    }
    return v;
  };

  if ("and" in obj && Array.isArray(obj.and)) {
    return obj.and.every((sub) => evaluateDimensionWhen(sub, context));
  }
  if ("or" in obj && Array.isArray(obj.or)) {
    return obj.or.some((sub) => evaluateDimensionWhen(sub, context));
  }
  if ("!" in obj) {
    return !evaluateDimensionWhen(obj["!"], context);
  }
  if ("==" in obj && Array.isArray(obj["=="])) {
    return evalArg(obj["=="][0]) === evalArg(obj["=="][1]);
  }
  if ("!=" in obj && Array.isArray(obj["!="])) {
    return evalArg(obj["!="][0]) !== evalArg(obj["!="][1]);
  }
  if ("in" in obj && Array.isArray(obj.in)) {
    const needle = evalArg(obj.in[0]);
    const haystack = evalArg(obj.in[1]);
    return Array.isArray(haystack) ? haystack.includes(needle) : false;
  }

  for (const [key, expected] of Object.entries(obj)) {
    if (FORBIDDEN_KEYS.has(key)) return false;
    if (readPath(context, key) !== expected) return false;
  }
  return true;
}

/**
 * Walks an OrgUnit and its ancestors (`path` + self) nearest-first to resolve the effective GSTIN & stateCode.
 */
export async function resolveEffectiveGstin(
  tenantId: string,
  orgUnitId: string,
): Promise<{ gstin: string; stateCode: string; orgUnitId: string; level: string } | null> {
  if (!mongoose.Types.ObjectId.isValid(orgUnitId)) return null;
  const node = await OrgUnit.findOne({ _id: orgUnitId, tenantId }).lean<Record<string, any>>();
  if (!node) return null;

  const chainIds = [...(node.path ?? []), node._id];
  const nodes = await OrgUnit.find({ tenantId, _id: { $in: chainIds } }).lean<Array<Record<string, any>>>();
  const byId = new Map(nodes.map((n) => [String(n._id), n]));

  // Walk leaf -> root so nearest Registration / Branch overrides parent Company registration.
  for (let i = chainIds.length - 1; i >= 0; i--) {
    const cur = byId.get(String(chainIds[i]));
    if (cur?.gstin) {
      const check = validateGstin(String(cur.gstin));
      const gstin = check.ok ? check.gstin : String(cur.gstin).toUpperCase();
      return {
        gstin,
        stateCode: String(cur.stateCode || gstin.slice(0, 2)),
        orgUnitId: String(cur._id),
        level: String(cur.level),
      };
    }
  }
  return null;
}

/**
 * Ensures an OrgUnit has an associated finance `Dimension` record and returns its id + code.
 */
export async function syncOrgUnitDimension(
  tenantId: string,
  orgUnitId: string,
): Promise<{ dimensionId: string; kind: DimensionKind; code: string }> {
  if (!mongoose.Types.ObjectId.isValid(orgUnitId)) {
    throw new DimensionError("ORG_UNIT_NOT_FOUND", 404, `Invalid orgUnitId "${orgUnitId}".`);
  }
  const unit = await OrgUnit.findOne({ _id: orgUnitId, tenantId }).lean<Record<string, any>>();
  if (!unit) {
    throw new DimensionError("ORG_UNIT_NOT_FOUND", 404, `OrgUnit "${orgUnitId}" not found.`);
  }

  const kind: DimensionKind = ORG_LEVEL_TO_DIM_KIND[unit.level as OrgLevel] ?? "branch";
  const code = String(unit.code || `${kind.toUpperCase()}-${String(unit._id).slice(-6)}`).trim().toUpperCase();

  const dim = await Dimension.findOneAndUpdate(
    { tenantId, kind, code },
    { $set: { name: unit.name, orgUnitId: unit._id, active: unit.active !== false } },
    { upsert: true, new: true, runValidators: true },
  ).lean();

  await OrgUnit.updateOne({ _id: unit._id, tenantId }, { $set: { dimensionId: dim!._id } });

  return { dimensionId: String(dim!._id), kind, code: dim!.code };
}

/**
 * Resolves document/line accounting dimensions in CM03 p. 7 precedence:
 *  1) `explicitDims` supplied on doc/line
 *  2) `OrgUnit` tree walk (`dimensionId` / linked node dimension codes from leaf -> root)
 *  3) Active `dimension_rules` (`eventType` or `*`, priority DESC)
 */
export async function resolveDocumentDimensions(input: {
  tenantId: string;
  eventType?: string;
  orgUnitId?: string;
  doc?: Record<string, unknown>;
  explicitDims?: DocumentDimensions;
}): Promise<{ dims: DocumentDimensions; sources: Record<string, "explicit" | "org_unit" | "rule"> }> {
  const { tenantId, eventType = "*", orgUnitId, doc = {}, explicitDims = {} } = input;
  const dims: DocumentDimensions = {};
  const sources: Record<string, "explicit" | "org_unit" | "rule"> = {};

  for (const k of ["branch", "department", "costCentre", "project", "warehouse"] as const) {
    const val = explicitDims[k];
    if (typeof val === "string" && val.trim()) {
      dims[k] = val.trim();
      sources[k] = "explicit";
    }
  }

  if (orgUnitId && mongoose.Types.ObjectId.isValid(orgUnitId)) {
    const node = await OrgUnit.findOne({ _id: orgUnitId, tenantId }).lean<Record<string, any>>();
    if (node) {
      const chainIds = [...(node.path ?? []), node._id];
      const chainNodes = await OrgUnit.find({ tenantId, _id: { $in: chainIds } }).lean<Array<Record<string, any>>>();
      const dimIds = chainNodes.map((n) => n.dimensionId).filter(Boolean);
      const linkedDims = dimIds.length > 0 ? await Dimension.find({ tenantId, _id: { $in: dimIds }, active: true }).lean() : [];
      const dimById = new Map(linkedDims.map((d) => [String(d._id), d]));
      const nodeById = new Map(chainNodes.map((n) => [String(n._id), n]));

      for (let i = chainIds.length - 1; i >= 0; i--) {
        const cur = nodeById.get(String(chainIds[i]));
        if (!cur || cur.active === false) continue;

        const linked = cur.dimensionId ? dimById.get(String(cur.dimensionId)) : undefined;
        const kind = linked?.kind ?? ORG_LEVEL_TO_DIM_KIND[cur.level as OrgLevel];
        const value = linked?.code ?? cur.code ?? (kind ? cur.name : undefined);
        if (kind && value && !dims[kind]) {
          dims[kind] = String(value);
          sources[kind] = "org_unit";
        }
      }
    }
  }

  const rules = await DimensionRule.find({
    tenantId,
    active: true,
    eventType: { $in: [eventType, "*"] },
  })
    .sort({ priority: -1, _id: 1 })
    .lean();

  const evalContext: Record<string, unknown> = {
    ...doc,
    doc,
    eventType,
    dims,
  };

  for (const r of rules) {
    if (!evaluateDimensionWhen(r.when, evalContext)) continue;
    for (const k of ["branch", "department", "costCentre", "project", "warehouse"] as const) {
      const v = r.set?.[k];
      if (v && !dims[k]) {
        dims[k] = String(v);
        sources[k] = "rule";
      }
    }
  }

  return { dims, sources };
}

