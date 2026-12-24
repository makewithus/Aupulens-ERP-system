import mongoose, { type ClientSession } from "mongoose";
import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import InventoryTransfer, { type InventoryTransferOperation } from "@/models/inventory/InventoryTransfer";
import Location from "@/models/inventory/Location";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import StockReservation from "@/models/inventory/StockReservation";
import StockQuant from "@/models/inventory/StockQuant";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import { customersNotVendors } from "@/lib/accounting/journalParties";
import PartyRole from "@/models/shared/PartyRole";
import { fiscalYearLabel } from "@/lib/accounting/ledgerStore";
import { getNextSequenceAtLeast } from "@/lib/sales/invoiceNumbering";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { convertQuantity, resolveItemAccount } from "@/lib/masters/itemService";
import { postEvent } from "@/lib/accounting/postEvent";
import { clearPreBilledPoOnReceipt } from "@/lib/accounting/grniClearing";
import { enqueueBusinessEvent } from "@/lib/events/outbox";
import { createDocument } from "@/lib/kernel";
import { KernelError, INVENTORY_TRANSFER_ROLES, type KernelActor, type TransitionContext } from "@/lib/kernel/types";
import { ensureDefaultLocations, loadInventoryItemMeta, productStockAccountId } from "@/lib/inventory/locations";
import {
  consumeOutboundLayers,
  createInboundLayer,
  InventoryValuationError,
  syncQuantSlice,
} from "@/lib/inventory/valuation";
import { recordPurchaseReceiptOnPo } from "@/lib/purchase/poEngine";
import { recordSalesDeliveryOnOrder } from "@/lib/sales/salesEngine";

/**
 * INV-01..INV-05 (Cross-module 06 pp. 2-7): Kernel transfer lifecycle, availability reservations,
 * append-only `stock_moves`, exact-paise valuation layer drawdowns, and atomic `postEvent` ledger entries.
 */

const INVENTORY_PRIVILEGED_OFFSET_ROLES = ["admin", "master-admin", "finance"];

const OP_NUMBER_TAG: Record<InventoryTransferOperation, string> = {
  receipt: "IN",
  delivery: "OUT",
  internal: "INT",
  return_in: "RETIN",
  return_out: "RETOUT",
  mfg_issue: "MFGI",
  mfg_output: "MFGO",
  adjustment: "ADJ",
};

/** REG-08 guard: receipts and purchase returns never accept a Sales-only customer as vendor partner. */
export async function assertValidReceiptPartner(
  tenantId: string,
  operation: string,
  partnerId: unknown,
  session?: ClientSession | null,
): Promise<void> {
  if (!partnerId || (operation !== "receipt" && operation !== "return_out")) return;
  const pid = String(partnerId);
  if (!mongoose.isValidObjectId(pid)) return;
  const oid = new mongoose.Types.ObjectId(pid);

  const [vendor, partyVendor, customer] = await Promise.all([
    mongoose.models?.Vendor ? Vendor.findOne({ _id: oid, tenantId }).select("_id").session(session ?? null).lean() : null,
    mongoose.models?.PartyRole
      ? PartyRole.findOne({ partyId: oid, tenantId, role: "vendor", status: { $ne: "blocked" } })
          .select("_id")
          .session(session ?? null)
          .lean()
      : null,
    mongoose.models?.Customer ? Customer.findOne({ _id: oid, tenantId }).select("_id").session(session ?? null).lean() : null,
  ]);

  // Purchase orders and bills keep their supplier as a contact, so one the company has ordered from or been billed by is a vendor.
  const supplies = async () =>
    Boolean(
      (await PurchaseOrder.exists({ tenantId, partnerId: oid }).session(session ?? null)) ||
        (await Invoice.exists({ tenantId, partnerId: oid, moveType: "in_invoice" }).session(session ?? null)),
    );
  if (customer && !vendor && !partyVendor && !(await supplies()) && (await customersNotVendors(tenantId, [pid])).length) {
    throw new KernelError("VALIDATION_ERROR", "A receipt partner must be a vendor, never a Sales customer.", {
      code: "INVALID_RECEIPT_PARTNER",
      partnerId: pid,
    });
  }
}

