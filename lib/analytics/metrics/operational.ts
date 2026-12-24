/**
 * CH-08 / CH-09 / CH-10 / CH-12 (PRD §63.6): metrics that are not a statement row. Server only.
 *
 * Each loader returns rows keyed by IST business day (`d`), optionally by member (`k`): a numerator `n`
 * (minor units for INR metrics) and, for rates, a denominator `den`. `service.ts` turns them into buckets:
 * period sums, a rate over the bucket, or a closing balance (all rows up to the bucket end).
 */
import mongoose from "mongoose";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import SaleOrder from "@/models/sales/SaleOrder";
import SalesQuotation from "@/models/sales/SalesQuotation";
import { inrMinorExpr } from "@/lib/accounting/fxRate";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Stock from "@/models/inventory/Stock";
import StockMove from "@/models/inventory/StockMove";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import Location from "@/models/inventory/Location";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import Warehouse from "@/models/inventory/Warehouse";
import OperationReport from "@/models/manufacturing/OperationReport";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import Employee from "@/models/hr/Employee";
import Project from "@/models/shared/Project";
import Opportunity from "@/models/crm/Opportunity";
import Contract from "@/models/crm/Contract";
import { EFFECTIVE_QUANTITY, NOT_RESERVED } from "@/lib/inventory/stockQuantity";
import { BUSINESS_TIMEZONE, businessDate, businessDayRange } from "@/lib/accounting/reportDate";
import { DOCUMENT_STATUS, PRODUCTION_STATUS, PROJECT_STATUS, QUOTE_STATUS, SALES_INVOICE_STATUS, SALES_ORDER_STATUS, STOCK_MOVE_STATUS } from "@/lib/constants/statuses";
import type { Placement } from "@/lib/accounting/statements/placement";
import type { DayRange } from "@/lib/accounting/statements/periods";
import type { MetricId } from "./registry";

export type DayRow = { d: string; k?: string; n: number; den?: number };
export type OpCtx = { tenantId: string; to: string; ledgerStoreActive: boolean; placementMap: Map<string, Placement> };
export type Reconcile = { report: string; line: string; valueMinor: number };
type OpMetric = {
  load?: (ctx: OpCtx) => Promise<DayRow[]>;
  /** Instead of `load`: the balance of these ledger accounts, from the same movement read as the statements (service.ts). */
  ledgerAccounts?: { match: (p: Placement) => boolean; line: string };
  /** Independent figure for the whole requested range, compared with the metric's total (stamp.reconciles). */
  reconcile?: (ctx: OpCtx, range: DayRange) => Promise<Reconcile>;
  /** Closing balance to compare with: the BS accounts of this class at the range end (service.ts reads them from the ledger). */
  controlClass?: { classId: string; line: string };
  /** Period movement to compare with: the P&L accounts of this class over the range (service.ts, excludes year-end close). */
  flowClass?: { classId: string; line: string };
};

const dayOf = (date: unknown) => ({ $dateToString: { format: "%Y-%m-%d", date, timezone: BUSINESS_TIMEZONE } });
const paise = (v: unknown) => ({ $round: [{ $multiply: [{ $ifNull: [v, 0] }, 100] }, 0] });
const endOf = (day: string) => (businessDayRange(day, day) as Record<string, Date>).$lte;
const groupByDay = { $group: { _id: "$d", n: { $sum: "$n" }, den: { $sum: "$den" } } };
const rows = (r: Array<{ _id: string; n: number; den?: number }>): DayRow[] => r.map((x) => ({ d: x._id, n: x.n, den: x.den }));
const keyedRows = (r: Array<{ _id: { d: string; k: string }; n: number }>): DayRow[] => r.map((x) => ({ d: x._id.d, k: x._id.k, n: x.n }));
const groupByDayKey = { $group: { _id: { d: "$d", k: "$k" }, n: { $sum: "$n" } } };

