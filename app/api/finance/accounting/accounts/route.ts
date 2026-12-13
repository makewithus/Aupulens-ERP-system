import { NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import { accountSnapshot, appendAudit, userActor } from "@/lib/audit/chain";
import { accountErrorResponse, assertCodeInRange, assertCodeUniqueAcrossFields, assertParentValid, requestedClass } from "@/lib/accounting/accountLifecycle";
import { getAccountClass } from "@/lib/accounting/classes/registry";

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

    // ACC-03: no re-seed on GET; the chart is seeded once at workspace creation.
    const raw = await Account.find(query)
      .populate("accountType", "name segment")
      .populate("parentAccountId", "accountName name")
      .sort({ accountCode: 1, code: 1, accountName: 1, name: 1 })
      .lean();

    // Gate 1 (COA-05b C4/C6): project both field pairs so pack/legacy rows work identically everywhere.
    const accounts = raw.map((a: any) => ({
      ...a,
      accountName: a.accountName || a.name,
      name: a.name || a.accountName,
      accountCode: a.accountCode || a.code,
      code: a.code || a.accountCode,
      ...(a.parentAccountId && typeof a.parentAccountId === "object"
        ? {
            parentAccountId: {
              ...a.parentAccountId,
              accountName: a.parentAccountId.accountName || a.parentAccountId.name,
              name: a.parentAccountId.name || a.parentAccountId.accountName,
            },
          }
        : {}),
    }));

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

    const body = await request.json();
    const rawName = typeof body.accountName === "string" ? body.accountName : body.name;
    if (!rawName || typeof rawName !== "string" || !rawName.trim()) {
      return NextResponse.json({ error: "Account Name is required" }, { status: 400 });
    }
    const accountName = rawName.trim();

    // ACC-03: only these fields come from the request; derived, lock and audit fields are server-owned.
    const { accountClass, classSource } = await requestedClass(tenantId, {
      accountClass: body.accountClass,
      accountType: body.accountType,
      name: accountName,
    });
    const rawCode = body.accountCode ?? body.code;
    const accountCode = rawCode ? String(rawCode).trim() : undefined;
    assertCodeInRange(accountClass, accountCode);
    await assertCodeUniqueAcrossFields(tenantId, accountCode);
    if (body.parentAccountId) {
      await assertParentValid({
        tenantFilter: tenantId,
        parentId: body.parentAccountId,
        element: getAccountClass(accountClass).element,
        status: 422,
      });
    }

    const account = await Account.create({
      tenantId,
      accountName,
      name: accountName,
      accountCode,
      code: accountCode,
      accountType: mongoose.isValidObjectId(body.accountType) ? body.accountType : undefined,
      accountClass,
      classSource,
      description: typeof body.description === "string" ? body.description : undefined,
      watchlist: body.watchlist === true,
      parentAccountId: body.parentAccountId || undefined,
      createdBy: session.user.id,
      isLocked: false,
    });
    await appendAudit({ tenantId, objectType: "account", objectId: account._id, action: "create", toState: "active", actor: userActor(session.user), after: accountSnapshot(account) });

    return NextResponse.json({ account }, { status: 201 });
  } catch (error: any) {
    const rule = accountErrorResponse(error);
    if (rule) return NextResponse.json(rule.body, { status: rule.status });
    if (error.code === 11000) {
      return NextResponse.json({ error: "Account with this name or code already exists" }, { status: 400 });
    }
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