export async function beforeCreateInventoryTransfer(
  input: Record<string, unknown>,
  ctx: { tenantId: string; actor: KernelActor; session: ClientSession | null },
): Promise<Record<string, unknown>> {
  if (ctx.actor.kind !== "system" && !INVENTORY_TRANSFER_ROLES.includes(ctx.actor.role ?? "")) {
    throw new KernelError(
      "FORBIDDEN",
      `Role "${ctx.actor.role ?? "none"}" is not permitted to create inventory transfers.`,
    );
  }
  const opRaw = String(input.operation ?? "").trim();
  const operation: InventoryTransferOperation = (
    opRaw === "incoming"
      ? "receipt"
      : opRaw === "outgoing"
        ? "delivery"
        : opRaw || "receipt"
  ) as InventoryTransferOperation;

  await assertValidReceiptPartner(ctx.tenantId, operation, input.partyId, ctx.session);

  const scheduledAt = input.scheduledAt ? new Date(String(input.scheduledAt)) : new Date();
  const { warehouseId, byKind } = await ensureDefaultLocations(
    ctx.tenantId,
    input.warehouseId ? String(input.warehouseId) : undefined,
    ctx.actor.id,
    ctx.session,
  );

  const internalLoc = byKind.internal;
  const defaultLocationsForOp = (): { from: mongoose.Types.ObjectId; to: mongoose.Types.ObjectId } => {
    switch (operation) {
      case "receipt":
        return { from: byKind.supplier._id as mongoose.Types.ObjectId, to: internalLoc._id as mongoose.Types.ObjectId };
      case "delivery":
        return { from: internalLoc._id as mongoose.Types.ObjectId, to: byKind.customer._id as mongoose.Types.ObjectId };
      case "return_in":
        return { from: byKind.customer._id as mongoose.Types.ObjectId, to: internalLoc._id as mongoose.Types.ObjectId };
      case "return_out":
        return { from: internalLoc._id as mongoose.Types.ObjectId, to: byKind.supplier._id as mongoose.Types.ObjectId };
      case "mfg_issue":
        return { from: internalLoc._id as mongoose.Types.ObjectId, to: byKind.production._id as mongoose.Types.ObjectId };
      case "mfg_output":
        return { from: byKind.production._id as mongoose.Types.ObjectId, to: internalLoc._id as mongoose.Types.ObjectId };
      case "adjustment":
        return { from: byKind.adjustment._id as mongoose.Types.ObjectId, to: internalLoc._id as mongoose.Types.ObjectId };
      case "internal":
      default:
        return { from: internalLoc._id as mongoose.Types.ObjectId, to: internalLoc._id as mongoose.Types.ObjectId };
    }
  };
  const defaults = defaultLocationsForOp();

  const rawLines = Array.isArray(input.lines) ? (input.lines as Array<Record<string, unknown>>) : [];
  if (rawLines.length === 0) {
    throw new KernelError("VALIDATION_ERROR", "Transfer requires at least one line.");
  }

  const normalizedLines = [];
  for (const line of rawLines) {
    if (!line.itemId || !mongoose.isValidObjectId(String(line.itemId))) {
      throw new KernelError("VALIDATION_ERROR", "Each transfer line requires a valid itemId.");
    }
    const meta = await loadInventoryItemMeta(ctx.tenantId, String(line.itemId), ctx.session);
    const qtyDemand = Number(line.qtyDemand ?? 0);
    const qtyDone = Number(line.qtyDone ?? 0);
    if (!(qtyDemand > 0 || qtyDone > 0)) {
      throw new KernelError("VALIDATION_ERROR", "Each transfer line must specify a positive quantity.");
    }
    const sanitized: Record<string, unknown> = {
      itemId: new mongoose.Types.ObjectId(String(line.itemId)),
      itemCode: line.itemCode ? String(line.itemCode) : meta?.code,
      itemName: line.itemName ? String(line.itemName) : meta?.name,
      uom: String(line.uom || meta?.baseUom || "PCS"),
      qtyDemand: Math.max(0, qtyDemand),
      qtyDone: Math.max(0, qtyDone),
      fromLocationId: line.fromLocationId
        ? new mongoose.Types.ObjectId(String(line.fromLocationId))
        : defaults.from,
      toLocationId: line.toLocationId
        ? new mongoose.Types.ObjectId(String(line.toLocationId))
        : defaults.to,
    };
    if (line.lotId && mongoose.isValidObjectId(String(line.lotId))) {
      sanitized.lotId = new mongoose.Types.ObjectId(String(line.lotId));
    }
    if (Array.isArray(line.serials)) {
      sanitized.serials = line.serials.map((s) => String(s));
    }
    if (line.sourceLineId && mongoose.isValidObjectId(String(line.sourceLineId))) {
      sanitized.sourceLineId = new mongoose.Types.ObjectId(String(line.sourceLineId));
    }
    if (line.dims && typeof line.dims === "object" && !Array.isArray(line.dims)) {
      sanitized.dims = line.dims;
    }
    if (line.unitCostMinor !== undefined && line.unitCostMinor !== null) {
      const uc = Number(line.unitCostMinor);
      if (!Number.isFinite(uc) || uc < 0) {
        throw new KernelError("VALIDATION_ERROR", "unitCostMinor must be a non-negative finite number.");
      }
      sanitized.unitCostMinor = Math.round(uc);
    }
    if (line.valueMinor !== undefined && line.valueMinor !== null) {
      const vm = Number(line.valueMinor);
      if (!Number.isFinite(vm) || vm < 0) {
        throw new KernelError("VALIDATION_ERROR", "valueMinor must be a non-negative finite number.");
      }
      sanitized.valueMinor = Math.round(vm);
    }
    if (line.offsetAccountId !== undefined && line.offsetAccountId !== null && String(line.offsetAccountId).trim() !== "") {
      if (ctx.actor.kind !== "system" && !INVENTORY_PRIVILEGED_OFFSET_ROLES.includes(ctx.actor.role ?? "")) {
        throw new KernelError(
          "FORBIDDEN",
          "Only finance or admin roles may specify an adjustment offset account.",
        );
      }
      const offId = String(line.offsetAccountId).trim();
      if (!mongoose.isValidObjectId(offId)) {
        throw new KernelError("VALIDATION_ERROR", "offsetAccountId must be a valid ObjectId.");
      }
      const acc = await Account.findOne({ _id: offId, tenantId: ctx.tenantId, isPosting: { $ne: false } })
        .select("_id")
        .session(ctx.session ?? null)
        .lean();
      if (!acc) {
        throw new KernelError("VALIDATION_ERROR", "offsetAccountId is not an active posting account for this tenant.");
      }
      sanitized.offsetAccountId = new mongoose.Types.ObjectId(offId);
    }
    normalizedLines.push(sanitized);
  }

  let number = input.number ? String(input.number).trim() : "";
  if (!number) {
    const fy = fiscalYearLabel(scheduledAt);
    const tag = OP_NUMBER_TAG[operation] || "XFR";
    const prefix = `WH/${tag}/${fy}/`;
    const seq = await getNextSequenceAtLeast(ctx.tenantId, `inventory_transfer:${tag}:${fy}`, 1, ctx.session ?? undefined);
    number = `${prefix}${String(seq).padStart(5, "0")}`;
  }

  return {
    ...input,
    operation,
    warehouseId,
    scheduledAt,
    number,
    lines: normalizedLines,
  };
}

