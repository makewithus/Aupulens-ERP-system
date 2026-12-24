import mongoose, { type ClientSession } from "mongoose";
import Bom, { type IBom } from "@/models/manufacturing/Bom";
import Inspection from "@/models/manufacturing/Inspection";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import OperationReport from "@/models/manufacturing/OperationReport";
import Routing from "@/models/manufacturing/Routing";
import WorkCentre from "@/models/manufacturing/WorkCentre";
import Organization from "@/models/admin/Organization";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import StockQuant from "@/models/inventory/StockQuant";
import ItemMaster from "@/models/shared/ItemMaster";
import { MFG_KERNEL_STATE, type ProductionStatus } from "@/lib/constants/statuses";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { postEvent } from "@/lib/accounting/postEvent";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { enqueueBusinessEvent } from "@/lib/events/outbox";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";
import { fiscalYearLabel } from "@/lib/accounting/ledgerStore";
import { getNextSequenceAtLeast } from "@/lib/sales/invoiceNumbering";
import { resolveDocumentDimensions } from "@/lib/org/dimensions";
import { ensureDefaultLocations, loadInventoryItemMeta, productStockAccountId } from "@/lib/inventory/locations";
import { consumeOutboundLayers, createInboundLayer, InventoryValuationError, syncQuantSlice } from "@/lib/inventory/valuation";
import { resolveItemAccount } from "@/lib/masters/itemService";
import { KernelError, type KernelActor, type TransitionContext } from "@/lib/kernel/types";
import { ENGINE_MISMATCH, engineMismatchMessage } from "@/lib/platform/documentEngine";

/**
 * MFG-01..05 (Cross-module 10 pp. 2-4):
 * BOMs with cycle checks & multi-level cost roll-up, Routings/WorkCentres,
 * Kernel Production Orders (`draft -> confirmed -> released -> in_progress -> done -> closed`),
 * RM issue into WIP, shop-floor operation/scrap reporting, and GT-MFG-1 actual WIP costing into FG + GL!
 */

export class MfgEngineError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "MfgEngineError";
  }
}

function compactDims(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object") return {};
  const src = typeof (raw as any).toObject === "function" ? (raw as any).toObject() : (raw as Record<string, unknown>);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(src)) {
    if (typeof v === "string" && v.length > 0) out[k] = v;
  }
  return out;
}

export async function isKernelMfgEnabled(tenantId: string, session?: ClientSession | null): Promise<boolean> {
  const org = await Organization.findOne({ subdomain: tenantId })
    .select("settings.kernel.manufacturing.enabled")
    .session(session ?? null)
    .lean<any>();
  return Boolean(org?.settings?.kernel?.manufacturing?.enabled);
}

/** New production orders run on the kernel stock engine only when both modules are on (stock is kept there). */
export async function runsKernelProduction(tenantId: string): Promise<boolean> {
  return (await isKernelModuleEnabled(tenantId, "manufacturing")) && (await isKernelModuleEnabled(tenantId, "inventory"));
}

async function detectBomCycle(tenantId: string, rootItemId: string, childItemIds: string[]): Promise<void> {
  const visited = new Set<string>([rootItemId]);
  const queue = [...childItemIds];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur)) {
      throw new MfgEngineError("BOM_CYCLE", 422, `BOM circular reference detected involving item "${cur}".`);
    }
    visited.add(cur);
    const subBom = await Bom.findOne({ tenantId, itemId: cur, active: true }).sort({ version: -1 }).lean<IBom | null>();
    if (subBom) {
      for (const l of subBom.lines) queue.push(String(l.itemId));
    }
  }
}

export async function computeBomRollUpCostMinor(
  tenantId: string,
  bom: Pick<IBom, "itemId" | "qtyBase" | "lines" | "routingId">,
  depth = 0,
): Promise<{ totalBatchCostMinor: number; unitCostMinor: number; materialMinor: number; conversionMinor: number }> {
  if (depth > 15) {
    throw new MfgEngineError("BOM_DEPTH_EXCEEDED", 422, "BOM nesting exceeds 15 levels (possible cycle).");
  }
  const qtyBase = Math.max(0.0001, Number(bom.qtyBase || 1));
  let materialMinor = 0;

  for (const line of bom.lines) {
    const effQty = Number(line.qtyPer) * (1 + Number(line.scrapPct || 0) / 100);
    const subBom = await Bom.findOne({ tenantId, itemId: line.itemId, active: true }).sort({ version: -1 }).lean<IBom | null>();
    let compUnitCostMinor = 0;
    if (subBom) {
      const subRoll = await computeBomRollUpCostMinor(tenantId, subBom, depth + 1);
      compUnitCostMinor = subRoll.unitCostMinor;
    } else {
      const meta = await loadInventoryItemMeta(tenantId, String(line.itemId));
      if (meta?.standardCostMinor) {
        compUnitCostMinor = meta.standardCostMinor;
      } else {
        const im = await ItemMaster.findOne({ tenantId, _id: line.itemId }).select("standardCostMinor").lean<any>();
        compUnitCostMinor = Number(im?.standardCostMinor ?? 0);
      }
    }
    materialMinor += Math.round(effQty * compUnitCostMinor);
  }

  let conversionMinor = 0;
  if (bom.routingId) {
    const routing = await Routing.findOne({ tenantId, _id: bom.routingId }).lean<any>();
    if (routing?.operations?.length) {
      const wcIds = routing.operations.map((o: any) => o.workCentreId);
      const wcs = await WorkCentre.find({ tenantId, _id: { $in: wcIds } }).lean<any[]>();
      const wcMap = new Map(wcs.map((w) => [String(w._id), w]));
      for (const op of routing.operations) {
        const wc = wcMap.get(String(op.workCentreId));
        const totalHours = (Number(op.setupMinutes || 0) + Number(op.runMinutesPerUnit || 0) * qtyBase) / 60;
        const wcCost = wc
          ? Math.round(totalHours * (Number(wc.hourlyOverheadRateMinor || 0) + Number(wc.hourlyLabourRateMinor || 0)))
          : 0;
        const subCost = op.isSubcontract ? Math.round(Number(op.subcontractRateMinor || 0) * qtyBase) : 0;
        conversionMinor += wcCost + subCost;
      }
    }
  }

  const totalBatchCostMinor = materialMinor + conversionMinor;
  return {
    totalBatchCostMinor,
    unitCostMinor: Math.round(totalBatchCostMinor / qtyBase),
    materialMinor,
    conversionMinor,
  };
}

