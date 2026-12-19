import { NextResponse } from "next/server";
import { uploadRejection } from "@/lib/security/tenantSecurity";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import { coaImport } from "../coaImport";
import * as xlsx from "xlsx";
import { validateSpreadsheetFile } from "@/lib/utils/fileValidation";

export async function POST(request: Request) {
  try {
    const session = await auth();
    if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    await connectDB();
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = session.user.tenantId;

    const formData = await request.formData();
    const file = formData.get("file") as File;
    const mappingStr = formData.get("mapping") as string;

    if (!file || !mappingStr) return NextResponse.json({ error: "Missing file or mapping" }, { status: 400 });

    const fileError = validateSpreadsheetFile(file);
    if (fileError) return NextResponse.json({ error: fileError }, { status: 400 });

    const buffer = Buffer.from(await file.arrayBuffer());
    const rejected = uploadRejection({ fileName: file.name, bytes: buffer });
    if (rejected) return NextResponse.json(rejected.body, { status: rejected.status });
    const mapping = JSON.parse(mappingStr);
    const workbook = xlsx.read(buffer, { type: "buffer" });
    const [header = [], ...rows] = xlsx.utils.sheet_to_json<unknown[]>(workbook.Sheets[workbook.SheetNames[0]], { header: 1, raw: false, defval: "" });
    return coaImport(tenantId, String(session.user.id), mapping, header, rows);
  } catch (error) {
    console.error("Account Import Execution Error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
