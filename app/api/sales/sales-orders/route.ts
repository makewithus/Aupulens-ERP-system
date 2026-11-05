import Customer from "@/models/sales/Customer";
import { rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import SaleOrder from "@/models/sales/SaleOrder";
import SalesView from "@/models/sales/SalesView";
import { computeInvoiceTotals } from "@/lib/sales/invoiceMath";
import { generateSaleOrderNumber } from "@/lib/sales/saleOrderNumbering";
import { buildMongoFilterFromCriteria } from "@/lib/sales/saleOrderViews";
import { resolveSpecialFilter } from "@/lib/sales/saleOrderViews.server";
import {
  SALES_ORDER_STATUS,
  SALES_ORDER_SHIPMENT_STATUS,
  SALES_ORDER_INVOICING_STATUS,
} from "@/lib/constants/statuses";
import { normalizeSalesOrderStatus, getEquivalentSalesOrderStatuses } from "@/lib/sales/salesOrderDiagnostics";
import "@/models/sales/Customer";
import "@/models/auth/User";

export async function GET(request: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.tenantId) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    await connectDB();
    const tenantId = session.user.tenantId;
    const { searchParams } = new URL(request.url);

    const page = parseInt(searchParams.get("page") || "1", 10);
    const limit = parseInt(searchParams.get("limit") || "100", 10);
    const skip = (page - 1) * limit;
    const sortField = searchParams.get("sortField") || "createdAt";
    const sortDir = searchParams.get("sortDir") === "asc" ? 1 : -1;
    const viewId = searchParams.get("viewId");
    const search = searchParams.get("search")?.trim();

    // Supports both modern and legacy/imported orders, mapping status appropriately
    let query: Record<string, any> = { tenantId };

    if (viewId) {
      const view = await SalesView.findOne({ _id: viewId, tenantId, entityType: "sales-orders" }).lean();
      if (view) {
        query = (view as any).specialFilter
          ? { ...query, ...(await resolveSpecialFilter((view as any).specialFilter)) }
          : { ...query, ...buildMongoFilterFromCriteria((view as any).criteria) };
      }
    }

    if (search) {
      const words = search.trim().split(/\s+/).map(w => w.replace(/[.*+?^\$\{\}()|[\]\\]/g, "\\$&"));
      query.$and = words.map(word => ({
        $or: [
          { "header.name": { $regex: word, $options: "i" } },
          { "otherInfo.clientOrderRef": { $regex: word, $options: "i" } }
        ]
      }));
    }

    // AI-native "redirect with filters" support — additive: omitting these
    // params leaves every existing caller's behavior unchanged.
    const status = searchParams.get("status");
    if (status && status !== "all") {
      const equiv = getEquivalentSalesOrderStatuses(status);
      query.$or = [
        { salesOrderStatus: { $in: [...equiv.salesOrderStatuses, status] } },
        { status: { $in: [...equiv.legacyStatuses, status] } },
      ];
    }

    const customerId = searchParams.get("customerId");
    if (customerId) query["header.partnerId"] = customerId;

    const dateFrom = searchParams.get("dateFrom");
    const dateTo = searchParams.get("dateTo");
    if (dateFrom || dateTo) {
      query["header.dateOrder"] = {};
      if (dateFrom && !isNaN(Date.parse(dateFrom))) query["header.dateOrder"].$gte = new Date(dateFrom);
      if (dateTo && !isNaN(Date.parse(dateTo))) {
        const end = new Date(dateTo);
        end.setHours(23, 59, 59, 999);
        query["header.dateOrder"].$lte = end;
      }
      if (Object.keys(query["header.dateOrder"]).length === 0) delete query["header.dateOrder"];
    }
    const amountMin = searchParams.get("amountMin");
    const amountMax = searchParams.get("amountMax");
    if (amountMin || amountMax) {
      query["totals.amountTotal"] = {};
      if (amountMin && !isNaN(Number(amountMin))) query["totals.amountTotal"].$gte = Number(amountMin);
      if (amountMax && !isNaN(Number(amountMax))) query["totals.amountTotal"].$lte = Number(amountMax);
      if (Object.keys(query["totals.amountTotal"]).length === 0) delete query["totals.amountTotal"];
    }

    const [total, orders] = await Promise.all([
      SaleOrder.countDocuments(query),
      (SaleOrder as any)
        .find(query)
        .populate("header.partnerId", "header contact_details")
        .populate("otherInfo.salespersonId", "name email")
        .sort({ [sortField]: sortDir })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    const mappedOrders = orders.map((o: any) => ({
      ...o,
      salesOrderStatus: o.salesOrderStatus || (o.status === "sale" ? "confirmed" : o.status === "done" ? "closed" : o.status === "cancel" ? "void" : "draft"),
    }));

    return NextResponse.json({ success: true, data: mappedOrders, total, page, totalPages: Math.ceil(total / limit) });
  } catch (error: any) {
    console.error("Sales Orders GET error:", error);
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.tenantId) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    await connectDB();
    const tenantId = session.user.tenantId;
    const body = await request.json();

    const foreignRef = await rejectForeignRecords([[Customer, [body.customerId]]], tenantId);
    if (foreignRef) return foreignRef;
    if (!body.customerId) {
      return NextResponse.json({ success: false, message: "Customer is required" }, { status: 400 });
    }
    if (!Array.isArray(body.lineItems) || body.lineItems.length === 0) {
      return NextResponse.json({ success: false, message: "At least one line item is required" }, { status: 400 });
    }

    const taxMode = body.taxMode || "none";
    const taxRate = taxMode !== "none" ? Number(body.taxRate) || 0 : 0;

    const totals = computeInvoiceTotals({
      lineItems: body.lineItems,
      extraDiscount: Number(body.extraDiscount) || 0,
      extraDiscountMode: body.extraDiscountMode || "amount",
      tdsRate: taxMode === "tds" ? taxRate : 0,
      tcsRate: taxMode === "tcs" ? taxRate : 0,
    });

    const adjustment = Number(body.adjustment) || 0;
    const totalAmount = totals.totalAmount + adjustment;

    let number = body.number;
    if (!number) {
      const generated = await generateSaleOrderNumber(tenantId, body.prefix);
      number = generated.number;
    }

    const orderLines = totals.computedLines.map((line: any, i: number) => ({
      productId: body.lineItems[i].itemId || undefined,
      name: line.name || body.lineItems[i].name,
      productQty: line.qty,
      priceUnit: line.unitPrice,
      taxIds: [],
      discount: line.discount,
      discountMode: line.discountMode || "percent",
      taxRate: Number(line.taxRate) || 0,
      hsn: line.hsn || body.lineItems[i].hsn || undefined,
      priceSubtotal: line.lineTotal,
    }));

    const order = await SaleOrder.create({
      tenantId,
      header: {
        name: number,
        partnerId: body.customerId,
        dateOrder: body.orderDate ? new Date(body.orderDate) : new Date(),
      },
      orderLines,
      otherInfo: {
        salespersonId: body.salespersonId || undefined,
        clientOrderRef: body.referenceNumber,
      },
      totals: {
        amountUntaxed: totals.taxableAmount,
        amountTax: totals.totalTax,
        amountTotal: totalAmount,
      },
      salesOrderStatus: body.status === "confirmed" ? SALES_ORDER_STATUS.CONFIRMED : SALES_ORDER_STATUS.DRAFT,
      shipmentStatus: SALES_ORDER_SHIPMENT_STATUS.NOT_SHIPPED,
      invoicingStatus: SALES_ORDER_INVOICING_STATUS.NOT_INVOICED,
      expectedShipmentDate: body.expectedShipmentDate ? new Date(body.expectedShipmentDate) : undefined,
      paymentTermsLabel: body.paymentTermsLabel || "Due on Receipt",
      deliveryMethod: body.deliveryMethod || undefined,
      extraDiscount: body.extraDiscount || 0,
      extraDiscountMode: body.extraDiscountMode || "amount",
      taxMode,
      taxId: body.taxId || undefined,
      taxRate,
      adjustment,
      subTotal: totals.subtotal,
      taxAmount: totals.totalTax,
      customerNotes: body.customerNotes,
      termsAndConditions: body.termsAndConditions,
      attachments: body.attachments || [],
      chatter: [],
    });

    return NextResponse.json({ success: true, data: order }, { status: 201 });
  } catch (error: any) {
    if (error?.code === 11000) {
      return NextResponse.json(
        { success: false, message: "That sales order number is already in use. Please choose another." },
        { status: 409 },
      );
    }
    console.error("Sales Orders POST error:", error);
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}
