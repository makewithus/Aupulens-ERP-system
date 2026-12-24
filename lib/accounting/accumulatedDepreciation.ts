import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import { findRoleAccount } from "@/lib/accounting/accountRoles";
import { getAccountClass } from "@/lib/accounting/classes/registry";

const BLOCK_12_MIN = 120_000;
const BLOCK_12_MAX = 129_999;

function displayCode(acc: { code?: string; accountCode?: string } | null | undefined): string {
  return String(acc?.code || acc?.accountCode || "").trim();
}

function displayName(acc: { name?: string; accountName?: string } | null | undefined): string {
  return String(acc?.name || acc?.accountName || "").trim();
}

function isActiveAccount(acc: { isActive?: boolean; status?: string } | null | undefined): boolean {
  return Boolean(acc) && acc?.isActive !== false && acc?.status !== "inactive" && acc?.status !== "archived";
}

async function allocateBlock12Code(tenantId: string, preferredNumeric: number | null): Promise<string> {
  const existing = await Account.find({ tenantId })
    .select("code accountCode")
    .lean<Array<{ code?: string; accountCode?: string }>>();
  const used = new Set<string>();
  for (const row of existing) {
    if (row.code) used.add(String(row.code).trim());
    if (row.accountCode) used.add(String(row.accountCode).trim());
  }

  if (
    preferredNumeric !== null &&
    Number.isInteger(preferredNumeric) &&
    preferredNumeric >= BLOCK_12_MIN &&
    preferredNumeric <= BLOCK_12_MAX &&
    !used.has(String(preferredNumeric))
  ) {
    return String(preferredNumeric);
  }

  for (let n = BLOCK_12_MIN + 111; n <= BLOCK_12_MAX; n += 1) {
    const candidate = String(n);
    if (!used.has(candidate)) return candidate;
  }
  throw new Error("No free 6-digit account code remains in block 12 for Accumulated Depreciation.");
}

async function uniqueContraName(tenantId: string, baseName: string, code: string): Promise<string> {
  const cleanBase = baseName.trim() || "Fixed Asset";
  const preferred = `Accumulated Depreciation: ${cleanBase}`;
  const conflict = await Account.exists({
    tenantId,
    $or: [{ name: preferred }, { accountName: preferred }],
  });
  return conflict ? `${preferred} (${code})` : preferred;
}

/**
 * The expense account a depreciation charge debits. Migrated assets stored the accumulated-depreciation account here
 * (the register names no expense account), which would debit and credit the same contra; those use the company's own
 * depreciation account. Null when the company has none.
 */
export async function resolveDepreciationExpenseAccount(tenantId: string, storedId: mongoose.Types.ObjectId | string): Promise<mongoose.Types.ObjectId | null> {
  const stored = await Account.findOne({ _id: storedId, tenantId }).select("accountClass").lean<{ _id: mongoose.Types.ObjectId; accountClass?: string } | null>();
  if (stored?.accountClass !== "accumulated_depreciation") return stored?._id ?? new mongoose.Types.ObjectId(String(storedId));
  const expense = await Account.findOne({ tenantId, accountClass: "depreciation_expense", isPosting: { $ne: false }, isActive: { $ne: false }, status: { $nin: ["inactive", "archived"] } })
    .sort({ code: 1 }).select("_id").lean<{ _id: mongoose.Types.ObjectId } | null>();
  return expense?._id ?? null;
}

export const NO_DEPRECIATION_EXPENSE_ACCOUNT = "This asset has no depreciation expense account. Add an account of class Depreciation expense to the chart, or choose one on the asset, then post again.";

/**
 * Resolves the §67 `accumulated_depreciation` contra account for a fixed asset.
 * Keeps the gross PPE account untouched while staying within the 6-digit code registry.
 */
