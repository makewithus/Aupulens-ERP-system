import { NextRequest, NextResponse } from "next/server";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { buildAuditorStatutoryPack, renderAuditorPackXlsx } from "@/lib/accounting/statements/auditorPack";
import { schedule3ErrorResponse } from "@/lib/accounting/statements/v1Http";

/**
 * §62.1.11 / FIN-E12: Download or inspect the complete Auditor-Ready Statutory Pack (JSON or XLSX).
 * Accessible to read-only `auditor`, `accountant`, `finance`, and `admin`.
 */
export const GET = withApiRoute<{ id: string }>(
  { roles: ["admin", "master-admin", "finance", "accountant", "auditor"] },
  async (req: NextRequest, ctx, { params }) => {
    try {
      const { id } = await params;
      const format = new URL(req.url).searchParams.get("format") === "xlsx" ? "xlsx" : "json";
      const pack = await buildAuditorStatutoryPack(ctx.tenantId, id);
      if (format === "xlsx") {
        const buf = await renderAuditorPackXlsx(pack);
        return new NextResponse(new Uint8Array(buf), {
          status: 200,
          headers: {
            "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "Content-Disposition": `attachment; filename="auditor-pack-${pack.run.period.to}.xlsx"`,
            "X-Pack-Hash": pack.run.valuesHash,
          },
        });
      }
      return NextResponse.json({ success: true, pack });
    } catch (error) {
      return schedule3ErrorResponse(error, "GET /api/v1/statement-runs/[id]/auditor-pack");
    }
  },
);