const UNASSIGNED = "Unassigned";
const WIP_KEY = "Work in progress";
const wh = (side: string) => ({ $ifNull: [`$${side}.warehouseName`, UNASSIGNED] });
const moveDate = { $ifNull: ["$effectiveDate", { $ifNull: ["$accounting.createdAt", "$updatedAt"] }] };
// Same rule as postStockMoveAccounting: `done || demand` (a negative counted `done` stays negative).
const qtyOf = { $cond: [{ $ne: [{ $ifNull: ["$$l.done", 0] }, 0] }, "$$l.done", { $ifNull: ["$$l.demand", 0] }] };
const lineQty = { $sum: { $map: { input: "$lines", as: "l", in: qtyOf } } };
/** A move's value exactly as postStockMoveAccounting posts it: valuation.totalValue, else Σ qty × unit cost (2 dp). */
const moveValuePaise = {
  $round: [{ $multiply: [{ $cond: [
    { $gt: [{ $ifNull: ["$valuation.totalValue", 0] }, 0] },
    "$valuation.totalValue",
    { $round: [{ $sum: { $map: { input: "$lines", as: "l", in: { $multiply: [qtyOf, { $ifNull: ["$$l.unitCost", 0] }] } } } }, 2] },
  ] }, 100] }, 0],
};
/** §61.14 #18: value of the components a finished-goods receipt used up (0 on every other move). */
const consumedPaise = { $sum: { $map: { input: { $ifNull: ["$consumed", []] }, as: "c", in: paise("$$c.totalValue") } } };
const MOVE_TYPE_LABEL = {
  $switch: {
    branches: [
      { case: { $eq: ["$moveType", "incoming"] }, then: "Receipts" },
      { case: { $eq: ["$moveType", "outgoing"] }, then: "Deliveries" },
      { case: { $eq: ["$moveType", "internal"] }, then: "Internal transfers" },
    ],
    default: "Adjustments",
  },
};
/** Moves whose stock has physically moved (executed and later stages). */
const EXECUTED_MOVE = { moveStatus: { $in: [STOCK_MOVE_STATUS.MOVE_EXECUTED, STOCK_MOVE_STATUS.VALUATION_UPDATED, STOCK_MOVE_STATUS.ACCOUNTING_CREATED] } };

/**
 * A confirmed (booked) order: the Sales Orders flow's confirmed / on hold / closed, or a legacy order
 * (no `salesOrderStatus`) confirmed through its document status. Drafts, approvals pending and voids are not bookings.
 */
export const BOOKED_ORDER = {
  $or: [
    { salesOrderStatus: { $in: [SALES_ORDER_STATUS.CONFIRMED, SALES_ORDER_STATUS.ON_HOLD, SALES_ORDER_STATUS.CLOSED] } },
    { salesOrderStatus: null, status: { $in: [DOCUMENT_STATUS.APPROVED, DOCUMENT_STATUS.POSTED, DOCUMENT_STATUS.CLOSED, "sale", "done"] } },
  ],
};
/** Issued sales invoices (posted to the GL once they leave draft; cancelled ones are reversed). */
const ISSUED_INVOICE = { status: { $nin: [SALES_INVOICE_STATUS.DRAFT, SALES_INVOICE_STATUS.CANCELLED] } };

const classAccountIds = (ctx: OpCtx, classId: string) =>
  [...ctx.placementMap.values()].filter((p) => p.classId === classId).map((p) => new mongoose.Types.ObjectId(p.accountId));

/**
 * Lines of posted journals with this origin on these accounts, by journal date (IST), in paise, debit-positive
 * times `sign`; journal_lines for D13 cut-over tenants, posted journals otherwise.
 */
