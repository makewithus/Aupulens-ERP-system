import { NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import { requestIdOf, writeAccountingAudit } from "@/lib/accounting/audit";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import AccountType from "@/models/finance/AccountType";
import { inferLegacyAccountClass, isAccountClassId } from "@/lib/accounting/classes/registry";
import { ACCOUNT_CREATE_FIELDS, AccountRuleError, assertParentFits, pick, resolveAccountClass } from "@/lib/accounting/accountRules";

export async function GET(request: Request) {
  try {
    const session = await auth();
    if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    await connectDB();
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = session.user.tenantId;

    const { searchParams } = new URL(request.url);
    const view = searchParams.get("view") || "active";
    
    let query: any = { tenantId };
    if (view === "active") query.isActive = true;
    else if (view === "inactive") query.isActive = false;

    // ACC-03: no re-seed on read. It re-created accounts a tenant had deleted; seeding runs at registration and org creation.
    const accounts = await Account.find(query)
      .populate("accountType", "name segment")
      .populate("parentAccountId", "accountName")
      .sort({ accountName: 1 })
      .lean();
      
    return NextResponse.json({ accounts });
  } catch (error) {
    console.error("Account GET Error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const session = await auth();
    if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    await connectDB();
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = session.user.tenantId;

    // ACC-03: allow-list, never the raw body (tenantId, lock and seeding flags stay server-side).
    const body = pick(await request.json(), ACCOUNT_CREATE_FIELDS) as Record<string, any>;
    if (!body.accountName) {
      return NextResponse.json({ error: "Account Name is required" }, { status: 400 });
    }
    if (!body.accountCode) delete body.accountCode;

    let type: any = null;
    if (body.accountType) {
      type = mongoose.isValidObjectId(body.accountType) ? await AccountType.findOne({ _id: body.accountType, tenantId }).lean() : null;
      if (!type) return NextResponse.json({ error: "Account type not found", code: "INVALID_ACCOUNT_TYPE" }, { status: 400 });
    } else {
      delete body.accountType;
    }
    body.accountClass = resolveAccountClass(
      body.accountClass,
      type ? inferLegacyAccountClass({ segment: type.segment, name: `${type.name} ${body.accountName}` }) : null,
    );

    if (body.parentAccountId) {
      const parent: any = mongoose.isValidObjectId(body.parentAccountId)
        ? await Account.findOne({ _id: body.parentAccountId, tenantId }).lean()
        : null;
      if (!parent) return NextResponse.json({ error: "Parent account not found", code: "PARENT_MISMATCH" }, { status: 400 });
      assertParentFits(body.accountClass, isAccountClassId(parent.accountClass) ? parent.accountClass : null);
    } else {
      delete body.parentAccountId;
    }

    const account = await runFinancialTransaction(async (tx) => {
      const [created] = await Account.create([{ ...body, tenantId, createdBy: session.user.id, isLocked: false }], { session: tx?.session });
      await writeAccountingAudit(
        { tenantId, entityType: "Account", entityId: created._id, action: "created", actorId: session.user.id, source: "user", after: created, requestId: requestIdOf(request) },
        tx?.session,
      );
      return created;
    });

    return NextResponse.json({ account }, { status: 201 });
  } catch (error: any) {
    if (error instanceof AccountRuleError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    if (error.code === 11000) {
      return NextResponse.json({ error: "Account with this name or code already exists" }, { status: 400 });
    }
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
