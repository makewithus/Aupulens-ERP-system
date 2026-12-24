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
  /** Never fill from "the only active account of the class" (the class holds other accounts too). */
  noClassFallback?: boolean;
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
  tds_payable: { label: "TDS Payable", accountClass: "tax_output", legacy: [{ name: /^tds payable$/i, unique: true }] },
  tcs_payable: { label: "TCS Payable", accountClass: "tax_output", legacy: [{ code: "2170" }] },
  // §64.6: gateway-fee GST waits here until it appears in GSTR-2B; never filled from the class (falls back by rule).
  gst_input_pending_2b: { label: "Input GST pending GSTR-2B", accountClass: "tax_input", legacy: [{ name: /pending.*2b|2b.*pending/i, unique: true }], noClassFallback: true },
  customer_advance: { label: "Customer Advances", accountClass: "customer_advance", legacy: [{ code: "2150" }] },
  // JRN-05: what a payment to a vendor leaves over after its open bills.
  vendor_advance: { label: "Advances to Suppliers", accountClass: "advance_to_supplier", legacy: [] },
  bank_charges: { label: "Bank Charges", accountClass: "other_expense", legacy: [{ code: "5150" }] },
  inventory: {
    label: "Inventory", accountClass: "inventory",
    legacy: [{ code: "1300" }, { name: /^inventory asset$/i, unique: true }, { account_type: "asset_current" }, { account_type: "asset_non_current" }],
  },
  // GRNI: no §67.8 row; accrued_expense is what inferFromLegacy gives it. Its registry postedBy lacks "inventory" (client question).
  grni: { label: "Goods Received Not Invoiced", accountClass: "accrued_expense", legacy: [{ code: "2200" }, { name: /\bgrni\b|goods received not invoiced/i }, { name: /^accrued purchases$/i, unique: true }] },
  cogs: {
    label: "Cost of Goods Sold", accountClass: "material_cost",
    legacy: [{ code: "5100" }, { name: /^cost of goods sold$/i, unique: true }, { account_type: "expense_direct_cost" }, { account_type: "expense" }],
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
  statutory_payable: { label: "Statutory Deductions Payable", accountClass: "tax_output", legacy: [{ code: "Payroll-003" }, { name: /statutory deductions payable/i, unique: true }] },
  pf_payable: { label: "PF Payable", accountClass: "tax_output", legacy: [{ name: /\b(provident fund|pf)\b.*payable/i, unique: true }, { code: "211410" }, { code: "Payroll-003" }, { name: /statutory deductions payable/i, unique: true }], noClassFallback: true },
  esi_payable: { label: "ESI Payable", accountClass: "tax_output", legacy: [{ name: /\besi\b.*payable/i, unique: true }, { code: "211410" }, { code: "Payroll-003" }, { name: /statutory deductions payable/i, unique: true }], noClassFallback: true },
  pt_payable: { label: "Professional Tax Payable", accountClass: "tax_output", legacy: [{ name: /professional tax payable/i, unique: true }, { code: "211410" }, { code: "Payroll-003" }, { name: /statutory deductions payable/i, unique: true }], noClassFallback: true },
  lwf_payable: { label: "LWF Payable", accountClass: "tax_output", legacy: [{ name: /\b(lwf|labour welfare fund)\b.*payable/i, unique: true }, { code: "211410" }, { code: "Payroll-003" }, { name: /statutory deductions payable/i, unique: true }], noClassFallback: true },
  employer_statutory_expense: {
    label: "Employer PF and ESI Contribution", accountClass: "employee_cost",
    legacy: [{ code: "710210" }, { name: /contribution to pf/i, unique: true }, { code: "710110" }, { name: /salary.*expense/i, unique: true }, { name: /^salaries and (wages|employee wages)$/i, unique: true }],
    excludeCodes: ["5100"], noClassFallback: true,
  },
  cash: { label: "Cash", accountClass: "cash", legacy: [{ account_type: "asset_cash" }] },
  bank: { label: "Bank", accountClass: "bank", legacy: [{ account_type: "asset_cash" }] },
  rounding: { label: "Rounding Off", accountClass: "other_expense", legacy: [] },
  suspense: { label: "Suspense", accountClass: "suspense", legacy: [] },
  retained_earnings: { label: "Retained Earnings", accountClass: "retained_earnings", legacy: [{ code: "3200" }, { account_type: "equity_unaffected" }] },
  // ACC-15 (D16.3, CT-12): where a proprietorship or partnership closes profit and drawings; the only capital account fills it.
  capital: { label: "Capital account", accountClass: "share_capital", legacy: [] },
  // ACC-15: where Ind AS OCI items close (§67.2b CLOSE_TO_OCI_RESERVE); never guessed from another reserve.
  oci_reserve: { label: "OCI reserve", accountClass: "reserves", legacy: [{ name: /\boci reserve\b|other comprehensive income reserve/i, unique: true }], noClassFallback: true },
  accumulated_depreciation: { label: "Accumulated Depreciation", accountClass: "accumulated_depreciation", legacy: [] },
  wip_inventory: { label: "Work-in-progress Inventory", accountClass: "inventory", legacy: [{ name: /work.*progress|\bwip\b/i }] },
  finished_goods: { label: "Finished Goods Inventory", accountClass: "inventory", legacy: [{ name: /finished goods/i }] },
  factory_overhead: { label: "Factory & Manufacturing Overhead", accountClass: "other_expense", legacy: [{ name: /consumable|overhead|factory/i }] },
} as const satisfies Record<string, RoleDef>;

