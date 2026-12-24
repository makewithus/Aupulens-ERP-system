import { rejectForeignCustomer, rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import { NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Customer from "@/models/sales/Customer";
import Product from "@/models/inventory/Product";
import Vendor from "@/models/admin/Vendor";
import Party from "@/models/shared/Party";
import { loadDocParties } from "@/lib/accounting/journalParties";
import { getNextSequenceAtLeast } from "@/lib/sales/invoiceNumbering";

export async function GET(request: Request) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const status = searchParams.get("status");
    const partnerId = searchParams.get("partnerId");
    const search = (searchParams.get("search") || "").trim();

    await connectDB();
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = session.user.tenantId;

    let query: any = { tenantId };

    if (status) {
      const statuses = status.split(",");
      query.status = { $in: statuses };
    }

    if (partnerId) {
      query.partnerId = partnerId;
    }

    if (search) {
      const words = search.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      const re = { $regex: words.join(".*"), $options: "i" };
      const matchingPartners = (await Promise.all([
        Customer.find({ tenantId, "header.name": re }, { _id: 1 }).lean(),
        Vendor.find({ tenantId, name: re }, { _id: 1 }).lean(),
      ])).flat();
      query.$or = [
        { name: re },
        { partnerId: { $in: matchingPartners.map((p) => p._id) } },
      ];
    }

    const dateFrom = searchParams.get("dateFrom");
    const dateTo = searchParams.get("dateTo");
    if (dateFrom || dateTo) {
      const range: any = {};
      if (dateFrom && !isNaN(Date.parse(dateFrom))) range.$gte = new Date(dateFrom);
      if (dateTo && !isNaN(Date.parse(dateTo))) {
        const end = new Date(dateTo);
        end.setHours(23, 59, 59, 999);
        range.$lte = end;
      }
      if (Object.keys(range).length > 0) query.dateOrder = range;
    }

    const pageParam = searchParams.get("page");
    const limit = Math.min(200, Math.max(1, parseInt(searchParams.get("limit") || "50")));

    const baseQuery = PurchaseOrder.find(query)
      .populate("orderLines.productId", "header.name")
      .sort({ createdAt: -1 });

    if (pageParam) {
      // Paginated mode: only when caller explicitly passes ?page= — matches
      // the backward-compat convention used elsewhere (e.g. hr/employees).
      const page = Math.max(1, parseInt(pageParam));
      const skip = (page - 1) * limit;
      const [total, orders] = await Promise.all([
        PurchaseOrder.countDocuments(query),
        baseQuery.skip(skip).limit(limit).lean(),
      ]);
      await loadDocParties(orders, tenantId);
      return NextResponse.json({ items: orders, total, page, totalPages: Math.ceil(total / limit) });
    }

    // No ?page= → return all (backward-compat for the new Purchase Order UI
    // and any other existing consumer, e.g. the Inventory receiving popup).
    const orders = await loadDocParties(await baseQuery.lean(), tenantId);
    return NextResponse.json({ items: orders, total: orders.length, page: 1, totalPages: 1 });
  } catch (error: any) {
    console.error("Error fetching purchase orders:", error);
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    await connectDB();
    const body = await request.json();

    if (!body.partnerId) {
      return NextResponse.json(
        { error: "Partner/Vendor (partnerId) is required" },
        { status: 400 },
      );
    }
    const foreignPartner = await rejectForeignCustomer(body.partnerId, tenantId);
    if (foreignPartner) return foreignPartner;
    const foreignRef = await rejectForeignRecords([[Product, (body.orderLines ?? []).map((l: any) => l.productId)], [Vendor, [body.partnerId]], [Party, [body.partnerId]]], tenantId);
    if (foreignRef) return foreignRef;

    // Auto-generate name logic (e.g. PO/2026/0001) if not provided
    let name = body.name;
    if (!name) {
      const date = new Date();
      const year = date.getFullYear().toString();
      const count = await PurchaseOrder.countDocuments({
        tenantId,
        createdAt: {
          $gte: new Date(date.getFullYear(), 0, 1),
        },
      });
      const nameFor = (seq: number) => `PO/${year}/${seq.toString().padStart(4, "0")}`;
      // C-12: an atomic counter (seeded from the count) gives concurrent creations distinct numbers and never reuses a
      // deleted one; the loop skips numbers already taken (older count-based numbering, manual names).
      do {
        name = nameFor(await getNextSequenceAtLeast(tenantId, `po:${year}`, count));
      } while (await PurchaseOrder.exists({ tenantId, name }));
    }

    // Calculate totals if not provided or to ensure accuracy
    // C-22: a new PO has received and billed nothing yet; those come from receipts and matched bills.
    const orderLines = (body.orderLines || []).map((line: any) => ({ ...line, receivedQty: 0, billedQty: 0 }));
    const amountUntaxed = orderLines.reduce((sum: number, line: any) => {
      const lineQty = Number(line.productQty) || 0;
      const linePrice = Number(line.priceUnit) || 0;
      const lineSubtotal = Number((lineQty * linePrice).toFixed(2));
      line.priceSubtotal = lineSubtotal;
      return sum + lineSubtotal;
    }, 0);

    const amountTax = Number((amountUntaxed * 0.18).toFixed(2)); // Default 18% tax
    const amountTotal = Number((amountUntaxed + amountTax).toFixed(2));

    const order = await PurchaseOrder.create({
      ...body,
      name,
      tenantId,
      orderLines,
      totals: {
        amountUntaxed,
        amountTax,
        amountTotal,
      },
      createdBy: session.user.id,
    });

    return NextResponse.json({ order }, { status: 201 });
  } catch (error: any) {
    console.error("Error creating purchase order:", error);
    if (error.code === 11000) {
      return NextResponse.json(
        { error: "Purchase Order name already exists in this tenant" },
        { status: 400 },
      );
    }
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: error.name === "ValidationError" ? 422 : 500 },
    );
  }
}
