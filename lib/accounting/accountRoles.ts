/**
 * ACC-08 (PRD §66.4): account roles replace hard-coded account codes.
 *
 * Posting code asks for a role (`getRoleAccount(tenantId, "ar_control")`), never for a code. Each tenant's
 * `account_roles` rows map a role to one account, and a role may point only to an account of its required
 * §67 class. Changing a role affects new postings only (old journals keep their account ids).
 *
 * Transition (until COA-05b seeds roles with the pack chart and an admin screen confirms them): when a
 * role has no row, it is filled from the tenant's existing chart, using the old codes and lookups the
 * modules used before ACC-08 (the only place those codes may appear), then the single active account of the
 * role's class. The account's class is taken as stored, else inferred from its legacy type
 * (`inferFromLegacy.ts`); the class is checked but not written to the account (classifying old accounts is
 * ACC-07's job, dry run first). Nothing found means the role is refused with a clear error: no account is
 * ever created here.
 */
import { isValidObjectId, type ClientSession, type HydratedDocument } from "mongoose";
import Account, { type IAccount } from "@/models/finance/Account";
import AccountType from "@/models/finance/AccountType";
import AccountRole from "@/models/finance/AccountRole";
import { inferAccountClass } from "@/lib/accounting/classes/inferFromLegacy";
import type { AccountClassId } from "@/lib/accounting/classes/registry";

/** A way to find the account a module used before roles existed. */
type LegacyFinder =
  | { code: string }
  | { account_type: string }
  /** unique: more than one match is refused instead of taking the first. */
  | { name: RegExp; unique?: boolean };

interface RoleDef {
  label: string;
  accountClass: AccountClassId;
  legacy: LegacyFinder[];
  /** Codes never used for this role, whichever finder matches them. */
  excludeCodes?: string[];
}

export const ACCOUNT_ROLES = {
  ar_control: { label: "Accounts Receivable", accountClass: "trade_receivable", legacy: [{ code: "1200" }, { account_type: "asset_receivable" }] },
  ap_control: { label: "Accounts Payable", accountClass: "trade_payable", legacy: [{ code: "2100" }, { account_type: "liability_payable" }] },
  default_revenue: { label: "Sales Revenue", accountClass: "revenue", legacy: [{ code: "4100" }] },
  default_expense: { label: "Default Expense", accountClass: "other_expense", legacy: [{ account_type: "expense" }] },
  gst_output: { label: "GST Output Tax Payable", accountClass: "tax_output", legacy: [{ code: "2160" }] },
  gst_output_cgst: { label: "CGST Output Tax Payable", accountClass: "tax_output", legacy: [{ code: "2161" }] },
  gst_output_sgst: { label: "SGST Output Tax Payable", accountClass: "tax_output", legacy: [{ code: "2162" }] },
  gst_output_igst: { label: "IGST Output Tax Payable", accountClass: "tax_output", legacy: [{ code: "2163" }] },
  gst_input_cgst: { label: "CGST Input Tax Credit", accountClass: "tax_input", legacy: [{ code: "1221" }] },
  gst_input_sgst: { label: "SGST Input Tax Credit", accountClass: "tax_input", legacy: [{ code: "1222" }] },
  gst_input_igst: { label: "IGST Input Tax Credit", accountClass: "tax_input", legacy: [{ code: "1223" }] },
  tds_receivable: { label: "TDS Receivable", accountClass: "tax_input", legacy: [{ code: "1210" }] },
  tds_payable: { label: "TDS Payable", accountClass: "tax_output", legacy: [] },
  tcs_payable: { label: "TCS Payable", accountClass: "tax_output", legacy: [{ code: "2170" }] },
  customer_advance: { label: "Customer Advances", accountClass: "customer_advance", legacy: [{ code: "2150" }] },
  bank_charges: { label: "Bank Charges", accountClass: "other_expense", legacy: [{ code: "5150" }] },
  inventory: {
    label: "Inventory", accountClass: "inventory",
    legacy: [{ code: "1300" }, { account_type: "asset_current" }, { account_type: "asset_non_current" }],
  },
  // GRNI: no §67.8 row; accrued_expense is what inferFromLegacy gives it. Its registry postedBy lacks "inventory" (client question).
  grni: { label: "Goods Received Not Invoiced", accountClass: "accrued_expense", legacy: [{ code: "2200" }, { name: /\bgrni\b|goods received not invoiced/i }] },
  cogs: {
    label: "Cost of Goods Sold", accountClass: "material_cost",
    legacy: [{ code: "5100" }, { account_type: "expense_direct_cost" }, { account_type: "expense" }],
  },
  // F11 (owner 2026-12-06): stock found in a count is credited here, not to equity. No legacy chart has one.
  inventory_change: { label: "Changes in Inventories", accountClass: "inventory_change", legacy: [] },
  salary_expense: {
    label: "Salary Expense", accountClass: "employee_cost",
    legacy: [{ name: /salary.*expense/i, unique: true }, { name: /^salaries and employee wages$/i, unique: true }],
    // Acc-5100: 5100 is COGS on the legacy chart, never payroll, even when it is named "Salary Expense".
    excludeCodes: ["5100"],
  },
  salary_payable: { label: "Salary Payable", accountClass: "employee_payable", legacy: [{ code: "Payroll-005" }, { name: /salary.*payable/i }] },
  statutory_payable: { label: "Statutory Deductions Payable", accountClass: "tax_output", legacy: [] },
  cash: { label: "Cash", accountClass: "cash", legacy: [{ account_type: "asset_cash" }] },
  bank: { label: "Bank", accountClass: "bank", legacy: [{ account_type: "asset_cash" }] },
  rounding: { label: "Rounding Off", accountClass: "other_expense", legacy: [] },
  suspense: { label: "Suspense", accountClass: "suspense", legacy: [] },
  retained_earnings: { label: "Retained Earnings", accountClass: "retained_earnings", legacy: [{ code: "3200" }, { account_type: "equity_unaffected" }] },
  accumulated_depreciation: { label: "Accumulated Depreciation", accountClass: "accumulated_depreciation", legacy: [] },
} as const satisfies Record<string, RoleDef>;