export const PACK_ROLE_CODES: Partial<Record<AccountRoleId, string[]>> = {
  ar_control: ["112110"],
  capital: ["310210"],
  oci_reserve: ["318110"],
  ap_control: ["210110"],
  default_revenue: ["410310", "410110", "410210"],
  default_expense: ["610520"],
  gst_output_cgst: ["211210"],
  gst_output_sgst: ["211220"],
  gst_output_igst: ["211230"],
  gst_input_cgst: ["113210"],
  gst_input_sgst: ["113220"],
  gst_input_igst: ["113230"],
  tds_receivable: ["113310"],
  tds_payable: ["211110"],
  customer_advance: ["213110", "213120", "213130"],
  vendor_advance: ["113410"],
  bank_charges: ["619930"],
  inventory: ["114110", "114230", "114210"],
  grni: ["212320"],
  cogs: ["510110", "510310"],
  inventory_change: ["510910"],
  salary_expense: ["710110"],
  employer_statutory_expense: ["710210", "710110"],
  salary_payable: ["212110"],
  statutory_payable: ["211410"],
  pf_payable: ["211420", "211410"],
  esi_payable: ["211430", "211410"],
  pt_payable: ["211440", "211410"],
  lwf_payable: ["211450", "211410"],
  cash: ["110110"],
  bank: ["110210"],
  rounding: ["619940"],
  suspense: ["999910"],
  retained_earnings: ["319910"],
  accumulated_depreciation: ["120111", "120211", "120221", "120411"],
  wip_inventory: ["114220", "114110"],
  finished_goods: ["114230", "114110"],
  factory_overhead: ["610420", "610520"],
};

export type AccountRoleId = keyof typeof ACCOUNT_ROLES;
export type RoleAccount = HydratedDocument<IAccount>;

function isAccountActive(account: Pick<IAccount, "isActive" | "status"> | null | undefined): account is RoleAccount {
  if (!account) return false;
  if (account.isActive === false) return false;
  if (account.status === "inactive" || account.status === "archived") return false;
  return true;
}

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
  return inferAccountClass({ account_type: account.account_type, type: account.type, typeName, typeSegment, name: account.name || account.accountName })
    ?.accountClass ?? null;
}

/** A class no other role shares: the tenant's only active account of that class can fill the role. */
function classIsOwn(role: AccountRoleId) {
  const cls = def(role).accountClass;
  return (Object.keys(ACCOUNT_ROLES) as AccountRoleId[]).every((r) => r === role || def(r).accountClass !== cls);
}

