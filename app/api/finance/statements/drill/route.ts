import { NextRequest } from "next/server";
import { respondDrill } from "@/lib/accounting/statements/drillHttp";

/** PRD §66.5 form of the ACC-13 drill: GET /api/finance/statements/drill?cellKey=&level=accounts|lines&groupBy=&cursor= */
export async function GET(req: NextRequest) {
  return respondDrill(req, new URL(req.url).searchParams.get("cellKey"));
}