async function originLines(ctx: OpCtx, origin: string, ids: mongoose.Types.ObjectId[], sign: 1 | -1): Promise<DayRow[]> {
  const end = endOf(ctx.to);
  if (ctx.ledgerStoreActive) {
    return rows(await JournalLine.aggregate([
      { $match: { tenantId: ctx.tenantId, origin, accountId: { $in: ids }, accountingDate: { $lte: end } } },
      { $project: { d: dayOf("$accountingDate"), n: { $multiply: ["$netMinor", sign] } } },
      groupByDay,
    ]));
  }
  return rows(await JournalEntry.aggregate([
    { $match: { tenantId: ctx.tenantId, status: DOCUMENT_STATUS.POSTED, origin, "header.date": { $lte: end } } },
    { $unwind: "$lineIds" },
    { $match: { "lineIds.accountId": { $in: ids } } },
    { $project: { d: dayOf("$header.date"), n: { $multiply: [{ $subtract: [paise("$lineIds.debit"), paise("$lineIds.credit")] }, sign] } } },
    groupByDay,
  ]));
}

const WON_STAGE = "Closed Won";
const CLOSED_STAGES = [WON_STAGE, "Closed Lost"];

/** A Work-in-progress stock account (inventory class; capital work-in-progress is its own class, `cwip`). */
export const isWipAccount = (p: Placement) => p.classId === "inventory" && /work[\s-]*in[\s-]*progress|\bwip\b/i.test(p.name);

const IM2_OPENING = { "source.type": "migration", "source.number": "IM2-OPENING", state: "done" };

/** Moving to the kernel engine (IM2) re-books all stock as one opening transfer, so the old rows stop counting that day. */
async function untilCutOver({ tenantId, to }: OpCtx, old: DayRow[]): Promise<DayRow[]> {
  const opening = old.length
    ? await InventoryTransfer.findOne({ tenantId, ...IM2_OPENING, doneAt: { $lte: endOf(to) } }).sort({ doneAt: 1 }).select("doneAt").lean<{ doneAt: Date } | null>()
    : null;
  if (!opening) return old;
  const cutOver = businessDate(opening.doneAt)!;
  return [...old, ...old.filter((r) => r.d <= cutOver).map((r) => ({ ...r, d: cutOver, n: -r.n }))];
}

/** Valued stock moves of the old engine, by warehouse. */
async function legacyStockValue(ctx: OpCtx): Promise<DayRow[]> {
  const { tenantId, to } = ctx;
  return untilCutOver(ctx, keyedRows(await StockMove.aggregate([
    { $match: { tenantId, moveStatus: STOCK_MOVE_STATUS.ACCOUNTING_CREATED } },
    { $addFields: { at: moveDate, v: moveValuePaise } },
    { $match: { at: { $lte: endOf(to) } } },
    {
      $project: {
        d: dayOf("$at"),
        r: {
          $switch: {
            branches: [
              { case: { $eq: ["$moveType", "incoming"] }, then: [{ k: wh("destinationLocation"), n: { $subtract: ["$v", consumedPaise] } }] },
              { case: { $eq: ["$moveType", "outgoing"] }, then: [{ k: wh("sourceLocation"), n: { $multiply: ["$v", -1] } }] },
              { case: { $eq: ["$moveType", "internal"] }, then: [{ k: wh("sourceLocation"), n: { $multiply: ["$v", -1] } }, { k: wh("destinationLocation"), n: "$v" }] },
            ],
            // adjustment: postStockMoveAccounting books a count (Σ qty ≥ 0) as a gain to inventory
            default: [{ k: { $ifNull: ["$destinationLocation.warehouseName", wh("sourceLocation")] }, n: { $cond: [{ $gte: [lineQty, 0] }, "$v", { $multiply: ["$v", -1] }] } }],
          },
        },
      },
    },
    { $unwind: "$r" },
    { $project: { d: 1, k: "$r.k", n: "$r.n" } },
    groupByDayKey,
  ])));
}

/**
 * Stock value of the kernel engine, by warehouse, plus open production orders as "Work in progress". Layers hold only
 * today's value, so history is rebuilt from what changed it: moves, layer revaluations (landed cost, bill variance) and
 * production costs. The sum up to today equals INV-8's layers + open WIP.
 */
