import { loadDocParties } from "@/lib/accounting/journalParties";
import { rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import Vendor from "@/models/admin/Vendor";
import Party from "@/models/shared/Party";
import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import StockTransfer from "@/models/inventory/StockTransfer";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import Customer from "@/models/sales/Customer";
import Product from "@/models/inventory/Product"; // Ensure model registration
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { dropFields, STOCK_TRANSFER_SERVER_FIELDS } from "@/lib/api/editableFields";
import { nextDocumentName } from "@/lib/sales/invoiceNumbering";
import { assertValidReceiptPartner } from "@/lib/inventory/transferEngine";
import { linkReceiptToPo } from "@/lib/purchase/poEngine";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";
import { createDocument } from "@/lib/kernel";
import { KernelError } from "@/lib/kernel/types";
import { listKernelTransfers, toLegacyTransfers } from "@/lib/inventory/legacyTransferShape";

const newestFirst = (a: any, b: any) => +new Date(b.createdAt) - +new Date(a.createdAt);

export async function GET(req: NextRequest) {
  try {
    const session = await auth();
    if (!session)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const searchParams = req.nextUrl.searchParams;
    const type = searchParams.get("type"); // 'incoming' or 'outgoing'
    const statusFilter = searchParams.get("status");
    const search = searchParams.get("search")?.trim();

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = session.user.tenantId;
    await connectDB();

    const query: any = { tenantId };
    if (type) {
      query["header.operationType"] = type;
    }
    if (statusFilter && statusFilter !== "all") {
      query.status = statusFilter;
    }
    if (search) {
      const words = search.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      const re = { $regex: words.join(".*"), $options: "i" };
      const matchingPartners = await Customer.find({ tenantId, "header.name": re }, { _id: 1 }).lean();
      query.$or = [
        { "header.name": re },
        { "header.partnerName": re },
        { "header.partnerId": { $in: matchingPartners.map((p) => p._id) } },
      ];
    }

    // AI-native "redirect with filters" support — additive: omitting these
    // params leaves every existing caller's behavior unchanged.
    const partnerId = searchParams.get("customerId");
    if (partnerId) query["header.partnerId"] = partnerId;
    const dateFrom = searchParams.get("dateFrom");
    const dateTo = searchParams.get("dateTo");
    if (dateFrom || dateTo) {
      query["header.scheduledDate"] = {};
      if (dateFrom && !isNaN(Date.parse(dateFrom))) query["header.scheduledDate"].$gte = new Date(dateFrom);
      if (dateTo && !isNaN(Date.parse(dateTo))) {
        const end = new Date(dateTo);
        end.setHours(23, 59, 59, 999);
        query["header.scheduledDate"].$lte = end;
      }
      if (Object.keys(query["header.scheduledDate"]).length === 0) delete query["header.scheduledDate"];
    }

    const named = async (rows: any[]) => {
      await loadDocParties(rows.map((t) => t.header).filter(Boolean), tenantId);
      return rows;
    };
    const baseQuery = StockTransfer.find(query)
      .populate(
        "operations_tab.productId",
        "header.name tab_general_information.default_code",
      )
      .populate("chatter.authorId", "name image")
      .sort({ createdAt: -1 });

    // Pagination is opt-in via `page` — the current single consumer set
    // (Deliveries/Receipts pages) may grow other unbounded readers later, so
    // this follows the same safe convention used everywhere else.
    const pageParam = searchParams.get("page");
    // #19: kernel transfers are listed with the old ones, so nothing disappears when a company is switched over.
    // I-31: they stay listed after the module is switched off, so they can still be finished.
    const kernelOn = (await isKernelModuleEnabled(tenantId, "inventory")) || !!(await InventoryTransfer.exists({ tenantId }));
    if (!pageParam) {
      const transfers: any[] = await named(await baseQuery.lean());
      if (kernelOn) transfers.push(...(await listKernelTransfers(tenantId, searchParams)).transfers);
      if (kernelOn) transfers.sort(newestFirst);
      return NextResponse.json({ transfers, total: transfers.length, page: 1, totalPages: 1 });
    }

    const page = Math.max(1, parseInt(pageParam));
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get("limit") || "10")));
    const skip = (page - 1) * limit;

    if (kernelOn) {
      const [legacyTotal, legacy, kernel] = await Promise.all([
        StockTransfer.countDocuments(query),
        baseQuery.limit(skip + limit).lean(),
        listKernelTransfers(tenantId, searchParams, skip + limit),
      ]);
      const total = legacyTotal + kernel.total;
      const transfers = [...(await named(legacy as any[])), ...kernel.transfers].sort(newestFirst).slice(skip, skip + limit);
      return NextResponse.json({ transfers, total, page, totalPages: Math.max(1, Math.ceil(total / limit)) });
    }

    const [total, transfers] = await Promise.all([
      StockTransfer.countDocuments(query),
      baseQuery.skip(skip).limit(limit).lean(),
    ]);

    await named(transfers);
    return NextResponse.json({ transfers, total, page, totalPages: Math.max(1, Math.ceil(total / limit)) });
  } catch (error: any) {
    console.error("Fetch Transfers Error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    if (!session)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = session.user.tenantId;
    const body = await req.json();

    await connectDB();

    const foreignPartner = await rejectForeignRecords([Customer, Vendor, Party].map((model) => [model, [body?.header?.partnerId]]), tenantId);
    if (foreignPartner) return foreignPartner;
    // REG-08: a receipt partner is always a vendor, never a Sales customer (enforced regardless of kernel flag).
    if (body?.header?.operationType === "incoming" && body?.header?.partnerId) {
      await assertValidReceiptPartner(tenantId, "receipt", body.header.partnerId);
    }

    if (await isKernelModuleEnabled(tenantId, "inventory")) {
      const opType = String(body?.header?.operationType || "incoming");
      const kernelOp = opType === "incoming" ? "receipt" : opType === "outgoing" ? "delivery" : "internal";
      const rawPartnerId = body?.header?.partnerId ? String(body.header.partnerId).trim() : "";
      const rawWarehouseId = body?.header?.warehouseId ? String(body.header.warehouseId).trim() : "";
      const rawScheduled = body?.header?.scheduledDate ? String(body.header.scheduledDate).trim() : "";
      const parsedScheduled = rawScheduled && !Number.isNaN(Date.parse(rawScheduled)) ? rawScheduled : undefined;
      const sourceNumber = String(body?.header?.sourceDocument || body?.additional_info?.sourceDocument || "").trim();
      const lines = (body?.operations_tab ?? []).map((l: any) => ({
        itemId: l.productId && typeof l.productId === "object" ? l.productId._id : l.productId,
        qtyDemand: Number(l.demand ?? 0),
        qtyDone: Number(l.done ?? 0),
        ...(l.unitCostMinor !== undefined ? { unitCostMinor: l.unitCostMinor } : {}),
      }));
      const linked = kernelOp === "receipt" && sourceNumber ? await linkReceiptToPo(tenantId, sourceNumber, lines, rawPartnerId) : null;
      const created = await createDocument({
        tenantId,
        docType: "inventory.transfer",
        data: {
          operation: kernelOp,
          ...(rawPartnerId && mongoose.isValidObjectId(rawPartnerId) ? { partyId: rawPartnerId } : {}),
          ...(rawWarehouseId && mongoose.isValidObjectId(rawWarehouseId) ? { warehouseId: rawWarehouseId } : {}),
          ...(parsedScheduled ? { scheduledAt: parsedScheduled } : {}),
          ...(body?.header?.name ? { number: body.header.name } : {}),
          ...(sourceNumber ? { source: linked?.source ?? { number: sourceNumber } } : {}),
          lines: linked?.lines ?? lines,
        },
        actor: {
          kind: "user",
          id: String(session.user.id),
          role: (session.user as any).role,
          name: session.user.name ?? undefined,
        },
      });
      const [transfer] = await toLegacyTransfers(tenantId, [created.doc]);
      return NextResponse.json({ transfer }, { status: 201 });
    }

    // Auto-generate name if not provided (Simplistic)
    if (!body.header.name) {
      const prefix =
        body.header.operationType === "incoming" ? "WH/IN/" : "WH/OUT/";
      // NUM-10: was a count across ALL tenants (no tenantId) plus 1; reused numbers after a delete (unique name).
      body.header.name = await nextDocumentName(StockTransfer, tenantId, "header.name", prefix, 5);
    }

    // MA-8: a transfer starts as a draft; GRN, stock and finance steps happen through the PATCH status transitions.
    const transfer = await StockTransfer.create({
      ...dropFields(body, STOCK_TRANSFER_SERVER_FIELDS),
      status: DOCUMENT_STATUS.DRAFT,
      tenantId,
      chatter: [
        {
          authorId: session.user.id,
          body: "Created " + body.header.operationType,
          type: "notification",
        },
      ],
    });

    return NextResponse.json({ transfer }, { status: 201 });
  } catch (error: any) {
    if (error instanceof KernelError) {
      return NextResponse.json(error.toBody(), { status: error.status });
    }
    console.error("Create Transfer Error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
