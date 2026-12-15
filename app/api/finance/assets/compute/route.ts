import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import Asset from "@/models/finance/Asset";
import JournalEntry from "@/models/finance/JournalEntry";
import { DOCUMENT_STATUS, VOUCHER_TYPE } from "@/lib/constants/statuses";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { escapeRegex } from "@/lib/utils/regex";
import { computeMonthlyDepreciation } from "@/lib/accounting/depreciation";
import { resolveAccumulatedDepreciationAccount } from "@/lib/accounting/accumulatedDepreciation";
import { assertTransactionNotLocked, TransactionLockError } from "@/lib/accounting/transactionLock";

export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    if (!session)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    const { assetId } = await req.json();

    await dbConnect();

    const asset = await Asset.findOne({ _id: assetId, tenantId });
    const status = String(asset?.status ?? "");
    // Fixed Assets UI confirms assets to "running"; legacy records may use "posted".
    if (!asset || (status !== "running" && status !== DOCUMENT_STATUS.POSTED)) {
      return NextResponse.json(
        { error: "Asset not found or not in posted/running state" },
        { status: 404 },
      );
    }

    // Basic Linear Depreciation Logic — extracted to lib/accounting/depreciation.ts so
    // AI-10 (docs/ai/BRIEF-03-BATCH-B.md) can reuse the identical formula instead of
    // reimplementing it. Behaviour here is unchanged.
    const monthlyDepreciation = computeMonthlyDepreciation(asset);

    // C-20 / D-10: the depreciation journal below is dated today and follows the Accountant lock; refused before writing.
    try {
      await assertTransactionNotLocked(tenantId, "accountant", new Date());
    } catch (lockError) {
      if (lockError instanceof TransactionLockError) {
        return NextResponse.json({ error: lockError.message }, { status: 403 });
      }
      throw lockError;
    }

    // Create a Journal Entry for this month's depreciation
    const baseName = `DEP/${asset.name}/${new Date().toISOString().slice(0, 7)}`;
    let entryName = baseName;

    // Check for existing entries and add sequence if needed to avoid duplicate key error
    // This allows multiple test computations for the same month during demo/testing
    const count = await JournalEntry.countDocuments({
      tenantId,
      "header.name": { $regex: new RegExp(`^${escapeRegex(baseName)}`) },
    });

    if (count > 0) {
      entryName = `${baseName}/${String(count + 1).padStart(2, "0")}`;
    }

    // Resolve the §67 accumulated_depreciation contra account after lock checks succeed
    // so the asset's gross PPE cost account stays intact (B4/G8).
    const accumulatedAccountId = await resolveAccumulatedDepreciationAccount(
      tenantId,
      asset.accounts.assetAccountId,
      asset.accounts.accumulatedDepreciationAccountId,
    );

    const journalEntry = await createPostedJournalEntry({
      tenantId,
      origin: "depreciation",
      createdBy: (session.user as any).id,
      header: {
        name: entryName,
        date: new Date(),
        ref: asset.name,
        journalType: "general",
      },
      voucherType: VOUCHER_TYPE.JOURNAL,
      lineIds: [
        {
          accountId: asset.accounts.depreciationAccountId,
          label: `Depreciation for ${asset.name}`,
          debit: monthlyDepreciation,
          credit: 0,
        },
        {
          accountId: accumulatedAccountId,
          label: `Depreciation for ${asset.name}`,
          debit: 0,
          credit: monthlyDepreciation,
        },
      ],
      totals: {
        amountUntaxed: monthlyDepreciation,
        amountTax: 0,
        amountTotal: monthlyDepreciation,
      },
    });

    return NextResponse.json({ success: true, journalEntry });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
