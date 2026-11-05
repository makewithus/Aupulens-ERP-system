import mongoose from "mongoose";
import { escapeRegex } from "@/lib/ai/erpQuery";
import { businessDate, businessDayRange, businessTimestamp, isValidDateOnly } from "@/lib/accounting/reportDate";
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
  /** Business groupings of statuses a user can ask for by name, e.g. open = every stage except the closed ones. */
  statusGroups?: Record<string, Record<string, unknown>>;
  dateField?: string;
  amountField?: string;
  /** Output keys whose time of day matters. Every other date field is a business date. */
  timestamps?: string[];
  /** Approved output fields: output key → document path. */
  fields: Record<string, string>;
  /** Links to records in other tools: output key (ending in "Id") → ObjectId path. Also usable as filters. */
  links?: Record<string, string>;
  sort?: Record<string, 1 | -1>;
  /** Fixed conditions for this record type, e.g. receipts = transfers whose operationType is "incoming". */
  filter?: Record<string, unknown>;
}

/** Records a link key points at, so `linkedTo {field, name}` can be resolved by name. Same module as the tool. */
export type LinkTargets = Record<string, { model: mongoose.Model<any>; search: string[] }>;

const get = (doc: any, path: string) => path.split(".").reduce((v, k) => v?.[k], doc);
const plain = (v: unknown, timestamp = false) => (v instanceof Date ? (timestamp ? businessTimestamp(v) : businessDate(v)) : v instanceof mongoose.Types.ObjectId ? String(v) : v);

export function lookupTool(name: string, description: string, entities: Record<string, EntitySpec>, targets: LinkTargets = {}): ReadTool {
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
          ...(linkKeys.length ? { linkedTo: { type: "object", description: "Records linked to another record: give its id, or its name to look it up", properties: { field: { type: "string", enum: linkKeys }, id: text("Linked record id"), name: text("Linked record name, if the id is unknown") }, additionalProperties: false } } : {}),
        },
        required: ["entity"],
        additionalProperties: false,
      },
    },
    async run(args, scope) {
      const spec = entities[args.entity];
      if (!spec) return { error: `Unknown record type. Use one of: ${Object.keys(entities).join(", ")}.` };
      const query: Record<string, unknown> = { ...spec.filter, tenantId: scope.tenantId }; // always scoped to the user's own workspace
      const rxOf = (s: unknown) => ({ $regex: escapeRegex(String(s).slice(0, 100)), $options: "i" });
      if (args.name) {
        // The whole phrase in one field (as before), or, for several words, every word in some searched field, so a
        // full name like "Meera Shah" matches records that keep first and last names apart.
        const words = String(args.name).trim().split(/\s+/).filter(Boolean).slice(0, 5);
        const phrase = spec.search.map((f) => ({ [f]: rxOf(args.name) }));
        query.$or = words.length > 1 ? [...phrase, { $and: words.map((w) => ({ $or: spec.search.map((f) => ({ [f]: rxOf(w) })) })) }] : phrase;
      }
      if (args.status) {
        const allowed: string[] = spec.statusField ? ((spec.model.schema.path(spec.statusField) as any)?.enumValues ?? []) : [];
        const match = allowed.find((s) => s.toLowerCase() === String(args.status).toLowerCase());
        const group = spec.statusGroups?.[String(args.status).toLowerCase()];
        if (!match && !group) return { error: allowed.length ? `Status must be one of: ${[...allowed, ...Object.keys(spec.statusGroups ?? {})].join(", ")}.` : "This record type can't be filtered by status." };
        query[spec.statusField!] = match ?? group;
      }
      if (spec.dateField && (args.dateFrom || args.dateTo)) {
        const dateOnly = (s: unknown) => (typeof s === "string" && isValidDateOnly(s) ? s : "");
        const range = businessDayRange(dateOnly(args.dateFrom), dateOnly(args.dateTo));
        if (range) query[spec.dateField] = range;
      }
      if (args.linkedTo?.field) {
        const path = spec.links?.[args.linkedTo.field];
        if (!path) return { error: `${args.entity} records can't be filtered by ${args.linkedTo.field}.` };
        if (args.linkedTo.id) {
          if (!mongoose.isValidObjectId(args.linkedTo.id)) return { error: "linkedTo.id must be a record id from an earlier lookup." };
          query[path] = new mongoose.Types.ObjectId(String(args.linkedTo.id));
        } else {
          const target = targets[args.linkedTo.field];
          if (!target || !args.linkedTo.name) return { error: `Give linkedTo.id (from an earlier lookup)${target ? " or linkedTo.name" : ""}.` };
          // Resolved inside the user's own workspace only.
          const ids = await target.model.find({ tenantId: scope.tenantId, $or: target.search.map((f) => ({ [f]: rxOf(args.linkedTo.name) })) }).select("_id").limit(25).maxTimeMS(5000).lean();
          if (!ids.length) return { error: `No ${args.linkedTo.field.replace(/Id$/, "")} matching "${String(args.linkedTo.name).slice(0, 100)}" was found.` };
          query[path] = { $in: ids.map((d: any) => d._id) };
        }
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
          const v = plain(get(d, path), spec.timestamps?.includes(key));
          if (v !== undefined && v !== null && v !== "") row[key] = v;
        }
        return row;
      });
      const result = readResult(args.entity, rows, total);
      if (!total && args.name && spec.links) result.note = `No ${args.entity} matched "${String(args.name).slice(0, 100)}" in its own fields (${spec.search.join(", ")}). To filter by a related record's name, use linkedTo {field, name}.`;
      return result;
    },
  };
}