function toBaseUnits(
  meta: NonNullable<Awaited<ReturnType<typeof loadInventoryItemMeta>>>,
  qty: number,
  fromUom: string,
): number {
  if (!fromUom || fromUom.trim().toLowerCase() === meta.baseUom.trim().toLowerCase()) {
    return qty;
  }
  const conv = convertQuantity({ base: meta.baseUom, conversions: meta.conversions }, qty, fromUom, meta.baseUom);
  return conv.quantity;
}

export async function resolveInventoryGlAccounts(
  tenantId: string,
  meta: NonNullable<Awaited<ReturnType<typeof loadInventoryItemMeta>>>,
  offsetRole: "cogs" | "inventory_change" = "cogs",
  session?: ClientSession | null,
): Promise<{ inventory: string; cogs: string; priceVariance: string; offset: string }> {
  if (meta.source === "item_master") {
    const [invAcc, cogsAcc, pvAcc, offAcc] = await Promise.all([
      resolveItemAccount(tenantId, { _id: new mongoose.Types.ObjectId(meta.id), accounts: meta.accounts, categoryId: meta.categoryId }, "inventory"),
      resolveItemAccount(tenantId, { _id: new mongoose.Types.ObjectId(meta.id), accounts: meta.accounts, categoryId: meta.categoryId }, "cogs"),
      resolveItemAccount(tenantId, { _id: new mongoose.Types.ObjectId(meta.id), accounts: meta.accounts, categoryId: meta.categoryId }, "price_variance"),
      getRoleAccount(tenantId, offsetRole, { session }).catch(() => null),
    ]);
    return {
      inventory: invAcc.accountId,
      cogs: cogsAcc.accountId,
      priceVariance: pvAcc.accountId,
      offset: offAcc ? String(offAcc._id) : cogsAcc.accountId,
    };
  }
  // One at a time: these reads share the transaction's session.
  const inventory = await productStockAccountId(tenantId, meta.id, session);
  const cogsRole = await getRoleAccount(tenantId, "cogs", { session });
  const invChangeRole = await getRoleAccount(tenantId, offsetRole, { session }).catch(() => null);
  return {
    inventory,
    cogs: String(cogsRole._id),
    priceVariance: String(cogsRole._id),
    offset: invChangeRole ? String(invChangeRole._id) : String(cogsRole._id),
  };
}

