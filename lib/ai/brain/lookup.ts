import mongoose from "mongoose";
import { escapeRegex } from "@/lib/ai/erpQuery";
import { BUSINESS_TIMEZONE, businessDate, businessDayRange, businessTimestamp, isValidDateOnly } from "@/lib/accounting/reportDate";
import { foreignAmount, inr, inrMinorExpr } from "@/lib/accounting/fxRate";
import { text, readResult, type ReadResult, type ReadRow, type ReadTool } from "./tools";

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
  /** Business groupings a user can ask for by name, e.g. open = every stage except the closed ones. */
  statusGroups?: Record<string, StatusGroup>;
  /** The status a sum or a breakdown means when none is given, e.g. expenses total what was really spent. A breakdown by status still shows them all. */
  totalsStatus?: string;
  dateField?: string;
  amountField?: string;
  /** The record carries currencyId and exchangeRate: totals, rankings and rows are in rupees, and a foreign row also gives its own amount. */
  foreignCurrency?: boolean;
  /** Other output fields in the record's own currency, converted with `amountField`. */
  foreignFields?: string[];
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

export interface StatusGroup {
  filter: (now: Date) => Record<string, unknown>;
  /** What "amount" means inside this group when it isn't amountField, e.g. the outstanding balance of unpaid invoices. */
  amount?: unknown;
  /** How to say this group in plain words. When set, an empty result says whether any such records exist at all. */
  label?: string;
  /** A sentence every answer from this group must carry, so a figure can't reach the user without saying what it covers. */
  disclosure?: string;
}

/** Records a link key points at, so `linkedTo {field, name}` can be resolved by name. Same module as the tool. */
export type LinkTargets = Record<string, { model: mongoose.Model<any>; search: string[] }>;

const MAX_GROUPS = 25;
const SORTS = ["newest", "oldest", "largest", "smallest"];
const get = (doc: any, path: string) => path.split(".").reduce((v, k) => v?.[k], doc);
const plain = (v: unknown, timestamp = false) => (v instanceof Date ? (timestamp ? businessTimestamp(v) : businessDate(v)) : v instanceof mongoose.Types.ObjectId ? String(v) : v);

/** A sort the record type supports; anything else keeps its usual order. */
function sortFor(spec: EntitySpec, by: string): Record<string, 1 | -1> {
  const field = by === "largest" || by === "smallest" ? spec.amountField : spec.dateField;
  const direction = by === "largest" || by === "newest" ? -1 : 1;
  return field ? { [field]: direction } : spec.sort ?? { createdAt: -1 };
}

