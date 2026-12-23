import { inrMinorExpr, invoiceDueExpr } from "@/lib/accounting/fxRate";
import mongoose from "mongoose";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import Customer from "@/models/sales/Customer";
import SaleOrder from "@/models/sales/SaleOrder";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Invoice from "@/models/finance/Invoice";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { OPEN_SALES_INVOICE } from "@/lib/analytics/metrics/ageing";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { businessDate } from "@/lib/accounting/reportDate";
import { customerName, escapeRegex } from "@/lib/ai/erpQuery";
import { embed } from "@/lib/llm";
import { embeddingConfigured, retrieve } from "@/lib/ai/rag";
import { text, readResult, type BrainModule, type BrainScope, type ReadRow } from "../tools";

/**
 * PLT-11 (Cross-module 03 p. 15): Aupulens' cross-module read tools. They sit in the ungated "shared" module
 * because each one spans modules; every section or row is filtered by the modules this user may enter
 * (`accessibleModules`, the same gate the catalogue uses), so a sales user never sees Finance or HR data here.
 */

/** Lazy: the catalogue imports this file. */
const modulesFor = async (scope: BrainScope) => (await import("../catalogue")).accessibleModules(scope);

/** Confirmed orders not yet closed. Drafts aren't orders yet; closed, rejected and cancelled are done. */
const OPEN_ORDER = { $in: [DOCUMENT_STATUS.PENDING_APPROVAL, DOCUMENT_STATUS.APPROVED, DOCUMENT_STATUS.POSTED] };
const round2 = (n: number) => Math.round(n * 100) / 100;
const ids = (list: unknown[]) => list.filter((v) => mongoose.isValidObjectId(String(v))).map((v) => new mongoose.Types.ObjectId(String(v)));

async function partnerIdsByName(tenantId: string, name: string) {
  const rx = { $regex: escapeRegex(name.slice(0, 100)), $options: "i" };
  const found = await Customer.find({ tenantId, $or: [{ "header.name": rx }, { name: rx }] }).select("_id").limit(50).lean<{ _id: unknown }[]>();
  return found.map((c) => c._id);
}

async function openOrders(scope: BrainScope, kind: "sales" | "purchase", partnerIds?: unknown[]) {
  const sales = kind === "sales";
  const model: mongoose.Model<any> = sales ? SaleOrder : PurchaseOrder;
  const partnerPath = sales ? "header.partnerId" : "partnerId";
  const filter: Record<string, unknown> = { tenantId: scope.tenantId, status: OPEN_ORDER };
  if (partnerIds) filter[partnerPath] = { $in: partnerIds };
  const [docs, total, sum] = await Promise.all([
    model.find(filter).sort({ createdAt: -1 }).limit(10).populate(partnerPath, "header.name name").maxTimeMS(5000).lean<any[]>(),
    model.countDocuments(filter),
    model.aggregate<{ s: number }>([{ $match: filter }, { $group: { _id: null, s: { $sum: { $ifNull: ["$totals.amountTotal", 0] } } } }]),
  ]);
  const rows: ReadRow[] = docs.map((d) => {
    const partner = sales ? d.header?.partnerId : d.partnerId;
    return {
      id: String(d._id),
      kind,
      number: sales ? d.header?.name : d.name,
      status: d.status,
      date: businessDate(sales ? d.header?.dateOrder : d.dateOrder),
      party: partner && typeof partner === "object" ? customerName(partner) : undefined,
      amountTotal: d.totals?.amountTotal ?? 0,
    };
  });
  return { rows, total, sum: round2(sum[0]?.s ?? 0) };
}

