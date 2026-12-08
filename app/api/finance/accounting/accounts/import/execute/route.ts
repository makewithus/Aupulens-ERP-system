import { NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import { assertCodeInRange, assertCodeUniqueAcrossFields, assertIdentityChangeAllowed, requestedClass } from "@/lib/accounting/accountLifecycle";
import { inferAccountClass } from "@/lib/accounting/classes/inferFromLegacy";
import { isAccountClassId } from "@/lib/accounting/classes/registry";
import AccountType from "@/models/finance/AccountType";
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
    const duplicateHandling = formData.get("duplicateHandling") as string;

    if (!file || !mappingStr) return NextResponse.json({ error: "Missing file or mapping" }, { status: 400 });

    const fileError = validateSpreadsheetFile(file);
    if (fileError) return NextResponse.json({ error: fileError }, { status: 400 });

    const mapping = JSON.parse(mappingStr);

    const bytes = await file.arrayBuffer();
    const buffer = Buffer.from(bytes);

    const workbook = xlsx.read(buffer, { type: "buffer" });
    const firstSheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[firstSheetName];

    // Convert sheet to json (array of objects)
    const rawData = xlsx.utils.sheet_to_json(worksheet) as any[];
    
    let imported = 0;
    let skipped = 0;
    let overwritten = 0;
    let errors = [];

    // Pre-fetch account types to map names to IDs
    const types = await AccountType.find({ tenantId });
    const typeMap = new Map(types.map(t => [t.name.toLowerCase(), t._id]));

    for (let i = 0; i < rawData.length; i++) {
      const row = rawData[i];
      const rawName = row[mapping.accountName];
      const rawCode = row[mapping.accountCode];
      const rawTypeOrClass = row[mapping.accountType];
      const description = row[mapping.description];

      if (!rawName || !rawTypeOrClass) {
        errors.push(`Row ${i + 2}: Missing required fields (Account Name or Account Type/Class)`);
        continue;
      }

      const trimmedName = String(rawName).trim();
      const trimmedCode = rawCode ? String(rawCode).trim() : undefined;
      const typeOrClassStr = String(rawTypeOrClass).trim();
      const accountTypeId = typeMap.get(typeOrClassStr.toLowerCase());
      const explicitClass = isAccountClassId(typeOrClassStr)
        ? typeOrClassStr
        : !accountTypeId
          ? inferAccountClass({ typeName: typeOrClassStr, name: trimmedName })?.accountClass
          : undefined;

      if (!accountTypeId && !explicitClass) {
        errors.push(`Row ${i + 2}: Account Type/Class '${rawTypeOrClass}' not found in system`);
        continue;
      }

      const existingAccount = await Account.findOne({
        tenantId,
        $or: [
          { accountName: trimmedName },
          { name: trimmedName },
          ...(trimmedCode ? [{ accountCode: trimmedCode }, { code: trimmedCode }] : []),
        ],
      });

      if (existingAccount) {
        if (duplicateHandling === "skip") {
          skipped++;
          continue;
        } else if (duplicateHandling === "overwrite") {
          if (existingAccount.isLocked) {
            errors.push(`Row ${i + 2}: Cannot overwrite locked system account '${trimmedName}'`);
            skipped++;
            continue;
          }
          // ACC-03: a new type may change the class, which is fixed once the account has postings.
          try {
            const next = await requestedClass(tenantId, {
              accountClass: explicitClass,
              accountType: accountTypeId,
              name: trimmedName,
            });
            if (next.accountClass !== existingAccount.accountClass) {
              await assertIdentityChangeAllowed(tenantId, existingAccount, "class");
              existingAccount.accountClass = next.accountClass;
              existingAccount.classSource = next.classSource;
            }
            if (trimmedCode && trimmedCode !== (existingAccount.accountCode ?? existingAccount.code)) {
              await assertIdentityChangeAllowed(tenantId, existingAccount, "code");
              assertCodeInRange(next.accountClass, trimmedCode);
              await assertCodeUniqueAcrossFields(tenantId, trimmedCode, existingAccount._id);
            }
            existingAccount.set({
              accountName: trimmedName,
              name: trimmedName,
              ...(trimmedCode ? { accountCode: trimmedCode, code: trimmedCode } : {}),
              ...(accountTypeId ? { accountType: accountTypeId } : {}),
              description: description ? String(description) : undefined,
            });
            await existingAccount.save();
          } catch (e: any) {
            errors.push(`Row ${i + 2}: ${e.message}`);
            skipped++;
            continue;
          }
          overwritten++;
          continue;
        }
      }

      try {
        const cls = await requestedClass(tenantId, {
          accountClass: explicitClass,
          accountType: accountTypeId,
          name: trimmedName,
        });
        assertCodeInRange(cls.accountClass, trimmedCode);
        await assertCodeUniqueAcrossFields(tenantId, trimmedCode);
        await Account.create({
          tenantId,
          accountName: trimmedName,
          name: trimmedName,
          accountCode: trimmedCode,
          code: trimmedCode,
          accountClass: cls.accountClass,
          classSource: cls.classSource,
          ...(accountTypeId ? { accountType: accountTypeId } : {}),
          description: description ? String(description) : undefined,
          isLocked: false,
          isActive: true,
          status: "active",
          watchlist: false,
          createdBy: session.user.id,
        });
        imported++;
      } catch (e: any) {
        errors.push(`Row ${i + 2}: ${e.message}`);
      }
    }

    return NextResponse.json({
      success: true,
      imported,
      skipped,
      overwritten,
      errors
    });
  } catch (error) {
    console.error("Account Import Execution Error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