async function kernelStockValue({ tenantId, to }: OpCtx): Promise<DayRow[]> {
  const end = endOf(to);
  const cost = (f: string) => ({ $ifNull: [`$costing.${f}`, 0] });
  const [moves, revaluations, operations, closed, locations, warehouses] = await Promise.all([
    StockLedgerMove.aggregate<{ _id: { d: string; from: unknown; to: unknown }; n: number }>([
      { $match: { tenantId, at: { $lte: end } } },
      { $group: { _id: { d: dayOf("$at"), from: "$fromLocationId", to: "$toLocationId" }, n: { $sum: "$valueMinor" } } },
    ]),
    ValuationLayer.aggregate<{ _id: { d: string; w: unknown }; n: number }>([
      { $match: { tenantId, "revaluations.0": { $exists: true } } },
      { $unwind: "$revaluations" },
      { $match: { "revaluations.at": { $lte: end } } },
      { $group: { _id: { d: dayOf("$revaluations.at"), w: "$warehouseId" }, n: { $sum: "$revaluations.deltaMinor" } } },
    ]),
    OperationReport.aggregate<{ _id: string; n: number }>([
      { $match: { tenantId, reportedAt: { $lte: end } } },
      { $group: { _id: dayOf("$reportedAt"), n: { $sum: { $subtract: [{ $add: ["$overheadMinor", "$labourMinor", "$subcontractorMinor"] }, "$scrapValueMinor"] } } } },
    ]),
    // Closing an order writes off what was left in WIP: costs in, less everything taken out, less the balance still open.
    ManufacturingOrder.aggregate<{ _id: string; n: number }>([
      { $match: { tenantId, closedAt: { $lte: end }, costing: { $exists: true } } },
      { $group: { _id: dayOf("$closedAt"), n: { $sum: { $subtract: [
        { $add: [cost("wipBalanceMinor"), cost("scrapCreditMinor"), cost("byproductCreditMinor"), cost("fgCompletedMinor")] },
        { $add: [cost("materialMinor"), cost("labourMinor"), cost("overheadMinor"), cost("subcontractMinor")] },
      ] } } } },
    ]),
    Location.find({ tenantId, kind: { $in: ["internal", "production"] } }).select("kind warehouseId").lean<Array<{ _id: unknown; kind: string; warehouseId: unknown }>>(),
    Warehouse.find({ tenantId }).select("name").lean<Array<{ _id: unknown; name: string }>>(),
  ]);
  const nameOf = new Map(warehouses.map((w) => [String(w._id), w.name]));
  const warehouse = (id: unknown) => nameOf.get(String(id)) ?? UNASSIGNED;
  const keyOf = new Map(locations.map((l) => [String(l._id), l.kind === "production" ? WIP_KEY : warehouse(l.warehouseId)]));
  const out: DayRow[] = [];
  for (const { _id, n } of moves) {
    const from = keyOf.get(String(_id.from));
    const into = keyOf.get(String(_id.to));
    if (from) out.push({ d: _id.d, k: from, n: -n });
    if (into) out.push({ d: _id.d, k: into, n });
  }
  for (const { _id, n } of revaluations) out.push({ d: _id.d, k: warehouse(_id.w), n });
  for (const { _id, n } of [...operations, ...closed]) if (n) out.push({ d: _id, k: WIP_KEY, n });
  return out;
}

