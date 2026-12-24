import User from "@/models/auth/User";
import { STOCK_MOVE_FIELDS, pickFields } from "@/lib/api/editableFields";
import { rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import StockMove from "@/models/inventory/StockMove";
import Warehouse from "@/models/inventory/Warehouse";
import Product from "@/models/inventory/Product";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";
import { checkNegativeStockGuardBatch } from "@/lib/inventory/stockGuard";
import { nextDocumentName } from "@/lib/sales/invoiceNumbering";

export async function GET(req: NextRequest) {
  try {
    const session = await auth();
    if (!session)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = session.user.tenantId;
    const searchParams = req.nextUrl.searchParams;
    const moveStatus = searchParams.get("moveStatus");
    const moveType = searchParams.get("moveType");

    await connectDB();

    const query: any = { tenantId };
    if (moveStatus) {
      query.moveStatus = { $in: moveStatus.split(",") };
    }
    if (moveType) {
      query.moveType = moveType;
    }

    // AI-native "redirect with filters" support — additive: omitting these
    // params leaves every existing caller's behavior unchanged.
    const search = searchParams.get("search")?.trim();
    if (search) {
      const words = search.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      query.reference = { $regex: words.join(".*"), $options: "i" };
    }
    const dateFrom = searchParams.get("dateFrom");
    const dateTo = searchParams.get("dateTo");
    if (dateFrom || dateTo) {
      query.scheduledDate = {};
      if (dateFrom && !isNaN(Date.parse(dateFrom))) query.scheduledDate.$gte = new Date(dateFrom);
      if (dateTo && !isNaN(Date.parse(dateTo))) {
        const end = new Date(dateTo);
        end.setHours(23, 59, 59, 999);
        query.scheduledDate.$lte = end;
      }
      if (Object.keys(query.scheduledDate).length === 0) delete query.scheduledDate;
    }
    const amountMin = searchParams.get("amountMin");
    const amountMax = searchParams.get("amountMax");
    if (amountMin || amountMax) {
      query["valuation.totalValue"] = {};
      if (amountMin && !isNaN(Number(amountMin))) query["valuation.totalValue"].$gte = Number(amountMin);
      if (amountMax && !isNaN(Number(amountMax))) query["valuation.totalValue"].$lte = Number(amountMax);
      if (Object.keys(query["valuation.totalValue"]).length === 0) delete query["valuation.totalValue"];
    }

    const moves = await StockMove.find(query)
      .populate("sourceLocation.warehouseId", "name warehouseCode")
      .populate("destinationLocation.warehouseId", "name warehouseCode")
      .populate("lines.productId", "header.name")
      .populate("responsibleId", "name email")
      .sort({ createdAt: -1 })
      .lean();

    return NextResponse.json({ items: moves });
  } catch (error: any) {
    console.error("Error fetching stock moves:", error);
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 },
    );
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
    const raw = await req.json();
    // A new move always starts at the default status; accounting and valuation come from the transitions.
    const body = pickFields(raw, STOCK_MOVE_FIELDS);
    delete body.moveStatus;
    delete body.accounting;
    if (raw.valuation?.method) body.valuation = { method: raw.valuation.method };
    const foreignRef = await rejectForeignRecords([[Warehouse, [body.sourceLocation?.warehouseId, body.destinationLocation?.warehouseId]], [Product, (body.lines ?? []).map((l: any) => l.productId)], [User, [body.responsibleId]]], tenantId);
    if (foreignRef) return foreignRef;

    await connectDB();

    // These moves post through the old engine: on the new one they would change the ledger but not the stock it carries.
    if (await isKernelModuleEnabled(tenantId, "inventory")) {
      return NextResponse.json(
        { error: "Stock moves can't be created here on the new inventory engine. Use Receipts, Deliveries or Returns, or update the quantity in Stock Tracking.", code: "KERNEL_USE_TRANSFERS" },
        { status: 422 },
      );
    }

    // Auto-generate reference if not provided
    if (!body.reference) {
      const prefixMap: Record<string, string> = {
        internal: "INT",
        incoming: "IN",
        outgoing: "OUT",
        adjustment: "ADJ",
      };
      const prefix = prefixMap[body.moveType] || "SM";
      body.reference = await nextDocumentName(StockMove, tenantId, "reference", `${prefix}/${new Date().getFullYear()}/`, 5); // NUM-10
    }

    // Calculate line values
    if (body.lines && Array.isArray(body.lines)) {
      body.lines = body.lines.map((line: any) => ({
        ...line,
        totalValue: (line.demand || 0) * (line.unitCost || 0),
      }));

      // Calculate total valuation
      body.valuation = {
        method: body.valuation?.method || "standard",
        totalValue: body.lines.reduce(
          (sum: number, l: any) => sum + (l.totalValue || 0),
          0,
        ),
      };

      // Outgoing moves reduce on-hand stock — reject any line that would
      // take a product's quantity below zero (unless it has opted in via
      // Product.allowNegativeStock). Batched: one Product/Stock lookup for
      // every line instead of 2 round trips per line.
      if (body.moveType === "outgoing") {
        const guards = await checkNegativeStockGuardBatch(
          tenantId,
          body.lines.map((line: any) => ({ productId: line.productId, delta: -(line.demand || 0) })),
        );
        const failed = guards.find((g) => g.ok === false);
        if (failed && failed.ok === false) {
          return NextResponse.json({ error: failed.message }, { status: 400 });
        }
      }
    }

    const move = await StockMove.create({
      ...body,
      tenantId,
      responsibleId: body.responsibleId || session.user.id,
      chatter: [
        {
          authorId: session.user.id,
          body: `Stock move ${body.moveType} requested`,
          type: "notification",
        },
      ],
    });

    return NextResponse.json({ item: move }, { status: 201 });
  } catch (error: any) {
    console.error("Error creating stock move:", error);
    if (error.code === 11000) {
      return NextResponse.json(
        { error: "Move reference already exists" },
        { status: 400 },
      );
    }
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 },
    );
  }
}
