import type { Mongoose } from "mongoose";
import {
  getCurrentTenantContext,
  GLOBAL_UNSCOPED_MODELS,
  SHARED_PLATFORM_READ_MODELS,
} from "./tenantContext";

/**
 * A record never changes workspace. Installed once from lib/db.ts on the shared Mongoose prototypes rather than as a
 * mongoose.plugin(): a plugin only reaches models compiled after it, and routes import models before lib/db, so it would
 * silently miss some. Every database call goes through connectDB, so this always loads.
 *
 * It rejects and never edits the request. It runs before pre-hooks. Models without a tenantId path are skipped, and there
 * is no bypass: repeating the filter's tenant is allowed, which is what every legitimate write does. Only global catalog
 * rows may be upserted with no tenant, and that exception still refuses any change to a tenant.
 *
 * It does not replace tenant filters: it stops a record changing owner, not a query reading the wrong workspace.
 * shortcut: native db.collection() calls and create()/insertMany() are not covered; add a check here if a native write
 * ever touches tenantId. tests/ai/tenantScopeScan.test.ts covers filters; body spreads are reviewed at each route.
 */
export class TenantOwnershipError extends Error {
  status = 400;
  constructor(modelName: string, reason: string) {
    super(`Refused to change tenant ownership of ${modelName}: ${reason}`);
    this.name = "TenantOwnershipError";
  }
}

const DEFAULT_ALIASES = ["default", "default-tenant"];
const isTenantPath = (path: string) => path === "tenantId" || path.startsWith("tenantId.");
const tenantPaths = (paths: Record<string, unknown> | null | undefined) => Object.keys(paths ?? {}).filter(isTenantPath);

/** The tenant values a filter pins the record to; empty when it doesn't prove a tenant. */
function filterTenants(filter: any): string[] {
  const value = filter?.tenantId;
  if (typeof value === "string") return [value];
  if (value && typeof value === "object") {
    if (typeof value.$eq === "string") return [value.$eq];
    if (Array.isArray(value.$in)) return value.$in.map(String);
  }
  return Array.isArray(filter?.$and) ? filter.$and.flatMap(filterTenants) : [];
}

const sameTenant = (value: unknown, allowed: string[]) =>
  allowed.includes(String(value)) || (DEFAULT_ALIASES.includes(String(value)) && allowed.some((t) => DEFAULT_ALIASES.includes(t)));

function pipelineViolation(stages: any[], allowed: string[]): string | null {
  for (const stage of stages) {
    if (stage.$replaceRoot || stage.$replaceWith) return "a pipeline replaces the whole document";
    const assigned = { ...stage.$set, ...stage.$addFields };
    if (tenantPaths(assigned).some((p) => !sameTenant(assigned[p], allowed))) return "a pipeline sets another tenant";
    if ([stage.$unset].flat().some((p) => typeof p === "string" && isTenantPath(p))) return "a pipeline removes the tenant";
    if (tenantPaths(stage.$project).length) return "a pipeline projects the tenant";
  }
  return null;
}

/** Why this update would change ownership, or null. Exported for tests. */
export function ownershipViolation(filter: any, update: any, opts: { upsert?: boolean; replace?: boolean; globalRows?: boolean } = {}): string | null {
  const allowed = filterTenants(filter);
  if (Array.isArray(update)) return pipelineViolation(update, allowed);
  if (opts.replace) return sameTenant(update?.tenantId, allowed) ? null : "a replacement must keep the filter's tenant";

  let stampsTenant = false;
  for (const [key, value] of Object.entries(update ?? {})) {
    if (!key.startsWith("$")) {
      if (isTenantPath(key)) {
        stampsTenant = true;
        if (!sameTenant(value, allowed)) return "the update sets a tenant the filter doesn't pin";
      }
      continue;
    }
    const paths = (value ?? {}) as Record<string, unknown>;
    const touched = tenantPaths(paths);
    if (key === "$set" || key === "$setOnInsert") {
      if (touched.length) stampsTenant = true;
      // $setOnInsert only applies to a new record, so it needs a filter tenant only to not contradict one.
      if (touched.some((p) => (key === "$set" || allowed.length > 0) && !sameTenant(paths[p], allowed))) return `${key} names a tenant the filter doesn't pin`;
    } else if (touched.length || (key === "$rename" && Object.values(paths).some((p) => isTenantPath(String(p))))) {
      return `${key} cannot target the tenant`;
    }
  }
  if (opts.upsert && !allowed.length && !stampsTenant && !opts.globalRows) return "this upsert could create a record with no tenant";
  return null;
}