export type AccountRoleId = keyof typeof ACCOUNT_ROLES;
export type RoleAccount = HydratedDocument<IAccount>;

export class AccountRoleError extends Error {
  readonly status = 422;
  constructor(readonly code: "ROLE_NOT_SET" | "ROLE_AMBIGUOUS" | "ROLE_ACCOUNT_INVALID", readonly role: string, message: string) {
    super(message);
    this.name = "AccountRoleError";
  }
}

function def(role: AccountRoleId): RoleDef {
  return ACCOUNT_ROLES[role] as RoleDef;
}

/** The account's class: stored, else inferred from its legacy type (as ACC-02 does for new accounts). */
async function effectiveClass(account: RoleAccount, session: ClientSession | null): Promise<string | null> {
  if (account.accountClass) return account.accountClass;
  let typeName: string | undefined;
  let typeSegment: string | undefined;
  if (!account.account_type && account.accountType) {
    const t = await AccountType.findOne({ _id: account.accountType, tenantId: account.tenantId })
      .select("name segment").session(session).lean<{ name?: string; segment?: string }>();
    typeName = t?.name;
    typeSegment = t?.segment;
  }
  return inferAccountClass({ account_type: account.account_type, typeName, typeSegment, name: account.name || account.accountName })
    ?.accountClass ?? null;
}

/** A class no other role shares: the tenant's only active account of that class can fill the role. */
function classIsOwn(role: AccountRoleId) {
  const cls = def(role).accountClass;
  return (Object.keys(ACCOUNT_ROLES) as AccountRoleId[]).every((r) => r === role || def(r).accountClass !== cls);
}

async function findLegacyAccount(tenantId: string, role: AccountRoleId, session: ClientSession | null): Promise<RoleAccount | null> {
  const { label, accountClass, legacy, excludeCodes = [] } = def(role);
  const finders: Array<LegacyFinder | { accountClass: string }> = [...legacy, ...(classIsOwn(role) ? [{ accountClass }] : [])];
  for (const finder of finders) {
    let filter: Record<string, unknown>;
    if ("code" in finder) filter = { $or: [{ code: finder.code }, { accountCode: finder.code }] };
    else if ("name" in finder) filter = { $or: [{ name: finder.name }, { accountName: finder.name }] };
    else filter = { ...finder };
    const docs = await Account.find({ tenantId, isActive: { $ne: false }, ...filter })
      .sort({ code: 1, accountCode: 1 }).session(session);
    const matches: RoleAccount[] = [];
    for (const doc of docs) {
      if (excludeCodes.some((c) => c === doc.code || c === doc.accountCode)) continue;
      if ((await effectiveClass(doc, session)) === accountClass) matches.push(doc);
    }
    if (matches.length === 0) continue;
    if (matches.length > 1 && "unique" in finder && finder.unique) {
      throw new AccountRoleError(
        "ROLE_AMBIGUOUS", role,
        `more than one ${label} account matches (${matches.map((a) => a.name || a.accountName).join(", ")}). Keep one, or rename the others.`,
      );
    }
    if (matches.length > 1 && "accountClass" in finder) continue; // the class alone cannot choose
    return matches[0];
  }
  return null;
}

/**
 * The account for each role (null where none can be found). `persist: false` for read-only callers
 * (reports, GET routes): a role found in the old chart is then not saved.
 */