export async function createVersionedBom(input: {
  tenantId: string;
  itemId: string;
  number?: string;
  bomType?: "manufacture" | "kit" | "subcontract";
  qtyBase?: number;
  lines: Array<{ itemId: string; itemCode?: string; qtyPer: number; uom?: string; scrapPct?: number; operationSeq?: number }>;
  byproducts?: Array<{ itemId: string; itemCode?: string; qtyPer: number; uom?: string; costCreditPct?: number }>;
  routingId?: string;
  actorId: string;
}) {
  if (!input.lines.length) {
    throw new MfgEngineError("BOM_EMPTY", 422, "BOM requires at least one component line.");
  }
  await detectBomCycle(input.tenantId, input.itemId, input.lines.map((l) => l.itemId));

  const latest = await Bom.findOne({ tenantId: input.tenantId, itemId: input.itemId }).sort({ version: -1 }).lean<IBom | null>();
  const version = (latest?.version ?? 0) + 1;
  const seq = await getNextSequenceAtLeast(input.tenantId, "mfg_bom", 1);
  const number = input.number?.trim() || `BOM/${String(seq).padStart(4, "0")}/V${version}`;

  const doc = new Bom({
    tenantId: input.tenantId,
    number,
    itemId: input.itemId,
    version,
    bomType: input.bomType ?? "manufacture",
    qtyBase: input.qtyBase ?? 1,
    active: true,
    lines: input.lines.map((l) => ({
      itemId: l.itemId,
      itemCode: l.itemCode,
      qtyPer: l.qtyPer,
      uom: l.uom ?? "PCS",
      scrapPct: l.scrapPct ?? 0,
      operationSeq: l.operationSeq,
    })),
    byproducts: input.byproducts ?? [],
    routingId: input.routingId,
    createdBy: mongoose.isValidObjectId(input.actorId) ? input.actorId : undefined,
  });

  const rollup = await computeBomRollUpCostMinor(input.tenantId, doc);
  doc.rolledUpUnitCostMinor = rollup.unitCostMinor;
  await doc.save();
  return { bom: doc, rollup };
}

export async function beforeCreateManufacturingOrder(
  input: Record<string, unknown>,
  ctx: { tenantId: string; actor: KernelActor; session: ClientSession | null },
): Promise<Record<string, unknown>> {
  const kernelMode =
    input.kernelMode !== undefined ? Boolean(input.kernelMode) : await isKernelMfgEnabled(ctx.tenantId, ctx.session);
  const header = (input.header ?? {}) as Record<string, unknown>;
  const hasExplicitResp = Object.prototype.hasOwnProperty.call(header, "responsibleId");
  const responsibleId = hasExplicitResp
    ? header.responsibleId
    : ctx.actor.kind === "user"
      ? ctx.actor.id
      : undefined;
  if ((kernelMode || hasExplicitResp) && (!responsibleId || !mongoose.isValidObjectId(String(responsibleId)))) {
    throw new KernelError("VALIDATION_ERROR", "A valid responsible user (header.responsibleId) is required.", {
      code: "RESPONSIBLE_REQUIRED",
    });
  }
  const productId = header.productId ?? input.itemId;
  if (!productId || !mongoose.isValidObjectId(String(productId))) {
    throw new KernelError("VALIDATION_ERROR", "A valid finished product/itemId is required.");
  }
  if (!(Number(header.quantity) > 0)) {
    throw new KernelError("VALIDATION_ERROR", "Production quantity must be greater than zero.");
  }

  let number = input.number ? String(input.number).trim() : header.name ? String(header.name).trim() : "";
  if (!number) {
    const fy = fiscalYearLabel(new Date());
    const seq = await getNextSequenceAtLeast(ctx.tenantId, `mfg_mo:${fy}`, 1, ctx.session ?? undefined);
    number = `MO/${fy}/${String(seq).padStart(5, "0")}`;
  }

  let bomLines = Array.isArray(input.components_tab) ? input.components_tab : [];
  let bomIdV2 = input.bomIdV2;
  let routingId = input.routingId;
  if (!bomLines.length && bomIdV2) {
    const bom = await Bom.findOne({ _id: bomIdV2, tenantId: ctx.tenantId }).session(ctx.session ?? null).lean<IBom | null>();
    if (bom) {
      const ratio = Number(header.quantity) / Math.max(0.0001, bom.qtyBase);
      bomLines = bom.lines.map((l) => ({
        productId: l.itemId,
        toConsume: Number((l.qtyPer * ratio * (1 + (l.scrapPct || 0) / 100)).toFixed(4)),
        consumed: 0,
      }));
      routingId = routingId ?? bom.routingId;
    }
  } else if (!bomLines.length && !bomIdV2) {
    const autoBom = await Bom.findOne({ tenantId: ctx.tenantId, itemId: productId, active: true })
      .sort({ version: -1 })
      .session(ctx.session ?? null)
      .lean<IBom | null>();
    if (autoBom) {
      bomIdV2 = autoBom._id;
      routingId = routingId ?? autoBom.routingId;
      const ratio = Number(header.quantity) / Math.max(0.0001, autoBom.qtyBase);
      bomLines = autoBom.lines.map((l) => ({
        productId: l.itemId,
        toConsume: Number((l.qtyPer * ratio * (1 + (l.scrapPct || 0) / 100)).toFixed(4)),
        consumed: 0,
      }));
    }
  }

  const dimRes = await resolveDocumentDimensions({
    tenantId: ctx.tenantId,
    eventType: "mfg.production_order",
    orgUnitId: input.orgUnitId ? String(input.orgUnitId) : undefined,
    explicitDims: input.dims
      ? {
          ...(typeof (input.dims as any).branchId === "string" ? { branch: (input.dims as any).branchId } : {}),
          ...(typeof (input.dims as any).departmentId === "string" ? { department: (input.dims as any).departmentId } : {}),
          ...(typeof (input.dims as any).costCenterId === "string" ? { costCentre: (input.dims as any).costCenterId } : {}),
          ...(typeof (input.dims as any).projectId === "string" ? { project: (input.dims as any).projectId } : {}),
          ...(typeof (input.dims as any).warehouseId === "string" ? { warehouse: (input.dims as any).warehouseId } : {}),
        }
      : undefined,
  });

  return {
    ...input,
    kernelMode,
    engine: kernelMode ? "kernel" : "legacy",
    number,
    itemId: new mongoose.Types.ObjectId(String(productId)),
    bomIdV2,
    routingId,
    header: { ...header, name: number, productId: new mongoose.Types.ObjectId(String(productId)) },
    components_tab: bomLines,
    productionStatus: input.productionStatus ?? MFG_KERNEL_STATE.DRAFT,
    dims: compactDims({
      branchId: dimRes.dims.branch,
      departmentId: dimRes.dims.department,
      costCenterId: dimRes.dims.costCentre,
      projectId: dimRes.dims.project,
      warehouseId: dimRes.dims.warehouse,
    }),
    costing: {
      materialMinor: 0,
      labourMinor: 0,
      overheadMinor: 0,
      subcontractMinor: 0,
      scrapCreditMinor: 0,
      byproductCreditMinor: 0,
      fgCompletedMinor: 0,
      wipBalanceMinor: 0,
      actualUnitCostMinor: 0,
      producedQty: 0,
    },
  };
}

