import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { StatementRequestError, buildStatement } from "@/lib/accounting/statements/engine";
import { parseStatementQuery } from "@/lib/accounting/statements/statementHttp";
import { withApiRoute } from "@/lib/platform/access/routeGuard";

/**
 * ACC-12 (PRD §66.5): GET /api/finance/statements/:type?from&to&columns=month&compare=prior_year&breakdown=department&view=management|statutory
 * :type = pl | bs | cf | tb. Protected by shared CMP-02/CMP-01 route wrapper.
 */
export const GET = withApiRoute<{ type: string }>(
  { module: "finance" },
  async (req, ctx, { params }) => {
    try {
      const request = parseStatementQuery(ctx.tenantId, (await params).type, new URL(req.url).searchParams);
      if (request instanceof NextResponse) return request;
      await connectDB();
      return NextResponse.json(await buildStatement(request));
    } catch (error: any) {
      if (error instanceof StatementRequestError) return NextResponse.json({ error: error.message }, { status: 400 });
      console.error("Statement GET Error:", error);
      return NextResponse.json({ error: "Internal server error" }, { status: 500 });
    }
  },
);
