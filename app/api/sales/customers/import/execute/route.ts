import { NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import { errorLines, importSingleEntity } from "@/lib/migration/v2/singleEntity";
import { StagingInputError } from "@/lib/migration/v2/staging";
import { IMPORT_DUPLICATE_HANDLING } from "@/lib/constants/statuses";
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
    const duplicateHandling = (formData.get("duplicateHandling") as string) || IMPORT_DUPLICATE_HANDLING.SKIP;

    if (!file || !mappingStr) {
      return NextResponse.json({ error: "Missing file or mapping" }, { status: 400 });
    }

    const fileError = validateSpreadsheetFile(file);
    if (fileError) return NextResponse.json({ error: fileError }, { status: 400 });

    const mapping = JSON.parse(mappingStr) as Record<string, string>;
    const workbook = xlsx.read(Buffer.from(await file.arrayBuffer()), { type: "buffer" });
    const [header = [], ...rows] = xlsx.utils.sheet_to_json<unknown[]>(workbook.Sheets[workbook.SheetNames[0]], { header: 1, raw: false, defval: "" });

    // MIG-13: the v2 party template, rules and keyed commit (same record as /migration/v2). Customer type and
    // currency are not party fields: the model defaults apply. "Add as new" would duplicate a keyed party, so it skips.
    const r = await importSingleEntity({
      tenantId, userId: String(session.user.id), entityType: "party", header: header.map(String), rows,
      defaults: { kind: "customer" },
      columns: {
        name: mapping.displayName, companyName: mapping.companyName, email: mapping.email, phone: mapping.phone, mobile: mapping.mobile,
        gstin: mapping.gstin, pan: mapping.pan, openingMinor: mapping.openingBalance,
        street: mapping.billingStreet, city: mapping.billingCity, state: mapping.billingState, zip: mapping.billingZip,
      },
      onExisting: duplicateHandling === IMPORT_DUPLICATE_HANDLING.OVERWRITE ? "overwrite" : "skip",
    });
    const { imported, skipped, overwritten } = r;
    const errors = errorLines(r);

    return NextResponse.json({ success: true, imported, skipped, overwritten, errors });
  } catch (error) {
    if (error instanceof StagingInputError) return NextResponse.json({ error: error.message, code: error.code }, { status: 422 });
    console.error("Customer Import Execution Error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
