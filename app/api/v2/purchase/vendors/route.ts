import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { listPartiesOfType } from "@/lib/accounting/journalParties";
import { withApiRoute } from "@/lib/platform/access/routeGuard";

/** COR-25: the vendors that purchase orders, receipts, bills and RFQs pick from. `/api/admin/vendors` is admin-only and `/api/sales/customers` lists customers. */
export const GET = withApiRoute(
  { roles: ["admin", "master-admin", "manager", "finance", "accountant", "auditor", "procurement", "buyer", "inventory", "warehouse"] },
  async (_req, ctx) => {
    await connectDB();
    const vendors = await listPartiesOfType(ctx.tenantId, "vendor");
    return NextResponse.json({ items: vendors.map((v) => ({ _id: v.id, header: { name: v.name } })) });
  },
);
