import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import Asset from "@/models/finance/Asset";
import JournalEntry from "@/models/finance/JournalEntry";
import { DOCUMENT_STATUS, VOUCHER_TYPE } from "@/lib/constants/statuses";
import { createPostedJournalEntry, PostingRuleError } from "@/lib/accounting/posting";
import { escapeRegex } from "@/lib/utils/regex";
import { computeMonthlyDepreciation } from "@/lib/accounting/depreciation";
import { assetDepreciationHistory, depreciationRefusal, depreciationSource } from "@/lib/accounting/assetDepreciation";
import { lockResponse } from "@/lib/accounting/lockResponse";
import { businessDate } from "@/lib/accounting/reportDate";
import { NO_DEPRECIATION_EXPENSE_ACCOUNT, resolveAccumulatedDepreciationAccount, resolveDepreciationExpenseAccount } from "@/lib/accounting/accumulatedDepreciation";
import { assertTransactionNotLocked, TransactionLockError } from "@/lib/accounting/transactionLock";

export async function POST(req: NextRequest) {
  let entryName = "";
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

    // Unique per asset, month and attempt: two requests at once build the same name, so the second hits the unique index.
    // Counted before the history below: an entry posted in between is then either in the history or holds this name.
    const baseName = `DEP/${asset.name}/${businessDate(depDate).slice(0, 7)}/${String(asset._id).slice(-6)}`;
    const attempts = await JournalEntry.countDocuments({ tenantId, "header.name": { $regex: new RegExp(`^${escapeRegex(baseName)}(?:/|$)`) } });
    entryName = attempts ? `${baseName}/${attempts + 1}` : baseName;

    // COR-09 / COR-14: one entry per asset per month, and only on a booked cost.
    const history = await assetDepreciationHistory(tenantId, asset);
    const refusal = await depreciationRefusal(tenantId, asset, depDate, history);
    if (refusal) return NextResponse.json(refusal.body, { status: refusal.status });

    const expenseAccountId = await resolveDepreciationExpenseAccount(tenantId, asset.accounts.depreciationAccountId);
    if (!expenseAccountId) return NextResponse.json({ error: NO_DEPRECIATION_EXPENSE_ACCOUNT, code: "DEPRECIATION_ACCOUNT_MISSING" }, { status: 422 });

    // Resolve the §67 accumulated_depreciation contra account after lock checks succeed
    // so the asset's gross PPE cost account stays intact (B4/G8).
    const accumulatedAccountId = await resolveAccumulatedDepreciationAccount(
      tenantId,
      asset.accounts.assetAccountId,
      asset.accounts.accumulatedDepreciationAccountId ?? asset.accounts.depreciationAccountId, // migrated assets kept the contra there; ignored unless it is one
    );

    const monthlyDepreciation = computeMonthlyDepreciation(asset, history.accumulated);
    if (monthlyDepreciation <= 0) {
      return NextResponse.json({ error: "Asset is already fully depreciated." }, { status: 400 });
    }

    const journalEntry = await createPostedJournalEntry({
      tenantId,
      origin: "depreciation",
      createdBy: (session.user as any).id,
      source: depreciationSource(asset),
      header: {
        name: entryName,
        date: depDate,
        ref: asset.name,
        journalType: "general",
      },
      voucherType: VOUCHER_TYPE.JOURNAL,
      lineIds: [
        {
          accountId: expenseAccountId,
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
    const refused = lockResponse(error);
    if (refused) return refused;
    if (error instanceof PostingRuleError) return NextResponse.json(error.body, { status: error.status });
    if (error?.code === 11000 && entryName && (error.keyValue?.["header.name"] === entryName || String(error.message).includes(entryName))) {
      return NextResponse.json({ error: "Depreciation for this asset and month is already being posted.", code: "DEPRECIATION_DUPLICATE" }, { status: 409 });
    }
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
