import { NextRequest } from "next/server";
import { respondDrill } from "@/lib/accounting/statements/drillHttp";

/**
 * ACC-13: GET /api/finance/statements/:type/cells/:cellKey?level=accounts|lines&accountId&groupBy=origin|party|day&cursor&limit
 * L1 accounts of the cell, or L2 ledger lines of one account in it. L3: /api/finance/journals/:id; L4: /api/finance/sources/:originType/:id.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ type: string; cellKey: string }> }) {
  const { type, cellKey } = await params;
  return respondDrill(req, decodeURIComponent(cellKey), type);
}
