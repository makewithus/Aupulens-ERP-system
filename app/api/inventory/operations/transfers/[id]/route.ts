import { rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import Party from "@/models/shared/Party";
import { loadDocParties } from "@/lib/accounting/journalParties";
import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import StockTransfer from "@/models/inventory/StockTransfer";
import Stock from "@/models/inventory/Stock";
import { EFFECTIVE_QUANTITY, NOT_RESERVED, productObjectIds } from "@/lib/inventory/stockQuantity";
import {
  DOCUMENT_STATUS,
  STOCK_MOVE_STATUS,
  isValidTransition,
  type DocumentStatus,
} from "@/lib/constants/statuses";
import { dropFields, STOCK_TRANSFER_SERVER_FIELDS } from "@/lib/api/editableFields";
import { nextDocumentName } from "@/lib/sales/invoiceNumbering";
import Product from "@/models/inventory/Product";
import StockMove from "@/models/inventory/StockMove";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";
import { patchDocument, transition } from "@/lib/kernel";
import { KernelError } from "@/lib/kernel/types";
import { postStockMoveAccounting } from "@/lib/accounting/inventory";
import { clearPreBilledPoOnReceipt } from "@/lib/accounting/grniClearing";
import { FinancialTransactionError, runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { draftEditToKernelPatch, legacyStatusOf, toLegacyTransfers } from "@/lib/inventory/legacyTransferShape";
import { AccountRoleError } from "@/lib/accounting/accountRoles";
import { lockResponse } from "@/lib/accounting/lockResponse";

/* ------------------------------------------------------------------ */
/*  helpers                                                           */
/* ------------------------------------------------------------------ */

/** Generate a GRN number: GRN/YYYY/NNNNN */
async function nextGRN(tenantId: string): Promise<string> {
  return nextDocumentName(StockTransfer, tenantId, "grnNumber", `GRN/${new Date().getFullYear()}/`, 5); // NUM-10
}

/**
 * Check available (non-reserved) stock for every product in one batched
 * aggregate instead of a per-product round trip (2 queries × N products).
 * Same in-minus-out math as before, just grouped by product+type in a
 * single query.
 */
async function availableStockBatch(
  productIds: string[],
  tenantId: string,
): Promise<Map<string, number>> {
  // C-08: ids must be ObjectIds (aggregate pipelines aren't cast). On-hand uses the shared ledger rule (C-07), which also
  // counts manual adjustments. Reservation rows stay excluded, as before.
  const results = await Stock.aggregate([
    { $match: { product: { $in: productObjectIds(productIds) }, tenantId, ...NOT_RESERVED } },
    { $group: { _id: "$product", total: { $sum: EFFECTIVE_QUANTITY } } },
  ]);

  const map = new Map<string, number>();
  for (const id of productIds) map.set(id, 0);
  for (const r of results) map.set(String(r._id), r.total);
  return map;
}

/** Builds a valued StockMove payload for legacy transfers; returns null when total value is 0 (no fake ₹0 JE). */
async function buildLegacyStockMovePayload(opts: {
  existing: any;
  tenantId: string;
  moveType: "incoming" | "outgoing";
  effectiveDate: Date;
  createdBy: string;
}): Promise<Record<string, unknown> | null> {
  const { existing, tenantId, moveType, effectiveDate, createdBy } = opts;
  const ops: any[] = Array.isArray(existing.operations_tab) ? existing.operations_tab : [];
  if (ops.length === 0) return null;

  const productIds = ops.map((op) => op.productId).filter(Boolean);
  const products: Array<Record<string, any>> = await Product.find({ tenantId, _id: { $in: productIds } })
    .select("_id header.name tab_general_information.standard_price tab_general_information.uom")
    .lean<Array<Record<string, any>>>()
    .catch(() => []);
  const prodMap = new Map<string, Record<string, any>>(products.map((p) => [String(p._id), p]));

  const lines: Array<Record<string, unknown>> = [];
  let totalValue = 0;
  for (const op of ops) {
    const qty = Number(op.done > 0 ? op.done : op.demand || 0);
    if (qty <= 0) continue;
    const prod = prodMap.get(String(op.productId));
    const unitCost = Number(op.unitCost ?? prod?.tab_general_information?.standard_price ?? 0);
    const lineValue = Math.round(qty * unitCost * 100) / 100;
    totalValue += lineValue;
    lines.push({
      productId: op.productId,
      productName: prod?.header?.name || "Item",
      demand: Number(op.demand || qty),
      done: qty,
      uom: prod?.tab_general_information?.uom || "Units",
      unitCost,
      totalValue: lineValue,
    });
  }

  totalValue = Math.round(totalValue * 100) / 100;
  if (totalValue <= 0) return null;

  return {
    tenantId,
    reference: existing.header.name,
    moveType,
    scheduledDate: existing.header.scheduledDate || effectiveDate,
    effectiveDate,
    lines,
    moveStatus: STOCK_MOVE_STATUS.VALUATION_UPDATED,
    valuation: { method: "average", totalValue, updatedAt: new Date() },
    sourceDocument: existing.header.sourceDocument || existing.header.name,
    createdBy,
  };
}

/* ------------------------------------------------------------------ */
/*  GET  /api/inventory/operations/transfers/:id                      */
/* ------------------------------------------------------------------ */

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const { id } = await params;
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;

    await connectDB();
    const transfer = await StockTransfer.findOne({ _id: id, tenantId })
      .populate(
        "operations_tab.productId",
        "header.name tab_general_information.default_code tab_general_information.standard_price",
      )
      .populate("chatter.authorId", "name image")
      .lean();

    if (!transfer) {
      if (await isKernelModuleEnabled(tenantId, "inventory")) {
        const kTransfer = await InventoryTransfer.findOne({ _id: id, tenantId }).lean();
        if (kTransfer) return NextResponse.json({ transfer: (await toLegacyTransfers(tenantId, [kTransfer]))[0] });
      }
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    if ((transfer as any).header) await loadDocParties([(transfer as any).header], tenantId);
    return NextResponse.json({ transfer });
  } catch (error) {
    return NextResponse.json({ error: "Server Error" }, { status: 500 });
  }
}

/* ------------------------------------------------------------------ */
/*  PATCH  /api/inventory/operations/transfers/:id                    */
/* ------------------------------------------------------------------ */

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const { id } = await params;
    const sessionTenantIdGuard = requireTenantId(session);
    if (sessionTenantIdGuard) return sessionTenantIdGuard;
    const sessionTenantId = (session.user as any).tenantId;
    const body = await req.json();
    delete body.createdBy; // set once by the server

    await connectDB();
    const foreignPartner = await rejectForeignRecords([Customer, Vendor, Party].map((model) => [model, [body.header?.partnerId]]), sessionTenantId);
    if (foreignPartner) return foreignPartner;

    // IM5 translation when `kernel.inventory.enabled` is true for docs created as `inventory.transfer`.
    if (await isKernelModuleEnabled(sessionTenantId, "inventory")) {
      let kTransfer = await InventoryTransfer.findOne({ _id: id, tenantId: sessionTenantId }).lean<any>().catch(() => null);
      if (kTransfer) {
        const actor = {
          kind: "user" as const,
          id: String(session.user.id),
          role: (session.user as any).role,
          name: session.user.name ?? undefined,
        };
        const actionMap: Record<string, string> = {
          pending_approval: kTransfer.operation === "delivery" ? "reserve" : "submit_qc",
          approved: kTransfer.operation === "delivery" ? "confirm" : "validate",
          posted: "validate",
          cancelled: "cancel",
        };
        const respond = async (doc: unknown) => NextResponse.json({ transfer: (await toLegacyTransfers(sessionTenantId, [doc]))[0] });
        const targetAction = actionMap[String(body.status)];
        const unchanged = body.status === legacyStatusOf(kTransfer.state);
        const draftEdit = kTransfer.state === "draft" && (body.header || Array.isArray(body.operations_tab)) && (!body.status || unchanged || targetAction);
        if (draftEdit) {
          const patch = await draftEditToKernelPatch(sessionTenantId, kTransfer, body, actor);
          kTransfer = (await patchDocument({ tenantId: sessionTenantId, docType: "inventory.transfer", docId: id, patch, actor })).doc;
        }
        if (targetAction && !unchanged && !(kTransfer.state === "done" && targetAction === "validate")) {
          const res = await transition({
            tenantId: sessionTenantId,
            docType: "inventory.transfer",
            docId: id,
            action: targetAction,
            actor,
            idempotencyKey: `legacy:${id}:${String(body.status)}:${Date.now()}`,
          });
          return respond(res.doc);
        }
        if (draftEdit) return respond(kTransfer);
        // Repeating the current status changes nothing. Anything else has no kernel equivalent: refuse it, never drop it.
        const onlyStatus = Object.keys(body).every((key) => key === "status");
        if (body.status && onlyStatus && (unchanged || kTransfer.state === "done")) return respond(kTransfer);
        return NextResponse.json(
          {
            error: "This transfer runs on the new inventory engine: QC, pick and pack steps can't be saved from this screen, and its fields can be changed only while it is a draft. Move it to its next status instead.",
            code: "KERNEL_UPDATE_NOT_SUPPORTED",
          },
          { status: 422 },
        );
      }
    }

    const existing = await StockTransfer.findOne({ _id: id, tenantId: sessionTenantId });
    if (!existing)
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (existing.legacy) {
      return NextResponse.json(
        { error: "LEGACY_READ_ONLY: Historical transfers migrated to kernel inventory are read-only.", code: "LEGACY_READ_ONLY" },
        { status: 409 },
      );
    }

    const tenantId = existing.tenantId;
    const opType = existing.header.operationType; // "incoming" | "outgoing"

    /* ── Sub-status-only updates (no document-status change) ─────── */

    // QC pass / fail  (incoming, while pending_approval)
    if (body.qcStatus && !body.status) {
      if (opType !== "incoming")
        return NextResponse.json(
          { error: "QC only applies to incoming receipts" },
          { status: 400 },
        );
      if (existing.status !== DOCUMENT_STATUS.PENDING_APPROVAL)
        return NextResponse.json(
          { error: "QC can only be updated while pending approval" },
          { status: 400 },
        );
      existing.qcStatus = body.qcStatus;
      if (body.qcNotes) existing.qcNotes = body.qcNotes;
      existing.chatter.push({
        authorId: session.user.id as any,
        body:
          body.qcStatus === "passed"
            ? "Quality check PASSED"
            : `Quality check FAILED${body.qcNotes ? ": " + body.qcNotes : ""}`,
        type: "notification",
        createdAt: new Date(),
      });
      await existing.save();
      const refreshed = await StockTransfer.findOne({ _id: id, tenantId }).populate(
        "chatter.authorId",
        "name image",
      );
      return NextResponse.json({ transfer: refreshed });
    }

    // Pick / Pack confirmation (outgoing, while pending_approval)
    if ((body.pickStatus || body.packStatus) && !body.status) {
      if (opType !== "outgoing")
        return NextResponse.json(
          { error: "Pick/pack only applies to outgoing deliveries" },
          { status: 400 },
        );
      if (existing.status !== DOCUMENT_STATUS.PENDING_APPROVAL)
        return NextResponse.json(
          { error: "Pick/pack can only be updated while pending approval" },
          { status: 400 },
        );
      if (body.pickStatus) {
        existing.pickStatus = body.pickStatus;
        existing.chatter.push({
          authorId: session.user.id as any,
          body: "Pick list confirmed — items picked",
          type: "notification",
          createdAt: new Date(),
        });
      }
      if (body.packStatus) {
        if (existing.pickStatus !== "picked")
          return NextResponse.json(
            { error: "Items must be picked before packing" },
            { status: 400 },
          );
        existing.packStatus = body.packStatus;
        existing.chatter.push({
          authorId: session.user.id as any,
          body: "Packing confirmed — items packed",
          type: "notification",
          createdAt: new Date(),
        });
      }
      await existing.save();
      const refreshed = await StockTransfer.findOne({ _id: id, tenantId }).populate(
        "chatter.authorId",
        "name image",
      );
      return NextResponse.json({ transfer: refreshed });
    }

    /* ── Chatter-only update ─────────────────────────────────────── */
    if (body.chatter && !body.status) {
      if (Array.isArray(body.chatter)) {
        body.chatter = body.chatter.map((msg: any) => {
          let authorId = msg.authorId;
          if (authorId && typeof authorId === "object" && authorId._id)
            authorId = authorId._id;
          else if (!authorId) authorId = session.user.id as any;
          return {
            body: msg.body,
            type: msg.type,
            createdAt: msg.createdAt,
            authorId,
          };
        });
      }
      const updated = await StockTransfer.findOneAndUpdate(
        { _id: id, tenantId },
        { $set: { chatter: body.chatter } },
        { new: true },
      ).populate("chatter.authorId", "name image");
      return NextResponse.json({ transfer: updated });
    }

    /* ── General field update (no status change) ─────────────────── */
    // C-45: the receipt/delivery/return forms save the whole record, including its unchanged status (as C-38 on bills).
    // That is an ordinary edit, not a transition.
    if (!body.status || body.status === existing.status) {
      // MA-8: an empty/null status must not be written past the transition rules, and the GRN, hand-off and
      // backorder fields are set only by the status transitions below.
      delete body.status;
      dropFields(body, STOCK_TRANSFER_SERVER_FIELDS);
      // QC, pick and pack change only through their gated sub-updates above (the forms show them read-only).
      dropFields(body, ["qcStatus", "pickStatus", "packStatus"]);
      // Process chatter authorIds if included
      if (body.chatter && Array.isArray(body.chatter)) {
        body.chatter = body.chatter.map((msg: any) => {
          let authorId = msg.authorId;
          if (authorId && typeof authorId === "object" && authorId._id)
            authorId = authorId._id;
          else if (!authorId) authorId = session.user.id as any;
          return {
            body: msg.body,
            type: msg.type,
            createdAt: msg.createdAt,
            authorId,
          };
        });
      }
      const updated = await StockTransfer.findOneAndUpdate(
        { _id: id, tenantId },
        { $set: body },
        { new: true },
      ).populate("chatter.authorId", "name image");
      return NextResponse.json({ transfer: updated });
    }

    /* ================================================================
     *  STATUS TRANSITION — enforce sequencing
     * ================================================================ */
    const newStatus = body.status as DocumentStatus;

    if (!isValidTransition(existing.status as DocumentStatus, newStatus)) {
      return NextResponse.json(
        {
          error: `Cannot move from "${existing.status}" to "${newStatus}"`,
        },
        { status: 400 },
      );
    }

    const previousStatus = existing.status;
    let pendingStockInserts: any[] | null = null;
    let pendingReservationDeleteFilter: Record<string, unknown> | null = null;
    let pendingAccountingMovePayload: Record<string, unknown> | null = null;

    /* -------------------------------------------------------------- */
    /*  INCOMING  (Stock Inward: Procure → Stock)                     */
    /*  draft → pending_approval → approved → posted → closed         */
    /* -------------------------------------------------------------- */
    if (opType === "incoming") {
      /* ① draft → pending_approval  (Goods Received — start QC) */
      if (
        newStatus === DOCUMENT_STATUS.PENDING_APPROVAL &&
        existing.status === DOCUMENT_STATUS.DRAFT
      ) {
        existing.status = DOCUMENT_STATUS.PENDING_APPROVAL;
        existing.qcStatus = "pending";
        existing.chatter.push({
          authorId: session.user.id as any,
          body: "Goods received — Quality Check initiated",
          type: "notification",
          createdAt: new Date(),
        });
      }

      /* ② pending_approval → approved  (QC passed → generate GRN) */
      else if (
        newStatus === DOCUMENT_STATUS.APPROVED &&
        existing.status === DOCUMENT_STATUS.PENDING_APPROVAL
      ) {
        if (existing.qcStatus !== "passed") {
          return NextResponse.json(
            {
              error:
                "QC must pass before GRN can be created. Current QC status: " +
                existing.qcStatus,
            },
            { status: 400 },
          );
        }
        existing.status = DOCUMENT_STATUS.APPROVED;
        existing.grnNumber = await nextGRN(tenantId);
        existing.grnDate = new Date();
        existing.chatter.push({
          authorId: session.user.id as any,
          body: `GRN created: ${existing.grnNumber}`,
          type: "notification",
          createdAt: new Date(),
        });
      }

      /* ③ approved → posted  (Update stock — actual IN moves + accounting journal) */
      else if (
        newStatus === DOCUMENT_STATUS.POSTED &&
        existing.status === DOCUMENT_STATUS.APPROVED
      ) {
        const moves = existing.operations_tab.map((op: any) => ({
          product: op.productId,
          quantity: op.done > 0 ? op.done : op.demand,
          type: "in" as const,
          reference: existing.header.name,
          isReserved: false,
          tenantId,
          createdBy: session.user.id as any,
        }));
        pendingStockInserts = moves;
        pendingAccountingMovePayload = await buildLegacyStockMovePayload({
          existing,
          tenantId,
          moveType: "incoming",
          effectiveDate: existing.grnDate || new Date(),
          createdBy: String(session.user.id),
        });

        existing.status = DOCUMENT_STATUS.POSTED;
        existing.chatter.push({
          authorId: session.user.id as any,
          body: `Stock updated — ${moves.length} product(s) received into inventory`,
          type: "notification",
          createdAt: new Date(),
        });
      }

      /* ④ posted → closed  (Notify Finance) */
      else if (
        newStatus === DOCUMENT_STATUS.CLOSED &&
        existing.status === DOCUMENT_STATUS.POSTED
      ) {
        existing.status = DOCUMENT_STATUS.CLOSED;
        existing.financeNotified = true;
        existing.chatter.push({
          authorId: session.user.id as any,
          body: "Finance notified — receipt closed",
          type: "notification",
          createdAt: new Date(),
        });
      } else {
        return NextResponse.json(
          { error: `Invalid incoming flow transition: ${existing.status} → ${newStatus}` },
          { status: 400 },
        );
      }
    }

    /* -------------------------------------------------------------- */
    /*  OUTGOING  (Stock Outward: Order → Dispatch)                   */
    /*  draft → pending_approval → approved → posted → closed         */
    /* -------------------------------------------------------------- */
    else if (opType === "outgoing") {
      /* ① draft → pending_approval  (Check inventory + reserve + pick list) */
      if (
        newStatus === DOCUMENT_STATUS.PENDING_APPROVAL &&
        existing.status === DOCUMENT_STATUS.DRAFT
      ) {
        // Check availability for every line
        const shortages: string[] = [];
        const lineProductIds = existing.operations_tab.map((op: any) => op.productId.toString());
        const availMap = await availableStockBatch(lineProductIds, tenantId);
        // REG-05: refuse reservation when nothing (or insufficient) is on hand unless allowNegativeStock is enabled.
        let allowNegIds = new Set<string>();
        try {
          const prodQuery = Product.find({ _id: { $in: lineProductIds }, tenantId });
          const prodRows =
            typeof (prodQuery as any)?.select === "function"
              ? await (prodQuery as any).select("allowNegativeStock").lean()
              : [];
          allowNegIds = new Set((prodRows ?? []).filter((p: any) => p.allowNegativeStock).map((p: any) => String(p._id)));
        } catch {
          allowNegIds = new Set<string>();
        }

        const blockedShortages: string[] = [];
        for (const op of existing.operations_tab) {
          const pid = op.productId.toString();
          const avail = availMap.get(pid) ?? 0;
          if (avail < op.demand) {
            shortages.push(`Product ${pid}: need ${op.demand}, available ${avail}`);
            if (!allowNegIds.has(pid)) {
              blockedShortages.push(`Product ${pid}: need ${op.demand}, available ${avail}`);
            }
          }
        }

        if (blockedShortages.length > 0) {
          return NextResponse.json(
            {
              error: `Insufficient stock to reserve: ${blockedShortages.join("; ")}`,
              code: "INSUFFICIENT_STOCK",
            },
            { status: 422 },
          );
        }

        if (shortages.length > 0) {
          // Create back-order flag but still allow to proceed
          existing.backorderCreated = true;
          existing.chatter.push({
            authorId: session.user.id as any,
            body: `Inventory shortages detected (back-order flagged):\n${shortages.join("\n")}`,
            type: "notification",
            createdAt: new Date(),
          });
        }

        // Create reservations
        const reservations = existing.operations_tab.map((op: any) => ({
          product: op.productId,
          quantity: op.demand,
          type: "out" as const,
          reference: `${existing.header.name} (Reserved)`,
          isReserved: true,
          tenantId,
          createdBy: session.user.id as any,
        }));
        pendingStockInserts = reservations;

        existing.status = DOCUMENT_STATUS.PENDING_APPROVAL;
        existing.inventoryChecked = true;
        existing.pickStatus = "pending";
        existing.packStatus = "pending";
        existing.chatter.push({
          authorId: session.user.id as any,
          body: "Inventory checked — stock reserved — pick list generated",
          type: "notification",
          createdAt: new Date(),
        });
      }

      /* ② pending_approval → approved  (Pick + Pack confirmed) */
      else if (
        newStatus === DOCUMENT_STATUS.APPROVED &&
        existing.status === DOCUMENT_STATUS.PENDING_APPROVAL
      ) {
        if (existing.pickStatus !== "picked") {
          return NextResponse.json(
            { error: "Items must be picked before approval" },
            { status: 400 },
          );
        }
        if (existing.packStatus !== "packed") {
          return NextResponse.json(
            { error: "Items must be packed before approval" },
            { status: 400 },
          );
        }
        existing.status = DOCUMENT_STATUS.APPROVED;
        existing.chatter.push({
          authorId: session.user.id as any,
          body: "Pick & Pack confirmed — ready for dispatch",
          type: "notification",
          createdAt: new Date(),
        });
      }

      /* ③ approved → posted  (Dispatch) */
      else if (
        newStatus === DOCUMENT_STATUS.POSTED &&
        existing.status === DOCUMENT_STATUS.APPROVED
      ) {
        existing.status = DOCUMENT_STATUS.POSTED;
        existing.dispatchStatus = "dispatched";
        existing.dispatchDate = new Date();
        existing.chatter.push({
          authorId: session.user.id as any,
          body: "Order dispatched",
          type: "notification",
          createdAt: new Date(),
        });
      }

      /* ④ posted → closed  (Remove reservations + actual stock OUT + COGS journal) */
      else if (
        newStatus === DOCUMENT_STATUS.CLOSED &&
        existing.status === DOCUMENT_STATUS.POSTED
      ) {
        pendingReservationDeleteFilter = {
          reference: `${existing.header.name} (Reserved)`,
          isReserved: true,
          tenantId,
        };

        // Create actual stock out moves
        const moves = existing.operations_tab.map((op: any) => ({
          product: op.productId,
          quantity: op.done > 0 ? op.done : op.demand,
          type: "out" as const,
          reference: existing.header.name,
          isReserved: false,
          tenantId,
          createdBy: session.user.id as any,
        }));
        pendingStockInserts = moves;
        pendingAccountingMovePayload = await buildLegacyStockMovePayload({
          existing,
          tenantId,
          moveType: "outgoing",
          effectiveDate: existing.dispatchDate || new Date(),
          createdBy: String(session.user.id),
        });

        existing.status = DOCUMENT_STATUS.CLOSED;
        existing.chatter.push({
          authorId: session.user.id as any,
          body: `Stock reduced — ${moves.length} product(s) dispatched. Delivery closed.`,
          type: "notification",
          createdAt: new Date(),
        });
      } else {
        return NextResponse.json(
          { error: `Invalid outgoing flow transition: ${existing.status} → ${newStatus}` },
          { status: 400 },
        );
      }
    }

    /* ---- internal transfers — simple pass-through ---- */
    else {
      existing.status = newStatus;
    }

    // #20: the status and its stock and journal commit together, and only while the transfer is still in the status this
    // request checked, so a repeated or concurrent click can't reserve, receive or dispatch twice.
    const changes = existing.getChanges();
    if (pendingAccountingMovePayload) {
      await StockMove.createCollection().catch(() => undefined);
    }
    await runFinancialTransaction(async (tx) => {
      const txSession = tx?.session ?? undefined;
      const claimed = await StockTransfer.findOneAndUpdate({ _id: id, tenantId, status: previousStatus }, changes, { session: txSession });
      if (!claimed) throw new FinancialTransactionError("The transfer's status has changed since it was checked. Reload it and try again.", 409);
      if (pendingReservationDeleteFilter) {
        if (txSession) await Stock.deleteMany(pendingReservationDeleteFilter, { session: txSession });
        else await Stock.deleteMany(pendingReservationDeleteFilter);
      }
      if (pendingStockInserts && pendingStockInserts.length > 0) {
        await Stock.insertMany(pendingStockInserts, txSession ? { session: txSession } : undefined);
      }
      if (pendingAccountingMovePayload) {
        const [createdMove] = await StockMove.create(
          [pendingAccountingMovePayload],
          txSession ? { session: txSession } : undefined,
        );
        const acct = await postStockMoveAccounting({
          move: createdMove,
          tenantId,
          createdBy: String(session.user.id),
          tx,
        });
        createdMove.accounting = {
          journalEntryId: acct.journalEntryId,
          debitAccount: acct.debitAccount,
          creditAccount: acct.creditAccount,
          createdAt: new Date(),
        };
        createdMove.moveStatus = STOCK_MOVE_STATUS.ACCOUNTING_CREATED; // #18: valued stock, counted with the GL
        await createdMove.save({ session: txSession });
        if (existing.header.operationType === "incoming" && existing.header.sourceDocument) {
          await clearPreBilledPoOnReceipt({
            tenantId,
            poReference: String(existing.header.sourceDocument),
            receiptJournalEntryId: acct.journalEntryId,
            receivedLines: (createdMove.lines ?? []).map((l: any) => ({
              productId: l.productId,
              qty: Number(l.done || l.demand) || 0,
              valueMinor: Math.round((Number(l.done || l.demand) || 0) * (Number(l.unitCost) || 0) * 100),
            })),
            occurredAt: createdMove.effectiveDate ?? createdMove.scheduledDate ?? new Date(),
            createdBy: String(session.user.id),
            tx,
          });
        }
      }
    });

    if (existing.status === DOCUMENT_STATUS.POSTED && existing.header.operationType === "incoming") {
      try {
        const { matchStockTransferToPO } = await import("@/lib/accounting/matching");
        await matchStockTransferToPO(String(existing._id), tenantId);
      } catch (matchError) {
        console.error("Auto-matching failed on stock transfer save:", matchError);
      }
    }

    const refreshed = await StockTransfer.findOne({ _id: id, tenantId })
      .populate("chatter.authorId", "name image")
      .populate("operations_tab.productId", "header.name");
    return NextResponse.json({ transfer: refreshed });
  } catch (error: any) {
    if (error instanceof KernelError) {
      return NextResponse.json(error.toBody(), { status: error.status });
    }
    if (error instanceof FinancialTransactionError) return NextResponse.json({ error: error.message }, { status: error.status });
    const refused = lockResponse(error);
    if (refused) return refused;
    if (error instanceof AccountRoleError) {
      return NextResponse.json({ error: error.message, code: error.code, role: error.role }, { status: error.status });
    }
    if (error?.name === "PostingRuleError" && error?.body && typeof error?.status === "number") {
      return NextResponse.json(error.body, { status: error.status });
    }
    console.error("Update Transfer Error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

/* ------------------------------------------------------------------ */
/*  DELETE  /api/inventory/operations/transfers/:id                   */
/* ------------------------------------------------------------------ */

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const { id } = await params;
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    await connectDB();
    const deleted = await StockTransfer.findOneAndDelete({ _id: id, tenantId, status: { $nin: [DOCUMENT_STATUS.POSTED, DOCUMENT_STATUS.CLOSED] } });
    if (!deleted) {
      if (await StockTransfer.exists({ _id: id, tenantId }))
        return NextResponse.json({ error: "A posted transfer has moved stock and can't be deleted. Record a return instead." }, { status: 409 });
      if (await InventoryTransfer.exists({ _id: id, tenantId }))
        return NextResponse.json({ error: "This transfer can't be deleted. Cancel it instead." }, { status: 409 });
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    return NextResponse.json({ message: "Deleted" });
  } catch (e) {
    return NextResponse.json({ error: "Delete Failed" }, { status: 500 });
  }
}