export function lookupTool(name: string, description: string, entities: Record<string, EntitySpec>, targets: LinkTargets = {}): ReadTool {
  const linkKeys = [...new Set(Object.values(entities).flatMap((e) => Object.keys(e.links ?? {})))];
  /** Display name of each linked record, read inside the user's own workspace only; populate has no tenant filter. */
  const linkNames = async (key: string, ids: unknown[], tenantId: string) => {
    const target = targets[key];
    if (!target || !ids.length) return new Map<string, string>();
    const docs = await target.model.find({ tenantId, _id: { $in: ids } }).select(target.search.join(" ")).maxTimeMS(5000).lean();
    return new Map((docs as any[]).map((d) => [String(d._id), String(target.search.map((f) => get(d, f)).find(Boolean) ?? "")]));
  };
  return {
    spec: {
      name,
      description: `${description} Returns ids and approved fields; fields ending in "Id" link to other records.`,
      parameters: {
        type: "object",
        properties: {
          entity: { type: "string", enum: Object.keys(entities) },
          operation: { type: "string", enum: ["list", "count", "sum", "group"], description: "sum totals the record type's amount. group breaks ALL matching records down by groupBy, with a count and amount per group, biggest first: use it for 'by month', 'by status', 'which customer or vendor is highest' and any ranking" },
          groupBy: { type: "string", enum: ["status", "month", ...linkKeys], description: "With operation group: what to break the records down by" },
          sortBy: { type: "string", enum: SORTS, description: "With operation list: newest, oldest, largest or smallest amount first" },
          offset: { type: "number", description: "With operation list: skip this many records to see the next page. Each page has 10" },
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
      let statusGroup: StatusGroup | undefined;
      let ambiguity: string | undefined;
      let emptyNote: string | undefined;
      /** Every answer that combines several same-named records has to say so, or the total reads as one record's. */
      const noted = <T extends { note?: string }>(result: T) => ({
        ...result,
        ...(ambiguity || emptyNote ? { note: [ambiguity, emptyNote, result.note].filter(Boolean).join(" ") } : {}),
        ...(statusGroup?.disclosure ? { disclosure: statusGroup.disclosure } : {}),
      });
      if (args.name) {
        // The whole phrase in one field (as before), or, for several words, every word in some searched field, so a
        // full name like "Meera Shah" matches records that keep first and last names apart.
        const words = String(args.name).trim().split(/\s+/).filter(Boolean).slice(0, 5);
        const phrase = spec.search.map((f) => ({ [f]: rxOf(args.name) }));
        query.$or = words.length > 1 ? [...phrase, { $and: words.map((w) => ({ $or: spec.search.map((f) => ({ [f]: rxOf(w) })) })) }] : phrase;
      }
      const totals = args.operation === "sum" || (args.operation === "group" && args.groupBy !== "status");
      const status = args.status || (totals ? spec.totalsStatus : undefined);
      if (status) {
        const allowed: string[] = spec.statusField ? ((spec.model.schema.path(spec.statusField) as any)?.enumValues ?? []) : [];
        // A named grouping wins over a stored status of the same name: invoices are overdue by due date, whatever their status says.
        statusGroup = spec.statusGroups?.[String(status).toLowerCase()];
        const match = statusGroup ? undefined : allowed.find((s) => s.toLowerCase() === String(status).toLowerCase());
        if (!match && !statusGroup) return { error: allowed.length ? `Status must be one of: ${[...allowed, ...Object.keys(spec.statusGroups ?? {})].join(", ")}.` : "This record type can't be filtered by status." };
        if (match) query[spec.statusField!] = match;
        else Object.assign(query, statusGroup!.filter(new Date()));
      }
      if (args.dateFrom || args.dateTo) {
        // A date that can't be applied must not quietly turn a period's figures into all-time figures.
        if (!spec.dateField) return { error: `${args.entity} records can't be filtered by date.` };
        const dateOnly = (s: unknown) => (typeof s === "string" && isValidDateOnly(s) ? s : "");
        if ([args.dateFrom, args.dateTo].some((d) => d && !dateOnly(d))) return { error: "Dates must be real days in YYYY-MM-DD form." };
        query[spec.dateField] = businessDayRange(dateOnly(args.dateFrom), dateOnly(args.dateTo));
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
          const asked = String(args.linkedTo.name).slice(0, 100);
          const matches: any[] = await target.model.find({ tenantId: scope.tenantId, $or: target.search.map((f) => ({ [f]: rxOf(asked) })) }).select(target.search.join(" ")).limit(25).maxTimeMS(5000).lean();
          if (!matches.length) return { error: `No ${args.linkedTo.field.replace(/Id$/, "")} matching "${asked}" was found.` };
          // The exact name means that record, not everything containing it.
          const exact = matches.filter((d) => target.search.some((f) => String(get(d, f) ?? "").trim().toLowerCase() === asked.trim().toLowerCase()));
          const chosen = exact.length ? exact : matches;
          const label = (d: any) => String(target.search.map((f) => get(d, f)).find(Boolean) ?? "Unnamed");
          if (chosen.length > 1) ambiguity = `"${asked}" matched ${chosen.length === 25 ? "at least 25" : chosen.length} different records (${chosen.slice(0, 5).map(label).join(", ")}); this result combines them.`;
          query[path] = { $in: chosen.map((d) => d._id) };
        }
      }

      if (statusGroup?.label && !(await spec.model.countDocuments(query).maxTimeMS(5000))) {
        const all = await spec.model.countDocuments({ ...spec.filter, tenantId: scope.tenantId }).maxTimeMS(5000);
        const kind = String(args.entity).replaceAll("_", " ");
        emptyNote = `${all ? `None of the ${all} ${kind} records are ${statusGroup.label}.` : `No ${kind} records exist in this workspace, so none are ${statusGroup.label}.`} Tell the user this in those words.`;
      }
      const inRupees = spec.foreignCurrency && spec.amountField ? { $divide: [inrMinorExpr(`$${spec.amountField}`), 100] } : null;
      const amount = statusGroup?.amount ?? inRupees ?? (spec.amountField ? `$${spec.amountField}` : null);
      if (args.operation === "sum") {
        if (!amount) return { error: `${args.entity} records have no amount to total.` };
        const [agg] = await spec.model.aggregate([{ $match: query }, { $group: { _id: null, sum: { $sum: amount }, total: { $sum: 1 } } }]).option({ maxTimeMS: 5000 });
        return noted(readResult(args.entity, [], agg?.total ?? 0, { sum: agg?.sum ?? 0 }));
      }
      if (args.operation === "group") {
        const by = String(args.groupBy ?? "");
        const linkPath = spec.links?.[by];
        const month = by === "month" && spec.dateField;
        const key = month ? { $dateToString: { format: "%Y-%m", date: `$${spec.dateField}`, timezone: BUSINESS_TIMEZONE } } : by === "status" && spec.statusField ? `$${spec.statusField}` : linkPath ? `$${linkPath}` : null;
        if (!key) return { error: `${args.entity} records can't be grouped by ${by || "that"}. Use one of: ${[spec.statusField && "status", spec.dateField && "month", ...Object.keys(spec.links ?? {})].filter(Boolean).join(", ")}.` };
        // A link inside an array has no single value per record, so a group total would double count.
        if (linkPath && (spec.model.schema.path(linkPath.split(".")[0]) as any)?.instance === "Array") return { error: `${args.entity} records can't be grouped by ${by}.` };
        const groups = await spec.model.aggregate([{ $match: query }, { $group: { _id: key, count: { $sum: 1 }, amount: { $sum: amount ?? 0 } } }, { $sort: month ? { _id: 1 } : { amount: -1, count: -1 } }]).option({ maxTimeMS: 5000 });
        const shown = month ? groups.slice(-MAX_GROUPS) : groups.slice(0, MAX_GROUPS);
        const names = linkPath ? await linkNames(by, shown.map((g: any) => g._id).filter(Boolean), scope.tenantId) : null;
        const rows: ReadRow[] = shown.map((g: any) => ({
          id: String(g._id ?? "none"),
          group: names ? names.get(String(g._id)) ?? "Not linked" : g._id ?? "Not set",
          count: g.count,
          ...(amount ? { amount: Math.round(g.amount * 100) / 100 } : {}),
        }));
        return noted<ReadResult>({ entity: args.entity, total: groups.reduce((n: number, g: any) => n + g.count, 0), rows, truncated: groups.length > shown.length, ...(amount ? { sum: Math.round(groups.reduce((n: number, g: any) => n + g.amount, 0) * 100) / 100 } : {}) });
      }
      const total = await spec.model.countDocuments(query).maxTimeMS(5000);
      if (args.operation === "count") return noted(readResult(args.entity, [], total));
      const paths = [...Object.values(spec.fields), ...Object.values(spec.links ?? {})];
      const offset = Number.isInteger(args.offset) && args.offset > 0 ? args.offset : 0;
      const sort = SORTS.includes(args.sortBy) ? sortFor(spec, args.sortBy) : spec.sort ?? { createdAt: -1 };
      if (inRupees) paths.push("currencyId", "exchangeRate");
      const docs = inRupees && (args.sortBy === "largest" || args.sortBy === "smallest")
        ? await spec.model.aggregate([{ $match: query }, { $set: { _inr: inRupees } }, { $sort: { _inr: args.sortBy === "largest" ? -1 : 1, _id: 1 } }, { $skip: offset }, { $limit: 10 }]).option({ maxTimeMS: 5000 })
        : await spec.model.find(query).select(paths.join(" ")).sort(sort).skip(offset).limit(10).maxTimeMS(5000).lean();
      const rows = docs.map((d: any) => {
        const row: ReadRow = { id: String(d._id) };
        for (const [key, path] of Object.entries({ ...spec.fields, ...spec.links })) {
          const stored = plain(get(d, path), spec.timestamps?.includes(key));
          const v = inRupees && (path === spec.amountField || spec.foreignFields?.includes(path)) && stored != null ? inr(d, stored) : stored;
          if (v !== undefined && v !== null && v !== "") row[key] = v;
        }
        const original = inRupees ? foreignAmount(d, get(d, spec.amountField!)) : undefined;
        if (original) row.originalAmount = original;
        return row;
      });
      for (const [key, path] of Object.entries(spec.links ?? {})) {
        const names = await linkNames(key, [...new Set(docs.map((d: any) => get(d, path)).filter((v: unknown) => v instanceof mongoose.Types.ObjectId))], scope.tenantId);
        for (const row of rows) {
          const name = names.get(String(row[key]));
          if (name) row[key.replace(/Id$/, "Name")] = name;
        }
      }
      const result = readResult(args.entity, rows, total);
      if (offset) result.truncated = offset + rows.length < total;
      if (!total && args.name && spec.links) result.note = `No ${args.entity} matched "${String(args.name).slice(0, 100)}" in its own fields (${spec.search.join(", ")}). To filter by a related record's name, use linkedTo {field, name}.`;
      return noted(result);
    },
  };
}
