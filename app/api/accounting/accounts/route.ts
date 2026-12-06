import { inferLegacyAccountClass } from "@/lib/accounting/classes/registry";
import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import { requestIdOf, writeAccountingAudit } from "@/lib/accounting/audit";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import Account from "@/models/finance/Account";
import AccountType from "@/models/finance/AccountType";
import { ownTenantIds } from "@/lib/tenant/foreignCustomer";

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

    let accounts = await Account.find(query)
      .sort({ code: 1 })
      .lean();

    if (accounts.length === 0 && !type) {
      try {
        const { seedChartOfAccounts } = await import("@/lib/accounting/coa-seeder");
        const { seedNewChartOfAccounts } = await import("@/lib/accounting/coa-feature-seeder");
        await seedChartOfAccounts(tenantId, session.user.id);
        await seedNewChartOfAccounts(tenantId, session.user.id);
        accounts = await Account.find(query)
          .sort({ code: 1 })
          .lean();
      } catch (seedError) {
        console.error("Auto-seeding Chart of Accounts failed:", seedError);
      }
    }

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

    // The inline pickers send `parent_id`; the schema field is `parentId`. A parent must be this workspace's account.
    const parentRef = body.parentId ?? body.parent_id;
    if (
      parentRef &&
      (!mongoose.isValidObjectId(parentRef) ||
        !(await Account.exists({ _id: parentRef, tenantId: { $in: ownTenantIds(tenantId) } })))
    ) {
      return NextResponse.json({ error: "Parent account not found" }, { status: 400 });
    }

    const account = await runFinancialTransaction(async (tx) => {
      const [created] = await Account.create([{
        code,
        name,
        account_type,
        reconcile,
        description,
        parentId: parentRef || null,
        internal_group,
        // ACC-02: store the class so the posting guard does not have to infer it later.
        accountClass: inferLegacyAccountClass({ account_type, name }) ?? undefined,
        tenantId,
        createdBy: session.user.id,
      }], { session: tx?.session });
      await writeAccountingAudit(
        { tenantId, entityType: "Account", entityId: created._id, action: "created", actorId: session.user.id, source: "user", after: created, requestId: requestIdOf(request) },
        tx?.session,
      );
      return created;
    });

    return NextResponse.json({ account }, { status: 201 });
  } catch (error: any) {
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