/** Kernel stock moves per IST day and location pair, with each location's kind and warehouse name. */
async function kernelQuantities({ tenantId, to }: OpCtx, match: Record<string, unknown> = {}) {
  const [moves, locations, warehouses] = await Promise.all([
    StockLedgerMove.aggregate<{ _id: { d: string; from: unknown; to: unknown }; n: number }>([
      { $match: { tenantId, at: { $lte: endOf(to) }, ...match } },
      { $group: { _id: { d: dayOf("$at"), from: "$fromLocationId", to: "$toLocationId" }, n: { $sum: "$qty" } } },
    ]),
    Location.find({ tenantId }).select("kind warehouseId").lean<Array<{ _id: unknown; kind: string; warehouseId: unknown }>>(),
    Warehouse.find({ tenantId }).select("name").lean<Array<{ _id: unknown; name: string }>>(),
  ]);
  const nameOf = new Map(warehouses.map((w) => [String(w._id), w.name]));
  const at = new Map(locations.map((l) => [String(l._id), { kind: l.kind, warehouse: nameOf.get(String(l.warehouseId)) ?? UNASSIGNED }]));
  return moves.map(({ _id, n }) => ({ d: _id.d, n, from: at.get(String(_id.from)), to: at.get(String(_id.to)) }));
}

/** On hand = internal locations only, as StockQuant counts it. */
async function kernelStockQty(ctx: OpCtx): Promise<DayRow[]> {
  return (await kernelQuantities(ctx)).flatMap(({ d, n, from, to }) => [
    ...(from?.kind === "internal" ? [{ d, k: from.warehouse, n: -n }] : []),
    ...(to?.kind === "internal" ? [{ d, k: to.warehouse, n }] : []),
  ]);
}

async function kernelMovementQty(ctx: OpCtx): Promise<DayRow[]> {
  // The IM2 opening only re-books stock already counted on the old engine: nothing moved.
  const opening = await InventoryTransfer.distinct("_id", { tenantId: ctx.tenantId, ...IM2_OPENING });
  return (await kernelQuantities(ctx, { transferId: { $nin: opening } })).map(({ d, n, from, to }) => {
    const pair = [from?.kind, to?.kind];
    if (pair.includes("production")) return { d, k: "Production", n };
    if (pair.includes("supplier") || pair.includes("customer")) return { d, k: to?.kind === "internal" ? "Receipts" : "Deliveries", n };
    if (from?.kind === "internal" && to?.kind === "internal") return { d, k: "Internal transfers", n };
    // Signed like an old stock count: a loss is negative.
    return { d, k: "Adjustments", n: to?.kind === "internal" ? n : -n };
  });
}