export async function reserveTransferEffects(ctx: TransitionContext): Promise<void> {
  const { tenantId, doc, session } = ctx;
  const lines = Array.isArray(doc.lines) ? doc.lines : [];
  const locIds = [...new Set(lines.flatMap((l: any) => [String(l.fromLocationId), String(l.toLocationId)]))];
  const locs = await Location.find({ tenantId, _id: { $in: locIds } }).session(session ?? null).lean<any[]>();
  const locById = new Map(locs.map((l) => [String(l._id), l]));

  for (const l of lines) {
    const fromLoc = locById.get(String(l.fromLocationId));
    if (!fromLoc || fromLoc.kind !== "internal") continue;

    const meta = await loadInventoryItemMeta(tenantId, String(l.itemId), session);
    if (!meta) throw new KernelError("VALIDATION_ERROR", `Item ${String(l.itemId)} not found.`);

    const qtyNeed = Number(l.qtyDemand || l.qtyDone || 0);
    if (!(qtyNeed > 0)) continue;
    const baseQty = toBaseUnits(meta, qtyNeed, String(l.uom || meta.baseUom));
    const lotKey = l.lotId ? String(l.lotId) : "default";

    const quant = await StockQuant.findOne({
      tenantId,
      itemId: l.itemId,
      locationId: fromLoc._id,
      lotKey,
    })
      .session(session ?? null)
      .lean<any>();
    const available = Math.max(0, Number(quant?.onHand || 0) - Number(quant?.reserved || 0));

    if (available < baseQty && !meta.allowNegativeStock) {
      throw new KernelError(
        "GUARD_FAILED",
        `INSUFFICIENT_STOCK: ${meta.name} has ${available} available at ${fromLoc.code}, need ${baseQty}.`,
        { code: "INSUFFICIENT_STOCK", itemId: meta.id, available, requested: baseQty },
      );
    }

    await StockReservation.create(
      [
        {
          tenantId,
          transferId: doc._id,
          itemId: l.itemId,
          warehouseId: fromLoc.warehouseId,
          locationId: fromLoc._id,
          ...(l.lotId ? { lotId: l.lotId } : {}),
          qty: baseQty,
          forDoc: {
            type: doc.source?.type || "inventory.transfer",
            id: doc.source?.id || doc._id,
            lineId: l._id,
          },
          state: "active",
        },
      ],
      { session: session ?? undefined },
    );

    await syncQuantSlice(
      {
        tenantId,
        itemId: new mongoose.Types.ObjectId(meta.id),
        warehouseId: fromLoc.warehouseId,
        locationId: fromLoc._id,
        ...(l.lotId ? { lotId: l.lotId } : {}),
        reservedDelta: baseQty,
      },
      session,
    );
  }
}

export async function releaseTransferReservations(ctx: TransitionContext): Promise<void> {
  const { tenantId, doc, session } = ctx;
  const active = await StockReservation.find({ tenantId, transferId: doc._id, state: "active" })
    .session(session ?? null)
    .lean<any[]>();
  if (active.length === 0) return;

  await StockReservation.updateMany(
    { _id: { $in: active.map((a) => a._id) }, tenantId },
    { $set: { state: ctx.toState === "done" ? "consumed" : "released" } },
    { session: session ?? undefined },
  );

  for (const r of active) {
    await syncQuantSlice(
      {
        tenantId,
        itemId: r.itemId,
        warehouseId: r.warehouseId,
        locationId: r.locationId,
        ...(r.lotId ? { lotId: r.lotId } : {}),
        reservedDelta: -Number(r.qty || 0),
      },
      session,
    );
  }
}

