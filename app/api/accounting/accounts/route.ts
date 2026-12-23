import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import AccountType from "@/models/finance/AccountType";
import AccountingSettings from "@/models/finance/AccountingSettings";
import BankAccount from "@/models/finance/BankAccount";
import { ownTenantIds } from "@/lib/tenant/foreignCustomer";
import { accountErrorResponse, assertCodeInRange, assertCodeUniqueAcrossFields, assertParentValid } from "@/lib/accounting/accountLifecycle";
import { getAccountClass, isAccountClassId, type AccountClassId } from "@/lib/accounting/classes/registry";
import { inferAccountClass } from "@/lib/accounting/classes/inferFromLegacy";

// D-03c: this route has no middleware role gate. Roles whose screens read the chart (finance, sales, inventory,
// manufacturing) and add accounts inline (inventory too, from the delivery/receipt customer popup).
const ROLES = ["finance", "sales", "inventory", "manufacturing", "admin", "master-admin"];
const forbidden = () => NextResponse.json({ error: "Forbidden" }, { status: 403 });

// Account-type names (new Chart-of-Accounts-feature catalog) that represent
// a bank/cash ledger — used to filter "Deposit To" / bank-account pickers
// across Payments and Journal Entries so they don't list every ledger account.
const BANK_CASH_TYPE_NAMES = ["Bank", "Cash"];
// Equivalent value on the older `account_type` string field (pre-dates the
// AccountType catalog; this schema has no separate "asset_bank" value —
// "asset_cash" is the bucket both cash and bank ledgers use).
const BANK_CASH_ACCOUNT_TYPE = "asset_cash";

const GROUP_MAPPING: Record<string, string> = {
  asset_receivable: "asset",
  asset_cash: "asset",
  asset_current: "asset",
  asset_non_current: "asset",
  asset_prepayments: "asset",
  asset_fixed: "asset",
  liability_payable: "liability",
  liability_credit_card: "liability",
  liability_current: "liability",
  liability_non_current: "liability",
  equity: "equity",
  equity_unaffected: "equity",
  income: "income",
  income_other: "income",
  expense: "expense",
  expense_depreciation: "expense",
  expense_direct_cost: "expense",
  off_balance: "off_balance",
};

