import mongoose from "mongoose";
import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import StockTransfer from "@/models/inventory/StockTransfer";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import { nextDocumentName } from "@/lib/sales/invoiceNumbering";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import Party from "@/models/shared/Party";
import { rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";
import { createDocument } from "@/lib/kernel";
import { KernelError } from "@/lib/kernel/types";
import { listKernelTransfers, toLegacyTransfers } from "@/lib/inventory/legacyTransferShape";

const RETURN_OPS = ["return_in", "return_out"] as const;
const newestFirst = (a: any, b: any) => +new Date(b.createdAt) - +new Date(a.createdAt);

export async function GET(req: NextRequest) {
  try {
    const session = await auth();
    if (!session)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = session.user.tenantId;
    await connectDB();

    const { searchParams } = new URL(req.url);
    const search = searchParams.get("search")?.trim();

    // A return is identified by having a source document reference (e.g. WH/IN/...)
    // and usually an opposite operation type. For now, we filter by name starting with RET or having sourceDocument.
    const query: any = {
      tenantId,
      $or: [
        { "header.name": { $regex: /RET/i } },
        { "header.sourceDocument": { $exists: true, $ne: "" } },
      ],
    };

    if (search) {
      const words = search.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      const re = { $regex: words.join(".*"), $options: "i" };
      const matchingPartners = await Customer.find({ tenantId, "header.name": re }, { _id: 1 }).lean();
      // Narrow the base "is a return" $or down further by search terms —
      // combine both conditions with $and so search doesn't undo the
      // return-identification filter above.
      query.$and = [
        { $or: query.$or },
        {
          $or: [
            { "header.name": re },
            { "header.sourceDocument": re },
            { "header.partnerId": { $in: matchingPartners.map((p) => p._id) } },
          ],
        },
      ];
      delete query.$or;
    }

    // AI-native "redirect with filters" support — plain top-level fields,
    // safe to add alongside the $or/$and return-detection shape above.
    // Additive: omitting these params leaves every existing caller's
    // behavior unchanged.
    const status = searchParams.get("status");
    if (status && status !== "all") query.status = status;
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

    const baseQuery = StockTransfer.find(query)
      .populate("header.partnerId", "header.name contact_details.email")
      .populate(
        "operations_tab.productId",
        "header.name tab_general_information.default_code",
      )
      .sort({ createdAt: -1 });

    // F62: include kernel returns whenever kernel inventory is on or historical kernel returns exist (I-31).
    const kernelOn = (await isKernelModuleEnabled(tenantId, "inventory")) || !!(await InventoryTransfer.exists({ tenantId, operation: { $in: [...RETURN_OPS] } }));

    // Pagination is opt-in via `page` — Finance's returns page shares this
    // same route and also expects the full unbounded list by default.
    const pageParam = searchParams.get("page");
    if (!pageParam) {
      const items: any[] = await baseQuery.lean();
      if (kernelOn) {
        items.push(...(await listKernelTransfers(tenantId, searchParams, undefined, RETURN_OPS)).transfers);
        items.sort(newestFirst);
      }
      return NextResponse.json({ items, total: items.length, page: 1, totalPages: 1 });
    }

    const page = Math.max(1, parseInt(pageParam));
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get("limit") || "10")));
    const skip = (page - 1) * limit;

    if (kernelOn) {
      const [legacyTotal, legacy, kernel] = await Promise.all([
        StockTransfer.countDocuments(query),
        baseQuery.limit(skip + limit).lean(),
        listKernelTransfers(tenantId, searchParams, skip + limit, RETURN_OPS),
      ]);
      const total = legacyTotal + kernel.total;
      const items = [...(legacy as any[]), ...kernel.transfers].sort(newestFirst).slice(skip, skip + limit);
      return NextResponse.json({ items, total, page, totalPages: Math.max(1, Math.ceil(total / limit)) });
    }

    const [total, items] = await Promise.all([
      StockTransfer.countDocuments(query),
      baseQuery.skip(skip).limit(limit).lean(),
    ]);

    return NextResponse.json({ items, total, page, totalPages: Math.max(1, Math.ceil(total / limit)) });
  } catch (error: any) {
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

    // F62: route new returns through the kernel inventory engine when enabled so stock & GL stay in sync.
    if (await isKernelModuleEnabled(tenantId, "inventory")) {
      const kernelOp = String(body?.header?.operationType || "outgoing") === "incoming" ? "return_in" : "return_out";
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
      const created = await createDocument({
        tenantId,
        docType: "inventory.transfer",
        data: {
          operation: kernelOp,
          ...(rawPartnerId && mongoose.isValidObjectId(rawPartnerId) ? { partyId: rawPartnerId } : {}),
          ...(rawWarehouseId && mongoose.isValidObjectId(rawWarehouseId) ? { warehouseId: rawWarehouseId } : {}),
          ...(parsedScheduled ? { scheduledAt: parsedScheduled } : {}),
          ...(body?.header?.name ? { number: body.header.name } : {}),
          ...(sourceNumber ? { source: { number: sourceNumber } } : {}),
          lines,
        },
        actor: {
          kind: "user",
          id: String(session.user.id),
          role: (session.user as any).role,
          name: session.user.name ?? undefined,
        },
      });
      const [item] = await toLegacyTransfers(tenantId, [created.doc]);
      return NextResponse.json({ item }, { status: 201 });
    }

    // Auto-generate return name (WH/RET/00001)
    if (!body.header.name) {
      const prefix = "WH/RET/";
      body.header.name = await nextDocumentName(StockTransfer, tenantId, "header.name", prefix, 5); // NUM-10
    }

    const transfer = await StockTransfer.create({
      ...body,
      engine: "legacy",
      tenantId,
      chatter: [
        {
          authorId: session.user.id,
          body: "Created Return Document",
          type: "notification",
        },
      ],
    });

    return NextResponse.json({ item: transfer }, { status: 201 });
  } catch (error: any) {
    if (error instanceof KernelError) {
      return NextResponse.json(error.toBody(), { status: error.status });
    }
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