export async function resolveAccumulatedDepreciationAccount(
  tenantId: string,
  assetAccountId: mongoose.Types.ObjectId | string,
  preferredContraId?: mongoose.Types.ObjectId | string | null,
): Promise<mongoose.Types.ObjectId> {
  if (preferredContraId && mongoose.isValidObjectId(preferredContraId)) {
    const preferred = await Account.findOne({ _id: preferredContraId, tenantId })
      .select("_id accountClass isActive status")
      .lean<{ _id: mongoose.Types.ObjectId; accountClass?: string; isActive?: boolean; status?: string } | null>();
    if (preferred && isActiveAccount(preferred) && preferred.accountClass === "accumulated_depreciation") {
      return preferred._id;
    }
  }

  const assetAccount = await Account.findOne({ _id: assetAccountId, tenantId })
    .select("_id code accountCode name accountName parentId parentAccountId")
    .lean<{
      _id: mongoose.Types.ObjectId;
      code?: string;
      accountCode?: string;
      name?: string;
      accountName?: string;
      parentId?: mongoose.Types.ObjectId;
      parentAccountId?: mongoose.Types.ObjectId;
    } | null>();

  // 1. Direct linked contra account (`parentId` / `parentAccountId` points to this PPE account)
  const findLinked = () => Account.findOne({
    tenantId,
    accountClass: "accumulated_depreciation",
    isActive: { $ne: false },
    status: { $ne: "archived" },
    $or: [{ parentId: assetAccountId }, { parentAccountId: assetAccountId }],
  })
    .select("_id")
    .lean<{ _id: mongoose.Types.ObjectId } | null>();
  const linked = await findLinked();
  if (linked?._id) return linked._id;

  // 2. Sibling contra in §67 block 12 (e.g. 120110 -> 120111, or same 4-digit group prefix)
  const assetCode = displayCode(assetAccount);
  const blockMatch = assetCode.match(/^\d{6}$/);
  if (blockMatch && getAccountClass("accumulated_depreciation").codeBlocks.includes(assetCode.slice(0, 2))) {
    const nextCode = String(Number(assetCode) + 1);
    const exactSibling = await Account.findOne({
      tenantId,
      accountClass: "accumulated_depreciation",
      isActive: { $ne: false },
      status: { $ne: "archived" },
      $or: [{ code: nextCode }, { accountCode: nextCode }],
    })
      .select("_id")
      .lean<{ _id: mongoose.Types.ObjectId } | null>();
    if (exactSibling?._id) return exactSibling._id;
  }

  // 3. Provision a dedicated §67 6-digit accumulated_depreciation contra linked to this PPE account
  const preferredNum = blockMatch && getAccountClass("accumulated_depreciation").codeBlocks.includes(assetCode.slice(0, 2))
    ? Number(assetCode) + 1
    : null;
  const candidateAccounts = await Account.find({
    tenantId,
    accountClass: "accumulated_depreciation",
    isActive: { $ne: false },
    status: { $ne: "archived" },
  })
    .select("_id code accountCode")
    .lean<Array<{ _id: mongoose.Types.ObjectId; code?: string; accountCode?: string }>>();

  // Reuse an unassigned role-mapped account if caller uses a legacy chart without per-asset codes
  if (!blockMatch) {
    const roleAcc = await findRoleAccount(tenantId, "accumulated_depreciation");
    if (roleAcc?._id) return roleAcc._id as mongoose.Types.ObjectId;
    if (candidateAccounts.length === 1) return candidateAccounts[0]._id;
  }

  const baseName = `Accumulated Depreciation: ${displayName(assetAccount) || "Fixed Asset"}`;
  const createContra = (code: string, name: string) =>
    Account.create({
      tenantId,
      code,
      accountCode: code,
      name,
      accountName: name,
      accountClass: "accumulated_depreciation",
      parentId: assetAccount?._id ?? assetAccountId,
      ...(assetAccount?.parentAccountId ? { parentAccountId: assetAccount.parentAccountId } : {}),
      isPosting: true,
      isSystem: true,
      isActive: true,
      status: "active",
      provenance: { source: "system", reason: "Auto-created Accumulated Depreciation contra account (B4/G8)" },
    });

  // Try the deterministic code/name before scanning for free slots: two first postings at once
  // then collide on the unique index instead of each picking a different code/name and creating two.
  const tryCreate = async (code: string, name: string): Promise<mongoose.Types.ObjectId | null> => {
    try {
      return (await createContra(code, name))._id as mongoose.Types.ObjectId;
    } catch (error: any) {
      if (error?.code !== 11000) throw error;
      return (await findLinked())?._id ?? null;
    }
  };

  if (preferredNum !== null && Number.isInteger(preferredNum) && preferredNum >= BLOCK_12_MIN && preferredNum <= BLOCK_12_MAX) {
    const id = await tryCreate(String(preferredNum), baseName);
    if (id) return id;
  }

  const code = await allocateBlock12Code(tenantId, null);
  const id = await tryCreate(code, baseName);
  if (id) return id;
  const fallbackName = await uniqueContraName(tenantId, displayName(assetAccount), code);
  const fallbackId = await tryCreate(code, fallbackName);
  if (fallbackId) return fallbackId;
  throw new Error(`Could not create Accumulated Depreciation contra account for "${displayName(assetAccount) || code}".`);
}