async function resolveWipAccountId(tenantId: string, session: ClientSession | null): Promise<string> {
  try {
    const wip = await getRoleAccount(tenantId, "wip_inventory", { session });
    return String(wip._id);
  } catch {
    const inv = await getRoleAccount(tenantId, "inventory", { session });
    return String(inv._id);
  }
}

async function resolveStockAccountId(tenantId: string, itemId: string, session: ClientSession | null, producing = false): Promise<string> {
  const fromItem = await resolveItemAccount(tenantId, itemId, "inventory").catch(() => null);
  return fromItem?.accountId ?? productStockAccountId(tenantId, itemId, session, producing);
}

async function assertMfgOrderActionable(
  tenantId: string,
  mo: any,
  action: "issue" | "report-operation" | "complete",
  session: ClientSession | null,
  stage?: ProductionStatus,
) {
  if (mo.engine === "legacy") throw new MfgEngineError(ENGINE_MISMATCH, 409, engineMismatchMessage("legacy"));
  if (mo.engine !== "kernel" && !(await isKernelMfgEnabled(tenantId, session))) {
    throw new MfgEngineError("MODULE_DISABLED", 403, "Manufacturing kernel module is not enabled for this workspace.");
  }
  if (mo.kernelMode === false) {
    throw new MfgEngineError("KERNEL_MODE_REQUIRED", 409, "Production order is not in kernel mode.");
  }
  // The order screens claim their own stage first (same transaction) and pass it here.
  if (stage && mo.productionStatus === stage) return;
  const allowed = [MFG_KERNEL_STATE.RELEASED, MFG_KERNEL_STATE.IN_PROGRESS];
  if (!allowed.includes(mo.productionStatus)) {
    throw new MfgEngineError(
      "INVALID_STATE",
      409,
      `Cannot ${action} production order in state "${mo.productionStatus}". Order must be released or in progress.`,
    );
  }
}

