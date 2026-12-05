import { NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import { accountErrorResponse, assertCodeInRange, assertParentValid, requestedClass } from "@/lib/accounting/accountLifecycle";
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

    const body = await request.json();
    if (!body.accountName || typeof body.accountName !== "string") {
      return NextResponse.json({ error: "Account Name is required" }, { status: 400 });
    }

    // ACC-03: only these fields come from the request; derived, lock and audit fields are server-owned.
    const { accountClass, classSource } = await requestedClass(tenantId, {
      accountClass: body.accountClass,
      accountType: body.accountType,
      name: body.accountName,
    });
    const accountCode = body.accountCode ? String(body.accountCode).trim() : undefined;
    assertCodeInRange(accountClass, accountCode);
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
      accountName: body.accountName,
      accountCode,
      accountType: mongoose.isValidObjectId(body.accountType) ? body.accountType : undefined,
      accountClass,
      classSource,
      description: typeof body.description === "string" ? body.description : undefined,
      watchlist: body.watchlist === true,
      parentAccountId: body.parentAccountId || undefined,
      createdBy: session.user.id,
      isLocked: false,
    });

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
