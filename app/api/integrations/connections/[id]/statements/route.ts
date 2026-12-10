import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { ingestStatementFile } from "@/lib/connect/fileIngest";

/**
 * POST /api/integrations/connections/[id]/statements (INT-10, §64.3 file ingress): multipart `file` = a bank
 * statement for this bank_statement connection. 422 STATEMENT_REJECTED (nothing stored) unless opening + lines =
 * closing; else one raw event per new line for the Connect worker. Admin-only like the rest of Connect (RBAC-01).
 */
export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const session = await auth();
  const tenantId = session?.user?.tenantId;
  if (!tenantId) return NextResponse.json({ success: false }, { status: 401 });
  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  if (!file || typeof file === "string") return NextResponse.json({ success: false, message: "Send the statement as multipart field \"file\"." }, { status: 400 });
  const result = await ingestStatementFile({ tenantId, connectionId: id, filename: file.name, buffer: Buffer.from(await file.arrayBuffer()) });
  return NextResponse.json(result.status === 200 ? { success: true, data: result.body } : { success: false, ...result.body }, { status: result.status });
}
