import User from "@/models/auth/User";
import { STOCK_MOVE_CLOSED_STATUSES, STOCK_MOVE_FIELDS, STOCK_MOVE_LOCKED_FIELDS, pickFields } from "@/lib/api/editableFields";
import { rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import StockMove from "@/models/inventory/StockMove";
import Stock from "@/models/inventory/Stock";
import Warehouse from "@/models/inventory/Warehouse";
import Product from "@/models/inventory/Product";
import { postStockMoveAccounting } from "@/lib/accounting/inventory";
import { TransactionLockError } from "@/lib/accounting/transactionLock";
import { FinancialTransactionError, runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { enqueueModuleEvent, toMinor } from "@/lib/events/outbox";
import {
  STOCK_MOVE_STATUS,
  isValidStockMoveTransition,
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

    const move = await StockMove.findOne({ _id: id, tenantId })
      .populate("sourceLocation.warehouseId", "name warehouseCode location")
      .populate(
        "destinationLocation.warehouseId",
        "name warehouseCode location",
      )
      .populate("lines.productId", "header.name tab_general_information")
      .populate("responsibleId", "name email")
      .lean();

    if (!move) {
      return NextResponse.json(
        { error: "Stock move not found" },
        { status: 404 },
      );
    }

    return NextResponse.json({ item: move });
  } catch (error: any) {
    console.error("Error fetching stock move:", error);
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 },
    );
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
    const sessionTenantIdGuard = requireTenantId(session);
    if (sessionTenantIdGuard) return sessionTenantIdGuard;
    const sessionTenantId = (session.user as any).tenantId;
    const raw = await req.json();
    const body = pickFields(raw, STOCK_MOVE_FIELDS);
    await connectDB();

    const existing = await StockMove.findOne({ _id: id, tenantId: sessionTenantId }).lean();
    if (!existing) {
      return NextResponse.json(
        { error: "Stock move not found" },
        { status: 404 },
      );
    }

    const closed = STOCK_MOVE_CLOSED_STATUSES.includes((existing as any).moveStatus);
    if (closed) for (const field of STOCK_MOVE_LOCKED_FIELDS) delete body[field];
    // The method is the only editable part of valuation; the transitions below compute the rest.
    if (raw.valuation?.method && !raw.moveStatus && !closed) body["valuation.method"] = raw.valuation.method;
    // Only the accounting transition may touch accounting, and it takes just the two account labels.
    body.accounting = pickFields(raw.accounting ?? {}, ["debitAccount", "creditAccount"]);
    if (body.moveStatus !== STOCK_MOVE_STATUS.ACCOUNTING_CREATED) delete body.accounting;

    const foreignRef = await rejectForeignRecords([[Warehouse, [body.sourceLocation?.warehouseId, body.destinationLocation?.warehouseId]], [Product, (body.lines ?? []).map((l: any) => l.productId)], [User, [body.responsibleId]]], sessionTenantId);
    if (foreignRef) return foreignRef;

    // EVT-04 (D32): stock rows, the journal, the move and its event commit together (written in the transaction below).
    const stockRows: Record<string, unknown>[] = [];
    let accountingMove: any = null;
    // ── Move status transition validation ──
    if (body.moveStatus) {
      const currentStatus = (existing as any).moveStatus;
      if (!isValidStockMoveTransition(currentStatus, body.moveStatus)) {
        return NextResponse.json(
          {
            error: `Invalid transition from "${currentStatus}" to "${body.moveStatus}"`,
          },
          { status: 400 },
        );
      }

      // ── Source Validated: verify source warehouse exists ──
      if (body.moveStatus === STOCK_MOVE_STATUS.SOURCE_VALIDATED) {
        const srcWh = (existing as any).sourceLocation?.warehouseId;
        if (
          !srcWh &&
          (existing as any).moveType !== "incoming" &&
          (existing as any).moveType !== "adjustment"
        ) {
          return NextResponse.json(
            { error: "Source warehouse is required for this move type" },
            { status: 400 },
          );
        }
      }

      // ── Destination Assigned: verify destination warehouse ──
      if (body.moveStatus === STOCK_MOVE_STATUS.DESTINATION_ASSIGNED) {
        const destWh =
          body.destinationLocation?.warehouseId ||
          (existing as any).destinationLocation?.warehouseId;
        if (
          !destWh &&
          (existing as any).moveType !== "outgoing" &&
          (existing as any).moveType !== "adjustment"
        ) {
          return NextResponse.json(
            {
              error: "Destination warehouse is required for this move type",
            },
            { status: 400 },
          );
        }
      }

      // ── Move Executed: set effective date, update done qty ──
      if (body.moveStatus === STOCK_MOVE_STATUS.MOVE_EXECUTED) {
        body.effectiveDate = new Date();

        // Auto-set done = demand for all lines if not explicitly provided
        const lines = (existing as any).lines || [];
        const updatedLines = lines.map((line: any) => ({
          ...line,
          done: line.done > 0 ? line.done : line.demand,
        }));
        body.lines = updatedLines;

        // Create stock entries for source (out) and destination (in)
        const tenantId = (existing as any).tenantId;
        const moveType = (existing as any).moveType;

        for (const line of updatedLines) {
          const qty = line.done || line.demand;

          // Outgoing from source
          if (moveType === "internal" || moveType === "outgoing") {
            stockRows.push({
              product: line.productId,
              quantity: -qty,
              type: "out",
              reference: (existing as any).reference,
              warehouse: (existing as any).sourceLocation?.warehouseName || "",
              notes: `Stock move ${(existing as any).reference} - source deduction`,
              tenantId,
              createdBy: session.user.id,
            });
          }

          // Incoming to destination
          if (moveType === "internal" || moveType === "incoming") {
            stockRows.push({
              product: line.productId,
              quantity: qty,
              type: "in",
              reference: (existing as any).reference,
              warehouse:
                (existing as any).destinationLocation?.warehouseName || "",
              notes: `Stock move ${(existing as any).reference} - destination receipt`,
              tenantId,
              createdBy: session.user.id,
            });
          }

          // Adjustment: create a single adjustment entry
          if (moveType === "adjustment") {
            stockRows.push({
              product: line.productId,
              quantity: qty,
              type: "adjustment",
              reference: (existing as any).reference,
              notes: `Inventory adjustment ${(existing as any).reference}`,
              tenantId,
              createdBy: session.user.id,
            });
          }
        }

        // Add chatter
        body.chatter = [
          ...((existing as any).chatter || []),
          {
            authorId: session.user.id,
            body: `Move executed — stock entries created`,
            type: "notification",
            createdAt: new Date(),
          },
        ];
      }

      // ── Valuation Updated: recalculate total value ──
      if (body.moveStatus === STOCK_MOVE_STATUS.VALUATION_UPDATED) {
        const lines = body.lines || (existing as any).lines || [];
        const totalValue = lines.reduce(
          (sum: number, l: any) =>
            sum + (l.done || l.demand) * (l.unitCost || 0),
          0,
        );
        body.valuation = {
          ...(existing as any).valuation,
          totalValue,
          updatedAt: new Date(),
        };

        body.chatter = [
          ...((existing as any).chatter || []),
          {
            authorId: session.user.id,
            body: `Valuation updated — total: ₹${totalValue.toLocaleString()}`,
            type: "notification",
            createdAt: new Date(),
          },
        ];
      }

      // ── Accounting Created: record journal reference ──
      if (body.moveStatus === STOCK_MOVE_STATUS.ACCOUNTING_CREATED) {
        accountingMove = {
          ...existing,
          lines: body.lines || (existing as any).lines || [],
          valuation: body.valuation || (existing as any).valuation,
        };

        body.chatter = [
          ...((existing as any).chatter || []),
          {
            authorId: session.user.id,
            body: `Accounting entry created`,
            type: "notification",
            createdAt: new Date(),
          },
        ];
      }
    }

    const transition = body.moveStatus && body.moveStatus !== (existing as any).moveStatus ? body.moveStatus : null;
    let transactional = false;
    let move: any;
    try {
      move = await runFinancialTransaction(async (tx) => {
        transactional = !!tx;
        const dbSession = tx?.session ?? null;
        let valueMinor = 0;
        if (accountingMove) {
          const accountingResult = await postStockMoveAccounting({ move: accountingMove, tenantId: (existing as any).tenantId, createdBy: session.user.id, tx });
          body.accounting = {
            ...(existing as any).accounting,
            ...body.accounting,
            journalEntryId: accountingResult.journalEntryId,
            debitAccount: accountingResult.debitAccount,
            creditAccount: accountingResult.creditAccount,
            createdAt: new Date(),
          };
          valueMinor = toMinor(accountingResult.totalValue);
        }
        // Only from the stage this request validated: a repeated "Execute" can't write the stock rows twice.
        const updated = await StockMove.findOneAndUpdate(
          { _id: id, tenantId: sessionTenantId, ...(transition ? { moveStatus: (existing as any).moveStatus } : {}) },
          { $set: body },
          { new: true, runValidators: true, session: dbSession },
        );
        if (!updated) {
          if (transition) throw new FinancialTransactionError("The move's status has changed since it was checked.", 409);
          return updated;
        }
        if (stockRows.length) await Stock.insertMany(stockRows, { session: dbSession });
        if (transition === STOCK_MOVE_STATUS.MOVE_EXECUTED || transition === STOCK_MOVE_STATUS.ACCOUNTING_CREATED) {
          const executed = transition === STOCK_MOVE_STATUS.MOVE_EXECUTED;
          await enqueueModuleEvent(sessionTenantId, executed ? "inventory.move.executed" : "inventory.move.accounted", updated._id, {
            documentId: updated._id,
            documentNumber: updated.reference,
            status: transition,
            previousStatus: (existing as any).moveStatus ?? null,
            ...(executed ? {} : { journalEntryId: updated.accounting?.journalEntryId, amountMinor: valueMinor }),
          }, dbSession);
        }
        return updated;
      });
    } catch (error) {
      if (error instanceof FinancialTransactionError) return NextResponse.json({ error: error.message }, { status: error.status });
      throw error;
    }
    if (move && transactional) move.$session(null); // the session ended with the transaction

    if (move && body.moveStatus === STOCK_MOVE_STATUS.MOVE_EXECUTED) {
      try {
        const { matchStockMoveToPO } = await import("@/lib/accounting/matching");
        await matchStockMoveToPO(String(move._id), sessionTenantId);
      } catch (matchError) {
        console.error("Auto-matching failed on stock move execution:", matchError);
      }
    }

    return NextResponse.json({ item: move });
  } catch (error: any) {
    // C-20: a locked period refuses the accounting step before anything is saved (same 403 as the finance lock checks).
    if (error instanceof TransactionLockError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    console.error("Error updating stock move:", error);
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 },
    );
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

    const move = await StockMove.findOneAndDelete({
      _id: id,
      tenantId,
      moveStatus: {
        $in: [STOCK_MOVE_STATUS.REQUESTED, STOCK_MOVE_STATUS.CANCELLED],
      },
    });

    if (!move) {
      return NextResponse.json(
        { error: "Move not found or cannot be deleted in current status" },
        { status: 404 },
      );
    }

    return NextResponse.json({ message: "Stock move deleted" });
  } catch (error: any) {
    console.error("Error deleting stock move:", error);
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 },
    );
  }
}
