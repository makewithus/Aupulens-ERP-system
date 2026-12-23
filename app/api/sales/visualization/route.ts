import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import SaleOrder from "@/models/sales/SaleOrder";
import SalesQuotation from "@/models/sales/SalesQuotation";
import { inr } from "@/lib/accounting/fxRate";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { DOCUMENT_STATUS, SALES_INVOICE_STATUS } from "@/lib/constants/statuses";
import { issuedInvoiceFilter } from "@/lib/sales/invoiceEligibility";

// A SaleOrder row is a real, confirmed order regardless of which UI created
// it — see the matching comment in app/api/sales/summary/route.ts. Filtering
// only on the legacy `status` field (as this route previously did) misses
// every order created via the modern /sales/sales-orders flow, since that
// flow never touches `status` and leaves it at its unset schema default.
const REAL_ORDER_MATCH = {
  $or: [
    { salesOrderStatus: { $ne: null } },
    { status: { $in: [DOCUMENT_STATUS.APPROVED, DOCUMENT_STATUS.POSTED, DOCUMENT_STATUS.CLOSED] } },
    // See the matching comment in app/api/sales/summary/route.ts — a few
    // older rows still carry pre-migration Odoo state values.
    { status: { $in: ["sale", "done"] } },
  ],
};

export async function GET(req: NextRequest) {
  try {
    const session = await auth();
    if (
      !session ||
      (session.user.role !== "admin" && session.user.role !== "sales")
    ) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await connectDB();
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = session.user.tenantId;
    const { searchParams } = new URL(req.url);
    const type = searchParams.get("type") || "orders_trend";
    const dateRange = Number(searchParams.get("dateRange") || "30");

    const days = Math.min(Math.max(dateRange, 7), 365);

    const from = new Date();
    from.setUTCDate(from.getUTCDate() - days);
    from.setUTCHours(0, 0, 0, 0);

    // Real confirmed orders (both the legacy Odoo-style and modern
    // Zoho-style creation flows), real quotations, and real invoiced
    // revenue (excluding cancelled) — the three sources the AI Assistant
    // and RAG layer already read correctly (see docs/_context/MEMORY.md).
    const [orders, quotations, invoices] = await Promise.all([
      SaleOrder.find({
        tenantId,
        $or: [
          { createdAt: { $gte: from } },
          { "header.dateOrder": { $gte: from } },
        ],
        ...REAL_ORDER_MATCH,
      }).lean(),
      SalesQuotation.find({ tenantId, createdAt: { $gte: from } }).select("status createdAt").lean(),
      (SalesInvoice as any).find({ tenantId, invoiceDate: { $gte: from }, ...issuedInvoiceFilter() }).select("totalAmount invoiceDate createdAt currencyId exchangeRate").lean(),
    ]);

    if (type === "product_performance") {
      const productStats: Record<
        string,
        { revenue: number; quantity: number }
      > = {};
      orders.forEach((o: any) => {
        if (o.orderLines) {
          o.orderLines.forEach((line: any) => {
            const name = line.name || "Unknown Product";
            if (!productStats[name])
              productStats[name] = { revenue: 0, quantity: 0 };
            productStats[name].revenue += line.priceSubtotal || 0;
            productStats[name].quantity += line.productQty || 0;
          });
        }
      });

      const data = Object.entries(productStats)
        .map(([name, stats]) => ({ name, ...stats }))
        .sort((a, b) => b.revenue - a.revenue)
        .slice(0, 10);

      return NextResponse.json({ data });
    }

    if (type.includes("status_breakdown")) {
      const orderStatusCounts: Record<string, number> = {};
      orders.forEach((o: any) => {
        const status = o.salesOrderStatus || o.status || "draft";
        orderStatusCounts[status] = (orderStatusCounts[status] || 0) + 1;
      });
      const quotationStatusCounts: Record<string, number> = {};
      quotations.forEach((q: any) => {
        const status = q.status || "draft";
        quotationStatusCounts[status] = (quotationStatusCounts[status] || 0) + 1;
      });
      const orderStatuses = Object.entries(orderStatusCounts).map(([name, value]) => ({ name, value }));
      const quotationStatuses = Object.entries(quotationStatusCounts).map(([name, value]) => ({ name, value }));
      const pie = [
        ...orderStatuses.map(({ name, value }) => ({ name: `Order · ${name}`, value })),
        ...quotationStatuses.map(({ name, value }) => ({ name: `Quote · ${name}`, value })),
      ];
      return NextResponse.json({ data: pie, orderStatuses, quotationStatuses });
    }

    // Default Trend Analysis (orders_trend, revenue_trend, quotation_to_order)
    const byDate: Record<
      string,
      { orders: number; revenue: number; quotations: number }
    > = {};
    for (let i = 0; i <= days; i++) {
      const d = new Date(from);
      d.setUTCDate(from.getUTCDate() + i);
      const key = d.toISOString().slice(0, 10);
      byDate[key] = { orders: 0, revenue: 0, quotations: 0 };
    }

    orders.forEach((o: any) => {
      const orderDate = o.createdAt || o.header?.dateOrder;
      if (!orderDate) return;
      const key = new Date(orderDate).toISOString().slice(0, 10);
      if (byDate[key]) byDate[key].orders += 1;
    });

    invoices.forEach((inv: any) => {
      const dateVal = inv.invoiceDate || inv.createdAt;
      if (!dateVal) return;
      const key = new Date(dateVal).toISOString().slice(0, 10);
      if (byDate[key]) byDate[key].revenue += inr(inv, inv.totalAmount);
    });

    quotations.forEach((q: any) => {
      if (!q.createdAt) return;
      const key = new Date(q.createdAt).toISOString().slice(0, 10);
      if (byDate[key]) byDate[key].quotations += 1;
    });

    const data = Object.entries(byDate)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, v]) => ({ date, ...v }));

    return NextResponse.json({ data });
  } catch (error) {
    console.error("Error in sales visualization API:", error);
    return NextResponse.json(
      { error: "Internal server error", data: [] },
      { status: 500 },
    );
  }
}