export const aupulens: BrainModule = {
  module: "shared",
  read: {
    get_open_orders: {
      spec: {
        name: "get_open_orders",
        description: "Open (confirmed, not closed) sales orders and/or purchase orders, newest first, with count and total value. kind = sales or purchase (omit for both); party narrows to one customer or supplier name.",
        parameters: { type: "object", properties: { kind: text("sales or purchase; omit for both"), party: text("Customer or supplier name, optional") }, additionalProperties: false },
      },
      async run(args, scope) {
        const allowed = await modulesFor(scope);
        const kinds = (["sales", "purchase"] as const).filter((k) => (!args.kind || args.kind === k) && allowed.has(k === "sales" ? "sales" : "finance"));
        if (!kinds.length) return { error: "Your role can't see those orders." };
        const partnerIds = args.party ? await partnerIdsByName(scope.tenantId, String(args.party)) : undefined;
        const parts = await Promise.all(kinds.map((k) => openOrders(scope, k, partnerIds)));
        const total = parts.reduce((n, p) => n + p.total, 0);
        // A total across sales and purchase orders means nothing, so `sum` is given for one kind only.
        return readResult("open_orders", parts.flatMap((p) => p.rows), total, kinds.length === 1 ? { sum: parts[0].sum } : {});
      },
    },
    get_party_360: {
      spec: {
        name: "get_party_360",
        description: "One customer or supplier across modules from the party master: roles, GSTIN, open receivables and open sales orders (Sales), open vendor bills payable and open purchase orders (Finance). Give a name, a GSTIN or a partyId.",
        parameters: { type: "object", properties: { party: text("Party name or GSTIN"), partyId: text("Party id") }, additionalProperties: false },
      },
      async run(args, scope) {
        const tenantId = scope.tenantId;
        let filter: Record<string, unknown>;
        if (args.partyId) {
          if (!mongoose.isValidObjectId(args.partyId)) return { error: "partyId must be an id from an earlier lookup." };
          filter = { tenantId, _id: args.partyId };
        } else if (args.party) {
          const q = String(args.party).trim().slice(0, 100);
          filter = { tenantId, mergedInto: { $exists: false }, $or: [{ "gstins.gstin": q.toUpperCase() }, { displayName: { $regex: escapeRegex(q), $options: "i" } }, { legalName: { $regex: escapeRegex(q), $options: "i" } }] };
        } else return { error: "Which party? Give a name, GSTIN or partyId." };
        const parties = await Party.find(filter).select("displayName legalName kind gstins legacyRefs mergedInto").limit(5).lean<any[]>();
        if (!parties.length) return readResult("party_360", []);
        if (parties.length > 1) {
          const found = readResult("party_360", parties.map((p) => ({ id: String(p._id), name: p.displayName })));
          found.note = "Several parties match; ask which one, then call again with its partyId.";
          return found;
        }
        let p = parties[0];
        if (p.mergedInto) p = (await Party.findOne({ tenantId, _id: p.mergedInto }).lean<any>()) ?? p;
        const allowed = await modulesFor(scope);
        const customerIds = ids(p.legacyRefs?.customerIds ?? []);
        // Suppliers are stored as Customer docs on bills and POs (partnerId), so both id lists apply there.
        const partnerIds = [...customerIds, ...ids(p.legacyRefs?.vendorIds ?? [])];
        const roles = await PartyRole.find({ tenantId, partyId: p._id }).select("role status").lean<any[]>();
        const row: ReadRow = {
          id: String(p._id), name: p.displayName, legalName: p.legalName, kind: p.kind,
          gstins: (p.gstins ?? []).map((g: any) => g.gstin).join(", ") || undefined,
          roles: roles.map((r) => `${r.role} (${r.status})`).join(", ") || undefined,
        };
        if (allowed.has("sales")) {
          const [open, orders] = await Promise.all([
            SalesInvoice.aggregate<{ n: number; due: number }>([
              { $match: { tenantId, customerId: { $in: customerIds }, ...OPEN_SALES_INVOICE } },
              { $project: { cn: { $eq: ["$isCreditNote", true] }, r: { $divide: [inrMinorExpr(invoiceDueExpr), 100] } } },
              { $match: { r: { $gt: 0 } } },
              { $group: { _id: null, n: { $sum: { $cond: ["$cn", 0, 1] } }, due: { $sum: { $cond: ["$cn", { $multiply: ["$r", -1] }, "$r"] } } } },
            ]),
            openOrders(scope, "sales", customerIds),
          ]);
          Object.assign(row, { openInvoices: open[0]?.n ?? 0, receivable: round2(open[0]?.due ?? 0), openSalesOrders: orders.total, openSalesOrderValue: orders.sum });
        }
        if (allowed.has("finance")) {
          const [bills, orders] = await Promise.all([
            Invoice.aggregate<{ n: number; due: number }>([
              { $match: { tenantId, partnerId: { $in: partnerIds }, moveType: "in_invoice", state: DOCUMENT_STATUS.POSTED, amountResidual: { $gt: 0 } } },
              { $group: { _id: null, n: { $sum: 1 }, due: { $sum: { $divide: [inrMinorExpr("$amountResidual"), 100] } } } },
            ]),
            openOrders(scope, "purchase", partnerIds),
          ]);
          Object.assign(row, { openBills: bills[0]?.n ?? 0, payable: round2(bills[0]?.due ?? 0), openPurchaseOrders: orders.total, openPurchaseOrderValue: orders.sum });
        }
        const found = readResult("party_360", [row]);
        if (!partnerIds.length) found.note = "This party isn't linked to any customer or supplier record yet, so it has no documents here.";
        return found;
      },
    },
    search_index: {
      spec: {
        name: "search_index",
        description: "Semantic search over this workspace's indexed documents (invoices, orders, bills, quotes, transfers, production orders, projects, CRM notes) by meaning, not exact words. Returns the matching records' text and ids; use module lookups for current figures.",
        parameters: { type: "object", properties: { query: text("What to look for, in plain words") }, required: ["query"], additionalProperties: false },
      },
      async run(args, scope) {
        const query = String(args.query ?? "").trim().slice(0, 500);
        if (query.length < 3) return { error: "What should I search for?" };
        if (!(await embeddingConfigured(scope.tenantId))) return { error: "The semantic index isn't set up for this workspace." };
        const modules = [...(await modulesFor(scope))];
        if (!modules.length) return readResult("search_index", []);
        const vector = (await embed({ tenantId: scope.tenantId, agentId: "aupulens", texts: [query] })).vectors[0];
        const { chunks } = await retrieve(scope.tenantId, vector, 5, { modules });
        return readResult("search_index", chunks.map((c) => ({ id: c.sourceId, type: c.sourceType, module: c.module, text: c.text, score: round2(c.score) })));
      },
    },
  },
};
