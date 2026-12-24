import Account from "@/models/finance/Account";
import AccountType from "@/models/finance/AccountType";
import AccountingSettings from "@/models/finance/AccountingSettings";
import BankAccount from "@/models/finance/BankAccount";

/** Bank and cash ledgers: by class, the older `account_type` bucket ("asset_cash" holds both), or the AccountType catalogue. */
export async function bankCashFilter(tenantId: string): Promise<Record<string, any>> {
  const types = await AccountType.find({ tenantId, name: { $in: ["Bank", "Cash"] } }, "_id").lean();
  return {
    $or: [
      { accountClass: { $in: ["bank", "cash"] } },
      { account_type: "asset_cash" },
      ...(types.length ? [{ accountType: { $in: types.map((t) => t._id) } }] : []),
    ],
  };
}

/**
 * What a bank picker lists. Leaves out the rows both chart seeders create for every tenant (`isSystemSeeded`, or
 * `isLocked` like "Undeposited Funds"), so a tenant that never added a bank does not see them.
 */
export const bankPickerFilter = async (tenantId: string) => ({
  ...(await bankCashFilter(tenantId)),
  isSystemSeeded: { $ne: true },
  isLocked: { $ne: true },
});

/** The bank the company chose as its default: the accounting setting, else the primary bank account. Null when none is set. */
export async function configuredBankAccountId(tenantId: string, accounts: any[]): Promise<string | null> {
  if (!accounts.length) return null;
  const ids = new Set(accounts.map((a) => String(a._id)));
  const settings = typeof AccountingSettings?.findOne === "function"
    ? await AccountingSettings.findOne({ tenantId }).select("journals.defaultBankAccountId").lean<{ journals?: { defaultBankAccountId?: unknown } } | null>().catch(() => null)
    : null;
  const configured = String(settings?.journals?.defaultBankAccountId ?? "");
  if (ids.has(configured)) return configured;
  const primary = typeof BankAccount?.findOne === "function"
    ? await BankAccount.findOne({ tenantId, isPrimary: true, glAccountId: { $ne: null } }).select("glAccountId").lean<{ glAccountId?: unknown } | null>().catch(() => null)
    : null;
  const primaryId = String(primary?.glAccountId ?? "");
  return ids.has(primaryId) ? primaryId : null;
}

/** The bank a picker preselects: the configured default, else the first bank. */
export async function pickDefaultBankAccountId(tenantId: string, accounts: any[]): Promise<string | null> {
  if (!accounts.length) return null;
  return (await configuredBankAccountId(tenantId, accounts)) ?? String((accounts.find((a) => a.accountClass === "bank") ?? accounts[0])._id);
}

/** Active bank and cash accounts for a payout picker: id, code and name only. */
export async function listPayoutBanks(tenantId: string) {
  const rows = await Account.find({ ...(await bankPickerFilter(tenantId)), tenantId, isActive: { $ne: false }, status: { $ne: "inactive" } })
    .select("code accountCode name accountName accountClass").sort({ code: 1, accountCode: 1 }).lean<any[]>();
  return {
    items: rows.map((a) => ({ _id: String(a._id), code: a.code || a.accountCode, name: a.name || a.accountName })),
    defaultBankAccountId: await pickDefaultBankAccountId(tenantId, rows),
  };
}