export async function validateTransferEffects(ctx: TransitionContext): Promise<Record<string, unknown>> {
  const { tenantId, doc, actor, session } = ctx;
  const operation = doc.operation as InventoryTransferOperation;
  const lines = Array.isArray(doc.lines) ? doc.lines : [];
  if (lines.length === 0) {
    throw new KernelError("VALIDATION_ERROR", "Cannot validate an empty transfer.");
  }

  // Release any active reservations held by this transfer inside the same tx before moving stock
  await releaseTransferReservations(ctx);

  const locIds = [...new Set(lines.flatMap((l: any) => [String(l.fromLocationId), String(l.toLocationId)]))];
  const locs = await Location.find({ tenantId, _id: { $in: locIds } }).session(session ?? null).lean<any[]>();
  const locById = new Map(locs.map((l) => [String(l._id), l]));

  const doneAt = ctx.payload?.doneAt ? new Date(String(ctx.payload.doneAt)) : doc.scheduledAt ? new Date(doc.scheduledAt) : new Date();
  const moveDocs: Array<Record<string, unknown>> = [];
  const ledgerLines: Array<Record<string, unknown>> = [];
  const updatedTransferLines: any[] = [];
  let postableEventType: string | null = null;
  const eventIdPre = new mongoose.Types.ObjectId();

  for (const rawLine of lines) {
    const qty = Number(rawLine.qtyDone > 0 ? rawLine.qtyDone : rawLine.qtyDemand || 0);
    if (!(qty > 0)) {
      updatedTransferLines.push(rawLine);
      continue;
    }

    const fromLoc = locById.get(String(rawLine.fromLocationId));
    const toLoc = locById.get(String(rawLine.toLocationId));
    if (!fromLoc || !toLoc) {
      throw new KernelError("VALIDATION_ERROR", "Transfer line references an unknown location.");
    }

    const meta = await loadInventoryItemMeta(tenantId, String(rawLine.itemId), session);
    if (!meta) throw new KernelError("VALIDATION_ERROR", `Item ${String(rawLine.itemId)} not found.`);

    const qtyBase = toBaseUnits(meta, qty, String(rawLine.uom || meta.baseUom));
    const fromInt = fromLoc.kind === "internal";
    const toInt = toLoc.kind === "internal";
    if (operation === "mfg_issue" || operation === "mfg_output") {
      throw new KernelError(
        "VALIDATION_ERROR",
        `Transfer operation "${operation}" is blocked until WIP journal posting is enabled.`,
      );
    }
    const validLocPair =
      (operation === "receipt" && fromLoc.kind === "supplier" && toInt) ||
      (operation === "delivery" && fromInt && toLoc.kind === "customer") ||
      (operation === "return_in" && fromLoc.kind === "customer" && toInt) ||
      (operation === "return_out" && fromInt && toLoc.kind === "supplier") ||
      (operation === "internal" && fromInt && toInt) ||
      (operation === "adjustment" &&
        (((fromLoc.kind === "adjustment" || fromLoc.kind === "scrap") && toInt) ||
          (fromInt && (toLoc.kind === "adjustment" || toLoc.kind === "scrap"))));
    if (!validLocPair) {
      throw new KernelError(
        "VALIDATION_ERROR",
        `Invalid location pair (${fromLoc.kind} -> ${toLoc.kind}) for operation "${operation}".`,
      );
    }
    let verifiedOffsetAccountId: string | undefined;
    if (operation === "adjustment" && rawLine.offsetAccountId) {
      if (actor.kind !== "system" && !INVENTORY_PRIVILEGED_OFFSET_ROLES.includes(actor.role ?? "")) {
        throw new KernelError(
          "FORBIDDEN",
          "Only finance or admin roles may post an adjustment to a custom offset account.",
        );
      }
      const offId = String(rawLine.offsetAccountId);
      if (!mongoose.isValidObjectId(offId)) {
        throw new KernelError("VALIDATION_ERROR", "offsetAccountId must be a valid ObjectId.");
      }
      const acc = await Account.findOne({ _id: offId, tenantId, isPosting: { $ne: false } })
        .select("_id")
        .session(session ?? null)
        .lean();
      if (!acc) {
        throw new KernelError("VALIDATION_ERROR", "offsetAccountId is not an active posting account for this tenant.");
      }
      verifiedOffsetAccountId = offId;
    }
    const moveId = new mongoose.Types.ObjectId();
    const glAccounts = await resolveInventoryGlAccounts(
      tenantId,
      meta,
      operation === "adjustment" ? "inventory_change" : "cogs",
      session,
    );

    const dims: Record<string, string> = { ...(rawLine.dims ?? {}) };
    if (!dims.branchId && toInt && toLoc.branchId) dims.branchId = toLoc.branchId;
    if (!dims.branchId && fromInt && fromLoc.branchId) dims.branchId = fromLoc.branchId;

    let unitCostMinor = 0;
    let valueMinor = 0;
    let cogsValueMinor = 0;
    let varianceMinor = 0;

    if (!fromInt && toInt) {
      // Inbound into internal stock (receipt, return_in, mfg_output, positive adjustment)
      valueMinor =
        rawLine.valueMinor !== undefined && rawLine.valueMinor !== null
          ? Math.round(Number(rawLine.valueMinor))
          : rawLine.unitCostMinor !== undefined && rawLine.unitCostMinor !== null
            ? Math.round(qty * Number(rawLine.unitCostMinor))
            : Math.round(qtyBase * meta.standardCostMinor);
      unitCostMinor = qtyBase > 0 ? Math.round(valueMinor / qtyBase) : 0;

      await createInboundLayer(
        {
          tenantId,
          itemId: new mongoose.Types.ObjectId(meta.id),
          warehouseId: toLoc.warehouseId,
          locationId: toLoc._id,
          moveId,
          qtyIn: qtyBase,
          valueMinor,
          at: doneAt,
        },
        session,
      );
      await syncQuantSlice(
        {
          tenantId,
          itemId: new mongoose.Types.ObjectId(meta.id),
          warehouseId: toLoc.warehouseId,
          locationId: toLoc._id,
          ...(rawLine.lotId ? { lotId: rawLine.lotId } : {}),
          onHandDelta: qtyBase,
        },
        session,
      );

      if (operation === "receipt") {
        postableEventType = "inventory.receipt.validated";
        ledgerLines.push({
          itemId: meta.id,
          itemCode: meta.code,
          qty: qtyBase,
          valueMinor,
          dims,
          accounts: { inventory: glAccounts.inventory },
        });
      } else if (operation === "return_in") {
        postableEventType = "inventory.delivery.validated";
        ledgerLines.push({
          itemId: meta.id,
          itemCode: meta.code,
          qty: qtyBase,
          valueMinor: -valueMinor,
          cogsValueMinor: -valueMinor,
          varianceMinor: 0,
          dims,
          accounts: { inventory: glAccounts.inventory, cogs: glAccounts.cogs, priceVariance: glAccounts.priceVariance },
        });
      } else if (operation === "adjustment") {
        postableEventType = "inventory.adjustment.validated";
        ledgerLines.push({
          itemId: meta.id,
          itemCode: meta.code,
          qty: qtyBase,
          valueDeltaMinor: valueMinor,
          dims,
          accounts: {
            inventory: glAccounts.inventory,
            offset: verifiedOffsetAccountId ?? glAccounts.offset,
          },
        });
      }
    } else if (fromInt && !toInt) {
      // Outbound from internal stock (delivery, return_out, mfg_issue, negative adjustment)
      const quant = await StockQuant.findOne({
        tenantId,
        itemId: new mongoose.Types.ObjectId(meta.id),
        locationId: fromLoc._id,
        lotKey: rawLine.lotId ? String(rawLine.lotId) : "default",
      })
        .session(session ?? null)
        .lean<any>();
      const available = Math.max(0, Number(quant?.onHand || 0) - Number(quant?.reserved || 0));
      if (available < qtyBase && !meta.allowNegativeStock) {
        throw new KernelError(
          "GUARD_FAILED",
          `INSUFFICIENT_STOCK: ${meta.name} has ${available} available, cannot deliver ${qtyBase}.`,
          { code: "INSUFFICIENT_STOCK", itemId: meta.id, available, requested: qtyBase },
        );
      }

      let consumed;
      try {
        consumed = await consumeOutboundLayers(
          {
            tenantId,
            itemId: new mongoose.Types.ObjectId(meta.id),
            warehouseId: fromLoc.warehouseId,
            locationId: fromLoc._id,
            moveId,
            at: doneAt,
            qty: qtyBase,
            method: meta.valuation,
            standardCostMinor: meta.standardCostMinor,
            allowNegativeStock: meta.allowNegativeStock,
          },
          session,
        );
      } catch (err) {
        if (err instanceof InventoryValuationError) {
          throw new KernelError("GUARD_FAILED", err.message, { code: err.code });
        }
        throw err;
      }

      valueMinor = consumed.layerCostMinor;
      cogsValueMinor = consumed.issueValueMinor;
      varianceMinor = consumed.varianceMinor;
      unitCostMinor = consumed.unitCostMinor;

      await syncQuantSlice(
        {
          tenantId,
          itemId: new mongoose.Types.ObjectId(meta.id),
          warehouseId: fromLoc.warehouseId,
          locationId: fromLoc._id,
          ...(rawLine.lotId ? { lotId: rawLine.lotId } : {}),
          onHandDelta: -qtyBase,
        },
        session,
      );

      if (operation === "delivery") {
        postableEventType = "inventory.delivery.validated";
        ledgerLines.push({
          itemId: meta.id,
          itemCode: meta.code,
          qty: qtyBase,
          valueMinor,
          cogsValueMinor,
          varianceMinor,
          dims,
          accounts: { inventory: glAccounts.inventory, cogs: glAccounts.cogs, priceVariance: glAccounts.priceVariance },
        });
      } else if (operation === "return_out") {
        postableEventType = "inventory.receipt.validated";
        ledgerLines.push({
          itemId: meta.id,
          itemCode: meta.code,
          qty: qtyBase,
          valueMinor: -valueMinor,
          dims,
          accounts: { inventory: glAccounts.inventory },
        });
      } else if (operation === "adjustment") {
        postableEventType = "inventory.adjustment.validated";
        ledgerLines.push({
          itemId: meta.id,
          itemCode: meta.code,
          qty: qtyBase,
          valueDeltaMinor: -valueMinor,
          dims,
          accounts: {
            inventory: glAccounts.inventory,
            offset: verifiedOffsetAccountId ?? glAccounts.offset,
          },
        });
      }
    } else if (fromInt && toInt) {
      // Internal move (same branch -> no GL entry; cross-branch -> branch transfer journal)
      let consumed;
      try {
        consumed = await consumeOutboundLayers(
          {
            tenantId,
            itemId: new mongoose.Types.ObjectId(meta.id),
            warehouseId: fromLoc.warehouseId,
            locationId: fromLoc._id,
            moveId,
            at: doneAt,
            qty: qtyBase,
            method: meta.valuation,
            standardCostMinor: meta.standardCostMinor,
            allowNegativeStock: meta.allowNegativeStock,
          },
          session,
        );
      } catch (err) {
        if (err instanceof InventoryValuationError) {
          throw new KernelError("GUARD_FAILED", err.message, { code: err.code });
        }
        throw err;
      }
      valueMinor = consumed.layerCostMinor;
      unitCostMinor = consumed.unitCostMinor;

      await createInboundLayer(
        {
          tenantId,
          itemId: new mongoose.Types.ObjectId(meta.id),
          warehouseId: toLoc.warehouseId,
          locationId: toLoc._id,
          moveId,
          qtyIn: qtyBase,
          valueMinor,
          at: doneAt,
        },
        session,
      );
      await syncQuantSlice(
        {
          tenantId,
          itemId: new mongoose.Types.ObjectId(meta.id),
          warehouseId: fromLoc.warehouseId,
          locationId: fromLoc._id,
          ...(rawLine.lotId ? { lotId: rawLine.lotId } : {}),
          onHandDelta: -qtyBase,
        },
        session,
      );
      await syncQuantSlice(
        {
          tenantId,
          itemId: new mongoose.Types.ObjectId(meta.id),
          warehouseId: toLoc.warehouseId,
          locationId: toLoc._id,
          ...(rawLine.lotId ? { lotId: rawLine.lotId } : {}),
          onHandDelta: qtyBase,
        },
        session,
      );

      const fromBranch = fromLoc.branchId || String(fromLoc.warehouseId);
      const toBranch = toLoc.branchId || String(toLoc.warehouseId);
      if (fromBranch !== toBranch) {
        postableEventType = "inventory.transfer.validated";
        ledgerLines.push({
          itemId: meta.id,
          itemCode: meta.code,
          qty: qtyBase,
          valueMinor,
          fromDims: { ...dims, branchId: fromBranch },
          toDims: { ...dims, branchId: toBranch },
          accounts: { inventory: glAccounts.inventory },
        });
      }
    }

    moveDocs.push({
      _id: moveId,
      tenantId,
      transferId: doc._id,
      lineId: rawLine._id ?? new mongoose.Types.ObjectId(),
      itemId: new mongoose.Types.ObjectId(meta.id),
      warehouseId: toInt ? toLoc.warehouseId : fromLoc.warehouseId,
      ...(rawLine.lotId ? { lotId: rawLine.lotId } : {}),
      ...(Array.isArray(rawLine.serials) && rawLine.serials[0] ? { serial: String(rawLine.serials[0]) } : {}),
      fromLocationId: fromLoc._id,
      toLocationId: toLoc._id,
      qty: qtyBase,
      unitCostMinor,
      valueMinor,
      at: doneAt,
      eventId: eventIdPre,
      dims,
    });

    updatedTransferLines.push({
      ...rawLine,
      qtyDone: qty,
      unitCostMinor,
      valueMinor,
      dims,
    });
  }

  let journalEntryId: mongoose.Types.ObjectId | undefined;
  if (postableEventType && ledgerLines.length > 0 && ledgerLines.some((l) => (l.valueMinor ?? l.valueDeltaMinor ?? 0) !== 0)) {
    const postRes = await postEvent(
      { tenantId, actor, session },
      {
        type: postableEventType,
        version: 1,
        docId: String(doc._id),
        docNumber: doc.number,
        occurredAt: doneAt,
        module: "inventory",
        eventId: String(eventIdPre),
        payload: {
          version: 1,
          docNumber: doc.number,
          documentId: String(doc._id),
          ...(doc.partyId ? { partnerId: String(doc.partyId) } : {}),
          lines: ledgerLines,
          occurredAt: doneAt.toISOString(),
        },
      },
    );

    if (postRes.ok === false) {
      throw new KernelError("GUARD_FAILED", postRes.detail, { code: postRes.code, at: postRes.at });
    }
    journalEntryId = postRes.entryId;

    if (operation === "receipt" && (doc.source?.number || doc.source?.id)) {
      await clearPreBilledPoOnReceipt({
        tenantId,
        poReference: doc.source?.number ? String(doc.source.number) : undefined,
        poId: doc.source?.type === "purchase.order" ? doc.source.id : undefined,
        receiptJournalEntryId: journalEntryId,
        receivedLines: moveDocs.map((m) => ({
          productId: m.itemId,
          qty: Number(m.qty) || 0,
          valueMinor: Math.round(Number(m.valueMinor) || 0),
        })),
        occurredAt: doneAt,
        createdBy: actor.id,
        tx: { session: session ?? null, afterCommit: ctx.afterCommit as unknown as Array<() => Promise<void>> },
      });
    }

    await enqueueBusinessEvent({
      tenantId,
      eventKey: postableEventType,
      idempotencyKey: `${postableEventType}:${String(doc._id)}`,
      payload: {
        version: 1,
        docNumber: doc.number,
        documentId: String(doc._id),
        lines: ledgerLines,
        occurredAt: doneAt.toISOString(),
      },
      session,
    });
  }

  if (moveDocs.length > 0) {
    const withJournal = moveDocs.map((m) => (journalEntryId ? { ...m, journalEntryId } : m));
    await StockLedgerMove.insertMany(withJournal, { session: session ?? undefined });
  }

  // PRC-02: update linked PurchaseOrder receivedQty, status & SupplierScore inside this same transaction
  await recordPurchaseReceiptOnPo(
    tenantId,
    {
      _id: doc._id,
      operation: String(doc.operation),
      partyId: doc.partyId,
      source: doc.source as { type?: string; id?: unknown } | undefined,
      doneAt,
    },
    updatedTransferLines,
    session,
  );

  // SAL-02: update linked SaleOrder qtyDelivered & status inside this same transaction
  await recordSalesDeliveryOnOrder(
    tenantId,
    {
      _id: doc._id,
      operation: String(doc.operation),
      source: doc.source as { type?: string; id?: unknown } | undefined,
      doneAt,
    },
    updatedTransferLines,
    session,
  );

  return {
    doneAt,
    lines: updatedTransferLines,
    ...(journalEntryId ? { journalEntryId } : {}),
    stockMoveIds: moveDocs.map((m) => m._id),
  };
}

