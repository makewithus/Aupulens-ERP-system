import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import AccountType from "@/models/finance/AccountType";
import { ownTenantIds } from "@/lib/tenant/foreignCustomer";
import { accountErrorResponse, assertCodeInRange, assertParentValid } from "@/lib/accounting/accountLifecycle";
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
      const { ensureChartOfAccounts } = await import("@/lib/accounting/coa-seeder");
      await ensureChartOfAccounts(tenantId, session.user.id);
      query.account_type = "asset_current";
      query.name = /TDS/i;
    }
    if (type === "bank") {
      const bankCashTypeIds = await AccountType.find(
        { tenantId, name: { $in: BANK_CASH_TYPE_NAMES } },
        "_id"
      ).lean();
      query.$or = [
        { account_type: BANK_CASH_ACCOUNT_TYPE },
        { accountType: { $in: bankCashTypeIds.map((t) => t._id) } },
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
    const accounts = await Account.find(query)
      .sort({ code: 1 })
      .lean();

    return NextResponse.json({ items: accounts });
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
    const { code, name, account_type, reconcile, description } = body;

    if (!code || !name || !account_type) {
      return NextResponse.json(
        { error: "Code, Name, and Account Type are required" },
        { status: 400 },
      );
    }
    if (typeof account_type !== "string" || !Object.hasOwn(GROUP_MAPPING, account_type)) {
      return NextResponse.json({ error: "Invalid account type" }, { status: 400 });
    }

    const internal_group = GROUP_MAPPING[account_type];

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
      name,
      account_type,
      reconcile,
      description,
      parentId: parentRef || null,
      internal_group,
      accountClass,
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