async function findLegacyAccount(tenantId: string, role: AccountRoleId, session: ClientSession | null): Promise<RoleAccount | null> {
  const { label, accountClass, legacy, excludeCodes = [] } = def(role);
  const finders: Array<LegacyFinder | { accountClass: string }> = [...legacy, ...(classIsOwn(role) && !def(role).noClassFallback ? [{ accountClass }] : [])];
  for (const finder of finders) {
    let filter: Record<string, unknown>;
    if ("code" in finder) filter = { $or: [{ code: finder.code }, { accountCode: finder.code }] };
    else if ("name" in finder) filter = { $or: [{ name: finder.name }, { accountName: finder.name }] };
    else filter = { ...finder };
    const docs = await Account.find({
      tenantId,
      isActive: { $ne: false },
      status: { $nin: ["inactive", "archived"] },
      ...filter,
    })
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
    // An automatic fill whose account was deleted or deactivated is filled again; a person's choice is never replaced.
    if (row && ((account && isAccountActive(account)) || row.source === "manual")) {
      if (!account || !isAccountActive(account) || (await effectiveClass(account, session)) !== def(role).accountClass) {
        throw new AccountRoleError(
          "ROLE_ACCOUNT_INVALID", role,
          `The ${def(role).label} account role points to an account that is missing, inactive, or is no longer of class ${def(role).accountClass}. Ask an administrator to set the "${role}" role again.`,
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
          { tenantId, role, accountId: row.accountId, source: row.source },
          { $set: { accountId: legacy._id, source: "legacy" } },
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

/** Points a role at an account (a person's choice). The account must belong to the tenant, be active, and have the role's class. */
export async function setRoleAccount(
  tenantId: string,
  role: AccountRoleId,
  accountId: unknown,
  opts: { userId?: string; session?: ClientSession | null } = {},
) {
  const session = opts.session ?? null;
  if (!(role in ACCOUNT_ROLES)) throw new AccountRoleError("ROLE_ACCOUNT_INVALID", String(role), `Unknown account role "${role}"`);
  const account = isValidObjectId(accountId) ? await Account.findOne({ _id: accountId, tenantId }).session(session) : null;
  if (!account || !isAccountActive(account) || (await effectiveClass(account, session)) !== def(role).accountClass) {
    throw new AccountRoleError(
      "ROLE_ACCOUNT_INVALID", role,
      `The ${def(role).label} role needs an active account of class ${def(role).accountClass} in this workspace.`,
    );
  }
  await AccountRole.updateOne(
    { tenantId, role },
    { $set: { accountId: account._id, source: "manual", ...(opts.userId ? { updatedBy: opts.userId } : {}) } },
    { upsert: true, session: session ?? undefined },
  );
  return account;
}

/**
 * COA-05b / ACC-08: fills `account_roles` from a newly applied §67.8 starting-chart pack (`source: "seed"`).
 * Only active accounts of the required class are bound; manual choices already set for the tenant win.
 */
export async function seedPackAccountRoles(
  tenantId: string,
  opts: { userId?: string; session?: ClientSession | null } = {},
): Promise<AccountRoleId[]> {
  const session = opts.session ?? null;
  const candidateCodes = [...new Set(Object.values(PACK_ROLE_CODES).flat())];
  if (candidateCodes.length === 0) return [];
  const accounts = await Account.find({
    tenantId,
    isActive: { $ne: false },
    status: { $nin: ["inactive", "archived"] },
    $or: [{ code: { $in: candidateCodes } }, { accountCode: { $in: candidateCodes } }],
  }).session(session);

  const byCode = new Map<string, RoleAccount>();
  for (const acc of accounts) {
    if (acc.code) byCode.set(acc.code, acc);
    if (acc.accountCode && !byCode.has(acc.accountCode)) byCode.set(acc.accountCode, acc);
  }

  const candidateRoles = Object.keys(PACK_ROLE_CODES) as AccountRoleId[];
  const existingRows = await AccountRole.find({ tenantId, role: { $in: candidateRoles } })
    .select("role")
    .session(session)
    .lean<Array<{ role: string }>>();
  const existingSet = new Set(existingRows.map((r) => r.role));

  const ops: Array<{
    updateOne: {
      filter: { tenantId: string; role: string };
      update: { $setOnInsert: { accountId: unknown; source: "seed"; updatedBy?: string } };
      upsert: true;
    };
  }> = [];
  const seeded: AccountRoleId[] = [];
  for (const role of candidateRoles) {
    const codes = PACK_ROLE_CODES[role] ?? [];
    const expectedClass = def(role).accountClass;
    let target: RoleAccount | null = null;
    for (const c of codes) {
      const candidate = byCode.get(c);
      if (candidate && isAccountActive(candidate) && (await effectiveClass(candidate, session)) === expectedClass) {
        target = candidate;
        break;
      }
    }
    if (!target) continue;
    seeded.push(role);
    if (existingSet.has(role)) continue;
    ops.push({
      updateOne: {
        filter: { tenantId, role },
        update: { $setOnInsert: { accountId: target._id, source: "seed", ...(opts.userId ? { updatedBy: opts.userId } : {}) } },
        upsert: true,
      },
    });
  }
  if (ops.length > 0) {
    await AccountRole.bulkWrite(ops as any, { session: session ?? undefined, ordered: Boolean(session) }).catch((error) => {
      if ((error as { code?: number }).code !== 11000 || session) throw error;
    });
  }
  return seeded;
}