/**
 * Creates a return transfer reversing an executed delivery (`return_in`) or receipt (`return_out`).
 */
export async function createReturnTransfer(
  tenantId: string,
  sourceTransferId: string,
  actor: KernelActor,
  idempotencyKey?: string,
) {
  const src = await InventoryTransfer.findOne({ _id: sourceTransferId, tenantId }).lean<any>();
  if (!src) throw new KernelError("DOC_NOT_FOUND", "Source transfer not found.");
  if (src.state !== "done") throw new KernelError("INVALID_TRANSITION", "Only done transfers can be returned.");

  const returnOp: InventoryTransferOperation =
    src.operation === "delivery"
      ? "return_in"
      : src.operation === "receipt"
        ? "return_out"
        : "internal";

  const reversedLines = (src.lines ?? []).map((l: any) => ({
    itemId: String(l.itemId),
    uom: l.uom,
    qtyDemand: l.qtyDone > 0 ? l.qtyDone : l.qtyDemand,
    qtyDone: l.qtyDone > 0 ? l.qtyDone : l.qtyDemand,
    fromLocationId: String(l.toLocationId),
    toLocationId: String(l.fromLocationId),
    ...(l.lotId ? { lotId: String(l.lotId) } : {}),
    ...(l.unitCostMinor !== undefined ? { unitCostMinor: l.unitCostMinor } : {}),
    ...(l.valueMinor !== undefined ? { valueMinor: l.valueMinor } : {}),
    dims: l.dims,
  }));

  return createDocument({
    tenantId,
    docType: "inventory.transfer",
    actor,
    idempotencyKey,
    data: {
      operation: returnOp,
      partyId: src.partyId ? String(src.partyId) : undefined,
      warehouseId: String(src.warehouseId),
      source: { type: src.operation === "delivery" ? "sales.return" : "purchase.return", id: src._id, number: src.number },
      reversedTransferId: src._id,
      lines: reversedLines,
    },
  });
}

