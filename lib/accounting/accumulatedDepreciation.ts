import mongoose from "mongoose";
import Account from "@/models/finance/Account";

function contraAccountName(assetName: string) {
  return `Accumulated Depreciation - ${assetName}`;
}

/**
 * The contra-asset account that depreciation for one fixed-asset (class) account is credited to.
 * One per asset account, linked by parentId, so gross block and accumulated depreciation are
 * reported separately (Schedule III) and register-to-GL tie-outs stay per class.
 * Created on first use.
 */
export async function ensureAccumulatedDepreciationAccount(tenantId: string, assetAccountId: unknown) {
  if (!assetAccountId || !mongoose.Types.ObjectId.isValid(String(assetAccountId))) {
    throw new Error("A valid fixed-asset account is required for depreciation.");
  }
  const parentId = new mongoose.Types.ObjectId(String(assetAccountId));
  const existing = await Account.findOne({ tenantId, parentId, is_contra_account: true }).select("_id");
  if (existing) return existing._id as mongoose.Types.ObjectId;

  const parent = await Account.findOne({ _id: parentId, tenantId }).select("name accountName code accountCode").lean() as any;
  if (!parent) throw new Error("Fixed-asset account not found for this tenant.");
  const parentName = String(parent.accountName || parent.name || "Fixed Assets");
  const parentCode = String(parent.code || parent.accountCode || "");
  const name = contraAccountName(parentName);
  const code = parentCode ? `${parentCode}-AD` : undefined;
  const data = {
    tenantId,
    name,
    accountName: name,
    ...(code ? { code, accountCode: code } : {}),
    account_type: "asset_fixed",
    internal_group: "asset",
    normal_balance: "credit",
    is_contra_account: true,
    parentId,
    parentCode: parentCode || null,
    isActive: true,
    status: "active",
    isSystemSeeded: true,
  };
  try {
    const [created] = await Account.create([data]);
    return created._id as mongoose.Types.ObjectId;
  } catch (error: any) {
    // A concurrent request created it first (unique name/code index): use that one.
    if (error?.code !== 11000) throw error;
    const raced = await Account.findOne({ tenantId, parentId, is_contra_account: true }).select("_id");
    if (!raced) throw error;
    return raced._id as mongoose.Types.ObjectId;
  }
}

/** Ids of the accumulated depreciation account(s) that belong to one fixed-asset account. */
export async function accumulatedDepreciationAccountIds(tenantId: string, assetAccountId: string) {
  if (!mongoose.Types.ObjectId.isValid(assetAccountId)) return [];
  const rows = await Account.find({ tenantId, parentId: new mongoose.Types.ObjectId(assetAccountId), is_contra_account: true }).select("_id").lean();
  return rows.map((r) => r._id as mongoose.Types.ObjectId);
}