/** MFG-03 + MFG-05: Consume RM valuation layers into WIP and post `mfg.order.material_issued`. */
export async function issueMaterialsForMo(input: {
  tenantId: string;
  moId: string;
  lines?: Array<{ productId: string; qty: number }>;
  warehouseId?: string;
  occurredAt?: Date;
  /** The order-screen stage the caller has just moved the order to; it is kept. */
  stage?: ProductionStatus;
  actor: KernelActor;
  session?: ClientSession | null;
}) {
  const runInTx = async (session: ClientSession | null) => {
    const mo = await ManufacturingOrder.findOne({ _id: input.moId, tenantId: input.tenantId }).session(session);
    if (!mo) throw new MfgEngineError("MO_NOT_FOUND", 404, "Production order not found.");
    await assertMfgOrderActionable(input.tenantId, mo, "issue", session, input.stage);

    const { warehouseId, byKind } = await ensureDefaultLocations(
      input.tenantId,
      input.warehouseId ?? (mo.warehouseId ? String(mo.warehouseId) : undefined),
      input.actor.id,
      session,
    );
    const wipAccountId = await resolveWipAccountId(input.tenantId, session);
    const dims = compactDims(mo.dims);
    const issueLines =
      input.lines && input.lines.length > 0
        ? input.lines
        : (mo.components_tab ?? []).map((c: any) => ({
            productId: String(c.productId),
            qty: Math.max(0, Number(c.toConsume || 0) - Number(c.consumed || 0)),
          }));

    const validIssueLines = issueLines.filter((l) => l.qty > 0);
    if (!validIssueLines.length) {
      throw new MfgEngineError("NO_MATERIALS_TO_ISSUE", 422, "No pending component quantities to issue.");
    }

    const doneAt = input.occurredAt ?? new Date();
    const glLines: Array<{ itemId: string; itemCode?: string; rawAccountId: string; valueMinor: number; dims: Record<string, string> }> = [];
    const ledgerMoveLines: any[] = [];
    let totalIssuedMinor = 0;

    for (const line of validIssueLines) {
      const meta = await loadInventoryItemMeta(input.tenantId, line.productId, session);
      if (!meta) throw new MfgEngineError("ITEM_NOT_FOUND", 404, `Component item "${line.productId}" not found.`);

      let consumed;
      try {
        consumed = await consumeOutboundLayers(
          {
            tenantId: input.tenantId,
            itemId: new mongoose.Types.ObjectId(meta.id),
            warehouseId,
            qty: line.qty,
            method: meta.valuation,
            standardCostMinor: meta.standardCostMinor,
            allowNegativeStock: meta.allowNegativeStock,
          },
          session,
        );
      } catch (err) {
        if (err instanceof InventoryValuationError) {
          throw new MfgEngineError("INSUFFICIENT_STOCK", 422, err.message);
        }
        throw err;
      }

      const valMinor = consumed.layerCostMinor;
      totalIssuedMinor += valMinor;

      await syncQuantSlice(
        {
          tenantId: input.tenantId,
          itemId: new mongoose.Types.ObjectId(meta.id),
          warehouseId,
          locationId: byKind.internal._id as mongoose.Types.ObjectId,
          onHandDelta: -line.qty,
        },
        session,
      );
      await syncQuantSlice(
        {
          tenantId: input.tenantId,
          itemId: new mongoose.Types.ObjectId(meta.id),
          warehouseId,
          locationId: byKind.production._id as mongoose.Types.ObjectId,
          onHandDelta: line.qty,
        },
        session,
      );

      const rawAccountId = await resolveStockAccountId(input.tenantId, meta.id, session);

      glLines.push({
        itemId: meta.id,
        itemCode: meta.code,
        rawAccountId,
        valueMinor: valMinor,
        dims: dims as Record<string, string>,
      });
      ledgerMoveLines.push({
        itemId: new mongoose.Types.ObjectId(meta.id),
        itemCode: meta.code,
        itemName: meta.name,
        uom: meta.baseUom,
        qty: line.qty,
        qtyBase: line.qty,
        unitCostMinor: consumed.unitCostMinor,
        valueMinor: valMinor,
      });

      const compRow = (mo.components_tab ?? []).find((c: any) => String(c.productId) === String(line.productId));
      if (compRow) compRow.consumed = Number(compRow.consumed || 0) + line.qty;
    }

    const batchId = new mongoose.Types.ObjectId();
    let jeId: mongoose.Types.ObjectId | undefined;
    // A chart that keeps WIP and stock in one account has nothing to post for that part (same account twice is H-10).
    const postedLines = glLines.filter((l) => l.rawAccountId !== wipAccountId && l.valueMinor > 0);
    if (postedLines.length > 0) {
      const posted = await postEvent(
        {
          tenantId: input.tenantId,
          actor: { kind: input.actor.kind, id: input.actor.id, name: input.actor.name, role: input.actor.role },
          session,
        },
        {
          type: "mfg.order.material_issued",
          docId: `${mo._id}:${batchId}`,
          docNumber: mo.number || mo.header.name,
          occurredAt: doneAt,
          module: "manufacturing",
          payload: {
            docNumber: mo.number || mo.header.name,
            wipAccountId,
            totalMinor: postedLines.reduce((s, l) => s + l.valueMinor, 0),
            dims,
            lines: postedLines,
          },
        },
      );
      if (posted.ok === false) {
        throw new MfgEngineError(posted.code, 422, posted.detail, { errors: posted.errors });
      }
      jeId = posted.entryId;
    }

    const moves = await StockLedgerMove.create(
      ledgerMoveLines.map((ml, idx) => ({
        _id: idx === 0 ? batchId : new mongoose.Types.ObjectId(),
        tenantId: input.tenantId,
        transferId: mo._id,
        lineId: new mongoose.Types.ObjectId(),
        itemId: ml.itemId,
        warehouseId,
        fromLocationId: byKind.internal._id,
        toLocationId: byKind.production._id,
        qty: ml.qty,
        unitCostMinor: ml.unitCostMinor,
        valueMinor: ml.valueMinor,
        at: doneAt,
        ...(jeId ? { journalEntryId: jeId } : {}),
        dims,
      })),
      session ? { session, ordered: true } : { ordered: true },
    );
    const move = [moves[0]];

    const costing = mo.costing ?? {
      materialMinor: 0,
      labourMinor: 0,
      overheadMinor: 0,
      subcontractMinor: 0,
      scrapCreditMinor: 0,
      byproductCreditMinor: 0,
      fgCompletedMinor: 0,
      wipBalanceMinor: 0,
      actualUnitCostMinor: 0,
      producedQty: 0,
    };
    costing.materialMinor += totalIssuedMinor;
    costing.wipBalanceMinor =
      costing.materialMinor + costing.labourMinor + costing.overheadMinor + costing.subcontractMinor - costing.scrapCreditMinor - costing.byproductCreditMinor - costing.fgCompletedMinor;
    mo.costing = costing;
    mo.warehouseId = warehouseId;
    mo.materialIssue = {
      issuedAt: doneAt,
      issuedBy: mongoose.isValidObjectId(input.actor.id) ? new mongoose.Types.ObjectId(input.actor.id) : undefined,
    };
    if (mo.productionStatus === MFG_KERNEL_STATE.DRAFT || mo.productionStatus === MFG_KERNEL_STATE.CONFIRMED || mo.productionStatus === MFG_KERNEL_STATE.RELEASED) {
      mo.productionStatus = MFG_KERNEL_STATE.IN_PROGRESS as any;
    }
    mo.markModified("components_tab");
    mo.markModified("costing");
    await mo.save({ session: session ?? undefined });

    await enqueueBusinessEvent({
      tenantId: input.tenantId,
      eventKey: "mfg.order.material_issued",
      idempotencyKey: `mfg:issue:${mo._id}:${move[0]._id}`,
      session,
      payload: {
        version: 1,
        documentId: String(mo._id),
        documentNumber: mo.number || mo.header.name,
        status: mo.productionStatus,
        occurredAt: doneAt.toISOString(),
        totalIssuedMinor,
      },
    });

    return { mo, moveId: move[0]._id, journalEntryId: jeId, totalIssuedMinor };
  };

  if (input.session !== undefined) return runInTx(input.session);
  return runFinancialTransaction((tx) => runInTx(tx?.session ?? null));
}