/** The one exception: an unset tenantId means "available to every workspace" here, so an upsert with no tenant is by design. */
const GLOBAL_ROW_MODELS = new Set(["InvoiceTemplate"]);
const UPDATE_OPS = new Set(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace"]);
const SCOPED_QUERY_OPS = new Set([
  "find",
  "findOne",
  "countDocuments",
  "distinct",
  "exists",
  "updateOne",
  "updateMany",
  "findOneAndUpdate",
  "deleteOne",
  "deleteMany",
  "findOneAndDelete",
  "replaceOne",
  "findOneAndReplace",
]);
const INSTALLED = Symbol.for("aupulens.tenantOwnershipGuard");

export function installTenantOwnershipGuard(mongoose: Mongoose): void {
  const target = mongoose as any;
  if (target[INSTALLED]) return;
  target[INSTALLED] = true;

  const { Query, Model, Document, Aggregate } = mongoose as any;
  const hasTenant = (schema: any) => Boolean(schema?.path?.("tenantId"));

  const exec = Query.prototype.exec;
  Query.prototype.exec = function guardedExec(this: any, ...args: unknown[]) {
    const tenantCtx = getCurrentTenantContext();
    if (
      tenantCtx &&
      SCOPED_QUERY_OPS.has(this.op) &&
      hasTenant(this.model?.schema) &&
      !GLOBAL_UNSCOPED_MODELS.has(this.model.modelName)
    ) {
      const f = this.getFilter() ?? {};
      const isReadOnlyOp = !UPDATE_OPS.has(this.op) && !this.op.includes("delete") && !this.op.includes("Delete");
      const scopeExpr =
        isReadOnlyOp && SHARED_PLATFORM_READ_MODELS.has(this.model.modelName)
          ? { $in: [tenantCtx.tenantId, "*"] }
          : tenantCtx.tenantId;
      const nextFilter =
        Object.prototype.hasOwnProperty.call(f, "tenantId") && f.tenantId !== scopeExpr
          ? { $and: [f, { tenantId: scopeExpr }] }
          : { ...f, tenantId: scopeExpr };
      this.setQuery(nextFilter);
    }
    if (UPDATE_OPS.has(this.op) && hasTenant(this.model?.schema)) {
      const options = this.getOptions();
      const reason = ownershipViolation(this.getFilter(), this.getUpdate(), { upsert: options.upsert, replace: /[rR]eplace/.test(this.op) || options.overwrite, globalRows: GLOBAL_ROW_MODELS.has(this.model.modelName) });
      if (reason) return Promise.reject(new TenantOwnershipError(this.model.modelName, reason));
    }
    return exec.apply(this, args);
  };

  if (Aggregate?.prototype?.exec) {
    const aggExec = Aggregate.prototype.exec;
    Aggregate.prototype.exec = function guardedAggExec(this: any, ...args: unknown[]) {
      const tenantCtx = getCurrentTenantContext();
      const model = this._model;
      if (
        tenantCtx &&
        hasTenant(model?.schema) &&
        !GLOBAL_UNSCOPED_MODELS.has(model.modelName) &&
        Array.isArray(this._pipeline)
      ) {
        const first = this._pipeline[0];
        if (first?.$match?.tenantId !== tenantCtx.tenantId) {
          this._pipeline.unshift({ $match: { tenantId: tenantCtx.tenantId } });
        }
      }
      return aggExec.apply(this, args);
    };
  }

  // doc.updateOne() applies its update inside a pre hook, after exec() starts, so exec() would see an empty update.
  const documentUpdateOne = Document.prototype.updateOne;
  Document.prototype.updateOne = function guardedDocumentUpdateOne(this: any, update: unknown, ...rest: unknown[]) {
    const query = documentUpdateOne.call(this, update, ...rest);
    const reason = hasTenant(this.schema) ? ownershipViolation({ tenantId: this.get("tenantId") }, update) : null;
    if (reason) query.pre((next: (error: Error) => void) => next(new TenantOwnershipError(this.constructor.modelName, reason)));
    return query;
  };

  const bulkWrite = Model.bulkWrite;
  Model.bulkWrite = function guardedBulkWrite(this: any, ops: any[], ...rest: unknown[]) {
    if (hasTenant(this.schema)) {
      for (const op of Array.isArray(ops) ? ops : []) {
        const write = op.updateOne ?? op.updateMany;
        const reason = write
          ? ownershipViolation(write.filter, write.update, { upsert: write.upsert, globalRows: GLOBAL_ROW_MODELS.has(this.modelName) })
          : op.replaceOne ? ownershipViolation(op.replaceOne.filter, op.replaceOne.replacement, { replace: true }) : null;
        if (reason) return Promise.reject(new TenantOwnershipError(this.modelName, reason));
      }
    }
    return bulkWrite.call(this, ops, ...rest);
  };

  const save = Model.prototype.save;
  Model.prototype.save = function guardedSave(this: any, ...args: unknown[]) {
    if (!this.isNew && hasTenant(this.schema) && this.isModified("tenantId")) {
      return Promise.reject(new TenantOwnershipError(this.constructor.modelName, "tenantId was modified on a saved record"));
    }
    return save.apply(this, args);
  };
}
