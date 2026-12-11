import "@/models/inventory/Product";
import "@/models/auth/User";
import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import Stock from "@/models/inventory/Stock";
import { checkNegativeStockGuardBatch } from "@/lib/inventory/stockGuard";
import { runFinancialTransaction, FinancialTransactionError } from "@/lib/accounting/financialTransaction";
import { enqueueModuleEvent } from "@/lib/events/outbox";
import {
  DOCUMENT_STATUS,
  PRODUCTION_STATUS,
  isValidProductionTransition,
  type ProductionStatus,
} from "@/lib/constants/statuses";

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
    const order = await ManufacturingOrder.findOne({ _id: id, tenantId })
      .populate("header.productId", "header.name")
      .populate("components_tab.productId", "header.name")
      .populate("chatter.authorId", "name image")
      .lean();
    if (!order)
      return NextResponse.json({ error: "Not Found" }, { status: 404 });
    return NextResponse.json({ order });
  } catch (e) {
    return NextResponse.json({ error: "Error" }, { status: 500 });
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const { id } = await params;
    const body = await req.json();
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;

    await connectDB();

    const existing = await ManufacturingOrder.findOne({ _id: id, tenantId }).lean();
    if (!existing)
      return NextResponse.json({ error: "Not found" }, { status: 404 });

    // Optional compare-and-set (sent only by the AI Brain): refuse if the stage moved since the caller checked it, and
    // apply the update only while it still holds. Callers that don't send it behave exactly as before.
    const expectedStage = body.expectedProductionStatus;
    delete body.expectedProductionStatus;
    if (expectedStage !== undefined && existing.productionStatus !== expectedStage)
      return NextResponse.json({ error: "The order's stage has changed since it was checked." }, { status: 409 });

    // ── Process chatter ────────────────────────────────────────
    if (body.chatter && Array.isArray(body.chatter)) {
      body.chatter = body.chatter.map((msg: any) => {
        let authorId = msg.authorId;
        if (authorId && typeof authorId === "object" && authorId._id) {
          authorId = authorId._id;
        } else if (!authorId) {
          authorId = session.user.id;
        }
        return {
          body: msg.body,
          type: msg.type,
          createdAt: msg.createdAt,
          authorId,
        };
      });
    }

    // C-10 (Phase 2): stock rows are collected here and written together with the order update in one transaction
    // below, after an insufficient-stock check, and only while the order is still in the stage this request read.
    const stockRows: any[] = [];
    const isTransition = !!body.productionStatus && body.productionStatus !== existing.productionStatus;

    // ── Plan-to-Produce flow transition ────────────────────────
    if (body.productionStatus && body.productionStatus !== existing.productionStatus) {
      const nextStatus = body.productionStatus as ProductionStatus;
      const currentStatus = (existing.productionStatus ||
        PRODUCTION_STATUS.DEMAND_FORECAST) as ProductionStatus;

      if (!isValidProductionTransition(currentStatus, nextStatus)) {
        return NextResponse.json(
          {
            error: `Invalid production transition: ${currentStatus} → ${nextStatus}`,
          },
          { status: 400 },
        );
      }

      // Add chatter entry for the transition
      const transitionMsg = {
        authorId: session.user.id,
        body: `Production status changed: ${currentStatus} → ${nextStatus}`,
        type: "notification" as const,
        createdAt: new Date(),
      };
      body.chatter = [...(body.chatter || existing.chatter || []), transitionMsg];

      // ── Material Reserved ──
      if (nextStatus === PRODUCTION_STATUS.MATERIAL_RESERVED) {
        body.materialReservation = {
          ...(body.materialReservation || {}),
          reservedAt: new Date(),
          reservedBy: session.user.id,
          isFullyReserved: body.materialReservation?.isFullyReserved ?? true,
        };
      }

      // ── Material Issued — consume raw materials from stock ──
      if (nextStatus === PRODUCTION_STATUS.MATERIAL_ISSUED) {
        body.materialIssue = {
          issuedAt: new Date(),
          issuedBy: session.user.id,
        };
        // Create stock-out moves for each component
        const outMoves: any[] = [];
        const components = existing.components_tab || [];
        components.forEach((comp: any) => {
          const qty = comp.toConsume || 0;
          if (qty > 0) {
            outMoves.push({
              product: comp.productId,
              quantity: qty,
              type: "out",
              reference: existing.header.name,
              notes: "Manufacturing – Raw Material Issued",
              tenantId: existing.tenantId,
              createdBy: session.user.id,
            });
          }
        });
        stockRows.push(...outMoves);
      }

      // ── Rework — increment counter ──
      if (nextStatus === PRODUCTION_STATUS.REWORK) {
        body.reworkCount = (existing.reworkCount || 0) + 1;
      }

      // ── QC Passed ──
      if (nextStatus === PRODUCTION_STATUS.QC_PASSED) {
        body.qcDetails = {
          ...(existing.qcDetails || {}),
          ...(body.qcDetails || {}),
          result: "passed",
          inspectedAt: new Date(),
          inspectedBy: session.user.id,
        };
      }

      // ── QC Failed ──
      if (nextStatus === PRODUCTION_STATUS.QC_FAILED) {
        body.qcDetails = {
          ...(existing.qcDetails || {}),
          ...(body.qcDetails || {}),
          result: "failed",
          inspectedAt: new Date(),
          inspectedBy: session.user.id,
        };
      }

      // ── Finished Goods — produce into stock ──
      if (nextStatus === PRODUCTION_STATUS.FINISHED) {
        body.finishedAt = new Date();
        body.status = DOCUMENT_STATUS.CLOSED; // close the document too
        const inMove = {
          product: existing.header.productId,
          quantity: existing.header.quantity,
          type: "in",
          reference: existing.header.name,
          notes: "Manufacturing – Finished Goods Produced",
          tenantId: existing.tenantId,
          createdBy: session.user.id,
        };
        stockRows.push(inMove);
      }

      // ── Cancelled ──
      if (nextStatus === PRODUCTION_STATUS.CANCELLED) {
        body.status = DOCUMENT_STATUS.CANCELLED;
      }
    }

    // ── Legacy document-level close (backward-compat) ──────────
    if (
      body.status === DOCUMENT_STATUS.CLOSED &&
      existing.status !== DOCUMENT_STATUS.CLOSED &&
      !body.productionStatus // skip if already handled above
    ) {
      const moves: any[] = [];
      moves.push({
        product: existing.header.productId,
        quantity: existing.header.quantity,
        type: "in",
        reference: existing.header.name,
        notes: "Manufacturing Production",
        tenantId: existing.tenantId,
        createdBy: session.user.id,
      });
      // C-10: components already issued through the Material Issued stage are not consumed a second time.
      if (existing.components_tab && existing.components_tab.length > 0 && !(existing as any).materialIssue?.issuedAt) {
        existing.components_tab.forEach((comp: any) => {
          const consumed = comp.consumed > 0 ? comp.consumed : comp.toConsume;
          if (consumed > 0) {
            moves.push({
              product: comp.productId,
              quantity: consumed,
              type: "out",
              reference: existing.header.name,
              notes: "Manufacturing Consumption",
              tenantId: existing.tenantId,
              createdBy: session.user.id,
            });
          }
        });
      }
      stockRows.push(...moves);
    }

    // C-10: refuse consumption that would take a component below zero (same tenant-wide guard as stock moves; the
    // product's allowNegativeStock opt-in still applies). Quantities are summed per product across the order's lines.
    const outByProduct = new Map<string, number>();
    for (const row of stockRows) if (row.type === "out" && row.product) outByProduct.set(String(row.product), (outByProduct.get(String(row.product)) || 0) + Number(row.quantity));
    if (outByProduct.size) {
      const guards = await checkNegativeStockGuardBatch(tenantId, [...outByProduct].map(([productId, qty]) => ({ productId, delta: -qty })));
      const refused = guards.find((g) => !g.ok) as { ok: false; message: string } | undefined;
      if (refused) return NextResponse.json({ error: refused.message }, { status: 400 });
    }

    // C-10: the stage (or legacy close) and its stock rows commit together, and only if the order is still where this
    // request found it, so a repeated or concurrent "Issue material" / "Finish" can't write the stock rows twice.
    const stageFilter =
      expectedStage !== undefined
        ? { productionStatus: expectedStage }
        : isTransition
          ? { productionStatus: existing.productionStatus ?? null }
          : stockRows.length
            ? { status: existing.status }
            : {};
    let updated: any;
    let transactional = false;
    try {
      updated = await runFinancialTransaction(async (tx) => {
        transactional = !!tx;
        const session = tx?.session ?? null;
        const order = await ManufacturingOrder.findOneAndUpdate({ _id: id, tenantId, ...stageFilter }, { $set: body }, { new: true, session });
        if (!order && Object.keys(stageFilter).length) throw new FinancialTransactionError("The order's stage has changed since it was checked.", 409);
        if (order && stockRows.length) await Stock.insertMany(stockRows, { session });
        // EVT-05 (D32): each stage change is one event in the stage's transaction; updatedAt makes a revisited stage new.
        if (order && isTransition) {
          await enqueueModuleEvent(tenantId, "mfg.order.stage_changed", `${order._id}:${order.productionStatus}:${+order.updatedAt}`, {
            documentId: order._id, documentNumber: order.header?.name, status: order.productionStatus, previousStatus: existing.productionStatus ?? null,
          }, session);
        }
        return order;
      });
    } catch (error: any) {
      if (error instanceof FinancialTransactionError) return NextResponse.json({ error: error.message }, { status: error.status });
      throw error;
    }
    if (updated) {
      if (transactional) updated.$session(null); // the session ended with the transaction
      await updated.populate("chatter.authorId", "name image");
    }
    return NextResponse.json({ order: updated });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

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
    const deleted = await ManufacturingOrder.findOneAndDelete({ _id: id, tenantId });
    if (!deleted)
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ message: "Deleted" });
  } catch (e) {
    return NextResponse.json({ error: "Error" }, { status: 500 });
  }
}
