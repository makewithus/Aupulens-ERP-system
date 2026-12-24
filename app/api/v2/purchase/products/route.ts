import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import Product from "@/models/inventory/Product";
import { ACCOUNTING_ARTIFACT_CODE_REGEX, ACCOUNTING_ARTIFACT_NAME_REGEX } from "@/lib/sales/productSanitize";
import { withApiRoute } from "@/lib/platform/access/routeGuard";

/** The products that purchase orders, receipts and bills pick from. `/api/sales/products` is for sales roles and can also write. */
export const GET = withApiRoute(
  { roles: ["admin", "master-admin", "manager", "finance", "accountant", "auditor", "procurement", "buyer", "inventory", "warehouse"] },
  async (_req, ctx) => {
    await connectDB();
    const items = await Product.find({
      tenantId: ctx.tenantId,
      "header.name": { $not: ACCOUNTING_ARTIFACT_NAME_REGEX },
      "tab_general_information.default_code": { $not: ACCOUNTING_ARTIFACT_CODE_REGEX },
    })
      .select(["header.name", ...["default_code", "standard_price", "gstRate", "hsnSacCode", "gstTreatment", "taxReference"].map((f) => `tab_general_information.${f}`)].join(" "))
      .sort({ createdAt: -1 })
      .lean();
    return NextResponse.json({ items });
  },
);
