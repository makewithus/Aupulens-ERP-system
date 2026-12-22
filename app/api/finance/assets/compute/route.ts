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
    const { assetId, date: requestedDate } = await req.json();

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

    const depDate = requestedDate ? new Date(requestedDate) : new Date();
    if (Number.isNaN(depDate.getTime())) {
      return NextResponse.json({ error: "Invalid depreciation date" }, { status: 400 });
    }

    // C-20 / D-10: depreciation follows the Accountant lock; refused before checking/writing.
    try {
      await assertTransactionNotLocked(tenantId, "accountant", depDate);
    } catch (lockError) {
      if (lockError instanceof TransactionLockError) {
        return NextResponse.json({ error: lockError.message }, { status: 403 });
      }
      throw lockError;
    }

    // Prevent duplicate depreciation journals for the same asset and month.
    const period = depDate.toISOString().slice(0, 7);
    const entryName = `DEP/${asset.name}/${period}`;
    const existing = await JournalEntry.exists({
      tenantId,
      origin: "depreciation",
      "header.name": { $regex: new RegExp(`^${escapeRegex(entryName)}(?:/|$)`) },
      status: DOCUMENT_STATUS.POSTED,
    });
    if (existing) {
      return NextResponse.json(
        { error: `Depreciation for ${period} has already been posted for ${asset.name}.`, code: "DEPRECIATION_DUPLICATE" },
        { status: 409 },
      );
    }

    // Resolve the §67 accumulated_depreciation contra account after lock checks succeed
    // so the asset's gross PPE cost account stays intact (B4/G8).
    const accumulatedAccountId = await resolveAccumulatedDepreciationAccount(
      tenantId,
      asset.accounts.assetAccountId,
      asset.accounts.accumulatedDepreciationAccountId,
    );

    let priorAccumulated = Number(asset.openingAccumulatedDepreciation) || 0;
    if (asset.method === "degressive") {
      const [agg] = await JournalEntry.aggregate([
        { $match: { tenantId, origin: "depreciation", status: DOCUMENT_STATUS.POSTED, "header.ref": asset.name } },
        { $unwind: "$lineIds" },
        { $match: { "lineIds.accountId": accumulatedAccountId } },
        { $group: { _id: null, credited: { $sum: "$lineIds.credit" } } },
      ]);
      priorAccumulated += Number(agg?.credited) || 0;
    }

    const monthlyDepreciation = computeMonthlyDepreciation(asset, priorAccumulated);
    if (monthlyDepreciation <= 0) {
      return NextResponse.json({ error: "Asset is already fully depreciated." }, { status: 400 });
    }

    const journalEntry = await createPostedJournalEntry({
      tenantId,
      origin: "depreciation",
      createdBy: (session.user as any).id,
      header: {
        name: entryName,
        date: depDate,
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
