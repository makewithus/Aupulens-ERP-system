import { NextRequest, NextResponse } from "next/server";
import { templateFile, TEMPLATES } from "@/lib/migration/v2/templates";
import { migrationSession, unauthorized } from "@/lib/migration/v2/http";

/**
 * GET /api/migration/v2/templates/:entityType[?format=csv|xlsx|json]: the downloadable template of one entity
 * (MIG-06). json returns the column schema.
 */
export async function GET(req: NextRequest, props: { params: Promise<{ entityType: string }> }) {
  const { entityType } = await props.params;
  const s = await migrationSession();
  if (!s) return unauthorized();
  const t = Object.prototype.hasOwnProperty.call(TEMPLATES, entityType) ? TEMPLATES[entityType] : null;
  if (!t) return NextResponse.json({ success: false, code: "TEMPLATE_NOT_FOUND", message: `Templates: ${Object.keys(TEMPLATES).join(", ")}.` }, { status: 404 });
  const format = req.nextUrl.searchParams.get("format") ?? "xlsx";
  if (format === "json") return NextResponse.json({ success: true, data: { entityType, ...t } });
  if (format !== "csv" && format !== "xlsx") return NextResponse.json({ success: false, message: "format is csv, xlsx or json." }, { status: 400 });
  const body = await templateFile(entityType, format);
  return new NextResponse(new Uint8Array(body), {
    headers: {
      "content-type": format === "csv" ? "text/csv; charset=utf-8" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "content-disposition": `attachment; filename="aupulens-${entityType}-template.${format}"`,
    },
  });
}
