import mongoose from "mongoose";
import { escapeRegex } from "@/lib/ai/erpQuery";
import { text, readResult, type ReadRow, type ReadTool } from "./tools";

/**
 * Generic, tenant-scoped record lookup that module files configure per record type. It only reads: the model,
 * the fields it may search, filter and return are all declared here, so nothing else is reachable.
 */
export interface EntitySpec {
  model: mongoose.Model<any>;
  /** Fields matched (case-insensitive, escaped) by the `name` argument. */
  search: string[];
  /** Status/stage field; its valid values come from the schema enum. */
  statusField?: string;
  dateField?: string;
  amountField?: string;
  /** Approved output fields: output key → document path. */
  fields: Record<string, string>;
  /** Links to records in other tools: output key (ending in "Id") → ObjectId path. Also usable as filters. */
  links?: Record<string, string>;
  sort?: Record<string, 1 | -1>;
}

const get = (doc: any, path: string) => path.split(".").reduce((v, k) => v?.[k], doc);
const plain = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : v instanceof mongoose.Types.ObjectId ? String(v) : v);
const day = (s: unknown, endOfDay = false) => {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return undefined;
  const d = new Date(`${s}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`);
  return Number.isNaN(d.getTime()) ? undefined : d;
};

export function lookupTool(name: string, description: string, entities: Record<string, EntitySpec>): ReadTool {
  const linkKeys = [...new Set(Object.values(entities).flatMap((e) => Object.keys(e.links ?? {})))];
  return {
    spec: {
      name,
      description: `${description} Returns ids and approved fields; fields ending in "Id" link to other records.`,
      parameters: {
        type: "object",
        properties: {
          entity: { type: "string", enum: Object.keys(entities) },
          operation: { type: "string", enum: ["list", "count", "sum"], description: "sum totals the record type's amount" },
          name: text("Text to search for (names, numbers, emails)"),
          status: text("Status or stage, exactly as the ERP names it"),
          dateFrom: text("YYYY-MM-DD"),
          dateTo: text("YYYY-MM-DD"),
          ...(linkKeys.length ? { linkedTo: { type: "object", properties: { field: { type: "string", enum: linkKeys }, id: text("Linked record id") }, additionalProperties: false } } : {}),
        },
        required: ["entity"],
        additionalProperties: false,
      },
    },
    async run(args, scope) {
      const spec = entities[args.entity];
      if (!spec) return { error: `Unknown record type. Use one of: ${Object.keys(entities).join(", ")}.` };
      const query: Record<string, unknown> = { tenantId: scope.tenantId }; // always scoped to the user's own workspace
      if (args.name) {
        const rx = { $regex: escapeRegex(String(args.name).slice(0, 100)), $options: "i" };
        query.$or = spec.search.map((f) => ({ [f]: rx }));
      }
      if (args.status) {
        const allowed: string[] = spec.statusField ? ((spec.model.schema.path(spec.statusField) as any)?.enumValues ?? []) : [];
        const match = allowed.find((s) => s.toLowerCase() === String(args.status).toLowerCase());
        if (!match) return { error: allowed.length ? `Status must be one of: ${allowed.join(", ")}.` : "This record type can't be filtered by status." };
        query[spec.statusField!] = match;
      }
      if (spec.dateField && (args.dateFrom || args.dateTo)) {
        const range: Record<string, Date> = {};
        const from = day(args.dateFrom), to = day(args.dateTo, true);
        if (from) range.$gte = from;
        if (to) range.$lte = to;
        if (Object.keys(range).length) query[spec.dateField] = range;
      }
      if (args.linkedTo?.field) {
        const path = spec.links?.[args.linkedTo.field];
        if (!path) return { error: `${args.entity} records can't be filtered by ${args.linkedTo.field}.` };
        if (!mongoose.isValidObjectId(args.linkedTo.id)) return { error: "linkedTo.id must be a record id from an earlier lookup." };
        query[path] = new mongoose.Types.ObjectId(String(args.linkedTo.id));
      }

      if (args.operation === "sum") {
        if (!spec.amountField) return { error: `${args.entity} records have no amount to total.` };
        const [agg] = await spec.model.aggregate([{ $match: query }, { $group: { _id: null, sum: { $sum: `$${spec.amountField}` }, total: { $sum: 1 } } }]).option({ maxTimeMS: 5000 });
        return readResult(args.entity, [], agg?.total ?? 0, { sum: agg?.sum ?? 0 });
      }
      const total = await spec.model.countDocuments(query).maxTimeMS(5000);
      if (args.operation === "count") return readResult(args.entity, [], total);
      const paths = [...Object.values(spec.fields), ...Object.values(spec.links ?? {})];
      const docs = await spec.model.find(query).select(paths.join(" ")).sort(spec.sort ?? { createdAt: -1 }).limit(10).maxTimeMS(5000).lean();
      const rows = docs.map((d: any) => {
        const row: ReadRow = { id: String(d._id) };
        for (const [key, path] of Object.entries({ ...spec.fields, ...spec.links })) {
          const v = plain(get(d, path));
          if (v !== undefined && v !== null && v !== "") row[key] = v;
        }
        return row;
      });
      return readResult(args.entity, rows, total);
    },
  };
}