export const OPERATIONAL: Partial<Record<MetricId, OpMetric>> = {
  // Confirmed orders ex-GST by order date (IST).
  "sales.bookings": {
    load: async ({ tenantId, to }) =>
      rows(await SaleOrder.aggregate([
        { $match: { tenantId, ...BOOKED_ORDER, "header.dateOrder": { $lte: endOf(to) } } },
        { $project: { d: dayOf("$header.dateOrder"), n: paise("$totals.amountUntaxed") } },
        groupByDay,
      ])),
  },

  // Posted sales-invoice revenue lines (origin "sales" on revenue-from-operations accounts), credit positive,
  // by journal date = invoice date (IST); journal_lines for D13 cut-over tenants, posted journals otherwise.
  "sales.invoiced": {
    load: (ctx) => originLines(ctx, "sales", classAccountIds(ctx, "revenue"), -1),
    // The sales subledger: issued invoices' ex-GST amount (what postSalesInvoiceJournal credits to revenue).
    reconcile: async ({ tenantId }, r) => {
      const [x] = await SalesInvoice.aggregate([
        { $match: { tenantId, ...ISSUED_INVOICE, invoiceDate: businessDayRange(r.from, r.to) } },
        { $group: { _id: null, n: { $sum: inrMinorExpr("$taxableAmount") } } },
      ]);
      return { report: "sales_invoices", line: "taxableAmount", valueMinor: x?.n ?? 0 };
    },
  },

  // Of the quotes issued (not draft) in a period, by quote date, the share that became an order or invoice.
  "sales.quote_conversion": {
    load: async ({ tenantId, to }) =>
      rows(await SalesQuotation.aggregate([
        { $match: { tenantId, status: { $ne: QUOTE_STATUS.DRAFT }, quoteDate: { $lte: endOf(to) } } },
        {
          $project: {
            d: dayOf("$quoteDate"),
            den: { $literal: 1 },
            n: { $cond: [{ $or: [{ $gt: ["$saleOrderId", null] }, { $gt: ["$convertedInvoiceId", null] }, { $eq: ["$status", QUOTE_STATUS.INVOICED] }] }, 1, 0] },
          },
        },
        groupByDay,
      ])),
  },

  // CH-09: inventory value by warehouse from the valued (posted) stock moves: the stock valuation subledger.
  // Receipts add at the destination, deliveries remove at the source, count adjustments add (as posted), internal
  // transfers move value between warehouses (net 0), finished goods add only what their components did not remove. Ties to the inventory control accounts on the BS.
  "inv.stock_value": {
    load: async (ctx) => {
      const [old, kernel] = await Promise.all([legacyStockValue(ctx), kernelStockValue(ctx)]);
      return [...old, ...kernel];
    },
    controlClass: { classId: "inventory", line: "bs.line.inventories" },
  },

  // On-hand quantity by warehouse from the Stock ledger (C-07 sign rules) and the kernel's moves, as at each bucket end.
  "inv.stock_qty": {
    load: async (ctx) => {
      const [old, kernel] = await Promise.all([
        Stock.aggregate([
          { $match: { tenantId: ctx.tenantId, ...NOT_RESERVED, createdAt: { $lte: endOf(ctx.to) } } },
          { $project: { d: dayOf("$createdAt"), k: { $ifNull: ["$warehouse", UNASSIGNED] }, n: EFFECTIVE_QUANTITY } },
          groupByDayKey,
        ]),
        kernelStockQty(ctx),
      ]);
      return [...await untilCutOver(ctx, keyedRows(old)), ...kernel];
    },
  },

  // Quantities moved per period by move type (receipts, deliveries, adjustments, internal transfers, kernel production).
  "inv.movement_qty": {
    load: async (ctx) => {
      const [old, kernel] = await Promise.all([
        StockMove.aggregate([
          { $match: { tenantId: ctx.tenantId, ...EXECUTED_MOVE } },
          { $addFields: { at: moveDate } },
          { $match: { at: { $lte: endOf(ctx.to) } } },
          { $project: { d: dayOf("$at"), k: MOVE_TYPE_LABEL, n: lineQty } },
          groupByDayKey,
        ]),
        kernelMovementQty(ctx),
      ]);
      return [...keyedRows(old), ...kernel];
    },
  },

  // CH-10: work-in-progress value = the balance of the Work-in-progress stock account(s), as the BS carries it.
  // Manufacturing posts no journals yet (D-04c/d), so this is 0 / empty until a WIP account is used.
  "mfg.wip_value": { ledgerAccounts: { match: isWipAccount, line: "wip_account" } },

  // Finished quantity of manufacturing orders, by the day they reached Finished Goods (IST).
  "mfg.output_qty": {
    load: async ({ tenantId, to }) =>
      rows(await ManufacturingOrder.aggregate([
        { $match: { tenantId, productionStatus: PRODUCTION_STATUS.FINISHED } },
        { $addFields: { at: { $ifNull: ["$finishedAt", "$updatedAt"] } } },
        { $match: { at: { $lte: endOf(to) } } },
        { $project: { d: dayOf("$at"), n: { $ifNull: ["$header.quantity", 0] } } },
        groupByDay,
      ])),
  },

  // Payroll cost: posted payroll journals' lines on employee-cost accounts (debit positive), by journal date (IST).
  // Ties to "Employee benefits expense" on the P&L when every salary expense comes from payroll runs.
  "hr.payroll_cost": {
    load: (ctx) => originLines(ctx, "payroll", classAccountIds(ctx, "employee_cost"), 1),
    flowClass: { classId: "employee_cost", line: "pl.line.employee_benefits_expense" },
  },

  // Headcount as at each bucket end: +1 on the joining day, -1 after the last working day of an exited employee.
  "hr.headcount": {
    load: async ({ tenantId, to }) => {
      const end = endOf(to);
      const [joined, left] = await Promise.all([
        Employee.aggregate([
          { $match: { tenantId, lifecycleStatus: { $ne: "candidate" }, dateOfJoining: { $lte: end } } },
          { $project: { d: dayOf("$dateOfJoining"), n: { $literal: 1 } } },
          groupByDay,
        ]),
        Employee.aggregate([
          { $match: { tenantId, lifecycleStatus: "exited" } },
          { $addFields: { at: { $ifNull: ["$exitDetails.lastWorkingDate", "$updatedAt"] } } },
          { $match: { at: { $lte: end } } },
          // Counted on the last working day, gone from the next day: shift by one day in IST.
          { $project: { d: dayOf({ $dateAdd: { startDate: "$at", unit: "day", amount: 1, timezone: BUSINESS_TIMEZONE } }), n: { $literal: -1 } } },
          groupByDay,
        ]),
      ]);
      return [...rows(joined), ...rows(left)];
    },
  },

  // Of the projects completed in a period, the share finished by their due date. Projects without a due date
  // cannot be judged and are left out. shortcut: completion date = last update (Project stores no completedAt); add one when projects get a status history.
  "proj.on_time_rate": {
    load: async ({ tenantId, to }) =>
      rows(await Project.aggregate([
        { $match: { tenantId, status: PROJECT_STATUS.COMPLETED, dueDate: { $ne: null }, updatedAt: { $lte: endOf(to) } } },
        {
          $project: {
            d: dayOf("$updatedAt"),
            den: { $literal: 1 },
            // On time = completed on or before the due date's IST day.
            n: { $cond: [{ $lte: [dayOf("$updatedAt"), dayOf("$dueDate")] }, 1, 0] },
          },
        },
        groupByDay,
      ])),
  },

  // PRJ-07 / REG-10: Real budget burn across projects that have an explicit budgetCostMinor > 0 and posted project-dimension costs.
  // When no project carries a budget or project-dimension cost (legacy/unbudgeted tenants), stays empty and never invented (AC-CH-10a).
  "proj.budget_burn": {
    load: async ({ tenantId, to, ledgerStoreActive }) => {
      const budgeted = await Project.find({ tenantId, budgetCostMinor: { $gt: 0 } })
        .select("_id dimensionCode budgetCostMinor")
        .lean<Array<{ _id: unknown; dimensionCode?: string; budgetCostMinor?: number }>>();
      if (budgeted.length === 0) return [];
      const dimVals = [
        ...new Set(
          budgeted.flatMap((p) => [p.dimensionCode, String(p._id)].filter((x): x is string => Boolean(x))),
        ),
      ];
      const totalBudgetMinor = budgeted.reduce((s, p) => s + Number(p.budgetCostMinor || 0), 0);
      if (totalBudgetMinor <= 0) return [];

      const costClasses = ["material_cost", "employee_cost", "other_expense"];
      const end = endOf(to);
      const costRows = ledgerStoreActive
        ? await JournalLine.aggregate([
            {
              $match: {
                tenantId,
                accountingDate: { $lte: end },
                accountClass: { $in: costClasses },
                $or: [{ "dimensions.projectId": { $in: dimVals } }, { "dimensions.project": { $in: dimVals } }],
                debitMinor: { $gt: 0 },
              },
            },
            { $project: { d: dayOf("$accountingDate"), n: "$debitMinor" } },
            { $group: { _id: "$d", costMinor: { $sum: "$n" } } },
            { $sort: { _id: 1 } },
          ])
        : await JournalEntry.aggregate([
            {
              $match: {
                tenantId,
                status: DOCUMENT_STATUS.POSTED,
                "header.date": { $lte: end },
                $or: [
                  { "lineIds.dimensions.projectId": { $in: dimVals } },
                  { "lineIds.dimensions.project": { $in: dimVals } },
                ],
              },
            },
            { $unwind: "$lineIds" },
            {
              $match: {
                $or: [
                  { "lineIds.dimensions.projectId": { $in: dimVals } },
                  { "lineIds.dimensions.project": { $in: dimVals } },
                ],
                "lineIds.debit": { $gt: 0 },
              },
            },
            { $project: { d: dayOf({ $ifNull: ["$header.date", "$createdAt"] }), n: paise("$lineIds.debit") } },
            { $group: { _id: "$d", costMinor: { $sum: "$n" } } },
            { $sort: { _id: 1 } },
          ]);

      if (costRows.length === 0) return [];
      return costRows.map((r: any, idx: number) => ({
        d: r._id,
        n: Number(r.costMinor || 0),
        den: idx === 0 ? totalBudgetMinor : 0,
      }));
    },
  },

  // CH-12: open pipeline value by stage as at each bucket end. A deal adds its amount on the day it was created
  // and, once closed (won or lost), leaves on the day it entered the closed stage, under its last open stage.
  "crm.pipeline_value": {
    load: async ({ tenantId, to }) => {
      const lastOpenStage = {
        $ifNull: [
          { $arrayElemAt: [{ $map: { input: { $filter: { input: { $ifNull: ["$stage_history", []] }, as: "h", cond: { $not: [{ $in: ["$$h.stage", CLOSED_STAGES] }] } } }, as: "h", in: "$$h.stage" } }, -1] },
          "Unstaged",
        ],
      };
      return keyedRows(await Opportunity.aggregate([
        { $match: { tenantId, createdAt: { $lte: endOf(to) } } },
        { $addFields: { closed: { $in: ["$stage", CLOSED_STAGES] }, v: paise("$amount") } },
        { $addFields: { k: { $cond: ["$closed", lastOpenStage, "$stage"] } } },
        {
          $project: {
            r: {
              $concatArrays: [
                [{ d: dayOf("$createdAt"), n: "$v" }],
                { $cond: ["$closed", [{ d: dayOf("$stage_entered_at"), n: { $multiply: ["$v", -1] } }], []] },
              ],
            },
            k: 1,
          },
        },
        { $unwind: "$r" },
        { $project: { d: "$r.d", k: 1, n: "$r.n" } },
        groupByDayKey,
      ]));
    },
  },

  // Of the deals closed in a period (by the day they entered a closed stage), the share won.
  "crm.win_rate": {
    load: async ({ tenantId, to }) =>
      rows(await Opportunity.aggregate([
        { $match: { tenantId, stage: { $in: CLOSED_STAGES }, stage_entered_at: { $lte: endOf(to) } } },
        { $project: { d: dayOf("$stage_entered_at"), den: { $literal: 1 }, n: { $cond: [{ $eq: ["$stage", WON_STAGE] }, 1, 0] } } },
        groupByDay,
      ])),
  },

  // Of the contracts ending in a period whose renewal is decided (renewed, or lost / expired), the share renewed.
  // Contracts still in discussion are not counted either way.
  "crm.renewal_rate": {
    load: async ({ tenantId, to }) =>
      rows(await Contract.aggregate([
        { $match: { tenantId, end_date: { $lte: endOf(to) }, $or: [{ renewal_status: { $in: ["Renewed", "Lost"] } }, { status: { $in: ["Renewed", "Expired"] } }] } },
        { $project: { d: dayOf("$end_date"), den: { $literal: 1 }, n: { $cond: [{ $or: [{ $eq: ["$renewal_status", "Renewed"] }, { $eq: ["$status", "Renewed"] }] }, 1, 0] } } },
        groupByDay,
      ])),
  },
};