export async function GET(request: NextRequest) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!ROLES.includes(session.user.role as string)) return forbidden();

    await connectDB();
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = session.user.tenantId;
    const query: any = { tenantId };

    const type = request.nextUrl.searchParams.get("type");
    if (type === "tds-receivable") {
      // F10: GET is read-only; match both pack/new class accounts and legacy TDS accounts.
      query.$or = [
        { accountClass: "tax_input", $or: [{ name: /TDS/i }, { accountName: /TDS/i }] },
        { account_type: "asset_current", $or: [{ name: /TDS/i }, { accountName: /TDS/i }] },
      ];
    }
    if (type === "bank") {
      const bankCashTypeIds = await AccountType.find(
        { tenantId, name: { $in: BANK_CASH_TYPE_NAMES } },
        "_id"
      ).lean();
      query.$or = [
        { accountClass: { $in: ["bank", "cash"] } },
        { account_type: BANK_CASH_ACCOUNT_TYPE },
        ...(bankCashTypeIds.length ? [{ accountType: { $in: bankCashTypeIds.map((t) => t._id) } }] : []),
      ];
      // Exclude boilerplate rows auto-created by the two Chart-of-Accounts
      // seeders for every tenant — the legacy seeder's "Bank Current
      // Account"/"Main Cash" (flagged isSystemSeeded) and the newer
      // catalog's "Undeposited Funds"/"Petty Cash" (already flagged
      // isLocked: true, same seeder-owned semantics reused here) — so they
      // don't leak into "Deposit To" pickers for tenants that never added a
      // real bank account. A tenant's own accounts (via the Banking page or
      // the inline "add account" pickers) never carry either flag.
      query.isSystemSeeded = { $ne: true };
      query.isLocked = { $ne: true };
    }

    // ACC-03: no re-seed on GET; the chart is seeded once at workspace creation.
    const raw = await Account.find(query)
      .sort({ code: 1, accountCode: 1 })
      .lean();
    const accounts = raw.map((a: any) => ({
      ...a,
      name: a.name || a.accountName,
      accountName: a.accountName || a.name,
      code: a.code || a.accountCode,
      accountCode: a.accountCode || a.code,
    }));

    let defaultBankAccountId: string | null = null;
    if (type === "bank" && accounts.length > 0) {
      const idSet = new Set(accounts.map((a: any) => String(a._id)));
      const settings = typeof AccountingSettings?.findOne === "function"
        ? await AccountingSettings.findOne({ tenantId }).select("journals.defaultBankAccountId").lean<{ journals?: { defaultBankAccountId?: unknown } } | null>().catch(() => null)
        : null;
      const configured = settings?.journals?.defaultBankAccountId ? String(settings.journals.defaultBankAccountId) : "";
      if (configured && idSet.has(configured)) {
        defaultBankAccountId = configured;
      } else {
        const primary = typeof BankAccount?.findOne === "function"
          ? await BankAccount.findOne({ tenantId, isPrimary: true, glAccountId: { $ne: null } }).select("glAccountId").lean<{ glAccountId?: unknown } | null>().catch(() => null)
          : null;
        const primaryId = primary?.glAccountId ? String(primary.glAccountId) : "";
        if (primaryId && idSet.has(primaryId)) defaultBankAccountId = primaryId;
        else {
          const firstBank = accounts.find((a: any) => a.accountClass === "bank");
          defaultBankAccountId = firstBank ? String(firstBank._id) : String(accounts[0]._id);
        }
      }
    }

    return NextResponse.json({
      items: accounts,
      ...(type === "bank" ? { defaultBankAccountId } : {}),
    });
  } catch (error) {
    console.error("Error fetching accounts:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!ROLES.includes(session.user.role as string)) return forbidden();

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    await connectDB();
    const body = await request.json();
    // D-03a: only these fields are client-owned; lock, seeding, balance and status flags stay server-side.
    const { reconcile, description } = body;
    const code = String(body.code ?? body.accountCode ?? "").trim();
    const name = String(body.name ?? body.accountName ?? "").trim();
    const account_type = body.account_type;

    if (!code || !name || (!account_type && !body.accountClass)) {
      return NextResponse.json(
        { error: "Code, Name, and Account Type or Class are required" },
        { status: 400 },
      );
    }
    if (account_type != null && (typeof account_type !== "string" || !Object.hasOwn(GROUP_MAPPING, account_type))) {
      return NextResponse.json({ error: "Invalid account type" }, { status: 400 });
    }

    const internal_group = account_type ? GROUP_MAPPING[account_type] : undefined;

    // ACC-03: an explicit class, else the class the legacy type names; then the code range (§67.3).
    let accountClass: AccountClassId;
    if (body.accountClass != null && body.accountClass !== "") {
      if (!isAccountClassId(body.accountClass)) return NextResponse.json({ error: "Unknown account class", code: "ACCOUNT_CLASS_INVALID" }, { status: 422 });
      accountClass = body.accountClass;
    } else {
      const inferred = inferAccountClass({ account_type, name });
      if (!inferred) {
        return NextResponse.json({ error: "Choose an account class (or an account type that names one)", code: "ACCOUNT_CLASS_REQUIRED" }, { status: 422 });
      }
      accountClass = inferred.accountClass;
    }
    assertCodeInRange(accountClass, code);
    await assertCodeUniqueAcrossFields({ $in: ownTenantIds(tenantId) }, code);

    // The inline pickers send `parent_id`; the schema field is `parentId`. A parent must be a group account of this workspace.
    const parentRef = body.parentId ?? body.parent_id;
    if (parentRef) {
      await assertParentValid({
        tenantFilter: { $in: ownTenantIds(tenantId) },
        parentId: parentRef,
        element: getAccountClass(accountClass).element,
        status: 422,
      });
    }

    const account = await Account.create({
      code,
      accountCode: code,
      name,
      accountName: name,
      ...(account_type ? { account_type } : {}),
      reconcile,
      description,
      parentId: parentRef || null,
      ...(internal_group ? { internal_group } : {}),
      accountClass,
      classSource: body.accountClass ? "explicit" : undefined,
      tenantId,
      createdBy: session.user.id,
    });

    return NextResponse.json({ account }, { status: 201 });
  } catch (error: any) {
    const rule = accountErrorResponse(error);
    if (rule) return NextResponse.json(rule.body, { status: rule.status });
    if (error.code === 11000) {
      return NextResponse.json(
        { error: "An account with this code already exists" },
        { status: 400 },
      );
    }
    console.error("Error creating account:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}
