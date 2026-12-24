import "@/models/inventory/Product";
import "@/models/auth/User";
import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import { nextDocumentName } from "@/lib/sales/invoiceNumbering";
import { PRODUCTION_STATUS } from "@/lib/constants/statuses";
import { dropFields, PRODUCTION_ORDER_SERVER_FIELDS } from "@/lib/api/editableFields";
import { runsKernelProduction } from "@/lib/manufacturing/mfgEngine";
import { createDocument } from "@/lib/kernel";
import { kernelErrorResponse } from "@/lib/kernel/http";
import { KernelError } from "@/lib/kernel/types";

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
    const statusFilter = searchParams.get("productionStatus");
    const search = searchParams.get("search")?.trim();

    const query: any = { tenantId };
    if (statusFilter && statusFilter !== "all") {
      query.productionStatus = statusFilter;
    }
    if (search) {
      const words = search.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      query["header.name"] = { $regex: words.join(".*"), $options: "i" };
    }

    // AI-native "redirect with filters" support — additive: omitting these
    // params leaves every existing caller's behavior unchanged.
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
    const quantityMin = searchParams.get("quantityMin");
    const quantityMax = searchParams.get("quantityMax");
    if (quantityMin || quantityMax) {
      query["header.quantity"] = {};
      if (quantityMin && !isNaN(Number(quantityMin))) query["header.quantity"].$gte = Number(quantityMin);
      if (quantityMax && !isNaN(Number(quantityMax))) query["header.quantity"].$lte = Number(quantityMax);
      if (Object.keys(query["header.quantity"]).length === 0) delete query["header.quantity"];
    }

    const baseQuery = ManufacturingOrder.find(query)
      .populate(
        "header.productId",
        "header.name tab_general_information.default_code",
      )
      .populate("chatter.authorId", "name image")
      .sort({ createdAt: -1 });

    // Pagination is opt-in via `page` — the Manufacturing module's own pages
    // (app/manufacturing/manufacturing, app/manufacturing/dashboard) also
    // read this same route unbounded, so that default must be preserved.
    const pageParam = searchParams.get("page");
    if (!pageParam) {
      const orders = await baseQuery.lean();
      return NextResponse.json({ orders, total: orders.length, page: 1, totalPages: 1 });
    }

    const page = Math.max(1, parseInt(pageParam));
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get("limit") || "10")));
    const skip = (page - 1) * limit;

    const [total, orders] = await Promise.all([
      ManufacturingOrder.countDocuments(query),
      baseQuery.skip(skip).limit(limit).lean(),
    ]);

    return NextResponse.json({ orders, total, page, totalPages: Math.max(1, Math.ceil(total / limit)) });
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
    const body = dropFields(await req.json(), PRODUCTION_ORDER_SERVER_FIELDS);

    await connectDB();

    const h = body?.header;
    if (!h || !h.productId || !mongoose.isValidObjectId(String(h.productId))) {
      return NextResponse.json({ error: "A valid product (header.productId) is required.", code: "VALIDATION_ERROR" }, { status: 422 });
    }
    if (!(Number(h.quantity) > 0)) {
      return NextResponse.json({ error: "Production quantity must be greater than zero.", code: "VALIDATION_ERROR" }, { status: 422 });
    }
    if (!h.responsibleId || !mongoose.isValidObjectId(String(h.responsibleId))) {
      return NextResponse.json(
        { error: "A valid responsible user (header.responsibleId) is required.", code: "RESPONSIBLE_REQUIRED" },
        { status: 422 },
      );
    }

    // Generate Name
    if (!body.header.name) {
      body.header.name = await nextDocumentName(ManufacturingOrder, tenantId, "header.name", "WH/MO/", 5); // NUM-10
    }

    // Initialise Plan-to-Produce fields
    if (!body.productionStatus) {
      body.productionStatus = PRODUCTION_STATUS.DEMAND_FORECAST;
    }
    if (!body.reworkCount) {
      body.reworkCount = 0;
    }

    const chatter = [{ authorId: session.user.id, body: "Created MO", type: "notification" }];
    if (await runsKernelProduction(tenantId)) {
      const { doc } = await createDocument({
        tenantId,
        docType: "mfg.production_order",
        data: { ...body, kernelMode: true, chatter },
        actor: { kind: "user", id: String(session.user.id), role: (session.user as any).role, name: session.user.name ?? undefined },
      });
      return NextResponse.json({ order: doc }, { status: 201 });
    }

    const order = await ManufacturingOrder.create({ ...body, engine: "legacy", tenantId, chatter });

    return NextResponse.json({ order }, { status: 201 });
  } catch (error: any) {
    if (error instanceof KernelError) return kernelErrorResponse(error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