/** MFG-04 + MFG-05: Record operation time / overhead / labour / scrap -> WIP GL + OperationReport. */
export async function reportOperationForMo(input: {
  tenantId: string;
  moId: string;
  operationSeq: number;
  workCentreId: string;
  goodQty: number;
  scrapQty?: number;
  reworkQty?: number;
  downtimeMinutes?: number;
  downtimeReason?: string;
  machineHours?: number;
  labourHours?: number;
  overheadOverrideMinor?: number;
  labourOverrideMinor?: number;
  subcontractorMinor?: number;
  scrapValueMinor?: number;
  occurredAt?: Date;
  actor: KernelActor;
}) {
  return runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const mo = await ManufacturingOrder.findOne({ _id: input.moId, tenantId: input.tenantId }).session(session);
    if (!mo) throw new MfgEngineError("MO_NOT_FOUND", 404, "Production order not found.");
    await assertMfgOrderActionable(input.tenantId, mo, "report-operation", session);

    const wc = await WorkCentre.findOne({ _id: input.workCentreId, tenantId: input.tenantId }).session(session).lean<any>();
    if (!wc) throw new MfgEngineError("WORK_CENTRE_NOT_FOUND", 404, "Work centre not found.");

    const machineHours = Number(input.machineHours ?? 0);
    const labourHours = Number(input.labourHours ?? 0);
    const overheadMinor = input.overheadOverrideMinor ?? Math.round(machineHours * Number(wc.hourlyOverheadRateMinor || 0));
    const labourMinor = input.labourOverrideMinor ?? Math.round(labourHours * Number(wc.hourlyLabourRateMinor || 0));
    const subcontractMinor = Math.round(Number(input.subcontractorMinor ?? 0));
    const scrapMinor = Math.round(Number(input.scrapValueMinor ?? 0));
    const totalConvMinor = overheadMinor + labourMinor + subcontractMinor;
    const doneAt = input.occurredAt ?? new Date();
    const dims = compactDims(mo.dims);
    const wipAccountId = await resolveWipAccountId(input.tenantId, session);

    const [report] = await OperationReport.create(
      [
        {
          tenantId: input.tenantId,
          moId: mo._id,
          operationSeq: input.operationSeq,
          workCentreId: wc._id,
          goodQty: input.goodQty,
          scrapQty: input.scrapQty ?? 0,
          reworkQty: input.reworkQty ?? 0,
          downtimeMinutes: input.downtimeMinutes ?? 0,
          downtimeReason: input.downtimeReason,
          machineHours,
          labourHours,
          overheadMinor,
          labourMinor,
          subcontractorMinor: subcontractMinor,
          scrapValueMinor: scrapMinor,
          reportedBy: mongoose.isValidObjectId(input.actor.id) ? input.actor.id : undefined,
          reportedAt: doneAt,
        },
      ],
      session ? { session } : undefined,
    );

    if (totalConvMinor > 0) {
      const overheadAcct = await getRoleAccount(input.tenantId, "factory_overhead", { session });
      const labourAcct = await getRoleAccount(input.tenantId, "salary_expense", { session }).catch(() => overheadAcct);
      const posted = await postEvent(
        {
          tenantId: input.tenantId,
          actor: { kind: input.actor.kind, id: input.actor.id, name: input.actor.name, role: input.actor.role },
          session,
        },
        {
          type: "mfg.operation.reported",
          docId: String(report._id),
          docNumber: mo.number || mo.header.name,
          occurredAt: doneAt,
          module: "manufacturing",
          payload: {
            docNumber: mo.number || mo.header.name,
            wipAccountId,
            totalMinor: totalConvMinor,
            overheadMinor,
            labourMinor,
            subcontractMinor,
            overheadAccountId: String(overheadAcct._id),
            labourAccountId: String(labourAcct._id),
            subcontractAccountId: String(overheadAcct._id),
            dims,
          },
        },
      );
      if (posted.ok === false) {
        throw new MfgEngineError(posted.code, 422, posted.detail, { errors: posted.errors });
      }
      report.journalEntryId = posted.entryId;
      await report.save({ session: session ?? undefined });
    }

    if (scrapMinor > 0) {
      const scrapAcct = await getRoleAccount(input.tenantId, "inventory_change", { session }).catch(() =>
        getRoleAccount(input.tenantId, "factory_overhead", { session }),
      );
      const scrapPosted = await postEvent(
        {
          tenantId: input.tenantId,
          actor: { kind: input.actor.kind, id: input.actor.id, name: input.actor.name, role: input.actor.role },
          session,
        },
        {
          type: "mfg.scrap.recorded",
          docId: `${report._id}:scrap`,
          docNumber: mo.number || mo.header.name,
          occurredAt: doneAt,
          module: "manufacturing",
          payload: {
            docNumber: mo.number || mo.header.name,
            wipAccountId,
            scrapAccountId: String(scrapAcct._id),
            amountMinor: scrapMinor,
            reason: input.downtimeReason || "Manufacturing scrap",
            dims,
          },
        },
      );
      if (scrapPosted.ok === false) {
        throw new MfgEngineError(scrapPosted.code, 422, scrapPosted.detail, { errors: scrapPosted.errors });
      }
      await enqueueBusinessEvent({
        tenantId: input.tenantId,
        eventKey: "mfg.scrap.recorded",
        idempotencyKey: `mfg:scrap:${report._id}`,
        session,
        payload: {
          version: 1,
          documentId: String(mo._id),
          documentNumber: mo.number || mo.header.name,
          status: mo.productionStatus,
          occurredAt: doneAt.toISOString(),
          scrapQty: input.scrapQty ?? 0,
          scrapValueMinor: scrapMinor,
        },
      });
    }

    const costing = mo.costing ?? {
      materialMinor: 0,
      labourMinor: 0,
      overheadMinor: 0,
      subcontractMinor: 0,
      scrapCreditMinor: 0,
      byproductCreditMinor: 0,
      fgCompletedMinor: 0,
      wipBalanceMinor: 0,
      actualUnitCostMinor: 0,
      producedQty: 0,
    };
    costing.overheadMinor += overheadMinor;
    costing.labourMinor += labourMinor;
    costing.subcontractMinor += subcontractMinor;
    costing.scrapCreditMinor += scrapMinor;
    costing.wipBalanceMinor =
      costing.materialMinor + costing.labourMinor + costing.overheadMinor + costing.subcontractMinor - costing.scrapCreditMinor - costing.byproductCreditMinor - costing.fgCompletedMinor;
    mo.costing = costing;
    if (input.reworkQty && input.reworkQty > 0) mo.reworkCount = (mo.reworkCount || 0) + 1;
    mo.markModified("costing");
    await mo.save({ session: session ?? undefined });

    await enqueueBusinessEvent({
      tenantId: input.tenantId,
      eventKey: "mfg.operation.reported",
      idempotencyKey: `mfg:op:${report._id}`,
      session,
      payload: {
        version: 1,
        documentId: String(mo._id),
        documentNumber: mo.number || mo.header.name,
        status: mo.productionStatus,
        occurredAt: doneAt.toISOString(),
        goodQty: input.goodQty,
        scrapQty: input.scrapQty ?? 0,
        downtimeMinutes: input.downtimeMinutes ?? 0,
        overheadMinor,
        labourMinor,
      },
    });

    return { report, costing: mo.costing };
  });
}

