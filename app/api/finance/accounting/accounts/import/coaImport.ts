import { NextResponse } from "next/server";
import { errorLines, importSingleEntity } from "@/lib/migration/v2/singleEntity";
import { StagingInputError } from "@/lib/migration/v2/staging";

/**
 * Chart import through the v2 account template (MIG-13): the "type" column must hold an Aupulens account class
 * (no AccountType path); a missing or non-6-digit code gets the next code of the class block; existing accounts
 * (by code or name) are skipped, never overwritten; opening balances are refused (use /migration/v2).
 */
export async function coaImport(tenantId: string, userId: string, mapping: Record<string, string | undefined>, header: unknown[], rows: unknown[][]) {
  try {
    const r = await importSingleEntity({
      tenantId, userId, entityType: "account", header: header.map((h) => String(h ?? "")), rows,
      columns: { name: mapping.accountName, code: mapping.accountCode, class: mapping.accountType ?? mapping.accountClass, description: mapping.description },
    });
    return NextResponse.json({ success: true, imported: r.imported, skipped: r.skipped, overwritten: 0, errors: errorLines(r), issues: r.errors });
  } catch (e) {
    if (e instanceof StagingInputError) return NextResponse.json({ error: e.message, code: e.code }, { status: 422 });
    console.error("Account Import Error:", e);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