export async function resolveRoleAccounts(
  tenantId: string,
  roles: AccountRoleId[],
  opts: { session?: ClientSession | null; persist?: boolean } = {},
): Promise<Map<AccountRoleId, RoleAccount | null>> {
  const session = opts.session ?? null;
  const rows = await AccountRole.find({ tenantId, role: { $in: roles } }).session(session).lean();
  const ids = rows.map((r) => r.accountId);
  const accounts = ids.length ? await Account.find({ tenantId, _id: { $in: ids } }).session(session) : [];
  const result = new Map<AccountRoleId, RoleAccount | null>();
  // Sequential on purpose: a transaction session runs one operation at a time (C-40).
  for (const role of roles) {
    const row = rows.find((r) => r.role === role);
    const account = row && accounts.find((a) => String(a._id) === String(row.accountId));
    // An automatic fill whose account was since deleted is filled again; a person's choice is never replaced.
    if (row && (account || row.source === "manual")) {
      if (!account || (await effectiveClass(account, session)) !== def(role).accountClass) {
        throw new AccountRoleError(
          "ROLE_ACCOUNT_INVALID", role,
          `The ${def(role).label} account role points to an account that is missing or is no longer of class ${def(role).accountClass}. Ask an administrator to set the "${role}" role again.`,
        );
      }
      result.set(role, account);
      continue;
    }
    const legacy = await findLegacyAccount(tenantId, role, session);
    if (legacy && opts.persist !== false) {
      if (row) {
        // replaces only the stale automatic row it read (a concurrent change wins)
        await AccountRole.updateOne(
          { tenantId, role, accountId: row.accountId, source: "legacy" },
          { $set: { accountId: legacy._id } },
          { session: session ?? undefined },
        );
      } else {
        // $setOnInsert: a concurrent fill or a manual setting that got there first wins.
        await AccountRole.updateOne(
          { tenantId, role },
          { $setOnInsert: { accountId: legacy._id, source: "legacy" } },
          { upsert: true, session: session ?? undefined },
        ).catch((error) => {
          if ((error as { code?: number }).code !== 11000 || session) throw error;
        });
      }
    }
    result.set(role, legacy);
  }
  return result;
}

function notSet(role: AccountRoleId) {
  const { label, accountClass } = def(role);
  return new AccountRoleError(
    "ROLE_NOT_SET", role,
    `no ${label} account found (account role "${role}" needs an active account of class ${accountClass}). Ask an administrator to set this role in the Chart of Accounts.`,
  );
}

/** Every role's account; refuses with ROLE_NOT_SET when any is missing. Posting code uses this. */
export async function getRoleAccounts<R extends AccountRoleId>(
  tenantId: string,
  roles: R[],
  opts: { session?: ClientSession | null } = {},
): Promise<Record<R, RoleAccount>> {
  const found = await resolveRoleAccounts(tenantId, roles, opts);
  const out = {} as Record<R, RoleAccount>;
  for (const role of roles) {
    const account = found.get(role);
    if (!account) throw notSet(role);
    out[role] = account;
  }
  return out;
}

export async function getRoleAccount(tenantId: string, role: AccountRoleId, opts: { session?: ClientSession | null } = {}) {
  return (await getRoleAccounts(tenantId, [role], opts))[role];
}

/** The role's account, or null; read-only unless `persist` is set. */
export async function findRoleAccount(
  tenantId: string,
  role: AccountRoleId,
  opts: { session?: ClientSession | null; persist?: boolean } = {},
) {
  return (await resolveRoleAccounts(tenantId, [role], { persist: false, ...opts })).get(role) ?? null;
}

/** Points a role at an account (a person's choice). The account must belong to the tenant and have the role's class. */
export async function setRoleAccount(
  tenantId: string,
  role: AccountRoleId,
  accountId: unknown,
  opts: { userId?: string; session?: ClientSession | null } = {},
) {
  const session = opts.session ?? null;
  if (!(role in ACCOUNT_ROLES)) throw new AccountRoleError("ROLE_ACCOUNT_INVALID", String(role), `Unknown account role "${role}"`);
  const account = isValidObjectId(accountId) ? await Account.findOne({ _id: accountId, tenantId }).session(session) : null;
  if (!account || (await effectiveClass(account, session)) !== def(role).accountClass) {
    throw new AccountRoleError(
      "ROLE_ACCOUNT_INVALID", role,
      `The ${def(role).label} role needs an account of class ${def(role).accountClass} in this workspace.`,
    );
  }
  await AccountRole.updateOne(
    { tenantId, role },
    { $set: { accountId: account._id, source: "manual", ...(opts.userId ? { updatedBy: opts.userId } : {}) } },
    { upsert: true, session: session ?? undefined },
  );
  return account;
}