/** MFG-03 + MFG-05 (`GT-MFG-1`): QC checklist check + transfer WIP to FG Inventory at actual cost & close optional. */
export async function completeProductionForMo(input: {
  tenantId: string;
  moId: string;
  completedQty?: number;
  byproducts?: Array<{ itemId: string; qty: number; valueMinor: number }>;
  inspectionChecklist?: Array<{ check: string; passed: boolean; measured?: string; notes?: string }>;
  closeOrder?: boolean;
  occurredAt?: Date;
  /** The order-screen stage the caller has just moved the order to; it is kept. */
  stage?: ProductionStatus;
  actor: KernelActor;
  session?: ClientSession | null;
}) {
  const runInTx = async (session: ClientSession | null) => {
    const mo = await ManufacturingOrder.findOne({ _id: input.moId, tenantId: input.tenantId }).session(session);
    if (!mo) throw new MfgEngineError("MO_NOT_FOUND", 404, "Production order not found.");
    await assertMfgOrderActionable(input.tenantId, mo, "complete", session, input.stage);
    const curCosting = (mo.costing ?? {}) as Record<string, any>;
    const grossWipInMinor =
      Number(curCosting.materialMinor ?? 0) +
      Number(curCosting.labourMinor ?? 0) +
      Number(curCosting.overheadMinor ?? 0) +
      Number(curCosting.subcontractMinor ?? 0);
    // Material that cost nothing still makes goods (at zero value); only an order with nothing issued is refused.
    if (grossWipInMinor <= 0 && !mo.materialIssue?.issuedAt) {
      throw new MfgEngineError(
        "NO_WIP_TO_COMPLETE",
        422,
        "Cannot complete production order with no materials issued or operation costs recorded.",
      );
    }

    const doneAt = input.occurredAt ?? new Date();
    const targetQty = Math.max(0.0001, Number(mo.header.quantity || 1));
    const completedQty = Math.max(0.0001, Number(input.completedQty ?? targetQty));
    const fgItemId = String(mo.itemId ?? mo.header.productId);
    const meta = await loadInventoryItemMeta(input.tenantId, fgItemId, session);
    if (!meta) throw new MfgEngineError("FG_ITEM_NOT_FOUND", 404, "Finished product ItemMaster/Product not found.");

    // Quality inspection check if provided
    if (input.inspectionChecklist?.length) {
      const allPassed = input.inspectionChecklist.every((c) => c.passed);
      await Inspection.create(
        [
          {
            tenantId: input.tenantId,
            docType: "mfg.production_order",
            docId: mo._id,
            itemId: mo.itemId ?? mo.header.productId,
            checklist: input.inspectionChecklist,
            overallResult: allPassed ? "passed" : "failed",
            inspectedBy: mongoose.isValidObjectId(input.actor.id) ? input.actor.id : undefined,
            inspectedAt: doneAt,
          },
        ],
        session ? { session } : undefined,
      );
      if (!allPassed) {
        mo.qcDetails = { result: "failed", inspectedAt: doneAt, remarks: "Checklist failed" };
        await mo.save({ session: session ?? undefined });
        throw new MfgEngineError("INSPECTION_FAILED", 422, "Manufacturing inspection failed; rework or hold required.");
      }
      mo.qcDetails = { result: "passed", inspectedAt: doneAt };
    }

    const costing = mo.costing ?? {
      materialMinor: 0,
      labourMinor: 0,
      overheadMinor: 0,
      subcontractMinor: 0,
      scrapCreditMinor: 0,
      byproductCreditMinor: 0,
      fgCompletedMinor: 0,
      wipBalanceMinor: 0,
      actualUnitCostMinor: 0,
      producedQty: 0,
    };

    const byproductTotalMinor = (input.byproducts ?? []).reduce((s, b) => s + Math.round(b.valueMinor), 0);
    const availableWipMinor = Math.max(
      0,
      costing.materialMinor +
        costing.labourMinor +
        costing.overheadMinor +
        costing.subcontractMinor -
        costing.scrapCreditMinor -
        costing.byproductCreditMinor -
        costing.fgCompletedMinor,
    );

    const remainingTargetQty = Math.max(completedQty, targetQty - Number(costing.producedQty || 0));
    const completionRatio = Math.min(1, completedQty / remainingTargetQty);
    const grossAllocatedMinor = Math.round(availableWipMinor * completionRatio);
    const fgValueMinor = Math.max(0, grossAllocatedMinor - byproductTotalMinor);
    const actualUnitCostMinor = Math.round(fgValueMinor / completedQty);

    const { warehouseId, byKind } = await ensureDefaultLocations(
      input.tenantId,
      mo.warehouseId ? String(mo.warehouseId) : undefined,
      input.actor.id,
      session,
    );
    const moveId = new mongoose.Types.ObjectId();
    // Before the new layer exists: the first layer decides a product's stock account.
    const fgAccountId = await resolveStockAccountId(input.tenantId, meta.id, session, true);
    const moveLines: any[] = [
      {
        itemId: new mongoose.Types.ObjectId(meta.id),
        itemCode: meta.code,
        itemName: meta.name,
        uom: meta.baseUom,
        qty: completedQty,
        qtyBase: completedQty,
        unitCostMinor: actualUnitCostMinor,
        valueMinor: fgValueMinor,
        fromLocationId: byKind.production._id,
        toLocationId: byKind.internal._id,
      },
    ];

    await createInboundLayer(
      {
        tenantId: input.tenantId,
        itemId: new mongoose.Types.ObjectId(meta.id),
        warehouseId,
        locationId: byKind.internal._id as mongoose.Types.ObjectId,
        moveId,
        qtyIn: completedQty,
        valueMinor: fgValueMinor,
        at: doneAt,
      },
      session,
    );
    await syncQuantSlice(
      {
        tenantId: input.tenantId,
        itemId: new mongoose.Types.ObjectId(meta.id),
        warehouseId,
        locationId: byKind.internal._id as mongoose.Types.ObjectId,
        onHandDelta: completedQty,
      },
      session,
    );

    const byproductPayload: Array<{ accountId: string; valueMinor: number; itemCode: string }> = [];
    for (const bp of input.byproducts ?? []) {
      const bpMeta = await loadInventoryItemMeta(input.tenantId, bp.itemId, session);
      if (!bpMeta) continue;
      const bpVal = Math.round(bp.valueMinor);
      const bpAcct = await resolveStockAccountId(input.tenantId, bpMeta.id, session, true);
      await createInboundLayer(
        {
          tenantId: input.tenantId,
          itemId: new mongoose.Types.ObjectId(bpMeta.id),
          warehouseId,
          locationId: byKind.internal._id as mongoose.Types.ObjectId,
          moveId,
          qtyIn: bp.qty,
          valueMinor: bpVal,
          at: doneAt,
        },
        session,
      );
      await syncQuantSlice(
        {
          tenantId: input.tenantId,
          itemId: new mongoose.Types.ObjectId(bpMeta.id),
          warehouseId,
          locationId: byKind.internal._id as mongoose.Types.ObjectId,
          onHandDelta: bp.qty,
        },
        session,
      );
      byproductPayload.push({ accountId: bpAcct, valueMinor: bpVal, itemCode: bpMeta.code });
      moveLines.push({
        itemId: new mongoose.Types.ObjectId(bpMeta.id),
        itemCode: bpMeta.code,
        itemName: bpMeta.name,
        uom: bpMeta.baseUom,
        qty: bp.qty,
        qtyBase: bp.qty,
        unitCostMinor: bp.qty > 0 ? Math.round(bpVal / bp.qty) : 0,
        valueMinor: bpVal,
        fromLocationId: byKind.production._id,
        toLocationId: byKind.internal._id,
      });
    }

    const wipAccountId = await resolveWipAccountId(input.tenantId, session);
    const dims = compactDims(mo.dims);

    let completedJeId: mongoose.Types.ObjectId | undefined;
    // As in issue: nothing to post where the chart keeps WIP and stock in one account.
    const postedFgMinor = fgAccountId === wipAccountId ? 0 : fgValueMinor;
    const postedByproducts = byproductPayload.filter((b) => b.accountId !== wipAccountId && b.valueMinor > 0);
    if (postedFgMinor > 0 || postedByproducts.length > 0) {
      const posted = await postEvent(
        {
          tenantId: input.tenantId,
          actor: { kind: input.actor.kind, id: input.actor.id, name: input.actor.name, role: input.actor.role },
          session,
        },
        {
          type: "mfg.production.completed",
          docId: `${mo._id}:${moveId}`,
          docNumber: mo.number || mo.header.name,
          occurredAt: doneAt,
          module: "manufacturing",
          payload: {
            docNumber: mo.number || mo.header.name,
            wipAccountId,
            fgAccountId,
            fgValueMinor: postedFgMinor,
            ...(postedByproducts.length ? { byproducts: postedByproducts } : {}),
            dims,
          },
        },
      );
      if (posted.ok === false) {
        throw new MfgEngineError(posted.code, 422, posted.detail, { errors: posted.errors });
      }
      completedJeId = posted.entryId;
    }

    await StockLedgerMove.create(
      moveLines.map((ml, idx) => ({
        _id: idx === 0 ? moveId : new mongoose.Types.ObjectId(),
        tenantId: input.tenantId,
        transferId: mo._id,
        lineId: new mongoose.Types.ObjectId(),
        itemId: ml.itemId,
        warehouseId,
        fromLocationId: ml.fromLocationId,
        toLocationId: ml.toLocationId,
        qty: ml.qty,
        unitCostMinor: ml.unitCostMinor,
        valueMinor: ml.valueMinor,
        at: doneAt,
        ...(completedJeId ? { journalEntryId: completedJeId } : {}),
        dims,
      })),
      session ? { session, ordered: true } : { ordered: true },
    );

    costing.fgCompletedMinor += fgValueMinor;
    costing.byproductCreditMinor += byproductTotalMinor;
    costing.producedQty = Number(costing.producedQty || 0) + completedQty;
    costing.actualUnitCostMinor = actualUnitCostMinor;
    costing.wipBalanceMinor =
      costing.materialMinor +
      costing.labourMinor +
      costing.overheadMinor +
      costing.subcontractMinor -
      costing.scrapCreditMinor -
      costing.byproductCreditMinor -
      costing.fgCompletedMinor;

    // Drain any residual production location quants on close
    if (input.closeOrder) {
      if (costing.wipBalanceMinor !== 0) {
        const varianceAccountId = String(
          (
            await getRoleAccount(input.tenantId, "inventory_change", { session }).catch(() =>
              getRoleAccount(input.tenantId, "factory_overhead", { session }),
            )
          )._id,
        );
        const absVar = Math.abs(costing.wipBalanceMinor);
        const closePost = await postEvent(
          {
            tenantId: input.tenantId,
            actor: { kind: input.actor.kind, id: input.actor.id, name: input.actor.name, role: input.actor.role },
            session,
          },
          {
            type: "mfg.order.closed",
            docId: String(mo._id),
            docNumber: mo.number || mo.header.name,
            occurredAt: doneAt,
            module: "manufacturing",
            payload: {
              docNumber: mo.number || mo.header.name,
              wipAccountId,
              varianceAccountId,
              varianceSign: costing.wipBalanceMinor > 0 ? "debit_variance" : "credit_variance",
              varianceAbsMinor: absVar,
              dims,
            },
          },
        );
        if (closePost.ok === false) {
          throw new MfgEngineError(closePost.code, 422, closePost.detail, { errors: closePost.errors });
        }
        costing.wipBalanceMinor = 0;
      }

      // Reduce production-location quants strictly for this order's own issued component moves
      // so closing one MO never wipes another open order's issued stock.
      const orderMoves = await StockLedgerMove.find({
        tenantId: input.tenantId,
        transferId: mo._id,
        toLocationId: byKind.production._id,
      })
        .select("itemId warehouseId qty")
        .session(session ?? null)
        .lean<Array<{ itemId: mongoose.Types.ObjectId; warehouseId: mongoose.Types.ObjectId; qty: number }>>();
      const issuedByItem = new Map<string, { itemId: mongoose.Types.ObjectId; warehouseId: mongoose.Types.ObjectId; qty: number }>();
      for (const mv of orderMoves) {
        const key = `${String(mv.warehouseId)}:${String(mv.itemId)}`;
        const cur = issuedByItem.get(key) ?? { itemId: mv.itemId, warehouseId: mv.warehouseId, qty: 0 };
        cur.qty += Number(mv.qty || 0);
        issuedByItem.set(key, cur);
      }
      if (issuedByItem.size > 0) {
        const returnedMoves = await StockLedgerMove.find({
          tenantId: input.tenantId,
          transferId: mo._id,
          fromLocationId: byKind.production._id,
          itemId: { $in: Array.from(issuedByItem.values()).map((v) => v.itemId) },
        })
          .select("itemId warehouseId qty")
          .session(session ?? null)
          .lean<Array<{ itemId: mongoose.Types.ObjectId; warehouseId: mongoose.Types.ObjectId; qty: number }>>();
        for (const rm of returnedMoves) {
          const key = `${String(rm.warehouseId)}:${String(rm.itemId)}`;
          const cur = issuedByItem.get(key);
          if (cur) cur.qty -= Number(rm.qty || 0);
        }
        for (const entry of issuedByItem.values()) {
          if (entry.qty > 0) {
            await syncQuantSlice(
              {
                tenantId: input.tenantId,
                itemId: entry.itemId,
                warehouseId: entry.warehouseId,
                locationId: byKind.production._id as mongoose.Types.ObjectId,
                onHandDelta: -entry.qty,
              },
              session,
            );
          }
        }
      }
      if (!input.stage) mo.productionStatus = MFG_KERNEL_STATE.CLOSED as any;
      mo.closedAt = doneAt;
    } else {
      mo.productionStatus = MFG_KERNEL_STATE.DONE as any;
    }

    mo.finishedAt = doneAt;
    mo.costing = costing;
    mo.markModified("costing");
    await mo.save({ session: session ?? undefined });

    await enqueueBusinessEvent({
      tenantId: input.tenantId,
      eventKey: input.closeOrder ? "mfg.order.closed" : "mfg.production.completed",
      idempotencyKey: `mfg:complete:${mo._id}:${moveId}`,
      session,
      payload: {
        version: 1,
        documentId: String(mo._id),
        documentNumber: mo.number || mo.header.name,
        status: mo.productionStatus,
        occurredAt: doneAt.toISOString(),
        fgValueMinor,
        actualUnitCostMinor,
        producedQty: completedQty,
      },
    });

    return { mo, moveId, journalEntryId: completedJeId, fgValueMinor, actualUnitCostMinor };
  };

  if (input.session !== undefined) return runInTx(input.session);
  return runFinancialTransaction((tx) => runInTx(tx?.session ?? null));
}

export async function confirmMfgOrderEffects(ctx: TransitionContext) {
  return { confirmedAt: new Date() };
}

export async function releaseMfgOrderEffects(ctx: TransitionContext) {
  return { releasedAt: new Date() };
}
